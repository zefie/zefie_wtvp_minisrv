// WTVMessenger.js — MSNP3 Messenger server for minisrv (v0.3.8, with federation)
// Serves the Messenger client built into the WebTV app ROM (Blim),
// so minisrv can run its own Messenger service instead of relying on Escargot.
//
// Verified against a real box (2026-12-01): the ROM client speaks MSNP3 only
// (VER offers just MSNP3), uses INF->MD5, USR MD5 login (the box gets the hash
// from wtv-passport:/messengerlogin), SYN contact sync, REA display-name set,
// CHG status. This module implements that dialect plus presence and
// switchboard chat sessions.
//
// Federation (v0.2.0): two minisrvs running this module can peer with each
// other so their users can add buddies, see presence, and chat across
// servers. Boxes still connect only to their home server; cross-server
// traffic relays over an authenticated server-to-server link. Config:
//   "peer_port": 1865,
//   "peers": [
//     { "domains": ["otherdomain", "OtherService"],
//       "host": "203.0.113.10", "port": 1865, "secret": "shared-secret" }
//   ]
// "domains" are the address domains the peer serves (its domain_name and
// service_name). Both sides list each other with the same secret. With no
// peers configured, behavior is exactly the single-server v0.1.0 behavior.
//
// Loaded by app.js as a handler_module. Config (in user_config.json):
//   "services": {
//     "msnserver": {
//       "protocol": "MSNP",
//       "handler_module": "WTVMessenger",
//       "handler_handles_port": true,
//       "handler_extra_vars": ["ssid_sessions"],
//       "port": 1863,
//       "switchboard_port": 1864,
//       "advertise_host": "192.168.1.3", // or "service_ip" to use config.service_ip
//       "blocked_ips": ["203.0.113.9"],
//       "blocked_ip_prefixes": ["203.0.113."],
//       "debug": true
//     }
//   }
// The box is pointed here by the wtv-messenger-server header in
// wtv-head-waiter/login-stage-two.js (host only; port 1863 is implied).
//
// Auth: the box must have a live minisrv session. The MSNP login email is
// matched against messenger_email@messenger_domain in live sessions
// (ssid_sessions), and the MD5 response is verified against
// MD5(challenge + decryptPassword(messenger_password)) — the same
// computation wtv-passport/messengerlogin.js performs for the box.
// Contact lists and display names persist in
// SessionStore/minisrv_internal_msn/messenger.json.
//
// PC login (optional, off by default): with "allow_pc_login": true in the
// msnserver config, a login with no live session falls back to the stored
// account files (SessionStore/accounts/*/*/user*.json): the account whose
// messenger_email@messenger_domain matches has its messenger_password
// decrypted with the server user_data_key and checked the same way. This
// lets a pre-Passport PC client (MSN Messenger 2.0-4.6, MSNP3 + MD5) sign
// in with a WebTV user's Messenger credentials. NOTE: with this on, anyone
// who can reach port 1863 can attempt password guesses against known
// addresses — the live-session requirement no longer gates login.
//
// Login alias: PC clients reject dotless addresses (user@HackTV), so a
// login typed with one local domain (domain_name) resolves to the same
// account saved under the other local domain (service_name) when no
// exact match exists. The saved identity stays canonical for presence
// and lists; only login resolution is aliased, and only between the two
// local domains (never peer or foreign domains).
//
// Federated login (optional, off by default): with
// "allow_federated_login": true on BOTH peered servers, a user whose
// address belongs to a peer can sign in at this server. This server
// asks the user's home server (AUTHREQ) for a one-time challenge
// (AUTHCHAL), relays it to the client, and passes the client's response
// back (AUTHVERIFY); the home server checks it against the stored
// password and, only on success, returns the user's lists (AUTHACK).
// Neither the password nor a crackable hash of it reaches the host, and
// repeated failures lock the account out of federated login for 15 min.
// Only the verified host may change that user's lists afterwards. The home server stays
// the owner of the lists: the host holds a session copy in memory and
// forwards every add/remove/rename back home to persist. A newer
// sign-in anywhere kicks the older session (KICK over the peer link).

const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
let CryptoJS = null;
try { CryptoJS = require('crypto-js'); } catch (e) { /* PC login unavailable without it */ }

class WTVMessenger {
    constructor(minisrv_config, service_name, wtvshared, sendToClient, netArg, ssid_sessions) {
        this.minisrv_config = minisrv_config;
        this.service_name = service_name;
        this.service_config = minisrv_config.services[service_name] || {};
        this.wtvshared = wtvshared;
        this.ssid_sessions = ssid_sessions || [];
        this.version = '0.3.8';
        this.debug = this.service_config.debug || false;

        this.port = this.service_config.port || 1863;
        this.sb_port = this.service_config.switchboard_port || 1864;
        // PC login: allow stored-account auth when no live box session exists
        this.allow_pc_login = this.service_config.allow_pc_login === true;
        // Federated login: allow peer-domain users to sign in here (and
        // answer AUTHREQ for our own users signing in at a peer). Both
        // sides must enable it; default off = v0.2.0 behavior.
        this.allow_federated_login = this.service_config.allow_federated_login === true;
        this.bind_host = this.service_config.bind_host || '0.0.0.0';
        // Host told to the box for switchboard connections (must be reachable by the box)
        // "service_ip" is a special value meaning minisrv_config.config.service_ip
        this.advertise_host = this.service_config.advertise_host || this.service_config.host || '127.0.0.1';
        if (this.advertise_host === 'service_ip') this.advertise_host = (minisrv_config.config || {}).service_ip || '127.0.0.1';

        // Live state
        this.online = new Map();       // email -> { socket, status, displayName }
        this.pending_logins = new Map(); // email -> socket awaiting USR MD5 S (newest attempt wins)
        this.ns_auth_timeout_ms = this.service_config.ns_auth_timeout_ms || 15000;
        this.sb_sessions = new Map();  // sessionId -> { id, cookie, participants: Map(email -> socket), pending: Map(email -> cookie) }
        this.next_sb_id = 1;

        // Permanent scanner IP blocks (optional, config-driven; empty = off).
        // Mirrors the BLOCKED_IPS / BLOCKED_IP_PREFIXES check app.js applies
        // in handleSocket() for WTVP ports — handler_handles_port modules run
        // their own listeners, so they must check for themselves. Config:
        //   "blocked_ips": ["203.0.113.9"],
        //   "blocked_ip_prefixes": ["203.0.113."]
        this.blocked_ips = new Set((this.service_config.blocked_ips || []).map(ip => String(ip)));
        this.blocked_ip_prefixes = (this.service_config.blocked_ip_prefixes || []).map(p => String(p));

        // Federation (server-to-server peering). Empty peers = single-server.
        this.peer_port = this.service_config.peer_port || 1865;
        this.peers = (this.service_config.peers || []).map(p => ({
            domains: (p.domains || []).map(d => String(d).toLowerCase()),
            host: p.host,
            port: p.port || 1865,
            secret: p.secret || '',
            _retryAttempt: 0,   // outbound reconnect backoff step
            _authWarned: false  // "auth rejected" warning already logged this streak
        })).filter(p => p.host && p.domains.length > 0);
        const cfg = minisrv_config.config || {};
        this.local_domains = [cfg.domain_name, cfg.service_name]
            .filter(Boolean).map(d => String(d).toLowerCase());

        // Peer-link abuse guards: a misconfigured peer (wrong secret,
        // wrong port, pointing at itself) must not spam either server.
        this.peer_retry_delays = [10000, 30000, 60000, 120000, 300000]; // outbound reconnect backoff, capped at 5 min
        this.peer_auth_timeout_ms = this.service_config.peer_auth_timeout_ms || 10000; // inbound peer must auth within this
        this.peer_auth_failures = new Map(); // ip -> { count, first } inbound AUTH failures
        this.peer_auth_fail_max = 10;        // failures inside the window -> temp-block
        this.peer_auth_fail_window_ms = 5 * 60 * 1000;
        this.peer_auth_block_ms = 5 * 60 * 1000;
        this.peer_blocked_until = new Map(); // ip -> timestamp (temp-blocked from peer port)

        // Startup sanity check on the peer config: warn loudly (not just
        // in debug) so a bad entry is obvious instead of a log flood.
        if (this.peer_port === this.port || this.peer_port === this.sb_port) {
            console.log(` * MSN: WARNING peer_port ${this.peer_port} collides with the NS/SB port — federation will not work`);
        }
        const claimedDomains = new Map();
        for (const peer of this.peers) {
            const label = `${peer.host}:${peer.port}`;
            if (!peer.secret) console.log(` * MSN: WARNING peer ${label} has no secret — peer auth will always fail`);
            if (!Number.isInteger(peer.port) || peer.port < 1 || peer.port > 65535) {
                console.log(` * MSN: WARNING peer ${label} has an invalid port`);
            }
            const loopback = ['127.0.0.1', 'localhost', '::1'].includes(String(peer.host).toLowerCase());
            if ((loopback || peer.host === this.advertise_host) && peer.port === this.peer_port) {
                console.log(` * MSN: WARNING peer ${label} points at this server's own peer port`);
            }
            for (const d of peer.domains) {
                if (this.local_domains.includes(d)) {
                    console.log(` * MSN: WARNING peer ${label} claims local domain "${d}" — routing will be confused`);
                } else if (claimedDomains.has(d)) {
                    console.log(` * MSN: WARNING domain "${d}" is claimed by two peers (${claimedDomains.get(d)} and ${label})`);
                } else {
                    claimedDomains.set(d, label);
                }
            }
        }
        this.peer_conns = new Map();      // peer object -> { socket, authed }
        this.remote_presence = new Map(); // email -> { status, displayName, peer }
        this.s2s_sessions = new Map();    // s2s sessionId -> local SB session

        // Federated login state
        this.fed_users = new Map();       // email -> session copy of a peer user's lists (+ home peer); never persisted locally
        this.pending_fed_auth = new Map();// reqId -> { socket, trid, email, peer, timer, stage } (host side)
        this.hosted_elsewhere = new Map();// local email -> peer currently hosting that user's session (set only after WE verified the password)
        this.home_auth = new Map();       // reqId -> { peer, email, pw, challenge, timer } (home side, awaiting AUTHVERIFY)
        this.fed_auth_failures = new Map();// local email -> { count, first } (home side brute-force guard)
        this.fed_auth_max_failures = 5;
        this.fed_auth_window_ms = 15 * 60 * 1000;
        this.max_list_entries = 1000;     // per contact list (FL/AL/BL/RL)
        // Client input limits (untrusted clients must not exhaust memory)
        this.max_line_length = 4096;      // one protocol command line
        this.max_msg_length = 8192;       // one MSG payload (MSN's own limit is ~1664)
        this.sb_idle_ms = 5 * 60 * 1000;  // reap switchboard sessions nobody joined
        this.valid_statuses = ['NLN', 'BSY', 'IDL', 'BRB', 'AWY', 'PHN', 'LUN', 'HDN'];

        // Persistent store: { users: { email: { serial, displayName, FL:{}, AL:{}, BL:{}, RL:{} } } }
        this.store = { users: {} };
        this.store_path = null;
        try {
            let base = null;
            try {
                if (wtvshared && typeof wtvshared.getAbsolutePath === 'function') {
                    base = wtvshared.getAbsolutePath(minisrv_config.config.SessionStore + path.sep + 'minisrv_internal_msn');
                }
            } catch (e) { base = null; }
            if (!base || typeof base !== 'string') {
                base = path.join(__dirname, '..', '..', 'SessionStore', 'minisrv_internal_msn');
            }
            fs.mkdirSync(base, { recursive: true });
            this.store_path = path.join(base, 'messenger.json');
            if (fs.existsSync(this.store_path)) {
                const parsed = JSON.parse(fs.readFileSync(this.store_path, 'utf8'));
                if (parsed && parsed.users) this.store = parsed;
            }
        } catch (e) {
            console.error(' * MSN: could not load messenger store:', e.message);
        }

        // NOTE: app.js calls .listen(port, bind_ip) on handler modules with
        // handler_handles_port — servers start there, not in the constructor.
    }

