#!/usr/bin/env node
/**
 * tellyscript_tool.js - TellyScript detokenizer / retokenizer CLI
 *
 * Uses minisrv's own WTVTellyScript class (includes/classes/WTVTellyScript.js),
 * so the output is byte-for-byte what the server's /wtv-1800/preregister
 * generator would produce.
 *
 * Usage:
 *   node tellyscript_tool.js <command> [options] <input> [output]
 *
 * Commands:
 *   info      Show the packed header (ANDY/VKAT) and CRC check of a .tok
 *   detok     Packed or tokenized TellyScript -> source text
 *   retok     Source text (or a .tok to repack) -> packed TellyScript
 *   generate  Build the tellyscript preregister.js would send, from the
 *             ServiceDeps templates and the current minisrv config
 *
 * Run with --help for all options.
 */

'use strict';

const fs   = require('fs');
const path = require('path');

/*
 * WTVShared prints config notices with console.log. Send all logging to
 * stderr so script text written to stdout stays clean for piping.
 */
console.log = process.env.DEBUG ? (...a) => console.error(...a) : () => {};

const classPath = path.resolve(__dirname, '..', 'includes', 'classes') + path.sep;
const WTVShared     = require(classPath + 'WTVShared.js')['WTVShared'];
const WTVTellyScript = require(classPath + 'WTVTellyScript.js');

/* Mirrors the (unexported) enums in WTVTellyScript.js */
const TellyScriptState = { UNKNOWN: -1, PACKED: 0, TOKENIZED: 1, RAW: 2 };
const TellyScriptType  = { ORIGINAL: 0, DIALSCRIPT: 1 };

const PACKED_HEADER_SIZE = 0x24;

/*
 * VKAT (dialscript) token streams start with an 8-byte binary prefix
 * (e.g. 01 00 00 00 00 00 01 0b, 01 00 16 bc 00 08 01 0b) that the
 * minisrv detokenizer does not understand. detok emits it as a comment
 * line; retok strips that line and prepends the bytes again.
 */
const kDialPrefixLength = 8;
const kDialPrefixRegex = /^[ \t]*\/\*\s*VKAT-PREFIX:\s*([0-9a-fA-F\s]+?)\s*\*\/[ \t]*\r?\n?/m;

/* generate targets -> template files, same as preregister.js */
const GenerateTargets = {
    lc2: {
        dir: 'LC2',
        defines: {},
    },
    bf0app: {
        dir: 'bf0app',
        defines: { CLASSIC: true },
    },
};

// ---------------------------------------------------------------------------
// Argument parser
// ---------------------------------------------------------------------------
function parseArgs(argv) {
    const args = { command: null, options: { defines: {} }, positional: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const next = () => {
            if (i + 1 >= argv.length) {
                console.error(`Option ${a} needs a value`);
                process.exit(1);
            }
            return argv[++i];
        };

        if (a === '--help' || a === '-h') args.options.help = true;
        else if (a === '--output' || a === '-o') args.options.output = next();
        else if (a === '-D' || a === '--define') addDefine(args.options.defines, next());
        else if (a.startsWith('-D') && a.length > 2) addDefine(args.options.defines, a.slice(2));
        else if (a === '--minify') args.options.minify = true;
        else if (a === '--no-preprocess') args.options.noPreprocess = true;
        else if (a === '--no-vars') args.options.noVars = true;
        else if (a === '--tokenized') args.options.tokenized = true;
        else if (a === '--dialscript') args.options.dialscript = true;
        else if (a === '--version-minor') args.options.versionMinor = parseInt(next(), 0);
        else if (a === '--keep-id') args.options.keepId = true;
        else if (a === '--service') args.options.service = next();
        else if (a === '--service-name') args.options.serviceName = next();
        else if (a === '--dialin') args.options.dialin = next();
        else if (a === '--dns1') args.options.dns1 = next();
        else if (a === '--dns2') args.options.dns2 = next();
        else if (a === '--target') args.options.target = next().toLowerCase();
        else if (a === '--openisp') args.options.openisp = true;
        else if (a === '--detok') args.options.detok = true;
        else if (a === '--template') args.options.template = next();
        else if (a.startsWith('--')) {
            console.error(`Unknown option: ${a}`);
            process.exit(1);
        } else if (!args.command) {
            args.command = a.toLowerCase();
        } else {
            args.positional.push(a);
        }
    }
    return args;
}

