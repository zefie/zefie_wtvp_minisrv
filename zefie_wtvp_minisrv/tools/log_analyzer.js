#!/usr/bin/env node
'use strict';
/**
 * minisrv log analyzer
 *
 * Parses minisrv console logs (stdout and/or stderr, plain or .gz) and serves a
 * web UI with traffic analytics, hack-attempt detection (per IP) and a list of
 * server-side problems that likely need an admin.
 *
 * Usage:
 *   node tools/log_analyzer.js <logfile> [more logs...] [options]
 *
 *   node tools/log_analyzer.js --live https://host:1699/admin/api [logfiles...] [options]
 *
 *   node tools/log_analyzer.js --docker minisrv [--live ...] [logfiles...] [options]
 *
 * Options:
 *   -p, --port <n>      Web UI port (default 8093)
 *   -H, --host <addr>   Bind address (default 127.0.0.1)
 *   --auth user:pass    Require HTTP basic auth (recommended if not bound to localhost)
 *   --year <yyyy>       Year to assume for syslog-style timestamps without a year
 *   --json              Print the full (unfiltered) report as JSON and exit
 *
 * Live mode (stream from a running minisrv's PC admin API instead of / in
 * addition to log files; see config.pc_admin.api):
 *   --live <url>        URL of the /admin/api endpoint on the pc_services port
 *   --key-file <file>   File containing the API key (or set MINISRV_ADMIN_API_KEY)
 *   --key <key>         API key on the command line (visible in process lists!)
 *   --ca <file>         PEM certificate to trust (e.g. minisrv's self-signed cert)
 *   --insecure          Skip TLS certificate verification (not recommended)
 *   --poll <seconds>    Live poll interval (default 2)
 *
 *   The admin API only holds the last pc_admin.api.log_buffer_lines lines, so
 *   it shows a piece of the history. For the full picture use --docker.
 *
 * Docker mode (read the container's full log with the docker CLI, then follow it):
 *   --docker <name>     Container name or ID. On first launch the whole log is
 *                       downloaded into a local cache (can take a while); later
 *                       launches only fetch what is newer. Without --live the
 *                       log is then followed with docker; with --live, docker
 *                       is only used at startup and new lines come from the
 *                       admin API (lines both already have are dropped).
 *                       With an ssh:// host, ssh may ask for your key
 *                       passphrase or password at startup.
 *   --docker-host <url> Docker daemon to use, e.g. ssh://user@server (docker -H)
 *   --docker-context <name>  docker context to use instead of --docker-host
 *   --docker-cache <file>    Cache file (default: <tmp>/minisrv-log-analyzer/docker-cache/...)
 *   --docker-refresh    Discard the cache and download the full log again
 *   --docker-bin <path> docker executable (default "docker")
 *
 *   -h, --help          Show this help
 *
 * Timestamps: minisrv itself does not timestamp console output. If the log was
 * captured with `docker logs -t`, journald/syslog, pm2 (--time) or any
 * "ISO-8601 <message>" prefix, timestamps are detected and time-range
 * filtering is enabled. Otherwise filter by server run (restart boundaries).
 *
 * No dependencies beyond Node.js itself.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const readline = require('readline');
const zlib = require('zlib');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

// ---------------------------------------------------------------- arguments

function usage() {
    const src = fs.readFileSync(__filename, 'utf8');
    const m = src.match(/\/\*\*([\s\S]*?)\*\//);
    console.log(m ? m[1].replace(/^ \* ?/gm, '') : 'node tools/log_analyzer.js <logfile...>');
}

function die(msg) {
    console.error(msg);
    process.exit(1);
}

function parseArgs(argv) {
    const o = { files: [], port: 8093, host: '127.0.0.1', json: false, auth: null, year: new Date().getFullYear(), live: null, key: process.env.MINISRV_ADMIN_API_KEY || null, ca: null, insecure: false, poll: 2, docker: null, dockerHost: null, dockerContext: null, dockerCache: null, dockerRefresh: false, dockerBin: 'docker' };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const next = () => {
            if (i + 1 >= argv.length) die(`Missing value for ${a}`);
            return argv[++i];
        };
        switch (a) {
            case '-p': case '--port': o.port = parseInt(next(), 10); break;
            case '-H': case '--host': o.host = next(); break;
            case '--auth': o.auth = next(); break;
            case '--year': o.year = parseInt(next(), 10); break;
            case '--json': o.json = true; break;
            case '--live': o.live = next(); break;
            case '--key': o.key = next(); break;
            case '--key-file': o.key = fs.readFileSync(next(), 'utf8').trim(); break;
            case '--ca': o.ca = fs.readFileSync(next()); break;
            case '--insecure': o.insecure = true; break;
            case '--poll': o.poll = Math.max(0.5, parseFloat(next()) || 2); break;
            case '--docker': o.docker = next(); break;
            case '--docker-host': o.dockerHost = next(); break;
            case '--docker-context': o.dockerContext = next(); break;
            case '--docker-cache': o.dockerCache = next(); break;
            case '--docker-refresh': o.dockerRefresh = true; break;
            case '--docker-bin': o.dockerBin = next(); break;
            case '-h': case '--help': usage(); process.exit(0); break;
            default:
                if (a.startsWith('-')) die(`Unknown option ${a} (see --help)`);
                o.files.push(path.resolve(a));
        }
    }
    return o;
}

// ---------------------------------------------------------------- line input

async function forEachLine(file, cb) {
    const raw = fs.createReadStream(file);
    const input = /\.gz$/i.test(file) ? raw.pipe(zlib.createGunzip()) : raw;
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    let err = null;
    const onErr = (e) => { err = err || e; rl.close(); };
    raw.on('error', onErr);
    if (input !== raw) input.on('error', onErr);
    let ln = 0;
    for await (const line of rl) {
        ln++;
        if (cb(line, ln) === false) break;
    }
    rl.close();
    raw.destroy();
    if (err) throw err;
    return ln;
}

// ---------------------------------------------------------------- line cleanup / timestamps

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const RE_PM2 = /^\d+\|[^|]{1,40}\|\s?/;
const RE_ISO = /^\[?(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:[.,](\d+))?\s*(Z|[+-]\d{2}:?\d{2})?\]?:? /;
const RE_SYSLOG = /^([A-Z][a-z]{2})\s+(\d{1,2})\s(\d{2}):(\d{2}):(\d{2})\s+\S+\s+[^\s:]+:\s?/;

function splitPrefix(raw, year) {
    let line = raw.indexOf('\x1b') >= 0 ? raw.replace(ANSI, '') : raw;
    let t = null;
    let m = RE_PM2.exec(line);
    if (m) line = line.slice(m[0].length);
    if ((m = RE_ISO.exec(line))) {
        const frac = (m[3] || '0').slice(0, 3).padEnd(3, '0');
        let tz = m[4] || '';
        if (tz && tz !== 'Z' && !tz.includes(':')) tz = tz.slice(0, 3) + ':' + tz.slice(3);
        const v = Date.parse(`${m[1]}T${m[2]}.${frac}${tz}`);
        if (!isNaN(v)) { t = v; line = line.slice(m[0].length); }
    } else if ((m = RE_SYSLOG.exec(line))) {
        const mo = MONTHS[m[1].toLowerCase()];
        if (mo !== undefined) {
            t = new Date(year, mo, +m[2], +m[3], +m[4], +m[5]).getTime();
            line = line.slice(m[0].length);
        }
    }
    // `debug` module output: "app  * ..." (non-tty) / "  app  * ... +3ms" (tty)
    line = line.replace(/^\s*app\s{1,2}(?=\s?[*!#[])/, '').replace(/\s\+\d+(?:ms|s|m|h)$/, '');
    return { t, msg: line };
}

// ---------------------------------------------------------------- helpers

const RE_IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/;
const RE_IPV4_G = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const RE_IPV6_G = /\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b/gi;

function normIp(ip) {
    if (!ip) return '';
    ip = String(ip).trim().replace(/^\[|\]$/g, '');
    return ip.replace(/^::ffff:/i, '');
}

function signature(s) {
    return String(s)
        .replace(RE_IPV4_G, '<ip>')
        .replace(RE_IPV6_G, '<ip>')
        .replace(/\b[0-9A-Z]{1,10}\*{3,}[0-9A-Z*]*/gi, '<ssid>')
        .replace(/\b[0-9a-f]{12,}\b/gi, '<hex>')
        .replace(/\d+/g, 'N')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300);
}