    listen(port, host = '0.0.0.0') {
        this.port = port || this.port;
        // Bind dual-stack (no host) for wildcard binds: on some Windows PCs
        // an explicit 0.0.0.0 bind fails EADDRINUSE invisibly while a
        // dual-stack bind on the same port works. A specific bind_ip from
        // app.js is still respected.
        this.bind_host = (host && host !== '0.0.0.0') ? host : undefined;
        this.startNotificationServer();
        this.startSwitchboardServer();
        if (this.peers.length > 0) {
            this.startPeerServer();
            for (const peer of this.peers) this.connectToPeer(peer);
        }
        return this.ns_server;
    }

    log(...args) {
        if (this.debug) console.log(' * MSN:', ...args);
    }

    cleanIP(socket) {
        return String((socket && socket.remoteAddress) || '').replace(/^::ffff:/, '');
    }

    isBlockedIP(ip) {
        return this.blocked_ips.has(ip) || this.blocked_ip_prefixes.some(p => ip.startsWith(p));
    }

    // Returns true (and drops the socket) when the peer is permanently blocked.
    dropIfBlocked(socket, label) {
        const ip = this.cleanIP(socket);
        if (ip && this.isBlockedIP(ip)) {
            this.log(`${label} BLOCKED IP dropped:`, ip);
            socket.destroy();
            return true;
        }
        return false;
    }

    saveStore() {
        if (!this.store_path) return;
        try {
            fs.writeFileSync(this.store_path, JSON.stringify(this.store, null, 2));
        } catch (e) {
            console.error(' * MSN: could not save messenger store:', e.message);
        }
    }

    getUser(email) {
        email = (email || '').toLowerCase();
        // Federated users signed in here keep a session copy of their
        // lists (owned by their home server); never write them to our store.
        const fed = this.fed_users.get(email);
        if (fed) return fed;
        if (!this.store.users[email]) {
            this.store.users[email] = { serial: 1, displayName: email, FL: {}, AL: {}, BL: {}, RL: {} };
        }
        return this.store.users[email];
    }

    // Non-creating user lookup (federated session copy first, then store).
    lookupUser(email) {
        email = (email || '').toLowerCase();
        return this.fed_users.get(email) || this.store.users[email] || null;
    }

    // After a list/display-name mutation: persist locally for our own
    // users, or forward the change to the home server for federated
    // users signed in here (home persists and replies LISTACK).
    forwardListAdd(email, list, target, name) {
        email = (email || '').toLowerCase();
        const fed = this.fed_users.get(email);
        if (fed && fed.home) this.peerSend(fed.home, `LISTADD ${email} ${list} ${target} ${this.b64e(name || target)}`);
        else this.saveStore();
    }

    forwardListRem(email, list, target) {
        email = (email || '').toLowerCase();
        const fed = this.fed_users.get(email);
        if (fed && fed.home) this.peerSend(fed.home, `LISTREM ${email} ${list} ${target}`);
        else this.saveStore();
    }

    forwardSetName(email, name) {
        email = (email || '').toLowerCase();
        const fed = this.fed_users.get(email);
        if (fed && fed.home) this.peerSend(fed.home, `SETNAME ${email} ${this.b64e(name)}`);
        else this.saveStore();
    }

    // Find a live minisrv session whose Messenger identity matches this email.
    findSessionByEmail(email) {
        const target = (email || '').toLowerCase();
        const sessions = this.ssid_sessions || [];
        for (const key of Object.keys(sessions)) {
            const s = sessions[key];
            if (!s || typeof s.getSessionData !== 'function') continue;
            try {
                const mEmail = s.getSessionData('messenger_email');
                const mDomain = s.getSessionData('messenger_domain');
                if (mEmail && mDomain && (`${mEmail}@${mDomain}`.toLowerCase() === target)) return s;
            } catch (e) { /* ignore broken session entries */ }
        }
        return null;
    }

    // PC login support: locate the stored account for an email by
    // scanning SessionStore/accounts/*/*/user*.json — the same files
    // WTVClientSessionData persists session data to. Returns
    // { email, password } (password still encrypted), or null. Never throws.
    findStoredAccountByEmail(email) {
        const target = (email || '').toLowerCase();
        try {
            let accounts_dir = null;
            try {
                if (this.wtvshared && typeof this.wtvshared.getAbsolutePath === 'function') {
                    accounts_dir = this.wtvshared.getAbsolutePath(this.minisrv_config.config.SessionStore + path.sep + 'accounts');
                }
            } catch (e) { accounts_dir = null; }
            if (!accounts_dir || typeof accounts_dir !== 'string') {
                accounts_dir = path.join(__dirname, '..', '..', 'SessionStore', 'accounts');
            }
            if (!fs.existsSync(accounts_dir)) return null;
            for (const ssid_dir of fs.readdirSync(accounts_dir)) {
                const ssid_path = path.join(accounts_dir, ssid_dir);
                let user_dirs;
                try {
                    if (!fs.lstatSync(ssid_path).isDirectory()) continue;
                    user_dirs = fs.readdirSync(ssid_path);
                } catch (e) { continue; }
                for (const user_dir of user_dirs) {
                    const user_path = path.join(ssid_path, user_dir);
                    let files;
                    try {
                        if (!fs.lstatSync(user_path).isDirectory()) continue;
                        files = fs.readdirSync(user_path);
                    } catch (e) { continue; }
                    for (const file of files) {
                        if (!/^user\d+\.json$/.test(file)) continue;
                        try {
                            const user_data = JSON.parse(fs.readFileSync(path.join(user_path, file), 'utf8'));
                            const mEmail = user_data.messenger_email;
                            const mDomain = user_data.messenger_domain;
                            if (mEmail && mDomain && (`${mEmail}@${mDomain}`.toLowerCase() === target)) {
                                return { email: target, password: user_data.messenger_password || null };
                            }
                        } catch (e) { /* skip unreadable/corrupt user files */ }
                    }
                }
            }
        } catch (e) {
            console.error(' * MSN: stored account lookup error:', e.message);
        }
        return null;
    }

    // Decrypt a stored messenger_password the same way
    // WTVClientSessionData.decryptPassword does (AES, server user_data_key).
    decryptStoredPassword(crypt) {
        try {
            if (!CryptoJS || !crypt) return null;
            const key = this.minisrv_config && this.minisrv_config.config && this.minisrv_config.config.keys && this.minisrv_config.config.keys.user_data_key;
            if (!key) return null;
            const pw = CryptoJS.AES.decrypt(crypt, key).toString(CryptoJS.enc.Utf8);
            return pw || null;
        } catch (e) {
            return null;
        }
    }

    // Resolve a login email to the account that should authenticate it.
    // Exact identity first (live session, then stored account for PC
    // login). If the typed address uses one local domain but the account
    // was saved under the other local domain, resolve to the saved
    // identity — PC clients reject dotless addresses (user@HackTV), so
    // their users type the domain_name form. Returns
    // { email: canonicalEmail, session: liveSession|null, plainPw } or null.
    // allowStored gates the stored-account fallback (PC login); the
    // federated-login AUTHREQ handler passes true when federated login
    // is enabled so home accounts resolve the same way.
    findAccountForLogin(email, allowStored = this.allow_pc_login) {
        const target = (email || '').toLowerCase();
        const at = target.lastIndexOf('@');
        if (at < 1) return null;
        const userPart = target.slice(0, at);
        const domainPart = target.slice(at + 1);

        const fromSession = (session, canonical) => {
            let plainPw = null;
            try {
                plainPw = session.decryptPassword(session.getSessionData('messenger_password'));
            } catch (e) {
                console.error(' * MSN: password decrypt error:', e.message);
            }
            return { email: canonical, session, plainPw };
        };
        const fromStored = (canonical) => {
            const stored = this.findStoredAccountByEmail(canonical);
            if (!stored) return null;
            return { email: canonical, session: null, plainPw: this.decryptStoredPassword(stored.password) };
        };

        // 1) exact identity: live session, then stored account (PC login)
        let session = this.findSessionByEmail(target);
        if (session) return fromSession(session, target);
        if (allowStored) {
            const acct = fromStored(target);
            if (acct) return acct;
        }

        // 2) alias: same username under the other local domain
        if (this.local_domains.includes(domainPart)) {
            for (const alt of this.local_domains) {
                if (alt === domainPart) continue;
                const altEmail = `${userPart}@${alt}`;
                session = this.findSessionByEmail(altEmail);
                if (session) return fromSession(session, altEmail);
                if (allowStored) {
                    const acct = fromStored(altEmail);
                    if (acct) return acct;
                }
            }
        }
        return null;
    }