function addDefine(defines, spec) {
    const eq = spec.indexOf('=');
    if (eq < 0) {
        defines[spec] = true;
        return;
    }
    const val = spec.slice(eq + 1);
    /* -DFOO=0 means "not defined" for #ifdef, matching !!definitions[x] */
    defines[spec.slice(0, eq)] = (val === '0' || val === '' || val === 'false') ? false : val;
}

function printHelp() {
    console.error(`
tellyscript_tool.js - detokenize / retokenize WebTV TellyScripts with minisrv's encoder

Usage:
  node tellyscript_tool.js <command> [options] <input> [output]

Commands:
  info <file.tok>              Show packed header fields and verify the CRC
  detok <file.tok> [out.tsf]   Packed (ANDY/VKAT) or bare tokenized -> source text
  retok <file> [out.tok]       Source text -> packed TellyScript.
                               A packed/tokenized input is detokenized and
                               repacked (round trip), keeping its version.
  generate [out.tok]           Build what wtv-1800:/preregister sends, from
                               ServiceDeps/wtv-1800/tellyscripts templates

If [out] is omitted, output goes to stdout (text for detok, binary otherwise).

detok options:
  --tokenized                Write the decompressed token stream instead of text

retok options:
  -D NAME[=val], --define    Preprocessor define for #ifdef/#ifndef (repeatable)
  --no-preprocess            Do not run #ifdef/#if/#include processing
  --minify                   Minify (rename locals, strip whitespace) like the server
  --tokenized                Write the bare token stream (no ANDY header / LZSS)
  --dialscript               Write a VKAT (dialscript) header instead of ANDY
  --version-minor <n>        Header version_minor (default 1; --openisp implies 3)
  --keep-id                  On repack, keep script_id / script_mod of the input
  --no-vars                  Leave %ServiceName% / %DialinNumber% / %DNS*% unexpanded

Template variables (retok / generate) default to the minisrv config:
  --service <name>           Service whose dialin_number/dns1ip/dns2ip to use (default wtv-1800)
  --service-name <s>         Override %ServiceName%
  --dialin <n>               Override %DialinNumber%
  --dns1 <ip>  --dns2 <ip>   Override %DNSIP1%/%DNS1% and %DNSIP2%/%DNS2%

generate options:
  --target <lc2|bf0app>      Template set (default lc2)
  --openisp                  Use the OpenISP template (client sent wtv-open-access: true)
  --template <file>          Use this template instead of the target's normal/openisp one
                             (still prefixed with base.template.tsf)
  --detok                    Write the final (preprocessed/expanded/minified) source
                             instead of the packed .tok
  --minify is ON for generate (as on the server); -D adds extra defines.

Examples:
  node tellyscript_tool.js info LC2_WTV_18006138199.tok
  node tellyscript_tool.js detok LC2_WTV_18006138199.tok LC2.tsf
  node tellyscript_tool.js retok LC2.tsf LC2_new.tok
  node tellyscript_tool.js retok --keep-id LC2_WTV_18006138199.tok roundtrip.tok
  node tellyscript_tool.js generate --target bf0app --openisp out.tok
  node tellyscript_tool.js generate --detok | less
`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function readInput(file) {
    if (!file) {
        console.error('Error: no input file given');
        process.exit(1);
    }
    if (!fs.existsSync(file)) {
        console.error(`Error: ${file} not found`);
        process.exit(1);
    }
    return new Uint8Array(fs.readFileSync(file));
}

function writeOutput(out, data) {
    const buf = (typeof data === 'string') ? Buffer.from(data, 'utf8') : Buffer.from(data);
    if (out) {
        fs.writeFileSync(out, buf);
        console.error(` * Wrote ${buf.length} bytes to ${out}`);
    } else {
        process.stdout.write(buf);
    }
}

function hex32(v) {
    return '0x' + ((v >>> 0).toString(16).padStart(8, '0'));
}

/*
 * Same detection as WTVTellyScript.autoDetectState, but without needing an
 * instance, so callers can decide what to do before constructing one.
 */
function detectState(data) {
    if (data.length >= 4) {
        const magic = String.fromCharCode(data[0], data[1], data[2], data[3]);
        if (magic === 'ANDY') return { state: TellyScriptState.PACKED, type: TellyScriptType.ORIGINAL };
        if (magic === 'VKAT') return { state: TellyScriptState.PACKED, type: TellyScriptType.DIALSCRIPT };
    }
    let hasNull = false, hasEOF = false;
    for (const b of data) {
        if (b === 0x00) hasNull = true;
        if (b === 0xff) hasEOF = true;
    }
    if (hasNull && hasEOF) return { state: TellyScriptState.TOKENIZED, type: TellyScriptType.ORIGINAL };
    return { state: TellyScriptState.RAW, type: TellyScriptType.ORIGINAL };
}

function stateName(state) {
    return Object.keys(TellyScriptState).find((k) => TellyScriptState[k] === state) || 'UNKNOWN';
}

/* Load minisrv config once (quiet) for template variables / ServiceDeps */
let sharedCache = null;
function getShared() {
    if (!sharedCache) sharedCache = new WTVShared(null, true);
    return sharedCache;
}

function getTemplateVars(opts) {
    const wtvshared = getShared();
    const cfg = wtvshared.minisrv_config;
    const serviceKey = opts.service || 'wtv-1800';
    const svc = (cfg.services && cfg.services[serviceKey]) || {};
    if (!cfg.services || !cfg.services[serviceKey]) {
        console.error(` ! Warning: service "${serviceKey}" not in minisrv config; using overrides only`);
    }
    return {
        serviceName: opts.serviceName ?? cfg.config.service_name,
        dialin:      opts.dialin ?? svc.dialin_number,
        dns1:        opts.dns1 ?? svc.dns1ip,
        dns2:        opts.dns2 ?? svc.dns2ip,
    };
}

function applyTemplateVars(telly, opts) {
    if (opts.noVars) return;
    if (!/%(ServiceName|DialinNumber|DNSIP1|DNSIP2|DNS1|DNS2)%/.test(telly.raw_data)) return;
    const v = getTemplateVars(opts);
    const missing = Object.keys(v).filter((k) => v[k] === undefined || v[k] === null);
    if (missing.length) {
        console.error(`Error: no value for template variable(s): ${missing.join(', ')} (use --${missing[0].replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())})`);
        process.exit(1);
    }
    telly.setTemplateVars(v.serviceName, v.dialin, v.dns1, v.dns2);
    console.error(` * Template vars: ServiceName=${v.serviceName} Dialin=${v.dialin} DNS1=${v.dns1} DNS2=${v.dns2}`);
}

/*
 * Build a WTVTellyScript from source text without the constructor's
 * immediate tokenize/pack (the server does that, then expands template
 * vars and tokenizes again; final output is identical).
 */
function newFromSource(text, defines, versionMinor, type, preprocess = true) {
    const telly = Object.create(WTVTellyScript.prototype);
    telly.tellyscript_type = type;
    telly.packed_data = null;
    telly.packed_header = null;
    telly.tokenized_data = null;
    telly.raw_data = text;
    telly.preprocessor_definitions = defines;
    telly.version_minor = versionMinor;
    telly.wtvshared = getShared();
    if (preprocess) telly.preprocess();
    return telly;
}

/* Split the binary prefix off a VKAT token stream and re-detokenize */
function splitDialPrefix(telly) {
    if (telly.tellyscript_type !== TellyScriptType.DIALSCRIPT) return;
    const tok = telly.tokenized_data;
    if (!tok || tok.length <= kDialPrefixLength || tok[0] === 0x7f) return;
    const prefix = tok.slice(0, kDialPrefixLength);
    telly.tokenized_data = tok.slice(kDialPrefixLength);
    telly.detokenize();
    telly.tokenized_data = tok;
    const hex = Array.from(prefix, (b) => b.toString(16).padStart(2, '0')).join(' ');
    telly.raw_data = `/* VKAT-PREFIX: ${hex} */\n` + telly.raw_data;
}

/* Pull a VKAT-PREFIX comment out of the source; returns the bytes or null */
function extractDialPrefix(telly) {
    const m = kDialPrefixRegex.exec(telly.raw_data);
    if (!m) return null;
    const bytes = m[1].trim().split(/\s+/).map((h) => parseInt(h, 16));
    if (bytes.length !== kDialPrefixLength || bytes.some((b) => isNaN(b) || b < 0 || b > 255)) {
        throw new Error(`Bad VKAT-PREFIX comment: "${m[0].trim()}" (need ${kDialPrefixLength} hex bytes)`);
    }
    telly.raw_data = telly.raw_data.slice(0, m.index) + telly.raw_data.slice(m.index + m[0].length);
    return new Uint8Array(bytes);
}

/* Restore script_id / script_mod from an input header and rewrite header bytes */
function restoreScriptId(telly, origHeader) {
    telly.packed_header.script_id = origHeader.script_id;
    telly.packed_header.script_mod = origHeader.script_mod;
    telly.packed_data.set(telly.serializePackedHeader(telly.packed_header), 0);
}

/* Build packed output, honoring --minify / --tokenized */
function finish(telly, opts, origHeader) {
    const prefix = extractDialPrefix(telly);
    if (prefix) {
        telly.tellyscript_type = TellyScriptType.DIALSCRIPT;
    } else if (telly.tellyscript_type === TellyScriptType.DIALSCRIPT) {
        console.error(' ! Warning: dialscript without a /* VKAT-PREFIX: .. */ line; token stream has no binary prefix');
    }
    if (opts.minify) {
        telly.minify();     // re-tokenizes and re-packs
    } else {
        telly.tokenize();
        telly.pack();
    }
    if (prefix) {
        const tok = new Uint8Array(prefix.length + telly.tokenized_data.length);
        tok.set(prefix, 0);
        tok.set(telly.tokenized_data, prefix.length);
        telly.tokenized_data = tok;
        telly.pack();
    }
    if (opts.keepId && origHeader) restoreScriptId(telly, origHeader);
    return opts.tokenized ? telly.tokenized_data : telly.packed_data;
}

function printHeader(telly, file) {
    const h = telly.packed_header;
    console.error(`${file}:`);
    console.error(`  magic                    ${h.magic} (${h.magic === 'VKAT' ? 'dialscript' : 'tellyscript'})`);
    console.error(`  version                  ${h.version_major}.${h.version_minor}`);
    console.error(`  script_id                ${h.script_id} (${hex32(h.script_id)})`);
    console.error(`  script_mod               ${h.script_mod} (${new Date(h.script_mod * 1000).toISOString()})`);
    console.error(`  compressed_data_length   ${h.compressed_data_length}`);
    console.error(`  decompressed_data_length ${h.decompressed_data_length}`);
    console.error(`  decompressed_checksum    ${hex32(h.decompressed_checksum)}`);
    if (h.actual_decompressed_checksum !== undefined) {
        const ok = (h.actual_decompressed_checksum >>> 0) === (h.decompressed_checksum >>> 0);
        console.error(`  actual checksum          ${hex32(h.actual_decompressed_checksum)} ${ok ? '(OK)' : '(MISMATCH)'}`);
    }
    console.error(`  unknown1                 ${hex32(h.unknown1)}`);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
function cmdInfo(args) {
    const file = args.positional[0];
    const data = readInput(file);
    const det = detectState(data);
    if (det.state !== TellyScriptState.PACKED) {
        console.error(`${file}: not packed (detected ${stateName(det.state)}), no header`);
        process.exit(1);
    }
    if (data.length < PACKED_HEADER_SIZE) {
        console.error(`${file}: truncated header`);
        process.exit(1);
    }
    const telly = new WTVTellyScript(data, TellyScriptState.PACKED, {}, 1, det.type);
    printHeader(telly, file);
    console.error(`  source                   ${telly.raw_data.length} chars`);
}

function cmdDetok(args) {
    const file = args.positional[0];
    const out = args.options.output || args.positional[1];
    const data = readInput(file);
    const det = detectState(data);
    if (det.state === TellyScriptState.RAW) {
        console.error(`Error: ${file} looks like source text already (no ANDY/VKAT header, no token stream)`);
        process.exit(1);
    }
    const telly = new WTVTellyScript(data, det.state, {}, 1, det.type);
    splitDialPrefix(telly);
    if (det.state === TellyScriptState.PACKED) {
        const h = telly.packed_header;
        if ((h.actual_decompressed_checksum >>> 0) !== (h.decompressed_checksum >>> 0)) {
            console.error(` ! Warning: CRC mismatch (header ${hex32(h.decompressed_checksum)}, data ${hex32(h.actual_decompressed_checksum)})`);
        }
        console.error(` * ${h.magic} v${h.version_major}.${h.version_minor} script_id ${h.script_id}, ${h.decompressed_data_length} token bytes`);
    }
    writeOutput(out, args.options.tokenized ? telly.tokenized_data : telly.raw_data);
}

function cmdRetok(args) {
    const opts = args.options;
    const file = args.positional[0];
    const out = opts.output || args.positional[1];
    const data = readInput(file);
    const det = detectState(data);
    const type = (opts.dialscript || det.type === TellyScriptType.DIALSCRIPT) ? TellyScriptType.DIALSCRIPT : TellyScriptType.ORIGINAL;
    const versionMinor = opts.versionMinor ?? (opts.openisp ? 3 : 1);
    let telly;
    let origHeader = null;

    if (det.state === TellyScriptState.RAW) {
        const text = new TextDecoder().decode(data);
        telly = newFromSource(text, opts.defines, versionMinor, type, !opts.noPreprocess);
    } else {
        /* Round trip: detokenize, then rebuild with our encoder */
        telly = new WTVTellyScript(data, det.state, opts.defines, versionMinor, det.type);
        splitDialPrefix(telly);
        telly.tellyscript_type = type;
        if (telly.packed_header && det.state === TellyScriptState.PACKED) {
            origHeader = Object.assign({}, telly.packed_header);
            if (opts.versionMinor !== undefined) telly.packed_header.version_minor = opts.versionMinor;
        } else {
            /* Tokenized-only input has no real header; drop the synthetic one */
            telly.packed_header = null;
        }
        console.error(` * Repacking ${stateName(det.state)} input`);
    }
    if (opts.keepId && !origHeader) {
        console.error(' ! Warning: --keep-id needs a packed input; generating a new script_id');
    }

    applyTemplateVars(telly, opts);
    const result = finish(telly, opts, origHeader);
    if (!opts.tokenized) {
        const h = telly.packed_header;
        console.error(` * ${h.magic} v${h.version_major}.${h.version_minor} script_id ${h.script_id}, ${h.decompressed_data_length} -> ${h.compressed_data_length} bytes`);
    }
    writeOutput(out, result);
}

function cmdGenerate(args) {
    const opts = args.options;
    const out = opts.output || args.positional[0];
    const targetName = opts.target || 'lc2';
    const target = GenerateTargets[targetName];
    if (!target) {
        console.error(`Error: unknown --target "${targetName}" (use ${Object.keys(GenerateTargets).join(' or ')})`);
        process.exit(1);
    }
    const wtvshared = getShared();
    const base = wtvshared.getServiceDep('/wtv-1800/tellyscripts/base.template.tsf');
    if (!base) {
        console.error('Error: base.template.tsf not found in any ServiceDeps directory');
        process.exit(1);
    }

    let body;
    if (opts.template) {
        body = readInput(opts.template);
        body = Buffer.from(body);
    } else {
        const tmpl = `/wtv-1800/tellyscripts/${target.dir}/${target.dir}.${opts.openisp ? 'openisp' : 'normal'}.template.tsf`;
        body = wtvshared.getServiceDep(tmpl);
        if (!body) {
            console.error(`Error: ${tmpl} not found in any ServiceDeps directory`);
            process.exit(1);
        }
        console.error(` * Template: base.template.tsf + ${target.dir}.${opts.openisp ? 'openisp' : 'normal'}.template.tsf`);
    }

    /* preregister.js: template = base + body (Buffer concat via string +) */
    const template = base.toString() + body.toString();
    const defines = Object.assign({}, target.defines, opts.defines);
    const versionMinor = opts.versionMinor ?? (opts.openisp ? 3 : 1);
    const telly = newFromSource(template, defines, versionMinor, TellyScriptType.ORIGINAL);

    opts.minify = true;
    applyTemplateVars(telly, opts);
    finish(telly, opts, null);

    if (opts.detok) {
        writeOutput(out, telly.detokenize());
        return;
    }
    const h = telly.packed_header;
    console.error(` * ${h.magic} v${h.version_major}.${h.version_minor} script_id ${h.script_id}, ${h.decompressed_data_length} -> ${h.compressed_data_length} bytes`);
    writeOutput(out, opts.tokenized ? telly.tokenized_data : telly.packed_data);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.options.help || !args.command) {
        printHelp();
        process.exit(args.command ? 0 : 1);
    }
    switch (args.command) {
        case 'info':     cmdInfo(args); break;
        case 'detok':    cmdDetok(args); break;
        case 'retok':    cmdRetok(args); break;
        case 'generate': cmdGenerate(args); break;
        default:
            console.error(`Unknown command: ${args.command}`);
            printHelp();
            process.exit(1);
    }
}

if (require.main === module) {
    try {
        main();
    } catch (e) {
        console.error(`Error: ${e.message}`);
        if (process.env.DEBUG) console.error(e.stack);
        process.exit(1);
    }
}