function stripQuery(u) {
    const q = u.search(/[?#]/);
    return q >= 0 ? u.slice(0, q) : u;
}

function serviceOf(url) {
    const m = /^([a-z][\w+.-]*):\/?/i.exec(url);
    if (m) return m[1].toLowerCase();
    return '';
}

function safeDecode(s) {
    try { return decodeURIComponent(s); } catch (e) { return s; }
}

// ---------------------------------------------------------------- detection rules

const SEV_WEIGHT = { 4: 10, 3: 5, 2: 2, 1: 0.25 };

const URL_RULES = [
    {
        id: 'traversal', sev: 4, label: 'Path traversal',
        re: /(?:\.\.[/\\])|(?:[/\\]\.\.$)|%2e%2e|%252e|\.\.%2f|\.\.%5c|%c0%ae|%c1%9c/i
    },
    {
        id: 'sensitive-file', sev: 4, label: 'Sensitive file probe',
        re: /\/\.(?:env|git|svn|hg|aws|ssh|htaccess|htpasswd|ds_store|vscode|idea|npmrc|docker|bash_history)\b|wp-config|\/etc\/(?:passwd|shadow|hosts)|\/proc\/self|id_rsa|id_dsa|\.(?:pem|key|p12|pfx)(?:[?#]|$)|web\.config|\.(?:bak|old|swp|sql|sqlite|db)(?:[?#]|$)|backup\.(?:zip|tar|gz|rar)|user_config\.json|\/SessionStore\//i
    },
    {
        id: 'injection', sev: 4, label: 'Injection attempt (SQL/cmd/XSS/JNDI)',
        re: /union(?:\s|\+|%20|\/\*\*\/)+(?:all(?:\s|\+|%20)+)?select|(?:'|%27)(?:\s|\+|%20)*(?:or|and)(?:\s|\+|%20)+(?:'|%27)?\d|<script|%3cscript|javascript:|\$\{jndi:|%24%7bjndi|\bonerror\s*=|;(?:\s|%20)*(?:wget|curl|cat|id|uname|nc|bash|sh)\b|\|(?:\s|%20)*(?:sh|bash|nc)\b|%60|\$\(|\/bin\/(?:ba)?sh|base64_decode|\beval\(|\bsleep\(\d|benchmark\(|xp_cmdshell|into(?:\s|\+|%20)+outfile|allow_url_include|auto_prepend_file|php:\/\/input|\bchmod(?:\s|\+|%20)+777/i
    },
    {
        id: 'cms-scan', sev: 3, label: 'CMS / admin panel / appliance scan',
        re: /wp-(?:login|admin|includes|content|json)|xmlrpc\.php|phpmyadmin|\/pma\/|myadmin|adminer|\/administrator\/|\/joomla|\/drupal|\/magento|\/typo3|\/vendor\/phpunit|eval-stdin|\/_ignition|\/telescope|\/actuator|\/solr\/|\/manager\/html|\/jmx-console|\/web-console|\/druid|\/geoserver|\/owa\/|\/autodiscover|\/ecp\/|\/remote\/login|\/global-protect|\/sslvpn|\/dana-na|\/boaform|\/hnap1|\/goform|\/setup\.cgi|\/cgi-bin\/|\/(?:shell|cmd|webshell|c99|r57)(?:[./?#]|$)|\/containers\/json|\/v\d\.\d+\/containers|\/api\/v1\/pods|\/\.well-known\/(?!acme-challenge)[\w-]*\.php|\/mstshash|\/sdk(?:[?#]|$)|\/nmaplowercheck|\/HNAP|\/portal\/redlion|\/stalker_portal/i
    },
    {
        id: 'ext-probe', sev: 2, label: 'Script-extension probe',
        re: /\.(?:php\d?|jsp|jspx|cgi|pl|py|sh|exe|dll|ini|cfg|conf|log|action|do)(?:[?#/]|$)|\.aspx?(?:[?#/]|$)/i,
        // MSNTV2 legitimately serves .asp(x)
        except: /^(?:[a-z][\w+.-]*:\/\/[^/]+)?\/?(?:sg1|headwaiter|connection)\//i
    },
    {
        id: 'binary-url', sev: 2, label: 'Binary / garbage in URL',
        re: /[\x00-\x08\x0e-\x1f\x7f]|%00|\\x[0-9a-f]{2}/i
    }
];

function checkUrl(url, isPc) {
    const hits = [];
    if (!url) return hits;
    const dec = safeDecode(url);
    for (const r of URL_RULES) {
        if ((r.re.test(url) || r.re.test(dec)) && !(r.except && r.except.test(stripQuery(url)))) {
            hits.push(r);
        }
    }
    if (url.length > 2048) hits.push({ id: 'long-url', sev: 2, label: 'Oversized URL (>2KB)' });
    if (isPc && /^(?:https?:\/\/|[\w.-]+:\d+$)/i.test(url)) hits.push({ id: 'proxy-probe', sev: 2, label: 'Open-proxy probe (absolute URL / CONNECT to PC service)' });
    return hits;
}

// Line-based security patterns. Each returns {rule, sev, label, cat, ip?, sock?, ssid?, url?}
const SEC_LINE_RULES = [
    {
        re: /\[minisrv Blocked\]\s*(.*?) from (\S+) on socket ID (\d+)/,
        f: (m) => ({ rule: 'proxy-private', sev: 3, cat: 'proxy', label: 'Proxy to private address blocked', ip: m[2], sock: m[3], url: m[1] })
    },
    {
        re: /Rejected login bypass request for (\S+) on socket ID (\d+)/,
        f: (m) => ({ rule: 'login-bypass', sev: 2, cat: 'auth', label: 'Login bypass rejected', url: m[1], sock: m[2] })
    },
    {
        re: /Lockdown rejected request for (\S+) on socket ID (\d+)/,
        f: (m) => ({ rule: 'lockdown', sev: 1, cat: 'auth', label: 'Lockdown rejected request', url: m[1], sock: m[2] })
    },
    {
        re: /Incomplete login rejected request for (\S+) on socket ID (\d+)/,
        f: (m) => ({ rule: 'incomplete-login', sev: 1, cat: 'auth', label: 'Request before login completed', url: m[1], sock: m[2] })
    },
    {
        re: /Request from SSID (\S+) \(([^)]*)\) for wtv-admin, but that SSID is not in the admin whitelist/,
        f: (m) => ({ rule: 'admin-denied', sev: 3, cat: 'auth', label: 'wtv-admin access by non-admin SSID', ssid: m[1], ip: m[2] })
    },
    {
        re: /Request from SSID (\S+) \(([^)]*)\), but that SSID is in the blacklist/,
        f: (m) => ({ rule: 'ssid-blacklist', sev: 2, cat: 'auth', label: 'Blacklisted SSID', ssid: m[1], ip: m[2] })
    },
    {
        re: /Request from SSID (\S+) \(([^)]*)\), but that SSID is not in the whitelist/,
        f: (m) => ({ rule: 'ssid-whitelist', sev: 1, cat: 'auth', label: 'SSID not in whitelist', ssid: m[1], ip: m[2] })
    },
    {
        re: /^\s?\* Invalid URI: (.*)$/,
        f: (m) => ({ rule: 'invalid-uri', sev: 2, cat: 'protocol', label: 'Invalid / malformed URI', url: m[1] })
    },
    {
        re: /\[WTV-MSNTV2\] (?:forge )?TLS invalid request line:\s*(.*)$/,
        f: (m) => ({ rule: 'msntv2-bad-request', sev: 2, cat: 'protocol', label: 'MSNTV2 invalid request line', url: m[1] })
    },
    {
        re: /\[WTV-MSNTV2\] unsupported User-Agent rejected:\s*(.*)$/,
        f: (m) => ({ rule: 'msntv2-bad-ua', sev: 1, cat: 'protocol', label: 'MSNTV2 unsupported User-Agent', url: m[1] })
    },
    {
        re: /Connection limit exceeded for IP (\S+)/,
        f: (m) => ({ rule: 'irc-conn-limit', sev: 2, cat: 'abuse', label: 'IRC connection limit exceeded', ip: m[1] })
    },
    {
        re: /Rate limit exceeded for (\S+?),/,
        f: (m) => ({ rule: 'irc-rate-limit', sev: 2, cat: 'abuse', label: 'IRC rate limit exceeded', ip: m[1] })
    },
    {
        re: /Line buffer overflow from (\S+)/,
        f: (m) => ({ rule: 'irc-overflow', sev: 3, cat: 'abuse', label: 'IRC line buffer overflow', ip: m[1] })
    },
    {
        re: /Overlength message from (\S+)/,
        f: (m) => ({ rule: 'irc-overlength', sev: 2, cat: 'abuse', label: 'IRC overlength message', ip: m[1] })
    },
    {
        re: /Ignoring prefixed line from non-server client (\S+)/,
        f: (m) => ({ rule: 'irc-spoof', sev: 2, cat: 'abuse', label: 'IRC prefixed line from client (spoof attempt)', ip: m[1] })
    },
    {
        re: /Client from (\S+) attempted TLS connection, but TLS is disabled/,
        f: (m) => ({ rule: 'irc-tls', sev: 1, cat: 'protocol', label: 'TLS to plaintext IRC port', ip: m[1] })
    },
    {
        re: /PC Admin API rejected request from (\S+): (.*)$/,
        f: (m) => ({ rule: 'admin-api-denied', sev: /Invalid API key|IP not in/.test(m[2]) ? 3 : 2, cat: 'auth', label: 'PC admin API access denied', ip: m[1] })
    },
    {
        re: /Request from IP \(([^)]*)\) for PC Services Admin, but that IP is not authorized/,
        f: (m) => ({ rule: 'pcadmin-ip-denied', sev: 3, cat: 'auth', label: 'PC admin access from unauthorized IP', ip: m[1] })
    },
    {
        re: /\* \[([^\]]+)\] Service Not Found \((.*)\)/,
        f: (m) => ({ rule: 'unknown-service', sev: 1, cat: 'probe', label: 'Request for unknown service', ip: m[1], url: m[2] })
    }
];

const ADMIN_API_PATH = /^\/admin\/api(?:[?#]|$)/i;

const REQUEST_CATS = new Set(['crash', 'script', 'server-error', 'proxy', 'filesystem', 'error']);

// Admin issue classification for lines not recognized above.
const ADMIN_RULES = [
    { cat: 'crash', sev: 4, label: 'Crash / uncaught exception', re: /uncaught|unhandled ?rejection|FATAL|out of memory|heap limit|Maximum call stack/i },
    { cat: 'startup', sev: 3, label: 'Startup / configuration failure', re: /Could not bind port|EADDRINUSE|missing .*credentials|Failed to load (?:TLS|handler)|Could not load module|Invalid service configuration|Invalid vault path|Failed to load includes|ffmpeg (?:not found|validation failed)/i },
    { cat: 'security-config', sev: 3, label: 'Insecure configuration', re: /WARNING: (?:You are using the default|ircserver is using the default|oper_enabled is true)/i },
    { cat: 'script', sev: 3, label: 'Service script error', re: /Scripting error|Scripting or Data error|vm readback error|CGI exec error|Failed to parse POST data|Could not clean up socket/i },
    { cat: 'proxy', sev: 2, label: 'Proxy / media conversion problem', re: /exceeded .*limit|max_response_size|Audio ?proxy error|Error converting image|upstream|proxy error/i },
    { cat: 'filesystem', sev: 2, label: 'Filesystem error', re: /\b(?:ENOENT|EACCES|EPERM|EISDIR|ENOSPC|EMFILE|ENOTDIR|EROFS)\b/ },
    { cat: 'network', sev: 1, label: 'Network / client connection noise', re: /ECONNRESET|EPIPE|ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|socket hang up|socket error|RC4 desync|No activity for|Socket timeout|write after end|ERR_STREAM/i },
    { cat: 'config-warning', sev: 1, label: 'Configuration warning', re: /^\s?\* WARNING|^\s?# \w+ disabled|deprecat/i },
    { cat: 'error', sev: 2, label: 'Other error', re: /\berror\b|\bfailed\b|\bfailure\b|could not|cannot |unable to|exception|\bERR_|\[ERROR\]|^\w*Error:/i },
    { cat: 'warning', sev: 1, label: 'Other warning', re: /\bwarn(?:ing)?\b|\[WARN\]|^\s?# /i }
];

const IGNORE_LINE = [
    /^\s?\* (?:Configured|Started|Listening|Masking|Full SSIDs|Will attempt|Passwords in|Shenanigans|ImageProxy enabled|AudioProxy enabled|HTTP override|Request from disallowed SSID)/,
    /^\[WTV-MSNTV2\] Client disconnected$/,
    /cleaning up session data for this SSID$/,
    /^\[WTV-MSNTV2\] (?:forge )?TLS raw header block:/,
    /^\[(?:DEBUG|INFO|LOG)\] /,
    /^[\][{}(),;'"]+$/,
    /^(?:express|follow-redirects|send|body-parser|finalhandler)[: ]/
];

// ---------------------------------------------------------------- analyzer

class Analyzer {
    constructor(opts) {
        this.year = opts.year;
        this.fileList = [];
        this.uploadDir = path.join(os.tmpdir(), 'minisrv-log-analyzer');
        this.live = null; // { url, lines: [], base, seq, instance, connected, error, stats, ... }
        this.docker = null; // { container, cache, connected, error, version, ... } (lines live in the cache file)
        this.maxLiveLines = 1000000;
        this.reset();
    }

    reset() {
        this.files = [];
        this.events = [];
        this.runs = [];
        this.curRun = null;
        this.lines = 0;
        this.unclassified = new Map();
        this.unclassifiedCount = 0;
        this.minT = null;
        this.maxT = null;
        this.parseMs = 0;
        this.errors = [];
    }

    async parseAll() {
        const start = Date.now();
        this.reset();
        for (let i = 0; i < this.fileList.length; i++) {
            const file = this.fileList[i];
            let stat = null;
            try { stat = fs.statSync(file); } catch (e) {
                this.errors.push(`${file}: ${e.message}`);
                this.files.push({ idx: i, path: file, name: path.basename(file), size: 0, mtime: 0, lines: 0, error: e.message });
                continue;
            }
            const rec = { idx: i, path: file, name: path.basename(file), size: stat.size, mtime: stat.mtimeMs, lines: 0, uploaded: file.startsWith(this.uploadDir) };
            this.files.push(rec);
            this.beginFile(i);
            try {
                rec.lines = await forEachLine(file, (line, ln) => this.line(line, ln));
            } catch (e) {
                rec.error = e.message;
                this.errors.push(`${file}: ${e.message}`);
            }
            this.lines += rec.lines;
            this.endFile();
        }
        if (this.docker) {
            // docker cache file: parsed after the regular files; followed lines are appended by appendDocker()
            const D = this.docker;
            const rec = { idx: this.files.length, path: D.cache, name: 'docker: ' + D.container, size: 0, mtime: 0, lines: 0, docker: true };
            this.files.push(rec);
            try { rec.size = fs.statSync(D.cache).size; } catch (e) { /* not downloaded yet */ }
            this.beginFile(rec.idx);
            if (rec.size) {
                try {
                    rec.lines = await forEachLine(D.cache, (line, ln) => this.line(line, ln));
                } catch (e) {
                    rec.error = e.message;
                    this.errors.push(`${D.cache}: ${e.message}`);
                }
            }
            this.lines += rec.lines;
            this.dockerRec = rec;
        }
        if (this.live) {
            // live source is always parsed last so its parser state stays current for appended lines
            const L = this.live;
            const rec = { idx: this.files.length, path: L.url, name: 'live: ' + L.host, size: 0, mtime: 0, lines: L.lines.length, live: true };
            this.files.push(rec);
            this.beginFile(rec.idx);
            L.lines.forEach((line, i) => this.line(line, L.base + i + 1));
            this.lines += L.lines.length;
            this.liveRec = rec;
        }
        this.parseMs = Date.now() - start;
    }

    /** Append lines received from the live API and parse them incrementally. */
    appendLive(entries) {
        const L = this.live;
        if (!L || !this.liveRec) return;
        for (const e of entries) {
            const raw = new Date(e.t).toISOString() + ' ' + e.l;
            L.lines.push(raw);
            this.line(raw, L.base + L.lines.length);
        }
        this.lines += entries.length;
        this.liveRec.lines = L.lines.length;
        if (L.lines.length > this.maxLiveLines) {
            const drop = L.lines.length - Math.floor(this.maxLiveLines * 0.8);
            L.lines.splice(0, drop);
            L.base += drop;
        }
        if (this.events.length > 4000000) this.events.splice(0, 800000);
    }

    /** Parse lines that DockerSource just appended to the cache file. */
    appendDocker(lines, bytes) {
        const rec = this.dockerRec;
        if (!rec || rec.error) return;
        for (const line of lines) this.line(line, ++rec.lines);
        this.lines += lines.length;
        rec.size += bytes;
        if (this.events.length > 4000000) this.events.splice(0, 800000);
    }

    /** Iterate a source's lines (file on disk or live buffer). */
    async iterate(rec, cb) {
        if (rec.live) {
            const L = this.live;
            for (let i = 0; i < L.lines.length; i++) if (cb(L.lines[i], L.base + i + 1) === false) break;
            return;
        }
        return forEachLine(rec.path, cb);
    }

    beginFile(f) {
        this.st = { f, curT: null };
        this.newRun(null, 1, 'start of file');
    }

    endFile() {
        this.closeRun(this.st.lastLn || 0);
    }

    newRun(title, ln, reason) {
        const st = this.st;
        if (this.curRun && this.curRun.f === st.f && this.curRun.events === 0 && !this.curRun.title) {
            // reuse an empty run at file start (banner on first lines)
            this.curRun.title = title;
            this.curRun.startLn = ln;
            this.curRun.startT = st.curT;
        } else {
            if (this.curRun && this.curRun.f === st.f) this.closeRun(ln - 1);
            this.curRun = { id: this.runs.length, f: st.f, startLn: ln, endLn: null, startT: st.curT, endT: null, title, reason, endReason: null, events: 0 };
            this.runs.push(this.curRun);
        }
        st.sockIp = new Map();
        st.pending = new Map();
        st.lastByUrl = new Map();
        st.lastReq = null;
        st.openErr = null;
        st.postSock = new Map();
    }

    closeRun(ln) {
        const r = this.curRun;
        if (!r || r.endLn != null) return;
        r.endLn = ln;
        r.endT = this.st.curT;
    }

    ev(ty, ln, t, extra) {
        const e = Object.assign({ ty, f: this.st.f, ln, t, run: this.curRun.id }, extra);
        this.events.push(e);
        this.curRun.events++;
        return e;
    }

    bindSock(e, sock) {
        if (sock == null || sock === '') return;
        const st = this.st;
        e.sock = String(sock);
        const ip = st.sockIp.get(e.sock);
        if (ip) { if (!e.ip) e.ip = ip; return; }
        let p = st.pending.get(e.sock);
        if (!p) { p = []; st.pending.set(e.sock, p); }
        p.push(e);
    }

    learnIp(sock, ip, release) {
        const st = this.st;
        ip = normIp(ip);
        if (!ip || sock == null) return;
        sock = String(sock);
        const p = st.pending.get(sock);
        if (p) {
            for (const e of p) if (!e.ip) e.ip = ip;
            st.pending.delete(sock);
        }
        if (release) st.sockIp.delete(sock);
        else st.sockIp.set(sock, ip);
    }

    rememberReq(e) {
        const st = this.st;
        st.lastReq = e;
        st.lastReqLn = e.ln;
        const key = stripQuery(e.url);
        st.lastByUrl.set(key, e);
        if (st.lastByUrl.size > 20000) st.lastByUrl.clear();
    }

    recentReq(ln) {
        const st = this.st;
        if (st.lastReq && ln - st.lastReqLn <= 12) return st.lastReq;
        return null;
    }

    findReqForVault(url) {
        const st = this.st;
        const key = stripQuery(url);
        let req = st.lastByUrl.get(key);
        if (!req) {
            // "pc_services:/path" for PC requests logged as "/path"
            const m = /^[\w.-]+:(\/.*)$/.exec(key);
            if (m) req = st.lastByUrl.get(m[1]) || st.lastByUrl.get(m[1].replace(/^\/+/, '/'));
        }
        return req || null;
    }

    addSec(ln, t, d, req) {
        const e = this.ev('sec', ln, t, {
            rule: d.rule, sev: d.sev, label: d.label, cat: d.cat || 'probe',
            url: d.url || (req ? req.url : ''), ssid: d.ssid || (req ? req.ssid : ''),
            ip: normIp(d.ip) || (req ? req.ip : '') || '', msg: d.msg || ''
        });
        if (req) {
            e.req = req;
            req.hack = Math.max(req.hack || 0, d.sev);
        }
        if (!e.ip) this.bindSock(e, d.sock != null ? d.sock : (req ? req.sock : null));
        else if (d.sock != null) this.learnIp(d.sock, e.ip, false);
        return e;
    }

    addErr(ln, t, rule, msg, extra) {
        // only request-time failures get attributed to the page that was being served
        const req = REQUEST_CATS.has(rule.cat) ? this.recentReq(ln) : null;
        const e = this.ev('err', ln, t, Object.assign({
            cat: rule.cat, sev: rule.sev, label: rule.label, msg: msg.trim().slice(0, 600),
            sig: signature(msg), stack: null, loc: '',
            url: req ? req.url : '', hackRel: !!(req && req.hack >= 2)
        }, extra || {}));
        if (req) { e.ip = req.ip; e.ssid = req.ssid; if (!e.ip) this.bindSock(e, req.sock); }
        this.st.openErr = e;
        return e;
    }

    line(raw, ln) {
        const st = this.st;
        st.lastLn = ln;
        let { t, msg } = splitPrefix(raw, this.year);
        if (t != null) {
            st.curT = t;
            if (this.minT == null || t < this.minT) this.minT = t;
            if (this.maxT == null || t > this.maxT) this.maxT = t;
            if (this.curRun.startT == null) this.curRun.startT = t;
        } else {
            t = st.curT;
        }

        // stack frames attach to the last error-ish line
        if (/^\s+at\s/.test(msg)) {
            const e = st.openErr;
            if (e) {
                if (!e.stack) e.stack = [];
                if (e.stack.length < 30) e.stack.push(msg.trim());
                if (!e.loc && !/node_modules|node:|\(<anonymous>\)|^at <anonymous>/.test(msg)) {
                    const lm = /\(?((?:[A-Za-z]:)?[^():]+\.(?:js|mjs|cjs)):(\d+)(?::\d+)?\)?\s*$/.exec(msg.trim());
                    if (lm) {
                        e.loc = lm[1].replace(/^.*?zefie_wtvp_minisrv[\\/]zefie_wtvp_minisrv[\\/]/, '').replace(/^.*?[\\/]minisrv[\\/]zefie_wtvp_minisrv[\\/]/, '').replace(/\\/g, '/') + ':' + lm[2];
                        e.sig = e.sig + ' @ ' + e.loc;
                    }
                }
            }
            return;
        }
        if (msg.trim() === '') return;
        // indented continuation (object dumps, debug noise)
        if (/^\s/.test(msg) && !/^\s?[*!#]\s/.test(msg)) return;

        // a bare "Error: ..." directly after an error line belongs to it (console.error(msg, err))
        if (st.openErr && st.openErr.ln >= ln - 1 && /:\s*$/.test(st.openErr.msg) && /^\w*(?:Error|Exception)\b.*:/.test(msg) && !st.openErr.stack) {
            st.openErr.msg = (st.openErr.msg + ' ' + msg.trim()).slice(0, 600);
            st.openErr.sig = signature(st.openErr.msg);
            st.openErr.ln = ln;
            return;
        }
        st.openErr = null;
        let m;

        // ---- server runs
        if ((m = /^\*{4} Welcome to (.+?)\s*\*{4}\s*$/.exec(msg))) {
            this.newRun(m[1], ln, 'restart');
            return;
        }
        if ((m = /^(?:Received signal\s+)?(SIG[A-Z0-9]+)\s*$/.exec(msg))) {
            this.curRun.endReason = m[1];
            this.ev('sig', ln, t, { signal: m[1] });
            return;
        }
        if (/^\*{4} /.test(msg)) return;

        // ---- requests
        if ((m = /^\s?\* (Encrypted )?Request for (\S+)(?: from WebTV SSID (\S+))? on socket ID (\d+)/.exec(msg))) {
            const sock = m[4];
            const e = this.ev('req', ln, t, { url: m[2], svc: serviceOf(m[2]) || 'wtv', kind: 'wtv', enc: !!m[1], ssid: m[3] || '', ip: '' });
            if (st.postSock.has(sock)) { e.post = true; st.postSock.delete(sock); }
            this.bindSock(e, sock);
            this.rememberReq(e);
            for (const r of checkUrl(e.url, false)) this.addSec(ln, t, { rule: r.id, sev: r.sev, label: r.label, cat: 'probe' }, e);
            return;
        }
        if ((m = /^\s?\* (?:PC)?(SSL )?PC request on service (\S+)(?: \(Service Vault (\S+)\))? for (\S+) on (\d+)/.exec(msg))) {
            const e = this.ev('req', ln, t, { url: m[4], svc: m[2], kind: 'pc', enc: !!m[1], ssid: '', ip: '' });
            this.bindSock(e, m[5]);
            this.rememberReq(e);
            const hits = checkUrl(e.url, true);
            for (const r of hits) this.addSec(ln, t, { rule: r.id, sev: r.sev, label: r.label, cat: 'probe' }, e);
            // PC admin API polling (e.g. this tool's --live mode) is not traffic: hidden unless it fails or looks like an attack
            if (!hits.length && ADMIN_API_PATH.test(e.url)) e.internal = true;
            return;
        }
        if ((m = /^\s?\* Incoming (\S+) request on (\d+) from (\S+) to (\S+)/.exec(msg))) {
            st.postSock.set(m[2], m[1]);
            return;
        }

        // ---- debug lines carrying IPs
        if ((m = /\* \[([^\]]+)\]\s+Outgoing Status (\d{3})\b.*?socket ID (\d+)/.exec(msg))) {
            const ip = normIp(m[1]);
            this.learnIp(m[3], ip, false);
            const req = st.lastReq && st.lastReq.sock === m[3] ? st.lastReq : null;
            if (req && !req.st) req.st = +m[2];
            return;
        }
        if ((m = /\* \[([^\]]+)\]\s+Incoming .*?socket ID (\d+)/.exec(msg))) {
            this.learnIp(m[2], m[1], false);
            return;
        }
        if ((m = /Cleaning up disconnected socket (\d+) \((\d+) bytes read, (\d+) bytes written\) \(([^)]*)\)/.exec(msg))) {
            const ip = normIp(m[4]);
            const c = this.ev('conn', ln, t, { ip, rd: +m[2], wr: +m[3] });
            // connection only carried successful admin API polls: hide it along with them
            const pend = st.pending.get(m[1]);
            if (pend && pend.length && pend.every((e) => e.ty === 'req' && e.internal)) c.internalOf = pend;
            this.learnIp(m[1], ip, true);
            return;
        }

        // ---- security lines
        for (const r of SEC_LINE_RULES) {
            if ((m = r.re.exec(msg))) {
                const d = r.f(m);
                d.msg = msg.trim().slice(0, 500);
                let req = null;
                if (d.sock && st.lastReq && st.lastReq.sock === String(d.sock)) req = st.lastReq;
                if (!req && d.rule === 'admin-api-denied') {
                    // the rejected admin API request counts as traffic again (but is not hack-flagged)
                    const rr = this.recentReq(ln);
                    if (rr && rr.internal) {
                        rr.failed = true;
                        if (!rr.ip && d.ip) this.learnIp(rr.sock, d.ip, false);
                    }
                }
                const e = this.addSec(ln, t, d, req);
                if (d.url && d.rule !== 'proxy-private') {
                    for (const u of checkUrl(d.url, false)) {
                        if (!req) this.addSec(ln, t, { rule: u.id, sev: u.sev, label: u.label, cat: 'probe', url: d.url, ip: e.ip, sock: d.sock, ssid: d.ssid });
                    }
                }
                return;
            }
        }

        // ---- error pages / missing pages
        if ((m = /^\s?[*!] doErrorPage Called(?: \(sent wtv-reset\))?:\s*(\d{3})\s*(.*)$/.exec(msg))) {
            const code = +m[1];
            const req = this.recentReq(ln);
            if (req && !req.st) req.st = code;
            if (code >= 500) {
                this.addErr(ln, t, { cat: 'server-error', sev: 3, label: `HTTP ${code} served (server-side failure)` }, `doErrorPage ${code}: ${m[2]}`);
            } else if (code === 404 && req) {
                req.miss = true;
            }
            return;
        }
        if ((m = /Could not find a Service Vault for (\S+)/.exec(msg))) {
            const url = m[1];
            const req = this.findReqForVault(url);
            if (req) req.miss = true;
            else {
                // missing page with no matching request line: record a stand-alone request
                const e = this.ev('req', ln, t, { url, svc: serviceOf(url) || '?', kind: 'wtv', ssid: '', ip: '', miss: true, synthetic: true });
                for (const r of checkUrl(url, false)) this.addSec(ln, t, { rule: r.id, sev: r.sev, label: r.label, cat: 'probe' }, e);
            }
            return;
        }

        for (const re of IGNORE_LINE) if (re.test(msg)) return;

        // ---- admin issues
        for (const r of ADMIN_RULES) {
            if (r.re.test(msg)) {
                const extra = {};
                const ipm = RE_IPV4.exec(msg);
                if (ipm) extra.ip = ipm[0];
                const e = this.addErr(ln, t, r, msg, extra);
                if (ipm) e.ip = ipm[0];
                return;
            }
        }

        // ---- informational " * " lines and everything else
        if (/^\s?\* /.test(msg)) return;
        this.unclassifiedCount++;
        const s = signature(msg);
        const u = this.unclassified.get(s);
        if (u) { u.count++; u.lastF = st.f; u.lastLn = ln; }
        else if (this.unclassified.size < 5000) this.unclassified.set(s, { sig: s, sample: msg.slice(0, 300), count: 1, f: st.f, ln, lastF: st.f, lastLn: ln });
    }

    // ------------------------------------------------------------ filtering

    static parseFilter(q) {
        const F = {
            from: q.get('from') ? +q.get('from') : null,
            to: q.get('to') ? +q.get('to') : null,
            run: q.get('run') !== null && q.get('run') !== '' ? +q.get('run') : null,
            ip: (q.get('ip') || '').trim(),
            ssid: (q.get('ssid') || '').trim().toLowerCase(),
            q: (q.get('q') || '').trim(),
            rx: q.get('rx') === '1',
            hack: q.get('hack') === '1'
        };
        F.re = null;
        if (F.q) {
            try {
                F.re = F.rx ? new RegExp(F.q, 'i') : new RegExp(F.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            } catch (e) {
                F.error = 'Invalid regex: ' + e.message;
            }
        }
        return F;
    }

    match(e, F) {
        if (F.from != null && (e.t == null || e.t < F.from)) return false;
        if (F.to != null && (e.t == null || e.t > F.to)) return false;
        if (F.run != null && e.run !== F.run) return false;
        if (F.ip && !(e.ip || '').includes(F.ip)) return false;
        if (F.ssid && !(e.ssid || '').toLowerCase().includes(F.ssid)) return false;
        if (F.re) {
            const hay = `${e.url || ''} ${e.msg || ''} ${e.label || ''} ${e.ssid || ''} ${e.ip || ''} ${e.svc || ''}`;
            if (!F.re.test(hay)) return false;
        }
        return true;
    }

    // ------------------------------------------------------------ report

    report(F) {
        let adminApiHidden = 0;
        const evs = F.error ? [] : this.events.filter((e) => {
            if (!this.match(e, F)) return false;
            if (e.ty === 'req' && e.internal && !e.failed && !(e.st >= 400)) { adminApiHidden++; return false; }
            if (e.ty === 'conn' && e.internalOf && e.internalOf.every((r) => !r.failed && !(r.st >= 400))) return false;
            return true;
        });
        const reqs = [], secs = [], errs = [], conns = [];
        for (const e of evs) {
            if (e.ty === 'req') reqs.push(e);
            else if (e.ty === 'sec') secs.push(e);
            else if (e.ty === 'err') errs.push(e);
            else if (e.ty === 'conn') conns.push(e);
        }
        const tsRange = evs.reduce((a, e) => {
            if (e.t != null) { a[0] = a[0] == null ? e.t : Math.min(a[0], e.t); a[1] = a[1] == null ? e.t : Math.max(a[1], e.t); }
            return a;
        }, [null, null]);

        // ---------- pages
        const pageReqs = F.hack ? reqs : reqs.filter((r) => !r.hack);
        const byPath = new Map(), bySvc = new Map();
        const kinds = { wtv: 0, pc: 0 };
        for (const r of pageReqs) {
            if (r.synthetic) continue;
            kinds[r.kind] = (kinds[r.kind] || 0) + 1;
            const key = stripQuery(r.url);
            let p = byPath.get(key);
            if (!p) { p = { url: key, svc: r.svc, kind: r.kind, hits: 0, ssids: new Set(), ips: new Set(), q: 0, post: 0, miss: 0, err: 0, first: r.t, last: r.t, hack: 0 }; byPath.set(key, p); }
            p.hits++;
            if (r.ssid) p.ssids.add(r.ssid);
            if (r.ip) p.ips.add(r.ip);
            if (key.length !== r.url.length) p.q++;
            if (r.post) p.post++;
            if (r.miss || r.st === 404) p.miss++;
            if (r.st >= 500) p.err++;
            if (r.hack) p.hack++;
            if (r.t != null) { p.first = p.first == null ? r.t : Math.min(p.first, r.t); p.last = Math.max(p.last || 0, r.t); }
            let s = bySvc.get(r.svc);
            if (!s) { s = { svc: r.svc, kind: r.kind, hits: 0, pages: new Set(), ssids: new Set(), ips: new Set() }; bySvc.set(r.svc, s); }
            s.hits++; s.pages.add(key);
            if (r.ssid) s.ssids.add(r.ssid);
            if (r.ip) s.ips.add(r.ip);
        }
        const pages = [...byPath.values()].sort((a, b) => b.hits - a.hits).slice(0, 2000).map((p) => ({
            url: p.url, svc: p.svc, kind: p.kind, hits: p.hits, ssids: p.ssids.size, ips: p.ips.size, withQuery: p.q, post: p.post, miss: p.miss, err: p.err, hack: p.hack, first: p.first, last: p.last
        }));
        const services = [...bySvc.values()].sort((a, b) => b.hits - a.hits).map((s) => ({ svc: s.svc, kind: s.kind, hits: s.hits, pages: s.pages.size, ssids: s.ssids.size, ips: s.ips.size }));

        // ---------- security per IP
        const ipMap = new Map();
        const getIp = (ip) => {
            const k = ip || '(unresolved)';
            let o = ipMap.get(k);
            if (!o) { o = { ip: k, hits: 0, sec: 0, score: 0, sevMax: 0, rules: new Map(), missing: new Set(), ssids: new Set(), urls: [], first: null, last: null, conns: 0, rd: 0, wr: 0 }; ipMap.set(k, o); }
            return o;
        };
        const touch = (o, t) => { if (t != null) { o.first = o.first == null ? t : Math.min(o.first, t); o.last = o.last == null ? t : Math.max(o.last, t); } };
        for (const r of reqs) {
            const o = getIp(r.ip || (r.req && r.req.ip));
            if (!r.synthetic) o.hits++;
            if (r.ssid) o.ssids.add(r.ssid);
            if (r.miss || r.st === 404) o.missing.add(stripQuery(r.url));
            touch(o, r.t);
        }
        for (const c of conns) {
            const o = getIp(c.ip);
            o.conns++; o.rd += c.rd; o.wr += c.wr;
            touch(o, c.t);
        }
        const ruleMap = new Map();
        for (const s of secs) {
            const ip = s.ip || (s.req && s.req.ip) || '';
            const o = getIp(ip);
            o.sec++;
            o.score += SEV_WEIGHT[s.sev] || 0;
            o.sevMax = Math.max(o.sevMax, s.sev);
            o.rules.set(s.label, (o.rules.get(s.label) || 0) + 1);
            if (s.ssid) o.ssids.add(s.ssid);
            if (s.url && o.urls.length < 15 && !o.urls.includes(s.url)) o.urls.push(s.url);
            touch(o, s.t);
            let rr = ruleMap.get(s.rule);
            if (!rr) { rr = { rule: s.rule, label: s.label, sev: s.sev, cat: s.cat, count: 0, ips: new Set() }; ruleMap.set(s.rule, rr); }
            rr.count++;
            rr.ips.add(ip || '(unresolved)');
        }
        const ips = [];
        for (const o of ipMap.values()) {
            if (o.ip === '(unresolved)') {
                // pooled bucket of many clients: missing-URL counts say nothing about a single scanner
            } else if (o.missing.size >= 10) {
                o.score += 10;
                o.rules.set(`Scanner behaviour (${o.missing.size} distinct missing URLs)`, o.missing.size);
                o.sevMax = Math.max(o.sevMax, 3);
            } else if (o.missing.size >= 5) {
                o.score += 3;
                o.rules.set(`Possible scanner (${o.missing.size} distinct missing URLs)`, o.missing.size);
                o.sevMax = Math.max(o.sevMax, 2);
            }
            const level = o.score >= 20 ? 4 : o.score >= 8 ? 3 : o.score >= 2 ? 2 : o.score > 0 ? 1 : 0;
            ips.push({
                ip: o.ip, hits: o.hits, sec: o.sec, score: Math.round(o.score * 10) / 10, level, sevMax: o.sevMax,
                rules: [...o.rules.entries()].sort((a, b) => b[1] - a[1]).map(([label, count]) => ({ label, count })),
                missing: o.missing.size, ssids: [...o.ssids].slice(0, 20), ssidCount: o.ssids.size, urls: o.urls,
                first: o.first, last: o.last, conns: o.conns, rd: o.rd, wr: o.wr
            });
        }
        ips.sort((a, b) => b.score - a.score || b.hits - a.hits);
        const threats = ips.filter((i) => i.level >= 2);
        const rules = [...ruleMap.values()].map((r) => ({ rule: r.rule, label: r.label, sev: r.sev, cat: r.cat, count: r.count, ips: r.ips.size })).sort((a, b) => b.sev - a.sev || b.count - a.count);
        const secEvents = secs.slice(-3000).reverse().map((s) => ({
            t: s.t, f: s.f, ln: s.ln, run: s.run, rule: s.rule, label: s.label, sev: s.sev, cat: s.cat,
            ip: s.ip || (s.req && s.req.ip) || '', ssid: s.ssid, url: s.url, msg: s.msg
        }));

        // ---------- admin issues
        const adminErrs = F.hack ? errs : errs.filter((e) => !e.hackRel);
        const groups = new Map();
        for (const e of adminErrs) {
            const key = e.cat + '|' + e.sig;
            let g = groups.get(key);
            if (!g) {
                g = { key, cat: e.cat, sev: e.sev, label: e.label, sig: e.sig, msg: e.msg, loc: e.loc, stack: e.stack, count: 0, first: e.t, last: e.t, hackRel: 0, ips: new Set(), urls: new Map(), samples: [] };
                groups.set(key, g);
            }
            g.count++;
            if (e.hackRel) g.hackRel++;
            if (!g.stack && e.stack) { g.stack = e.stack; g.loc = e.loc; }
            if (e.ip) g.ips.add(e.ip);
            if (e.url) g.urls.set(e.url, (g.urls.get(e.url) || 0) + 1);
            if (e.t != null) { g.first = g.first == null ? e.t : Math.min(g.first, e.t); g.last = Math.max(g.last || 0, e.t); }
            g.samples.push({ f: e.f, ln: e.ln, t: e.t, url: e.url, ip: e.ip, msg: e.msg });
            if (g.samples.length > 12) g.samples.shift();
        }
        const issues = [...groups.values()].map((g) => ({
            key: g.key, cat: g.cat, sev: g.sev, label: g.label, sig: g.sig, msg: g.msg, loc: g.loc, stack: g.stack,
            count: g.count, first: g.first, last: g.last, hackRel: g.hackRel, ips: g.ips.size,
            urls: [...g.urls.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([url, count]) => ({ url, count })),
            samples: g.samples.slice().reverse()
        })).sort((a, b) => b.sev - a.sev || b.count - a.count);

        const brokenMap = new Map();
        for (const r of reqs) {
            if (!(r.miss || r.st === 404) || r.hack) continue;
            const key = stripQuery(r.url);
            let b = brokenMap.get(key);
            if (!b) { b = { url: key, svc: r.svc, count: 0, ips: new Set(), ssids: new Set(), last: null, f: r.f, ln: r.ln }; brokenMap.set(key, b); }
            b.count++;
            if (r.ip) b.ips.add(r.ip);
            if (r.ssid) b.ssids.add(r.ssid);
            if (r.t != null) b.last = Math.max(b.last || 0, r.t);
            b.f = r.f; b.ln = r.ln;
        }
        const broken = [...brokenMap.values()].map((b) => ({ url: b.url, svc: b.svc, count: b.count, ips: b.ips.size, ssids: b.ssids.size, last: b.last, f: b.f, ln: b.ln }))
            .sort((a, b) => b.ssids - a.ssids || b.count - a.count).slice(0, 1000);

        // ---------- runs
        const runStats = this.runs.map((r) => ({ ...r, file: this.files[r.f] ? this.files[r.f].name : '?', req: 0, sec: 0, err: 0, crash: 0 }));
        for (const e of evs) {
            const r = runStats[e.run];
            if (!r) continue;
            if (e.ty === 'req' && !e.synthetic) r.req++;
            else if (e.ty === 'sec') r.sec++;
            else if (e.ty === 'err' && e.sev >= 2 && !e.hackRel) r.err++;
            if (e.ty === 'err' && e.cat === 'crash') r.crash++;
        }

        // ---------- clients
        const ssidMap = new Map();
        for (const r of reqs) {
            if (!r.ssid || r.synthetic) continue;
            let s = ssidMap.get(r.ssid);
            if (!s) { s = { ssid: r.ssid, hits: 0, ips: new Set(), pages: new Map(), first: r.t, last: r.t, hack: 0, enc: 0 }; ssidMap.set(r.ssid, s); }
            s.hits++;
            if (r.enc) s.enc++;
            if (r.hack) s.hack++;
            if (r.ip) s.ips.add(r.ip);
            const k = stripQuery(r.url);
            s.pages.set(k, (s.pages.get(k) || 0) + 1);
            if (r.t != null) { s.first = s.first == null ? r.t : Math.min(s.first, r.t); s.last = Math.max(s.last || 0, r.t); }
        }
        const ssids = [...ssidMap.values()].sort((a, b) => b.hits - a.hits).slice(0, 2000).map((s) => ({
            ssid: s.ssid, hits: s.hits, enc: s.enc, hack: s.hack, ips: [...s.ips].slice(0, 10), first: s.first, last: s.last,
            top: [...s.pages.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([url, count]) => ({ url, count }))
        }));

        // ---------- timeline
        const timeline = this.timeline(evs, tsRange, runStats);

        const nonHackAdmin = adminErrs.filter((e) => e.sev >= 3).length;
        return {
            meta: {
                files: this.files, runs: runStats.map((r) => ({ id: r.id, file: r.file, f: r.f, startLn: r.startLn, endLn: r.endLn, startT: r.startT, endT: r.endT, title: r.title, endReason: r.endReason, req: r.req, sec: r.sec, err: r.err, crash: r.crash })),
                hasTime: this.minT != null, minT: this.minT, maxT: this.maxT, lines: this.lines, events: this.events.length, matched: evs.length,
                parseMs: this.parseMs, unclassifiedCount: this.unclassifiedCount, adminApiHidden, filterError: F.error || null, parseErrors: this.errors,
                range: tsRange
            },
            kpi: {
                requests: pageReqs.filter((r) => !r.synthetic).length,
                hackRequests: reqs.filter((r) => r.hack).length,
                wtv: kinds.wtv || 0, pc: kinds.pc || 0,
                ssids: ssidMap.size,
                ips: ips.filter((i) => i.ip !== '(unresolved)').length,
                secEvents: secs.length,
                threatIps: threats.length,
                criticalIps: ips.filter((i) => i.level >= 4).length,
                adminIssues: issues.length,
                adminSerious: nonHackAdmin,
                broken: broken.length,
                restarts: runStats.filter((r) => r.title).length,
                crashes: errs.filter((e) => e.cat === 'crash').length,
                bytesIn: conns.reduce((a, c) => a + c.rd, 0),
                bytesOut: conns.reduce((a, c) => a + c.wr, 0)
            },
            timeline,
            pages, services,
            security: { ips: ips.slice(0, 3000), rules, events: secEvents },
            admin: {
                issues, broken,
                unclassified: [...this.unclassified.values()].sort((a, b) => b.count - a.count).slice(0, 300)
            },
            clients: { ssids }
        };
    }

    timeline(evs, range, runStats) {
        if (range[0] != null && range[1] != null && range[1] > range[0]) {
            const span = range[1] - range[0];
            const steps = [60e3, 5 * 60e3, 15 * 60e3, 30 * 60e3, 3600e3, 3 * 3600e3, 6 * 3600e3, 12 * 3600e3, 86400e3, 7 * 86400e3, 30 * 86400e3];
            let bucket = steps.find((s) => span / s <= 120) || steps[steps.length - 1];
            const start = Math.floor(range[0] / bucket) * bucket;
            const n = Math.floor((range[1] - start) / bucket) + 1;
            const req = new Array(n).fill(0), sec = new Array(n).fill(0), err = new Array(n).fill(0);
            for (const e of evs) {
                if (e.t == null) continue;
                const i = Math.floor((e.t - start) / bucket);
                if (i < 0 || i >= n) continue;
                if (e.ty === 'req' && !e.synthetic && !e.hack) req[i]++;
                else if (e.ty === 'sec') sec[i]++;
                else if (e.ty === 'err' && e.sev >= 2 && !e.hackRel) err[i]++;
            }
            return { mode: 'time', bucket, start, req, sec, err };
        }
        const used = runStats.filter((r) => r.req || r.sec || r.err);
        return {
            mode: 'run',
            labels: used.map((r) => ({ run: r.id, label: `Run #${r.id + 1}`, sub: `${r.file}:${r.startLn}` })),
            req: used.map((r) => r.req), sec: used.map((r) => r.sec), err: used.map((r) => r.err)
        };
    }

    // ------------------------------------------------------------ raw search / context

    async search(F, opts) {
        const { q, rx, cs, limit } = opts;
        let re;
        try {
            re = rx ? new RegExp(q, cs ? '' : 'i') : new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), cs ? '' : 'i');
        } catch (e) {
            return { error: 'Invalid regex: ' + e.message, results: [] };
        }
        const results = [];
        let scanned = 0, truncated = false;
        for (const file of this.files) {
            if (file.error) continue;
            const fileRuns = this.runs.filter((r) => r.f === file.idx);
            let ri = 0, curT = null;
            await this.iterate(file, (raw, ln) => {
                scanned++;
                while (ri + 1 < fileRuns.length && fileRuns[ri + 1].startLn <= ln) ri++;
                const run = fileRuns[ri] ? fileRuns[ri].id : null;
                const { t, msg } = splitPrefix(raw, this.year);
                if (t != null) curT = t;
                if (F.run != null && run !== F.run) return;
                if (F.from != null && (curT == null || curT < F.from)) return;
                if (F.to != null && (curT == null || curT > F.to)) return;
                if (!re.test(msg)) return;
                if (results.length >= limit) { truncated = true; return false; }
                results.push({ f: file.idx, file: file.name, ln, t: curT, run, text: msg.slice(0, 2000) });
            });
            if (truncated) break;
        }
        return { results, scanned, truncated };
    }

    async context(f, ln, n) {
        const file = this.files[f];
        if (!file || file.error) return { error: 'No such file' };
        const from = Math.max(1, ln - n), to = ln + n;
        const lines = [];
        await this.iterate(file, (raw, i) => {
            if (i < from) return;
            if (i > to) return false;
            lines.push({ ln: i, text: raw.replace(ANSI, '').slice(0, 4000) });
        });
        return { file: file.name, f, ln, lines };
    }

    // ------------------------------------------------------------ file management

    changed() {
        for (const rec of this.files) {
            if (rec.live || rec.docker) continue;
            try {
                const s = fs.statSync(rec.path);
                if (s.size !== rec.size || s.mtimeMs !== rec.mtime) return true;
            } catch (e) { if (!rec.error) return true; }
        }
        return this.files.length !== this.fileList.length + (this.live ? 1 : 0) + (this.docker ? 1 : 0);
    }
}

// ---------------------------------------------------------------- live source (PC admin API)

function apiGet(opts, query) {
    return new Promise((resolve, reject) => {
        const u = new URL(opts.live);
        for (const [k, v] of Object.entries(query)) u.searchParams.set(k, String(v));
        const mod = u.protocol === 'https:' ? https : http;
        const req = mod.request(u, {
            method: 'GET',
            headers: { Authorization: 'Bearer ' + opts.key, Accept: 'application/json' },
            ca: opts.ca || undefined,
            rejectUnauthorized: !opts.insecure,
            // fresh connection per poll: Node's default keep-alive agent would pin the first resolved
            // address forever (the 2s poll never lets it idle out), ignoring later DNS changes
            agent: false,
            timeout: 15000
        }, (res) => {
            let body = '', size = 0;
            res.setEncoding('utf8');
            res.on('data', (c) => {
                size += c.length;
                if (size > 64 * 1024 * 1024) req.destroy(new Error('Response too large'));
                else body += c;
            });
            res.on('end', () => {
                let j;
                try { j = JSON.parse(body); } catch (e) { return reject(new Error(`HTTP ${res.statusCode}: not a JSON response (is the URL the /admin/api endpoint?)`)); }
                if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}: ${j.error || 'request failed'}`));
                resolve(j);
            });
        });
        req.on('timeout', () => req.destroy(new Error('Timed out')));
        req.on('error', reject);
        req.end();
    });
}

class LiveSource {
    constructor(an, opts, exclusive) {
        this.an = an;
        this.opts = opts;
        this.exclusive = exclusive;
        this.overlap = null; // end of the docker download: { endMs, tail } (see DockerSource.overlapWindow)
        const u = new URL(opts.live);
        an.live = { url: u.origin + u.pathname, host: u.host, lines: [], base: 0, seq: 0, instance: null, connected: false, error: null, warning: null, restarts: 0, gaps: 0, firstSeq: null, skipped: 0, updated: null, version: 0, stats: null, statsAt: 0 };
    }

    /**
     * The first catch-up overlaps the end of the docker download. Find the docker download's last line in
     * the API's lines (same text, close in time, preceded by the same lines) and keep only what follows it.
     * Capture times and docker timestamps of a line differ by a few ms, so time alone can't split them.
     */
    dropOverlap(lines) {
        const { endMs, tail } = this.overlap;
        const last = tail[tail.length - 1];
        const want = new Map();
        for (const m of tail) want.set(m, (want.get(m) || 0) + 1);
        let best = -1, bestScore = -1, bestDt = Infinity;
        for (let j = 0; j < lines.length; j++) {
            const e = lines[j];
            if (e.l !== last || Math.abs(e.t - endMs) > DOCKER_OVERLAP_MS) continue;
            // how many of the docker download's last lines precede this one (as a multiset: docker may
            // interleave stdout and stderr slightly differently)
            const left = new Map(want);
            let score = 0;
            for (let i = j; i >= 0 && i > j - tail.length; i--) {
                const n = left.get(lines[i].l);
                if (n) { score++; left.set(lines[i].l, n - 1); }
            }
            const dt = Math.abs(e.t - endMs);
            if (score > bestScore || (score === bestScore && dt < bestDt)) { best = j; bestScore = score; bestDt = dt; }
        }
        // not found (e.g. the download ended long ago): keep what was captured after it ended
        const out = best >= 0 ? lines.slice(best + 1) : lines.filter((e) => e.t > endMs);
        this.an.live.skipped += lines.length - out.length;
        return out;
    }

    async pollOnce() {
        const L = this.an.live;
        const first = []; // with this.overlap: the whole first catch-up, deduplicated against docker at once
        try {
            for (let loops = 0; loops < 50; loops++) {
                const r = await apiGet(this.opts, { cmd: 'log', since: L.instance ? L.seq : 0, limit: 5000 });
                if (L.instance && r.instance !== L.instance) {
                    // minisrv restarted: its sequence numbers start over
                    L.restarts++;
                    L.instance = r.instance;
                    L.seq = 0;
                    continue;
                }
                if (L.firstSeq == null && r.lines.length) L.firstSeq = r.lines[0].s;
                L.instance = r.instance;
                if (r.gap) L.gaps++;
                L.warning = r.capturing ? null : 'minisrv is not capturing console output: restart it after enabling pc_admin.api';
                if (r.lines.length && this.overlap) {
                    first.push(...r.lines);
                    L.seq = r.lines[r.lines.length - 1].s;
                } else if (r.lines.length) {
                    await this.exclusive(() => this.an.appendLive(r.lines));
                    L.seq = r.lines[r.lines.length - 1].s;
                    L.updated = Date.now();
                    L.version++;
                }
                if (!r.more) break;
            }
            if (this.overlap) {
                const fresh = this.dropOverlap(first);
                this.overlap = null; // caught up: everything from here on is newer than the docker download
                if (fresh.length) {
                    await this.exclusive(() => this.an.appendLive(fresh));
                    L.updated = Date.now();
                    L.version++;
                }
            }
            L.connected = true;
            L.error = null;
        } catch (e) {
            L.connected = false;
            L.error = e.message;
        }
    }

    async stats() {
        const L = this.an.live;
        if (L.stats && Date.now() - L.statsAt < 2000) return L.stats;
        try {
            L.stats = await apiGet(this.opts, { cmd: 'stats' });
            L.statsAt = Date.now();
            L.statsError = null;
        } catch (e) {
            L.statsError = e.message;
        }
        return L.stats;
    }

    start() {
        const loop = async () => {
            await this.pollOnce();
            setTimeout(loop, this.opts.poll * 1000);
        };
        return this.pollOnce().then(() => { setTimeout(loop, this.opts.poll * 1000); });
    }
}

function liveMeta(an) {
    const L = an.live;
    if (!L) return null;
    return { url: L.url, host: L.host, connected: L.connected, error: L.error, warning: L.warning, statsError: L.statsError || null, restarts: L.restarts, gaps: L.gaps, firstSeq: L.firstSeq, skipped: L.skipped, updated: L.updated, version: L.version, seq: L.seq, lines: L.lines.length };
}

// ---------------------------------------------------------------- docker source (docker logs)

// `docker logs -t` prefix: RFC3339Nano in UTC, trailing zeros of the fraction trimmed
// how far admin API capture times and docker timestamps of the same line may be apart
const DOCKER_OVERLAP_MS = 3000;

const RE_DOCKER_TS = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z /;

/** Sortable key of a docker log line's timestamp (fraction padded to 9 digits), or null. */
function dockerKey(line) {
    const m = RE_DOCKER_TS.exec(line);
    return m ? m[1] + '.' + (m[2] || '').padEnd(9, '0') : null;
}

/**
 * Reads a container's log with the docker CLI (which honors DOCKER_HOST, -H ssh://... and contexts).
 * The full history is downloaded once into a cache file; later launches and the follow stream only
 * ask docker for lines since the newest cached timestamp and drop the overlap.
 */
class DockerSource {
    constructor(an, opts, exclusive, info) {
        this.an = an;
        this.opts = opts;
        this.exclusive = exclusive;
        this.info = info;
        const where = opts.dockerContext || opts.dockerHost || '';
        const name = (where ? where + '_' : '') + opts.docker;
        this.cache = opts.dockerCache ? path.resolve(opts.dockerCache)
            : path.join(os.tmpdir(), 'minisrv-log-analyzer', 'docker-cache', name.replace(/[^\w.-]+/g, '_').slice(-120) + '.log');
        this.maxKey = null;     // newest timestamp in the cache
        this.atMax = new Map(); // lines (with counts) in the cache carrying maxKey, to skip when docker repeats them
        this.fd = null;
        this.proc = null;
        an.docker = { container: opts.docker, where: where || 'local', cache: this.cache, connected: false, error: null, updated: null, version: 0, reconnects: 0, downloaded: 0, startedFresh: false };
    }

    dockerArgs(extra) {
        const g = [];
        if (this.opts.dockerHost) g.push('-H', this.opts.dockerHost);
        if (this.opts.dockerContext) g.push('--context', this.opts.dockerContext);
        return [...g, 'logs', '-t', ...extra, this.opts.docker];
    }

    track(key, line) {
        if (this.maxKey == null || key > this.maxKey) { this.maxKey = key; this.atMax = new Map(); }
        if (key === this.maxKey) this.atMax.set(line, (this.atMax.get(line) || 0) + 1);
    }

    /** Create/repair the cache file and learn its newest timestamp. Returns its size. */
    prepareCache() {
        fs.mkdirSync(path.dirname(this.cache), { recursive: true });
        if (this.opts.dockerRefresh) { try { fs.unlinkSync(this.cache); } catch (e) { /* none */ } }
        this.fd = fs.openSync(this.cache, 'a+');
        let size = fs.fstatSync(this.fd).size;
        if (!size) return 0;
        const len = Math.min(size, 1024 * 1024);
        const buf = Buffer.alloc(len);
        fs.readSync(this.fd, buf, 0, len, size - len);
        let text = buf.toString('utf8');
        const nl = text.lastIndexOf('\n');
        if (nl !== text.length - 1) {
            // interrupted while writing: drop the partial last line
            const keep = size - Buffer.byteLength(text.slice(nl + 1));
            fs.ftruncateSync(this.fd, keep);
            size = keep;
            text = text.slice(0, nl + 1);
        }
        const lines = text.split('\n');
        lines.pop();
        if (len < size) lines.shift(); // first line of the tail window may be cut
        for (const line of lines) {
            const key = dockerKey(line);
            if (key) this.track(key, line);
        }
        return size;
    }

    /**
     * Run `docker logs -t [-f] [--since newest]` and hand new lines (overlap removed, roughly time
     * ordered: docker writes the container's stdout and stderr to separate pipes) to onBatch.
     */
    stream(follow, onBatch) {
        return new Promise((resolve) => {
            const extra = follow ? ['-f'] : [];
            if (this.maxKey) extra.push('--since', this.maxKey + 'Z');
            const boundary = this.maxKey, skip = new Map(this.atMax);
            let batch = [], timer = null, errText = '', spawnErr = null;
            const flush = () => {
                clearTimeout(timer);
                timer = null;
                if (!batch.length) return;
                const b = batch;
                batch = [];
                b.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
                for (const x of b) this.track(x.key, x.line);
                onBatch(b);
            };
            const take = (line, isErr) => {
                const key = dockerKey(line);
                if (key == null) {
                    // without a timestamp it's the docker CLI talking, not the container
                    if (isErr && line.trim()) errText = (errText + line.trim() + ' ').slice(-1000);
                    return;
                }
                if (boundary) {
                    if (key < boundary) return;
                    if (key === boundary) {
                        const n = skip.get(line);
                        if (n) { if (n > 1) skip.set(line, n - 1); else skip.delete(line); return; }
                    }
                }
                batch.push({ key, line });
                if (batch.length >= 5000) flush();
                else if (!timer) timer = setTimeout(flush, follow ? 250 : 1000);
            };
            let proc;
            try {
                // the startup download shares our terminal so ssh (docker -H ssh://...) can ask for a key passphrase or
                // password. The follow stream runs while the terminal is in raw mode for Ctrl+C/q, so it must never
                // prompt: no console on Windows, no controlling terminal elsewhere (ssh then fails instead of asking).
                proc = spawn(this.opts.dockerBin, this.dockerArgs(extra), follow
                    ? { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' }
                    : { stdio: ['inherit', 'pipe', 'pipe'] });
            } catch (e) {
                return resolve({ code: null, error: e.message });
            }
            this.proc = proc;
            proc.on('spawn', () => { if (follow) this.an.docker.connected = true; });
            readline.createInterface({ input: proc.stdout, crlfDelay: Infinity }).on('line', (l) => take(l, false));
            readline.createInterface({ input: proc.stderr, crlfDelay: Infinity }).on('line', (l) => take(l, true));
            proc.on('error', (e) => { spawnErr = e.code === 'ENOENT' ? `docker CLI "${this.opts.dockerBin}" not found (install it or pass --docker-bin)` : e.message; });
            proc.on('close', (code) => {
                this.proc = null;
                flush();
                const error = spawnErr || (code ? (errText.trim() || `docker logs exited with code ${code}`) : null);
                resolve({ code, error });
            });
        });
    }

    /** The time of the cache's newest line and its last 20 messages, for LiveSource.dropOverlap. */
    overlapWindow() {
        if (!this.maxKey) return null;
        const size = fs.fstatSync(this.fd).size;
        const len = Math.min(size, 256 * 1024);
        const buf = Buffer.alloc(len);
        fs.readSync(this.fd, buf, 0, len, size - len);
        const lines = buf.toString('utf8').split('\n');
        if (len < size) lines.shift();
        const tail = [];
        for (const line of lines) {
            const m = RE_DOCKER_TS.exec(line);
            if (m) tail.push(line.slice(m[0].length));
        }
        if (!tail.length) return null;
        return { endMs: Date.parse(this.maxKey.slice(0, 23) + 'Z'), tail: tail.slice(-20) };
    }

    write(batch) {
        const data = batch.map((x) => x.line + '\n').join('');
        fs.writeSync(this.fd, data);
        return Buffer.byteLength(data);
    }

    /** Download everything docker has that the cache doesn't (the full log on first launch). */
    async sync() {
        const D = this.an.docker;
        const size = this.prepareCache();
        const label = `docker container "${this.opts.docker}"${D.where !== 'local' ? ' on ' + D.where : ''}`;
        if (!size) {
            D.startedFresh = true;
            this.info(` * First launch for ${label}: downloading its full log to ${this.cache}`);
            this.info('   This can take a while for a container that has been running for a long time...');
        } else {
            this.info(` * Docker cache ${this.cache}: ${fmtBytes(size)}, fetching lines newer than ${this.maxKey}Z from ${label}`);
        }
        let lines = 0, bytes = 0;
        const t0 = Date.now();
        if (/^ssh:/i.test(this.opts.dockerHost || '')) this.info('   (connecting over ssh: if ssh asks for your key passphrase or password, type it here)');
        // no progress output until lines arrive, so it can't scribble over an ssh prompt
        const progress = setInterval(() => { if (lines) this.info(`   ... ${fmtCount(lines)} lines (${fmtBytes(bytes)}) so far`); }, 3000);
        const r = await this.stream(false, (b) => { bytes += this.write(b); lines += b.length; });
        clearInterval(progress);
        D.downloaded = lines;
        if (r.error) {
            D.error = r.error;
            this.info(` * Docker: ${r.error}${size ? ' (using the cached log)' : ''}`);
        } else {
            this.info(` * Docker: ${fmtCount(lines)} new lines (${fmtBytes(bytes)}) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        }
    }

    /** Follow the log from the newest cached line; reconnects when the container stops or restarts. */
    follow() {
        const D = this.an.docker;
        const loop = async () => {
            const t0 = Date.now();
            const r = await this.stream(true, (b) => {
                this.exclusive(() => {
                    const bytes = this.write(b);
                    this.an.appendDocker(b.map((x) => x.line), bytes);
                    D.updated = Date.now();
                    D.version++;
                });
            });
            D.connected = false;
            D.error = r.error || 'log stream ended (container stopped or restarting?), reconnecting';
            if (Date.now() - t0 > 10000) D.reconnects++;
            setTimeout(loop, 5000);
        };
        D.error = null;
        loop();
    }

    stop() {
        if (this.proc) try { this.proc.kill(); } catch (e) { /* gone */ }
    }
}

function dockerMeta(an) {
    const D = an.docker;
    if (!D) return null;
    return { container: D.container, where: D.where, cache: D.cache, connected: D.connected, error: D.connected ? null : D.error, updated: D.updated, version: D.version, reconnects: D.reconnects, downloaded: D.downloaded };
}

/** Changes whenever a streaming source got new lines (the UI uses it to refresh). */
function streamVersion(an) {
    if (!an.live && !an.docker) return null;
    return `${an.live ? an.live.version : 0}:${an.docker ? an.docker.version : 0}`;
}

// ---------------------------------------------------------------- web server

function startServer(an, opts, live, exclusive, getParsing) {
    const uiPath = path.join(__dirname, 'includes', 'log_analyzer_ui.html');
    const reparse = () => exclusive(() => an.parseAll());

    const json = (res, code, obj) => {
        const body = JSON.stringify(obj);
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end(body);
    };

    let authHeader = null;
    if (opts.auth) authHeader = 'Basic ' + Buffer.from(opts.auth).toString('base64');

    const server = http.createServer(async (req, res) => {
        try {
            if (authHeader) {
                const got = Buffer.from(req.headers.authorization || '');
                const want = Buffer.from(authHeader);
                if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
                    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="minisrv log analyzer"' });
                    return res.end('Authentication required');
                }
            }
            const u = new URL(req.url, 'http://localhost');
            const q = u.searchParams;

            // reject cross-site state changes
            if (req.method === 'POST') {
                const origin = req.headers.origin;
                if (origin && new URL(origin).host !== req.headers.host) return json(res, 403, { error: 'Cross-origin request refused' });
            }

            if (u.pathname === '/' && req.method === 'GET') {
                res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
                    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
                    'X-Content-Type-Options': 'nosniff'
                });
                return res.end(fs.readFileSync(uiPath));
            }
            if (u.pathname === '/api/report') {
                await getParsing();
                const rep = an.report(Analyzer.parseFilter(q));
                rep.meta.live = liveMeta(an);
                rep.meta.docker = dockerMeta(an);
                return json(res, 200, rep);
            }
            if (u.pathname === '/api/search') {
                await getParsing();
                const text = q.get('q') || '';
                if (!text) return json(res, 400, { error: 'Missing search text' });
                const limit = Math.min(Math.max(parseInt(q.get('limit') || '500', 10) || 500, 1), 5000);
                const F = Analyzer.parseFilter(new URLSearchParams({ from: q.get('from') || '', to: q.get('to') || '', run: q.get('run') || '' }));
                return json(res, 200, await an.search(F, { q: text, rx: q.get('rx') === '1', cs: q.get('cs') === '1', limit }));
            }
            if (u.pathname === '/api/context') {
                await getParsing();
                const n = Math.min(Math.max(parseInt(q.get('n') || '12', 10) || 12, 1), 200);
                return json(res, 200, await an.context(parseInt(q.get('f'), 10), parseInt(q.get('ln'), 10), n));
            }
            if (u.pathname === '/api/live') {
                if (!live) return json(res, 200, { live: null, docker: dockerMeta(an) });
                const stats = await live.stats();
                return json(res, 200, { live: liveMeta(an), docker: dockerMeta(an), stats });
            }
            if (u.pathname === '/api/files') {
                await getParsing();
                return json(res, 200, { files: an.files, changed: an.changed() });
            }
            if (u.pathname === '/api/reload' && req.method === 'POST') {
                await getParsing();
                const liveVersion = streamVersion(an);
                if (q.get('ifChanged') === '1' && !an.changed()) return json(res, 200, { reloaded: false, liveVersion });
                await reparse();
                return json(res, 200, { reloaded: true, liveVersion });
            }
            if (u.pathname === '/api/remove' && req.method === 'POST') {
                await getParsing();
                const f = parseInt(q.get('f'), 10);
                const file = an.fileList[f];
                if (!file) return json(res, 404, { error: 'No such file' });
                an.fileList.splice(f, 1);
                if (file.startsWith(an.uploadDir)) fs.promises.unlink(file).catch(() => { });
                await reparse();
                return json(res, 200, { ok: true });
            }
            if (u.pathname === '/api/upload' && req.method === 'POST') {
                const name = (q.get('name') || 'upload.log').replace(/[^\w.-]+/g, '_').slice(-100);
                await fs.promises.mkdir(an.uploadDir, { recursive: true });
                const dest = path.join(an.uploadDir, `${Date.now()}-${name}`);
                const max = 2 * 1024 * 1024 * 1024;
                let size = 0;
                const out = fs.createWriteStream(dest);
                await new Promise((resolve, reject) => {
                    req.on('data', (c) => {
                        size += c.length;
                        if (size > max) { req.destroy(); out.destroy(); reject(new Error('Upload too large (2GB max)')); }
                    });
                    req.pipe(out);
                    out.on('finish', resolve);
                    out.on('error', reject);
                    req.on('error', reject);
                }).catch((e) => { fs.promises.unlink(dest).catch(() => { }); throw e; });
                await getParsing();
                if (q.get('replace') === '1') {
                    for (const old of an.fileList) if (old.startsWith(an.uploadDir)) fs.promises.unlink(old).catch(() => { });
                    an.fileList = [];
                }
                an.fileList.push(dest);
                await reparse();
                return json(res, 200, { ok: true, size });
            }
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not found');
        } catch (e) {
            console.error(e);
            if (!res.headersSent) json(res, 500, { error: e.message });
            else res.end();
        }
    });

    return Promise.resolve().then(() => new Promise((resolve) => {
        server.listen(opts.port, opts.host, () => {
            const shown = (opts.host === '0.0.0.0' || opts.host === '::') ? 'localhost' : opts.host;
            console.log(`minisrv log analyzer: parsed ${an.lines.toLocaleString()} lines, ${an.events.length.toLocaleString()} events in ${an.parseMs}ms`);
            if (an.minT == null && an.lines > 0) console.log(' * No timestamps found in the log(s): time-range filtering is off, filter by server run instead.');
            console.log(` * Web UI: http://${shown.includes(':') ? `[${shown}]` : shown}:${opts.port}/`);
            const loopback = /^(127\.|::1$|localhost$)/.test(opts.host);
            if (!loopback && !opts.auth) console.log(' * WARNING: bound to a non-loopback address without --auth. Logs contain client IPs and SSIDs.');
            resolve(server);
        });
    }));
}

// ---------------------------------------------------------------- main

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const an = new Analyzer(opts);
    const info = opts.json ? console.error : console.log; // keep stdout clean for --json
    an.fileList = opts.files.slice();

    // serialize everything that mutates parser state
    let parsing = Promise.resolve();
    const exclusive = (fn) => (parsing = parsing.then(fn).catch((e) => console.error('Analyzer error:', e)));
    const getParsing = () => parsing;

    let docker = null;
    if (opts.docker) docker = new DockerSource(an, opts, exclusive, info);

    let live = null;
    if (opts.live) {
        let u;
        try { u = new URL(opts.live); } catch (e) { die(`Invalid --live URL: ${opts.live}`); }
        if (!/^https?:$/.test(u.protocol)) die('--live must be an http(s) URL');
        if (!opts.key) die('--live needs an API key: set MINISRV_ADMIN_API_KEY or use --key-file');
        if (u.username || u.password || u.searchParams.has('key')) die('Do not put credentials in the --live URL; use --key-file or MINISRV_ADMIN_API_KEY');
        if (u.protocol === 'http:' && !/^(localhost|127\.|\[::1\])/.test(u.host)) info(' * WARNING: --live over plain HTTP sends the API key unencrypted (minisrv refuses this unless pc_admin.api.require_https is false).');
        if (opts.insecure) info(' * WARNING: --insecure disables TLS certificate checks; prefer --ca <minisrv cert.pem>.');
        live = new LiveSource(an, opts, exclusive);
    }
    if (!opts.files.length && !live && !docker && !opts.json) info(' * No log files given; upload one from the web UI.');

    if (docker) {
        try {
            await docker.sync();
        } catch (e) {
            die(`Docker cache ${docker.cache}: ${e.message}`);
        }
    }
    if (docker && live) live.overlap = docker.overlapWindow();
    await exclusive(() => an.parseAll());
    if (docker && !live && !opts.json) {
        docker.follow();
        if (/^ssh:/i.test(opts.dockerHost || '')) info(' * Following the log over ssh: this needs a key without a passphrase or ssh-agent. Add --live to get new lines from the admin API instead.');
    }
    if (live) {
        await live.start();
        const L = an.live;
        if (L.error) info(` * Live source ${L.url}: ${L.error} (will keep retrying)`);
        else info(` * Live source ${L.url}: connected, ${fmtCount(L.lines.length)} buffered lines received`);
        if (L.warning) info(' * ' + L.warning);
        if (docker) info(` * Log history comes from docker, new lines from the admin API (${fmtCount(L.skipped)} lines both had were dropped)`);
        else if (L.firstSeq > 1) info(` * The admin API only had the newest ${fmtCount(L.lines.length)} lines; ${fmtCount(L.firstSeq - 1)} older lines were already gone. Use --docker <container> for the full history.`);
    }
    if (opts.json) {
        if (!opts.files.length && !live && !docker) die('--json needs at least one log file, --live or --docker');
        await getParsing();
        const rep = an.report(Analyzer.parseFilter(new URLSearchParams()));
        rep.meta.live = liveMeta(an);
        rep.meta.docker = dockerMeta(an);
        if (live) rep.live = { stats: await live.stats() };
        process.stdout.write(JSON.stringify(rep, null, 2) + '\n');
        process.exit(0);
    }
    const server = await startServer(an, opts, live, exclusive, getParsing);
    installShutdown(server, () => { if (docker) docker.stop(); });
}

/**
 * Make Ctrl+C reliable on Windows: handle the console signals explicitly and, when attached to an
 * interactive console, also watch for the raw Ctrl+C byte (some Windows terminals deliver it as input
 * instead of a signal). Open browser keep-alive connections never hold the process open.
 */
function installShutdown(server, beforeExit) {
    let stopping = false;
    const shutdown = (why) => {
        if (stopping) process.exit(130); // second Ctrl+C: don't wait for anything
        stopping = true;
        try { if (beforeExit) beforeExit(); } catch (e) { /* ignore */ }
        console.log(`\n * ${why}, shutting down...`);
        if (process.stdin.isTTY && process.stdin.setRawMode) {
            try { process.stdin.setRawMode(false); } catch (e) { /* ignore */ }
        }
        const force = setTimeout(() => process.exit(0), 1000);
        force.unref();
        try { if (server.closeAllConnections) server.closeAllConnections(); } catch (e) { /* ignore */ }
        server.close(() => process.exit(0));
    };
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
        try { process.on(sig, () => shutdown(sig)); } catch (e) { /* signal not supported on this platform */ }
    }
    if (process.stdin.isTTY && process.stdin.setRawMode) {
        try {
            process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.on('data', (buf) => {
                for (const b of buf) {
                    if (b === 0x03) return shutdown('Ctrl+C'); // ETX
                    if (b === 0x71 || b === 0x51) return shutdown('q pressed'); // q / Q
                }
            });
            process.on('exit', () => { try { process.stdin.setRawMode(false); } catch (e) { /* ignore */ } });
            console.log(' * Press Ctrl+C or q to quit.');
        } catch (e) { /* not a real console */ }
    }
}

function fmtCount(n) { return Number(n).toLocaleString(); }

function fmtBytes(n) {
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (i ? n.toFixed(1) : String(n)) + ' ' + u[i];
}

if (require.main === module) {
    main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { Analyzer, splitPrefix, checkUrl, signature, dockerKey, main };