    md5(str) {
        return crypto.createHash('md5').update(str).digest('hex');
    }

    send(socket, line) {
        try {
            if (socket && !socket.destroyed) socket.write(line + '\r\n');
        } catch (e) { /* socket going away is normal */ }
        this.log('SRV <<', line);
    }

    // Split a socket's incoming data into CRLF-terminated lines.
    // MSNP payloads (MSG) carry a byte count; handled by the caller via state.
    attachLineReader(socket, onLine) {
        socket._msnBuffer = Buffer.alloc(0);
        socket.on('data', (chunk) => {
            try {
                socket._msnBuffer = Buffer.concat([socket._msnBuffer, chunk]);
                while (true) {
                    // If we're mid-payload (MSG body), wait for the full payload
                    if (socket._msnPayloadNeeded > 0) {
                        if (socket._msnBuffer.length < socket._msnPayloadNeeded) break;
                        const payload = socket._msnBuffer.slice(0, socket._msnPayloadNeeded);
                        socket._msnBuffer = socket._msnBuffer.slice(socket._msnPayloadNeeded);
                        socket._msnPayloadNeeded = 0;
                        const pending = socket._msnPendingMsg;
                        socket._msnPendingMsg = null;
                        if (pending) pending(payload);
                        continue;
                    }
                    const idx = socket._msnBuffer.indexOf('\r\n');
                    if (idx === -1) {
                        // Runaway client: a command line never ends
                        if (socket._msnBuffer.length > this.max_line_length) {
                            this.log('BOX line too long, dropping', socket.remoteAddress);
                            socket.destroy();
                        }
                        break;
                    }
                    if (idx > this.max_line_length) {
                        this.log('BOX line too long, dropping', socket.remoteAddress);
                        socket.destroy();
                        break;
                    }
                    const line = socket._msnBuffer.slice(0, idx).toString('latin1');
                    socket._msnBuffer = socket._msnBuffer.slice(idx + 2);
                    if (line.length === 0) continue;
                    this.log('BOX >>', line);
                    onLine(line);
                }
            } catch (e) {
                console.error(' * MSN: data handler error:', e.message);
            }
        });
    }

    // ---------------- Notification Server (login, lists, presence) ----------------

    // Listen with retries: a just-stopped process (e.g. the sniffer) can leave
    // the port in TIME_WAIT cooldown briefly, which looks like EADDRINUSE.
    listenWithRetry(server, port, host, label, retries = 90) {
        let done = false;
        server.once('listening', () => {
            done = true;
            server.on('error', (err) => console.error(` * MSN: ${label} server error:`, err.message));
            console.log(` * MSN: ${label} server listening on ${host || 'all interfaces'}:${port}`);
        });
        const attempt = (left) => {
            if (done) return;
            const onError = (err) => {
                if (err.code === 'EADDRINUSE' && left > 0) {
                    this.log(`${label}: port ${port} busy, retrying in 2s (${left} left)`);
                    setTimeout(() => attempt(left - 1), 2000);
                } else {
                    console.error(` * MSN: ${label} server error:`, err.message);
                }
            };
            server.once('error', onError);
            server.listen(port, host);
        };
        attempt(retries);
    }

    startNotificationServer() {
        this.ns_server = net.createServer((socket) => {
            try { socket.setKeepAlive(true, 30000); } catch (e) {}
            if (this.dropIfBlocked(socket, 'NS')) return;
            socket._msn = { email: null, challenge: null, session: null, status: null, authed: false };
            socket.setTimeout(this.ns_auth_timeout_ms, () => {
                if (!socket._msn.authed) { this.log('NS auth timeout, closing unauthenticated socket'); socket.destroy(); }
            });
            this.log('NS CONNECT from', socket.remoteAddress);
            this.attachLineReader(socket, (line) => this.handleNSLine(socket, line));
            socket.on('close', () => this.handleNSDisconnect(socket));
            socket.on('error', (err) => this.log('NS socket error:', err.message));
        });
        this.listenWithRetry(this.ns_server, this.port, this.bind_host, 'Notification');
    }

    handleNSDisconnect(socket) {
        const st = socket._msn;
        if (st && st.email && this.pending_logins.get(st.email) === socket) this.pending_logins.delete(st.email);
        if (st && st.email && this.online.get(st.email) && this.online.get(st.email).socket === socket) {
            this.online.delete(st.email);
            this.broadcastPresence(st.email, 'FLN');
            // Federated user: discard the session copy of their lists
            this.fed_users.delete(st.email);
            this.log('NS DISCONNECT (was online):', st.email);
        } else {
            this.log('NS DISCONNECT');
        }
        // Drop a federated login still in progress on this connection
        // (if the home server is already verifying, keep the entry so its
        // AUTHACK can release the hosting grant; the timer cleans up)
        if (st && st.fedReqId) {
            const pend = this.pending_fed_auth.get(st.fedReqId);
            if (pend && pend.stage !== 'verify') {
                clearTimeout(pend.timer);
                this.pending_fed_auth.delete(st.fedReqId);
            }
            st.fedReqId = null;
        }
    }

    // Complete a successful login (local, PC or federated).
    finishLogin(socket, trid) {
        const st = socket._msn;
        st.authed = true;
        socket.setTimeout(0);
        if (this.pending_logins.get(st.email) === socket) this.pending_logins.delete(st.email);
        st.fedReqId = null;
        const user = this.getUser(st.email);
        // If this account is already online elsewhere, kick the old connection
        const existing = this.online.get(st.email);
        if (existing && existing.socket !== socket) {
            this.send(existing.socket, 'OUT');
            existing.socket.end();
        }
        // If one of our users was hosted on a peer, kick that session
        const hostedAt = this.hosted_elsewhere.get(st.email);
        if (hostedAt) {
            this.peerSend(hostedAt, `KICK ${st.email}`);
            this.hosted_elsewhere.delete(st.email);
        }
        this.online.set(st.email, { socket, status: 'HDN', displayName: user.displayName });
        this.send(socket, `USR ${trid} OK ${st.email} ${user.displayName} 1 0`);
    }

    // Abort a federated login in progress (host side).
    failFedAuth(reqId, reason, trid) {
        const pend = this.pending_fed_auth.get(reqId);
        if (!pend) return;
        this.pending_fed_auth.delete(reqId);
        clearTimeout(pend.timer);
        this.log('USR: federated login failed for', pend.email, '(' + reason + ')');
        if (pend.socket._msn) pend.socket._msn.fedReqId = null;
        this.send(pend.socket, `911 ${trid || pend.trid}`);
        pend.socket.end();
    }

    handleNSLine(socket, line) {
        const parts = line.split(' ');
        const cmd = parts[0];
        const trid = parts[1] || '0';
        const st = socket._msn;

        switch (cmd) {
            case 'VER': {
                // Reply with a protocol the client actually offered:
                // MSNP3 if listed, else MSNP4 (our dialect covers both).
                const offered = parts.slice(2);
                const proto = offered.includes('MSNP3') ? 'MSNP3'
                    : (offered.includes('MSNP4') ? 'MSNP4' : 'MSNP3');
                this.send(socket, `VER ${trid} ${proto}`);
                break;
            }

            case 'INF':
                this.send(socket, `INF ${trid} MD5`);
                break;

            case 'CVR':
            case 'CVQ': {
                // Echo the client's own version as "recommended" so old PC
                // clients (MSN 2.0-4.6) don't read a higher recommended
                // version as a forced upgrade and disconnect with a
                // "not compatible" error. Minimum stays 1.0.0000.
                const clientVer = /^\d+\.\d+\.\d+$/.test(parts[7] || '') ? parts[7] : '1.0.0000';
                this.send(socket, `${cmd} ${trid} ${clientVer} ${clientVer} 1.0.0000 http://messenger.msn.com http://messenger.msn.com`);
                break;
            }

            case 'USR': {
                if (parts[3] === 'I') {
                    if (st.authed || st.fedReqId) return; // one login per connection
                    const email = (parts[4] || '').toLowerCase();
                    const acct = this.findAccountForLogin(email);
                    if (!acct || !acct.plainPw) {
                        // Federated login: the address belongs to a peer.
                        // The home server issues the challenge and checks
                        // the client's response itself; we only relay.
                        // Neither the password nor a hash we could replay
                        // or crack ever comes back to us.
                        const peer = (this.allow_federated_login && this.isValidEmail(email)) ? this.peerForEmail(email) : null;
                        if (peer) {
                            const reqId = crypto.randomBytes(8).toString('hex');
                            const timer = setTimeout(() => this.failFedAuth(reqId, 'timeout'), 15000);
                            this.pending_fed_auth.set(reqId, { socket, trid, email, peer, timer, stage: 'chal' });
                            st.fedReqId = reqId;
                            if (!this.peerSend(peer, `AUTHREQ ${reqId} ${email}`)) {
                                clearTimeout(timer);
                                this.pending_fed_auth.delete(reqId);
                                this.log('USR: peer link down, federated login unavailable for', email);
                                this.send(socket, `911 ${trid}`);
                                socket.end();
                            }
                            return;
                        }
                        this.log('USR: no live minisrv session for', email);
                        this.send(socket, `911 ${trid}`);
                        socket.end();
                        return;
                    }
                    // No challenge rate limit: Viewer 2.8 reconnect spam was
                    // a client-side disconnected-retry latch, fixed in the
                    // Viewer. Pending-login supersede below handles stale sockets.
                    if (acct.email !== email) this.log('USR: login alias', email, '->', acct.email);
                    if (!acct.session) this.log('USR: PC login (stored account, no live session) for', acct.email);
                    const olderPending = this.pending_logins.get(acct.email);
                    if (olderPending && olderPending !== socket) {
                        this.log('USR: superseding stale pending login for', acct.email);
                        olderPending.destroy();
                    }
                    this.pending_logins.set(acct.email, socket);
                    st.email = acct.email; // canonical saved identity
                    st.session = acct.session; // null for PC logins
                    st.expectedPw = acct.plainPw;
                    st.challenge = String(crypto.randomInt(100000000, 1000000000));
                    this.send(socket, `USR ${trid} MD5 S ${st.challenge}`);
                } else if (parts[3] === 'S') {
                    if (st.authed) return;
                    // Federated login: hand the client's response to the
                    // home server, which alone knows the password.
                    if (st.fedReqId) {
                        const reqId = st.fedReqId;
                        const pend = this.pending_fed_auth.get(reqId);
                        const response = (parts[4] || '').toLowerCase();
                        if (!pend || pend.stage !== 'chalsent' || !/^[0-9a-f]{32}$/.test(response)) {
                            this.failFedAuth(reqId, 'bad response', trid);
                            return;
                        }
                        pend.stage = 'verify';
                        pend.trid = trid;
                        if (!this.peerSend(pend.peer, `AUTHVERIFY ${reqId} ${response}`)) {
                            this.failFedAuth(reqId, 'peer link down');
                        }
                        return;
                    }
                    let expected = null;
                    try {
                        if (st.expectedPw && st.challenge) expected = this.md5(st.challenge + st.expectedPw);
                    } catch (e) {
                        console.error(' * MSN: password check error:', e.message);
                    }
                    st.expectedPw = null;
                    st.challenge = null; // one response per challenge
                    if (!expected || !this.safeEqual((parts[4] || '').toLowerCase(), expected)) {
                        if (this.pending_logins.get(st.email) === socket) this.pending_logins.delete(st.email);
                        this.log('USR: MD5 mismatch for', st.email);
                        this.send(socket, `911 ${trid}`);
                        socket.end();
                        return;
                    }
                    this.finishLogin(socket, trid);
                }
                break;
            }

            case 'SYN': {
                if (!st.authed) return;
                const user = this.getUser(st.email);
                // MSNP3 sync sequence: SYN, GTC, BLP, then LST for
                // FL/AL/BL/RL — all sharing the SYN TrID. Real PC clients
                // wait for the full sequence; the box tolerates less.
                this.send(socket, `SYN ${trid} ${user.serial}`);
                this.send(socket, `GTC ${trid} ${user.serial} A`);
                this.send(socket, `BLP ${trid} ${user.serial} AL`);
                for (const listName of ['FL', 'AL', 'BL', 'RL']) {
                    const entries = Object.entries(user[listName]);
                    if (entries.length === 0) {
                        this.send(socket, `LST ${trid} ${listName} ${user.serial} 0 0`);
                    } else {
                        entries.forEach(([email, name], i) => {
                            this.send(socket, `LST ${trid} ${listName} ${user.serial} ${i + 1} ${entries.length} ${email} ${name}`);
                        });
                    }
                }
                break;
            }

            case 'REA': {
                if (!st.authed) return;
                const target = (parts[2] || '').toLowerCase();
                // Names reach other users' connections: one clean token
                const newName = this.cleanName(parts.slice(3).join(' '), target);
                if (!this.isValidEmail(target)) { this.send(socket, `201 ${trid}`); return; }
                const user = this.getUser(st.email);
                if (target === st.email) {
                    user.displayName = newName;
                    const onl = this.online.get(st.email);
                    if (onl) onl.displayName = newName;
                } else if (user.FL[target] !== undefined) {
                    user.FL[target] = newName;
                }
                user.serial++;
                if (target === st.email) this.forwardSetName(st.email, newName);
                else if (user.FL[target] !== undefined) this.forwardListAdd(st.email, 'FL', target, newName);
                else if (!this.fed_users.has(st.email)) this.saveStore();
                this.send(socket, `REA ${trid} ${user.serial} ${target} ${newName}`);
                // Federation: push the new display name to peers
                if (target === st.email && this.peers.length > 0 && this.online.has(st.email)) {
                    for (const peer of this.peers) {
                        this.peerSend(peer, `PRESENCE ${st.email} NLN ${this.b64e(newName)}`);
                    }
                }
                break;
            }

            case 'CHG': {
                if (!st.authed) return;
                const status = parts[2] || 'NLN';
                if (!this.valid_statuses.includes(status)) { this.send(socket, `201 ${trid}`); return; }
                const firstStatus = !st.status;
                st.status = status;
                const onl = this.online.get(st.email);
                if (onl) onl.status = status;
                this.send(socket, `CHG ${trid} ${status} 0`);
                if (firstStatus) {
                    // Initial presence: tell the box which of its contacts are online
                    const user = this.getUser(st.email);
                    for (const email of Object.keys(user.FL)) {
                        const c = this.online.get(email);
                        if (c && c.status && c.status !== 'HDN' && !this.isBlockedBy(email, st.email)) {
                            this.send(socket, `ILN ${trid} ${c.status} ${email} ${c.displayName}`);
                            continue;
                        }
                        // Remote (federated) contacts
                        const r = this.remote_presence.get(email);
                        if (r) {
                            this.send(socket, `ILN ${trid} NLN ${email} ${r.displayName}`);
                        }
                    }
                }
                this.broadcastPresence(st.email, status === 'HDN' ? 'FLN' : 'NLN');
                break;
            }

            case 'ADD': {
                if (!st.authed) return;
                const listName = parts[2];
                const target = (parts[3] || '').toLowerCase();
                const name = this.cleanName(parts.slice(4).join(' '), target);
                if (!['FL', 'AL', 'BL'].includes(listName)) return;
                if (!this.isValidEmail(target)) { this.send(socket, `201 ${trid}`); return; }
                const user = this.getUser(st.email);
                if (user[listName][target] === undefined && Object.keys(user[listName]).length >= this.max_list_entries) {
                    this.send(socket, `210 ${trid}`); // list full
                    return;
                }
                user[listName][target] = name;
                user.serial++;
                this.forwardListAdd(st.email, listName, target, name);
                this.send(socket, `ADD ${trid} ${listName} ${user.serial} ${target} ${name}`);
                if (listName === 'FL') {
                    // Remote (federated) target: ask the peer to record the
                    // reverse-list entry; presence arrives via the peer link.
                    const peer = this.peerForEmail(target);
                    if (peer) {
                        this.peerSend(peer, `ADDREQ ${st.email} ${target} ${this.b64e(user.displayName)}`);
                        const tOnl2 = this.online.get(target);
                        const r = this.remote_presence.get(target);
                        if (tOnl2 && tOnl2.status && tOnl2.status !== 'HDN') this.send(socket, `ILN ${trid} ${tOnl2.status} ${target} ${tOnl2.displayName}`);
                        else if (r) this.send(socket, `ILN ${trid} NLN ${target} ${r.displayName}`);
                        break;
                    }
                    // Reverse list: target sees us in their RL. Only our
                    // own users get a stored record (no junk entries for
                    // arbitrary outside addresses), and RL is capped too.
                    const tUser = this.isLocalEmail(target) ? this.getUser(target) : this.lookupUser(target);
                    if (tUser && tUser.RL[st.email] === undefined && Object.keys(tUser.RL).length < this.max_list_entries) {
                        tUser.RL[st.email] = user.displayName;
                        tUser.serial++;
                        this.forwardListAdd(target, 'RL', st.email, user.displayName);
                        const tOnl = this.online.get(target);
                        if (tOnl) this.send(tOnl.socket, `ADD 0 RL ${tUser.serial} ${st.email} ${user.displayName}`);
                    }
                    // If target is online (and hasn't blocked us), send their presence
                    const tOnl = this.online.get(target);
                    if (tOnl && tOnl.status && tOnl.status !== 'HDN' && !this.isBlockedBy(target, st.email)) {
                        this.send(socket, `ILN ${trid} ${tOnl.status} ${target} ${tOnl.displayName}`);
                    }
                }
                break;
            }

            case 'REM': {
                if (!st.authed) return;
                const listName = parts[2];
                const target = (parts[3] || '').toLowerCase();
                if (!['FL', 'AL', 'BL', 'RL'].includes(listName)) return;
                if (!this.isValidEmail(target)) { this.send(socket, `201 ${trid}`); return; }
                const user = this.getUser(st.email);
                delete user[listName][target];
                user.serial++;
                this.forwardListRem(st.email, listName, target);
                this.send(socket, `REM ${trid} ${listName} ${user.serial} ${target}`);
                if (listName === 'FL') {
                    // Remote (federated) target: tell the peer to drop the
                    // reverse-list entry; show them offline locally.
                    const peer = this.peerForEmail(target);
                    if (peer) {
                        this.peerSend(peer, `REMREQ ${st.email} ${target}`);
                        if (this.remote_presence.has(target) || this.online.has(target)) this.send(socket, `FLN ${target}`);
                        break;
                    }
                    const tUser = this.lookupUser(target);
                    if (tUser && tUser.RL[st.email] !== undefined) {
                        delete tUser.RL[st.email];
                        tUser.serial++;
                        this.forwardListRem(target, 'RL', st.email);
                        const tOnl = this.online.get(target);
                        if (tOnl) this.send(tOnl.socket, `REM 0 RL ${tUser.serial} ${st.email}`);
                    }
                    if (this.online.has(target)) this.send(socket, `FLN ${target}`);
                }
                break;
            }

            case 'BLP':
                // Block-list policy — accept and echo (we use FL-based visibility)
                this.send(socket, `BLP ${trid} ${parts[2] || 'AL'}`);
                break;

            case 'GTC':
                this.send(socket, `GTC ${trid} ${parts[2] || 'A'}`);
                break;

            case 'PNG':
                this.send(socket, 'QNG 60'); // PNG has no TrID; QNG carries ping interval seconds
                break;

            case 'XFR': {
                if (!st.authed) return;
                if (parts[2] === 'SB') {
                    const sb = this.createSBSession();
                    sb.pending.set(st.email, sb.cookie);
                    this.send(socket, `XFR ${trid} SB ${this.advertise_host}:${this.sb_port} CKI ${sb.cookie}`);
                }
                break;
            }

            case 'OUT':
                socket.end();
                break;

            default:
                this.log('NS: unhandled command', cmd);
                break;
        }
    }

    isBlockedBy(ownerEmail, otherEmail) {
        const owner = this.lookupUser(ownerEmail);
        return !!(owner && owner.BL[(otherEmail || '').toLowerCase()] !== undefined);
    }

    // ---------------- Federation helpers ----------------

    emailDomain(email) {
        const parts = String(email || '').toLowerCase().split('@');
        return parts.length > 1 ? parts[parts.length - 1] : '';
    }

    peerForEmail(email) {
        const domain = this.emailDomain(email);
        if (!domain || this.local_domains.includes(domain)) return null;
        return this.peers.find(p => p.domains.includes(domain)) || null;
    }

    isRemoteEmail(email) {
        return !!this.peerForEmail(email);
    }

    b64e(str) {
        return Buffer.from(String(str || ''), 'utf8').toString('base64');
    }

    b64d(str) {
        try { return Buffer.from(String(str || ''), 'base64').toString('utf8'); }
        catch (e) { return ''; }
    }

    // ---------------- Peer input validation ----------------

    isLocalEmail(email) {
        return this.local_domains.includes(this.emailDomain(email));
    }

    isValidEmail(email) {
        return typeof email === 'string' && email.length <= 129 &&
            /^[^\s@\x00-\x1f]{1,64}@[a-z0-9.-]{1,64}$/i.test(email);
    }

    // Display names from peers are written straight into client protocol
    // lines: strip control characters (no CR/LF injection), keep them a
    // single token (MSNP names are URL-encoded) and cap the length.
    cleanName(name, fallback) {
        const s = String(name || '').replace(/[\x00-\x1f\x7f]/g, '').replace(/ /g, '%20').slice(0, 387);
        return s || fallback;
    }


    safeEqual(a, b) {
        const ba = Buffer.from(String(a || ''));
        const bb = Buffer.from(String(b || ''));
        return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
    }

    // Sanitize a contact list received from a peer (federated login).
    cleanList(obj) {
        const out = {};
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
        let n = 0;
        for (const [k, v] of Object.entries(obj)) {
            if (n >= this.max_list_entries) break;
            const email = String(k).toLowerCase();
            if (!this.isValidEmail(email)) continue;
            out[email] = this.cleanName(v, email);
            n++;
        }
        return out;
    }

    // Federated login brute-force guard (per account, home side).
    fedAuthLocked(email) {
        const f = this.fed_auth_failures.get(email);
        if (!f) return false;
        if (Date.now() - f.first > this.fed_auth_window_ms) {
            this.fed_auth_failures.delete(email);
            return false;
        }
        return f.count >= this.fed_auth_max_failures;
    }

    fedAuthFailed(email) {
        const now = Date.now();
        const f = this.fed_auth_failures.get(email);
        if (!f || now - f.first > this.fed_auth_window_ms) this.fed_auth_failures.set(email, { count: 1, first: now });
        else f.count++;
    }

    // Notify everyone who has `email` in their FL (and isn't blocked by them)
    broadcastPresence(email, kind) {
        const onl = this.online.get(email);
        for (const [otherEmail, other] of this.online.entries()) {
            if (otherEmail === email) continue;
            const otherUser = this.lookupUser(otherEmail);
            if (!otherUser || otherUser.FL[email] === undefined) continue;
            if (this.isBlockedBy(email, otherEmail)) continue;
            if (kind === 'FLN') {
                this.send(other.socket, `FLN ${email}`);
            } else if (onl && onl.status && onl.status !== 'HDN') {
                this.send(other.socket, `NLN ${onl.status} ${email} ${onl.displayName}`);
            }
        }
        // Federation: tell peers (they filter by their users' FL lists)
        if (this.peers.length > 0) {
            const name = onl ? onl.displayName : (this.lookupUser(email) || {}).displayName || email;
            for (const peer of this.peers) {
                this.peerSend(peer, `PRESENCE ${email} ${kind === 'FLN' ? 'FLN' : 'NLN'} ${this.b64e(name)}`);
            }
        }
    }

    // A remote user's presence changed (from a peer): notify local users
    // who have them in FL, and keep stored FL display names current.
    applyRemotePresence(email, kind, displayName, peer) {
        email = (email || '').toLowerCase();
        // Authenticated peers are trusted to speak for any user (a peer
        // may host users from other servers). PRESENCE alone never grants
        // hosting of OUR users: that needs AUTHVERIFY.
        if (!this.isValidEmail(email)) {
            this.log('PEER: ignoring presence for', email, 'from', peer.host);
            return;
        }
        displayName = displayName ? this.cleanName(displayName, email) : '';
        if (kind === 'FLN') {
            const r = this.remote_presence.get(email);
            if (!r || r.peer === peer) this.remote_presence.delete(email);
        } else {
            this.remote_presence.set(email, { status: 'NLN', displayName: displayName || email, peer });
        }
        // One of OUR users signed out at the peer hosting them
        if (kind === 'FLN' && this.isLocalEmail(email) && this.hosted_elsewhere.get(email) === peer) {
            this.hosted_elsewhere.delete(email);
        }
        // A peer user now signed in HERE (federated login): their home
        // server's FLN for the session it just kicked is stale; ignore it.
        if (kind === 'FLN' && this.fed_users.has(email) && this.online.has(email)) return;
        let storeChanged = false;
        for (const [otherEmail, other] of this.online.entries()) {
            const otherUser = this.lookupUser(otherEmail);
            if (!otherUser || otherUser.FL[email] === undefined) continue;
            if (displayName && otherUser.FL[email] !== displayName) {
                otherUser.FL[email] = displayName;
                if (this.fed_users.has(otherEmail)) this.forwardListAdd(otherEmail, 'FL', email, displayName);
                else storeChanged = true;
            }
            if (kind === 'FLN') {
                this.send(other.socket, `FLN ${email}`);
            } else {
                this.send(other.socket, `NLN NLN ${email} ${displayName || email}`);
            }
        }
        if (storeChanged) this.saveStore();
    }

    // ---------------- Switchboard Server (chat sessions) ----------------

    createSBSession() {
        const id = this.next_sb_id++;
        const cookie = crypto.randomBytes(8).toString('hex');
        const sb = { id, cookie, participants: new Map(), pending: new Map() };
        this.sb_sessions.set(id, sb);
        // Reap sessions nobody ever joined (e.g. a client spamming XFR)
        const reaper = setTimeout(() => {
            if (sb.participants.size > 0 || this.sb_sessions.get(id) !== sb) return;
            this.sb_sessions.delete(id);
            if (sb.remote) {
                this.s2s_sessions.delete(sb.remote.sessId);
                sb.remote = null;
            }
        }, this.sb_idle_ms);
        if (reaper.unref) reaper.unref();
        return sb;
    }

    findSBByCookie(email, cookie) {
        for (const sb of this.sb_sessions.values()) {
            if (sb.pending.get(email) === cookie) return sb;
        }
        return null;
    }

    startSwitchboardServer() {
        this.sb_server = net.createServer((socket) => {
            if (this.dropIfBlocked(socket, 'SB')) return;
            socket._sb = { email: null, session: null };
            this.log('SB CONNECT from', socket.remoteAddress);
            this.attachLineReader(socket, (line) => this.handleSBLine(socket, line));
            socket.on('close', () => this.handleSBDisconnect(socket));
            socket.on('error', (err) => this.log('SB socket error:', err.message));
        });
        this.listenWithRetry(this.sb_server, this.sb_port, this.bind_host, 'Switchboard');
    }

    handleSBDisconnect(socket) {
        const st = socket._sb;
        if (st && st.session && st.email) {
            const sb = st.session;
            st.session.participants.delete(st.email);
            for (const other of st.session.participants.values()) {
                this.send(other, `BYE ${st.email}`);
            }
            // Federation: close the cross-server link (once — clear first)
            if (sb.remote) {
                const remote = sb.remote;
                sb.remote = null;
                this.s2s_sessions.delete(remote.sessId);
                this.peerSend(remote.peer, `CHATCLOSE ${remote.sessId} ${st.email}`);
            }
            if (st.session.participants.size === 0) this.sb_sessions.delete(st.session.id);
            this.log('SB DISCONNECT:', st.email);
        }
    }

    handleSBLine(socket, line) {
        const parts = line.split(' ');
        const cmd = parts[0];
        const trid = parts[1] || '0';
        const st = socket._sb;

        switch (cmd) {
            case 'USR': {
                // USR trid email cookie — the session creator joining their switchboard
                const email = (parts[2] || '').toLowerCase();
                const cookie = parts[3] || '';
                const sb = this.findSBByCookie(email, cookie);
                if (!sb) {
                    this.log('SB USR: no session for cookie');
                    socket.end();
                    return;
                }
                sb.pending.delete(email);
                sb.participants.set(email, socket);
                st.email = email;
                st.session = sb;
                const user = this.getUser(email);
                this.send(socket, `USR ${trid} OK ${email} ${user.displayName}`);
                break;
            }

            case 'ANS': {
                // ANS trid email cookie sessionId — invited user answering a ring
                const email = (parts[2] || '').toLowerCase();
                const cookie = parts[3] || '';
                const sessionId = parseInt(parts[4], 10);
                const sb = this.sb_sessions.get(sessionId);
                if (!sb || sb.pending.get(email) !== cookie) {
                    this.log('SB ANS: bad session/cookie');
                    socket.end();
                    return;
                }
                sb.pending.delete(email);
                // Tell the answerer who is already here (including a
                // federated remote participant, if this session has one)
                const existing = [...sb.participants.keys()];
                if (sb.remote) existing.push(sb.remote.remoteEmail);
                existing.forEach((pEmail, i) => {
                    const pUser = this.lookupUser(pEmail) || { displayName: pEmail };
                    const rName = this.remote_presence.get(pEmail);
                    this.send(socket, `IRO ${trid} ${i + 1} ${existing.length} ${pEmail} ${rName ? rName.displayName : pUser.displayName}`);
                });
                sb.participants.set(email, socket);
                st.email = email;
                st.session = sb;
                const user = this.getUser(email);
                this.send(socket, `ANS ${trid} OK`);
                // Tell everyone else the new participant joined
                for (const [pEmail, pSocket] of sb.participants.entries()) {
                    if (pEmail !== email) this.send(pSocket, `JOI ${email} ${user.displayName}`);
                }
                // Federation: tell the peer its user joined the session
                if (sb.remote) {
                    this.peerSend(sb.remote.peer, `CHATJOIN ${sb.remote.sessId} ${email} ${this.b64e(user.displayName)}`);
                }
                break;
            }

            case 'CAL': {
                // CAL trid targetEmail — invite someone into this switchboard
                if (!st.session || !st.email) return;
                const target = (parts[2] || '').toLowerCase();
                const sb = st.session;
                const tOnl = this.online.get(target);
                // Remote target: a peer-domain user, or one of our users
                // currently hosted on a peer (federated login). A target
                // online HERE (incl. hosted federated users) stays local.
                let peer = this.peerForEmail(target);
                if (!peer && !tOnl) {
                    const r = this.remote_presence.get(target);
                    if (r) peer = r.peer;
                }
                if (peer && !tOnl) {
                    if (sb.remote) {
                        this.send(socket, `217 ${trid}`); // one remote link per session
                        return;
                    }
                    if (!this.remote_presence.has(target)) {
                        this.send(socket, `217 ${trid}`); // contact not online
                        return;
                    }
                    const sessId = crypto.randomBytes(8).toString('hex');
                    sb.remote = { peer, sessId, remoteEmail: target, localEmail: st.email };
                    sb.pendingCal = { socket, trid };
                    this.s2s_sessions.set(sessId, sb);
                    const caller = this.getUser(st.email);
                    this.peerSend(peer, `CHATOPEN ${sessId} ${st.email} ${target} ${this.b64e(caller.displayName)}`);
                    setTimeout(() => {
                        if (sb.pendingCal) {
                            sb.pendingCal = null;
                            sb.remote = null;
                            this.s2s_sessions.delete(sessId);
                            this.send(socket, `217 ${trid}`);
                        }
                    }, 15000);
                    return;
                }
                if (!tOnl) {
                    this.send(socket, `217 ${trid}`); // contact not online
                    return;
                }
                const cookie = crypto.randomBytes(8).toString('hex');
                sb.pending.set(target, cookie);
                this.send(socket, `CAL ${trid} RINGING ${sb.id}`);
                const caller = this.getUser(st.email);
                this.send(tOnl.socket, `RNG ${sb.id} ${this.advertise_host}:${this.sb_port} CKI ${cookie} ${st.email} ${caller.displayName}`);
                break;
            }

            case 'MSG': {
                // MSG trid A|N|D length \r\n <payload>
                if (!st.session || !st.email) return;
                const ackFlag = parts[2] || 'N';
                const length = parseInt(parts[3], 10) || 0;
                if (length < 0 || length > this.max_msg_length) {
                    this.log('SB MSG too large, dropping', st.email, length);
                    socket.destroy();
                    return;
                }
                socket._msnPayloadNeeded = length;
                socket._msnPendingMsg = (payload) => {
                    const sender = this.getUser(st.email);
                    for (const [pEmail, pSocket] of st.session.participants.entries()) {
                        if (pEmail === st.email) continue;
                        try {
                            pSocket.write(`MSG ${st.email} ${sender.displayName} ${payload.length}\r\n`);
                            pSocket.write(payload);
                        } catch (e) { /* participant going away */ }
                    }
                    // Federation: relay to the peer server for its participant
                    if (st.session.remote) {
                        this.peerSend(st.session.remote.peer,
                            `CHATMSG ${st.session.remote.sessId} ${st.email} ${payload.toString('base64')}`);
                    }
                    this.log('SB MSG relayed from', st.email, `(${payload.length} bytes)`);
                    if (ackFlag === 'A') this.send(socket, `ACK ${trid}`);
                };
                break;
            }

            case 'BYE':
            case 'OUT':
                socket.end();
                break;

            default:
                this.log('SB: unhandled command', cmd);
                break;
        }
    }

    // ---------------- Federation (server-to-server peering) ----------------
    // Line-based protocol on peer_port. Handshake: listener sends
    // CHAL <nonce>, connector replies AUTH <hmac-sha256(secret, nonce)>.
    // Commands (display names and MSG payloads are base64):
    //   PRESENCE <email> <NLN|FLN> <b64name>
    //   ADDREQ <from> <to> <b64fromName>      ADDACK <from> <to> <OK|NO> <b64toName> <NLN|->
    //   REMREQ <from> <to>
    //   CHATOPEN <sessId> <from> <to> <b64fromName>   CHATACK <sessId> <OK|OFFLINE>
    //   CHATJOIN <sessId> <email> <b64name>
    //   CHATMSG <sessId> <from> <b64payload>   CHATCLOSE <sessId> <from>
    //   Federated login (host <-> home):
    //     AUTHREQ <reqId> <email>            host -> home
    //     AUTHCHAL <reqId> <challenge>       home -> host (relayed to client as USR MD5 S)
    //     AUTHVERIFY <reqId> <md5response>   host -> home (client's answer)
    //     AUTHACK <reqId> <OK|DENY> [<canonicalEmail> <serial> <b64name> <b64listsJson>]
    //   LISTADD <email> <list> <target> <b64name>   LISTREM <email> <list> <target>
    //   SETNAME <email> <b64name>   LISTACK <email> <serial>   (host -> home, only for users it hosts)
    //   KICK <email>                                            (home -> host, only for its own users)
    // Trust model: authenticated peers are trusted (a misbehaving one is
    // removed or re-keyed); clients are not. Even so, a peer never learns
    // a user's password or a crackable hash of it — the home server
    // checks federated logins itself, so a compromised peer cannot
    // harvest the passwords of other servers' users.
    //   PING / PONG

    peerHmac(secret, nonce) {
        return crypto.createHmac('sha256', String(secret || '')).update(String(nonce)).digest('hex');
    }

    peerSend(peer, line) {
        try {
            const conn = this.peer_conns.get(peer);
            if (conn && conn.authed && conn.socket && !conn.socket.destroyed) {
                conn.socket.write(line + '\r\n');
                this.log('PEER >>', line);
                return true;
            }
        } catch (e) { /* peer going away is normal */ }
        return false;
    }

    peerPresenceSnapshot(socket) {
        for (const [email, onl] of this.online.entries()) {
            if (onl.status && onl.status !== 'HDN') {
                try { socket.write(`PRESENCE ${email} NLN ${this.b64e(onl.displayName)}\r\n`); } catch (e) {}
            }
        }
    }

    attachPeerLineReader(socket, onLine) {
        socket._peerBuffer = '';
        socket.on('data', (chunk) => {
            try {
                socket._peerBuffer += chunk.toString('utf8');
                let idx;
                while ((idx = socket._peerBuffer.indexOf('\r\n')) !== -1) {
                    const line = socket._peerBuffer.slice(0, idx);
                    socket._peerBuffer = socket._peerBuffer.slice(idx + 2);
                    if (line.length === 0) continue;
                    this.log('PEER <<', line);
                    onLine(line);
                }
                if (socket._peerBuffer.length > 1048576) socket.destroy(); // runaway peer
            } catch (e) {
                console.error(' * MSN: peer data handler error:', e.message);
            }
        });
    }

    startPeerServer() {
        this.peer_server = net.createServer((socket) => {
            if (this.dropIfBlocked(socket, 'PEER')) return;
            const ip = this.cleanIP(socket);
            const blockedUntil = this.peer_blocked_until.get(ip) || 0;
            if (blockedUntil > Date.now()) { socket.destroy(); return; } // temp-blocked: too many AUTH failures
            const nonce = crypto.randomBytes(16).toString('hex');
            socket._peer = { peer: null, authed: false, nonce };
            // Unauthenticated peer connections get a short leash.
            socket._peer.authTimer = setTimeout(() => {
                if (socket._peer && !socket._peer.authed) {
                    this.log('PEER auth timeout from', socket.remoteAddress);
                    socket.destroy();
                }
            }, this.peer_auth_timeout_ms);
            if (socket._peer.authTimer.unref) socket._peer.authTimer.unref();
            this.log('PEER CONNECT from', socket.remoteAddress);
            try { socket.write(`CHAL ${nonce}\r\n`); } catch (e) {}
            this.attachPeerLineReader(socket, (line) => this.handlePeerLine(socket, line));
            socket.on('close', () => this.handlePeerDisconnect(socket));
            socket.on('error', (err) => this.log('PEER socket error:', err.message));
        });
        this.listenWithRetry(this.peer_server, this.peer_port, this.bind_host, 'Peer');
    }

    connectToPeer(peer) {
        const socket = net.createConnection(peer.port, peer.host);
        socket._peer = { peer, authed: false, outbound: true };
        socket.on('connect', () => this.log('PEER outbound connected to', peer.host + ':' + peer.port));
        this.attachPeerLineReader(socket, (line) => this.handlePeerLine(socket, line));
        socket.on('close', () => {
            this.handlePeerDisconnect(socket);
            const st = socket._peer;
            if (st && st.gotErr) {
                // The remote rejected our AUTH: that's a secret/config
                // problem, not a transient drop. Back off hard and say
                // so once instead of hammering every few seconds.
                if (!peer._authWarned) {
                    console.log(` * MSN: WARNING peer auth rejected by ${peer.host}:${peer.port} — check the peer secret/config on both servers; retrying every 5 min`);
                    peer._authWarned = true;
                }
                peer._retryAttempt = this.peer_retry_delays.length - 1;
            }
            const delay = this.peer_retry_delays[Math.min(peer._retryAttempt, this.peer_retry_delays.length - 1)];
            peer._retryAttempt = Math.min(peer._retryAttempt + 1, this.peer_retry_delays.length - 1);
            if (delay > this.peer_retry_delays[0]) this.log('PEER reconnect to', peer.host, 'in', Math.round(delay / 1000) + 's');
            setTimeout(() => this.connectToPeer(peer), delay);
        });
        socket.on('error', (err) => this.log('PEER outbound error:', err.message));
    }

    handlePeerDisconnect(socket) {
        const st = socket._peer;
        if (!st) return;
        if (st.authTimer) { clearTimeout(st.authTimer); st.authTimer = null; }
        if (!st.peer) return;
        const peer = st.peer;
        const conn = this.peer_conns.get(peer);
        if (conn && conn.socket === socket) this.peer_conns.delete(peer);
        if (socket._peerPing) { clearInterval(socket._peerPing); socket._peerPing = null; }
        if (!st.authed) return;
        this.log('PEER DISCONNECT:', peer.host);
        // Everyone from that peer goes offline locally
        for (const [email, r] of [...this.remote_presence.entries()]) {
            if (r.peer === peer) this.applyRemotePresence(email, 'FLN', r.displayName, peer);
        }
        // Fail/close cross-server chat sessions tied to this peer
        for (const [sessId, sb] of [...this.s2s_sessions.entries()]) {
            if (!sb.remote || sb.remote.peer !== peer) continue;
            const remoteEmail = sb.remote.remoteEmail;
            sb.remote = null;
            this.s2s_sessions.delete(sessId);
            if (sb.pendingCal) {
                this.send(sb.pendingCal.socket, `217 ${sb.pendingCal.trid}`);
                sb.pendingCal = null;
            } else {
                for (const pSocket of sb.participants.values()) {
                    this.send(pSocket, `BYE ${remoteEmail}`);
                }
            }
        }
        // Fail federated logins waiting on this peer (host side)
        for (const [reqId, pend] of [...this.pending_fed_auth.entries()]) {
            if (pend.peer === peer) this.failFedAuth(reqId, 'peer link down');
        }
        // Drop verifications this peer had in progress (home side)
        for (const [reqId, h] of [...this.home_auth.entries()]) {
            if (h.peer !== peer) continue;
            clearTimeout(h.timer);
            this.home_auth.delete(reqId);
        }
        // Our users hosted there are gone with the link; revoke the grant
        for (const [email, p] of [...this.hosted_elsewhere.entries()]) {
            if (p === peer) this.hosted_elsewhere.delete(email);
        }
    }

    handlePeerLine(socket, line) {
        const parts = line.split(' ');
        const cmd = parts[0];
        const st = socket._peer;
        if (!st) return;

        // Handshake
        if (cmd === 'CHAL' && st.outbound && !st.authed) {
            try { socket.write(`AUTH ${this.peerHmac(st.peer.secret, parts[1] || '')}\r\n`); } catch (e) {}
            return;
        }
        if (cmd === 'ERR' && st.outbound && !st.authed) {
            st.gotErr = true; // remote rejected our AUTH (bad secret/config)
            try { socket.end(); } catch (e) {}
            return;
        }
        if (cmd === 'AUTH' && !st.outbound && !st.authed) {
            const given = (parts[1] || '').toLowerCase();
            const peer = this.peers.find(p => this.safeEqual(this.peerHmac(p.secret, st.nonce), given));
            if (!peer) {
                const ip = this.cleanIP(socket);
                const now = Date.now();
                // Forget expired entries so scanners hitting the peer port
                // from many IPs can't grow these maps without bound.
                if (this.peer_auth_failures.size + this.peer_blocked_until.size > 1024) {
                    for (const [k, r] of this.peer_auth_failures) {
                        if (now - r.first > this.peer_auth_fail_window_ms) this.peer_auth_failures.delete(k);
                    }
                    for (const [k, until] of this.peer_blocked_until) {
                        if (until <= now) this.peer_blocked_until.delete(k);
                    }
                }
                let rec = this.peer_auth_failures.get(ip);
                if (!rec || now - rec.first > this.peer_auth_fail_window_ms) {
                    rec = { count: 0, first: now };
                    this.peer_auth_failures.set(ip, rec);
                }
                rec.count++;
                if (rec.count === 1) this.log('PEER AUTH failed from', socket.remoteAddress);
                if (rec.count >= this.peer_auth_fail_max) {
                    this.peer_blocked_until.set(ip, now + this.peer_auth_block_ms);
                    this.peer_auth_failures.delete(ip);
                    console.log(` * MSN: WARNING too many peer AUTH failures from ${ip} — ignoring peer connections from it for 5 min`);
                }
                try { socket.write('ERR\r\n'); } catch (e) {}
                socket.end();
                return;
            }
            if (st.authTimer) { clearTimeout(st.authTimer); st.authTimer = null; }
            this.peer_auth_failures.delete(this.cleanIP(socket));
            st.peer = peer;
            st.authed = true;
            this.peer_conns.set(peer, { socket, authed: true });
            try { socket.write('OK\r\n'); } catch (e) {}
            this.log('PEER AUTH ok (inbound):', peer.host);
            this.peerPresenceSnapshot(socket);
            return;
        }
        if (cmd === 'OK' && st.outbound && !st.authed) {
            st.authed = true;
            st.peer._retryAttempt = 0;   // healthy link: reset reconnect backoff
            st.peer._authWarned = false;
            this.peer_conns.set(st.peer, { socket, authed: true });
            this.log('PEER AUTH ok (outbound):', st.peer.host);
            this.peerPresenceSnapshot(socket);
            socket._peerPing = setInterval(() => {
                try { socket.write('PING\r\n'); } catch (e) {}
            }, 30000);
            return;
        }
        if (!st.authed) return;

        const peer = st.peer;
        switch (cmd) {
            case 'PING':
                try { socket.write('PONG\r\n'); } catch (e) {}
                break;

            case 'PONG':
                break;

            case 'PRESENCE': {
                const email = (parts[1] || '').toLowerCase();
                const kind = parts[2] === 'FLN' ? 'FLN' : 'NLN';
                const name = this.b64d(parts[3] || '');
                if (email) this.applyRemotePresence(email, kind, name, peer);
                break;
            }

            case 'ADDREQ': {
                const from = (parts[1] || '').toLowerCase();
                const to = (parts[2] || '').toLowerCase();
                // `from` must be the peer's (or hosted by it); `to` ours
                if (!this.isValidEmail(from) || !this.isValidEmail(to)) break;
                if (!this.isLocalEmail(to)) break;
                const fromName = this.cleanName(this.b64d(parts[3] || ''), from);
                const tUser = this.getUser(to);
                if (tUser.RL[from] === undefined && Object.keys(tUser.RL).length >= this.max_list_entries) break;
                if (tUser.RL[from] === undefined) {
                    tUser.RL[from] = fromName;
                    tUser.serial++;
                    this.forwardListAdd(to, 'RL', from, fromName);
                    const tOnl = this.online.get(to);
                    if (tOnl) this.send(tOnl.socket, `ADD 0 RL ${tUser.serial} ${from} ${fromName}`);
                }
                const tOnl = this.online.get(to);
                const status = (tOnl && tOnl.status && tOnl.status !== 'HDN' && !this.isBlockedBy(to, from)) ? 'NLN' : '-';
                this.peerSend(peer, `ADDACK ${from} ${to} OK ${this.b64e(tUser.displayName)} ${status}`);
                break;
            }

            case 'ADDACK': {
                const to = (parts[2] || '').toLowerCase();
                if (!this.isValidEmail(to)) break;
                const ok = parts[3] === 'OK';
                const toName = this.b64d(parts[4] || '') ? this.cleanName(this.b64d(parts[4]), to) : '';
                const status = parts[5] || '-';
                if (ok && to && status === 'NLN') {
                    this.applyRemotePresence(to, 'NLN', toName, peer);
                } else if (ok && to && toName) {
                    // Offline but known: keep the FL display name current
                    let changed = false;
                    for (const [uEmail, u] of Object.entries(this.store.users)) {
                        if (u.FL[to] !== undefined && u.FL[to] !== toName) { u.FL[to] = toName; changed = true; }
                    }
                    for (const [uEmail, u] of this.fed_users.entries()) {
                        if (u.FL[to] !== undefined && u.FL[to] !== toName) {
                            u.FL[to] = toName;
                            this.forwardListAdd(uEmail, 'FL', to, toName);
                        }
                    }
                    if (changed) this.saveStore();
                }
                break;
            }

            case 'REMREQ': {
                const from = (parts[1] || '').toLowerCase();
                const to = (parts[2] || '').toLowerCase();
                if (!this.isValidEmail(from) || !this.isValidEmail(to)) break;
                if (!this.isLocalEmail(to)) break;
                const tUser = this.lookupUser(to);
                if (tUser && tUser.RL[from] !== undefined) {
                    delete tUser.RL[from];
                    tUser.serial++;
                    this.forwardListRem(to, 'RL', from);
                    const tOnl = this.online.get(to);
                    if (tOnl) this.send(tOnl.socket, `REM 0 RL ${tUser.serial} ${from}`);
                }
                break;
            }

            case 'CHATOPEN': {
                const sessId = parts[1] || '';
                const from = (parts[2] || '').toLowerCase();
                const to = (parts[3] || '').toLowerCase();
                if (!/^[0-9a-z]{1,64}$/i.test(sessId)) break;
                const fromName = this.cleanName(this.b64d(parts[4] || ''), from);
                const tOnl = this.online.get(to);
                if (!this.isValidEmail(from) || !tOnl ||
                    this.s2s_sessions.has(sessId) || this.isBlockedBy(to, from)) {
                    this.peerSend(peer, `CHATACK ${sessId} OFFLINE`);
                    break;
                }
                const sb = this.createSBSession();
                sb.remote = { peer, sessId, remoteEmail: from, localEmail: to };
                this.s2s_sessions.set(sessId, sb);
                const cookie = crypto.randomBytes(8).toString('hex');
                sb.pending.set(to, cookie);
                this.send(tOnl.socket, `RNG ${sb.id} ${this.advertise_host}:${this.sb_port} CKI ${cookie} ${from} ${fromName}`);
                this.peerSend(peer, `CHATACK ${sessId} OK`);
                break;
            }

            case 'CHATACK': {
                const sessId = parts[1] || '';
                const sb = this.s2s_sessions.get(sessId);
                if (!sb || !sb.pendingCal || !sb.remote || sb.remote.peer !== peer) break;
                const pending = sb.pendingCal;
                sb.pendingCal = null;
                if (parts[2] === 'OK') {
                    this.send(pending.socket, `CAL ${pending.trid} RINGING ${sb.id}`);
                } else {
                    sb.remote = null;
                    this.s2s_sessions.delete(sessId);
                    this.send(pending.socket, `217 ${pending.trid}`);
                }
                break;
            }

            case 'CHATJOIN': {
                const sessId = parts[1] || '';
                const email = (parts[2] || '').toLowerCase();
                const sb = this.s2s_sessions.get(sessId);
                if (!sb || !sb.remote || sb.remote.peer !== peer) break;
                if (!this.isValidEmail(email)) break;
                const name = this.cleanName(this.b64d(parts[3] || ''), email);
                for (const pSocket of sb.participants.values()) {
                    this.send(pSocket, `JOI ${email} ${name}`);
                }
                break;
            }

            case 'CHATMSG': {
                const sessId = parts[1] || '';
                const from = (parts[2] || '').toLowerCase();
                const sb = this.s2s_sessions.get(sessId);
                if (!sb || !sb.remote || sb.remote.peer !== peer) break;
                if (!this.isValidEmail(from)) break;
                let payload;
                try { payload = Buffer.from(parts[3] || '', 'base64'); } catch (e) { break; }
                const r = this.remote_presence.get(from);
                const senderName = r ? r.displayName : from;
                for (const pSocket of sb.participants.values()) {
                    try {
                        pSocket.write(`MSG ${from} ${senderName} ${payload.length}\r\n`);
                        pSocket.write(payload);
                    } catch (e) { /* participant going away */ }
                }
                break;
            }

            case 'CHATCLOSE': {
                const sessId = parts[1] || '';
                const from = (parts[2] || '').toLowerCase();
                const sb = this.s2s_sessions.get(sessId);
                if (!sb || !sb.remote || sb.remote.peer !== peer) break;
                if (!this.isValidEmail(from)) break;
                sb.remote = null; // clear first so our disconnect doesn't echo
                this.s2s_sessions.delete(sessId);
                for (const pSocket of sb.participants.values()) {
                    this.send(pSocket, `BYE ${from}`);
                }
                break;
            }

            case 'AUTHREQ': {
                // Federated login, home side, step 1: a peer wants to sign
                // in one of OUR users. Issue a fresh challenge of our own;
                // the peer relays it to the client and returns the
                // client's response in AUTHVERIFY, which we check here.
                // We never hand a peer a hash of a challenge it chose.
                const reqId = parts[1] || '';
                const email = (parts[2] || '').toLowerCase();
                if (!/^[0-9a-f]{16}$/.test(reqId)) break;
                const deny = (why) => {
                    this.log('AUTHREQ: denied', email, 'for', peer.host, '(' + why + ')');
                    this.peerSend(peer, `AUTHACK ${reqId} DENY`);
                };
                if (!this.allow_federated_login) { deny('federated login disabled'); break; }
                if (!this.isValidEmail(email) || !this.isLocalEmail(email)) { deny('not a local address'); break; }
                if (this.home_auth.has(reqId)) { deny('duplicate request'); break; }
                const acct = this.findAccountForLogin(email, true);
                if (!acct || !acct.plainPw) { deny('unknown account'); break; }
                if (this.fedAuthLocked(acct.email)) { deny('too many failed attempts'); break; }
                // Clients can open many connections: never let pending
                // logins pile up. Evict the oldest (per account, then
                // overall) instead of refusing, so a flood can't block
                // real users from signing in.
                const evict = (rid) => {
                    const old = this.home_auth.get(rid);
                    if (old) clearTimeout(old.timer);
                    this.home_auth.delete(rid);
                };
                const mine = [...this.home_auth.entries()].filter(([, h]) => h.email === acct.email).map(([rid]) => rid);
                while (mine.length >= 3) evict(mine.shift());
                while (this.home_auth.size >= 256) evict(this.home_auth.keys().next().value);
                const challenge = String(crypto.randomInt(100000000, 1000000000));
                const timer = setTimeout(() => this.home_auth.delete(reqId), 30000);
                this.home_auth.set(reqId, { peer, email: acct.email, pw: acct.plainPw, challenge, timer });
                this.peerSend(peer, `AUTHCHAL ${reqId} ${challenge}`);
                break;
            }

            case 'AUTHCHAL': {
                // Host side, step 2: relay the home server's challenge.
                const reqId = parts[1] || '';
                const challenge = parts[2] || '';
                const pend = this.pending_fed_auth.get(reqId);
                if (!pend || pend.peer !== peer || pend.stage !== 'chal') break;
                if (!/^[0-9]{1,32}$/.test(challenge)) { this.failFedAuth(reqId, 'bad challenge'); break; }
                pend.stage = 'chalsent';
                this.send(pend.socket, `USR ${pend.trid} MD5 S ${challenge}`);
                break;
            }

            case 'AUTHVERIFY': {
                // Home side, step 3: check the client's response. One
                // attempt per challenge; repeated failures lock the
                // account out of federated login for a while.
                const reqId = parts[1] || '';
                const response = (parts[2] || '').toLowerCase();
                const h = this.home_auth.get(reqId);
                if (!h || h.peer !== peer) break;
                this.home_auth.delete(reqId);
                clearTimeout(h.timer);
                if (this.fedAuthLocked(h.email) || !this.safeEqual(response, this.md5(h.challenge + h.pw))) {
                    this.fedAuthFailed(h.email);
                    this.log('AUTHVERIFY: bad password for', h.email, 'via', peer.host);
                    this.peerSend(peer, `AUTHACK ${reqId} DENY`);
                    break;
                }
                this.fed_auth_failures.delete(h.email);
                // Verified: this peer now hosts the user (newest sign-in wins).
                const local = this.online.get(h.email);
                if (local) {
                    this.send(local.socket, 'OUT');
                    local.socket.end();
                }
                const prevHost = this.hosted_elsewhere.get(h.email);
                if (prevHost && prevHost !== peer) this.peerSend(prevHost, `KICK ${h.email}`);
                this.hosted_elsewhere.set(h.email, peer);
                this.log('AUTHVERIFY: federated login ok for', h.email, 'hosted at', peer.host);
                const user = this.getUser(h.email);
                const lists = { FL: user.FL, AL: user.AL, BL: user.BL, RL: user.RL };
                this.peerSend(peer, `AUTHACK ${reqId} OK ${h.email} ${user.serial} ${this.b64e(user.displayName)} ${this.b64e(JSON.stringify(lists))}`);
                break;
            }

            case 'AUTHACK': {
                // Host side, step 4: the home server's verdict.
                const reqId = parts[1] || '';
                const pend = this.pending_fed_auth.get(reqId);
                if (!pend || pend.peer !== peer) break;
                if (parts[2] !== 'OK') { this.failFedAuth(reqId, 'denied by home server'); break; }
                if (pend.stage !== 'verify') { this.failFedAuth(reqId, 'out of order'); break; }
                // The verified identity must belong to the home server
                const email = (parts[3] || '').toLowerCase();
                if (!this.isValidEmail(email) || this.peerForEmail(email) !== peer) {
                    this.failFedAuth(reqId, 'bad identity');
                    break;
                }
                this.pending_fed_auth.delete(reqId);
                clearTimeout(pend.timer);
                const st = pend.socket._msn;
                if (!st || pend.socket.destroyed) {
                    // Client left mid-login: release the home's hosting grant
                    this.peerSend(peer, `PRESENCE ${email} FLN ${this.b64e(email)}`);
                    break;
                }
                let lists = {};
                try { lists = JSON.parse(this.b64d(parts[6] || '')) || {}; } catch (e) { lists = {}; }
                this.fed_users.set(email, {
                    serial: Math.max(1, parseInt(parts[4], 10) || 1),
                    displayName: this.cleanName(this.b64d(parts[5] || ''), email),
                    FL: this.cleanList(lists.FL), AL: this.cleanList(lists.AL),
                    BL: this.cleanList(lists.BL), RL: this.cleanList(lists.RL),
                    home: peer
                });
                st.email = email;
                st.session = null;
                st.fedHome = peer;
                this.log('USR: federated login ok for', email, '(home:', peer.host + ')');
                this.finishLogin(pend.socket, pend.trid);
                break;
            }

            case 'LISTADD':
            case 'LISTREM':
            case 'SETNAME': {
                // A peer hosting one of our users forwards a change to that
                // user's lists or name. Only the user's current host sends
                // these; anything else is stale (e.g. from a host that was
                // just kicked by a newer sign-in) and is dropped.
                const email = (parts[1] || '').toLowerCase();
                if (!this.isLocalEmail(email) || this.hosted_elsewhere.get(email) !== peer) {
                    this.log('PEER: refusing', cmd, 'for', email, 'from', peer.host);
                    break;
                }
                const u = this.lookupUser(email);
                if (!u) break;
                if (cmd === 'SETNAME') {
                    const name = this.cleanName(this.b64d(parts[2] || ''), '');
                    if (!name) break;
                    u.displayName = name;
                } else {
                    const list = parts[2] || '';
                    const target = (parts[3] || '').toLowerCase();
                    if (!this.isValidEmail(target) || !['FL', 'AL', 'BL', 'RL'].includes(list)) break;
                    if (cmd === 'LISTADD') {
                        if (u[list][target] === undefined && Object.keys(u[list]).length >= this.max_list_entries) break;
                        u[list][target] = this.cleanName(this.b64d(parts[4] || ''), target);
                    } else {
                        delete u[list][target];
                    }
                }
                u.serial++;
                this.saveStore();
                this.peerSend(peer, `LISTACK ${email} ${u.serial}`);
                break;
            }

            case 'LISTACK': {
                // Home persisted a forwarded change; sync the serial.
                const email = (parts[1] || '').toLowerCase();
                const fed = this.fed_users.get(email);
                if (fed && fed.home === peer) fed.serial = parseInt(parts[2], 10) || fed.serial;
                break;
            }

            case 'KICK': {
                // The user's home server says a newer sign-in happened
                // there; drop our hosted session for them. Only that
                // user's home server may kick them.
                const email = (parts[1] || '').toLowerCase();
                const onl = this.online.get(email);
                const fed = this.fed_users.get(email);
                if (onl && fed && fed.home === peer) {
                    this.log('KICK: dropping hosted session for', email);
                    this.send(onl.socket, 'OUT');
                    onl.socket.end();
                }
                break;
            }

            default:
                this.log('PEER: unhandled command', cmd);
                break;
        }
    }
}

module.exports = WTVMessenger;
