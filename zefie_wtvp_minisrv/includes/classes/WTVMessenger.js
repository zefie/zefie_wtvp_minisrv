// WTVMessenger.js — MSNP3 Messenger server for minisrv (v0.2.0, with federation)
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

const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class WTVMessenger {
    constructor(minisrv_config, service_name, wtvshared, sendToClient, netArg, ssid_sessions) {
        this.minisrv_config = minisrv_config;
        this.service_name = service_name;
        this.service_config = minisrv_config.services[service_name] || {};
        this.wtvshared = wtvshared;
        this.ssid_sessions = ssid_sessions || [];
        this.version = '0.2.0';
        this.debug = this.service_config.debug || false;

        this.port = this.service_config.port || 1863;
        this.sb_port = this.service_config.switchboard_port || 1864;
        this.bind_host = this.service_config.bind_host || '0.0.0.0';
        // Host told to the box for switchboard connections (must be reachable by the box)
        // "service_ip" is a special value meaning minisrv_config.config.service_ip
        this.advertise_host = this.service_config.advertise_host || this.service_config.host || '127.0.0.1';
        if (this.advertise_host === 'service_ip') this.advertise_host = (minisrv_config.config || {}).service_ip || '127.0.0.1';

        // Live state
        this.online = new Map();       // email -> { socket, status, displayName }
        this.sb_sessions = new Map();  // sessionId -> { id, cookie, participants: Map(email -> socket), pending: Map(email -> cookie) }
        this.next_sb_id = 1;

        // Federation (server-to-server peering). Empty peers = single-server.
        this.peer_port = this.service_config.peer_port || 1865;
        this.peers = (this.service_config.peers || []).map(p => ({
            domains: (p.domains || []).map(d => String(d).toLowerCase()),
            host: p.host,
            port: p.port || 1865,
            secret: p.secret || ''
        })).filter(p => p.host && p.domains.length > 0);
        const cfg = minisrv_config.config || {};
        this.local_domains = [cfg.domain_name, cfg.service_name]
            .filter(Boolean).map(d => String(d).toLowerCase());
        this.peer_conns = new Map();      // peer object -> { socket, authed }
        this.remote_presence = new Map(); // email -> { status, displayName, peer }
        this.s2s_sessions = new Map();    // s2s sessionId -> local SB session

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
        if (!this.store.users[email]) {
            this.store.users[email] = { serial: 1, displayName: email, FL: {}, AL: {}, BL: {}, RL: {} };
        }
        return this.store.users[email];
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
                    if (idx === -1) break;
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
            socket._msn = { email: null, challenge: null, session: null, status: null, authed: false };
            this.log('NS CONNECT from', socket.remoteAddress);
            this.attachLineReader(socket, (line) => this.handleNSLine(socket, line));
            socket.on('close', () => this.handleNSDisconnect(socket));
            socket.on('error', (err) => this.log('NS socket error:', err.message));
        });
        this.listenWithRetry(this.ns_server, this.port, this.bind_host, 'Notification');
    }

    handleNSDisconnect(socket) {
        const st = socket._msn;
        if (st && st.email && this.online.get(st.email) && this.online.get(st.email).socket === socket) {
            this.online.delete(st.email);
            this.broadcastPresence(st.email, 'FLN');
            this.log('NS DISCONNECT (was online):', st.email);
        } else {
            this.log('NS DISCONNECT');
        }
    }

    handleNSLine(socket, line) {
        const parts = line.split(' ');
        const cmd = parts[0];
        const trid = parts[1] || '0';
        const st = socket._msn;

        switch (cmd) {
            case 'VER':
                this.send(socket, `VER ${trid} MSNP3`);
                break;

            case 'INF':
                this.send(socket, `INF ${trid} MD5`);
                break;

            case 'CVR':
                this.send(socket, `CVR ${trid} 5.0.0544 5.0.0544 1.0.0000 http://messenger.msn.com http://messenger.msn.com`);
                break;

            case 'USR': {
                if (parts[3] === 'I') {
                    const email = (parts[4] || '').toLowerCase();
                    const session = this.findSessionByEmail(email);
                    if (!session) {
                        this.log('USR: no live minisrv session for', email);
                        this.send(socket, `911 ${trid}`);
                        socket.end();
                        return;
                    }
                    st.email = email;
                    st.session = session;
                    st.challenge = String(Math.floor(100000000 + Math.random() * 900000000));
                    this.send(socket, `USR ${trid} MD5 S ${st.challenge}`);
                } else if (parts[3] === 'S') {
                    let expected = null;
                    try {
                        const pw = st.session.decryptPassword(st.session.getSessionData('messenger_password'));
                        expected = this.md5(st.challenge + pw);
                    } catch (e) {
                        console.error(' * MSN: password check error:', e.message);
                    }
                    if (!expected || (parts[4] || '').toLowerCase() !== expected) {
                        this.log('USR: MD5 mismatch for', st.email);
                        this.send(socket, `911 ${trid}`);
                        socket.end();
                        return;
                    }
                    st.authed = true;
                    const user = this.getUser(st.email);
                    // If this account is already online elsewhere, kick the old connection
                    const existing = this.online.get(st.email);
                    if (existing && existing.socket !== socket) {
                        this.send(existing.socket, 'OUT');
                        existing.socket.end();
                    }
                    this.online.set(st.email, { socket, status: 'HDN', displayName: user.displayName });
                    this.send(socket, `USR ${trid} OK ${st.email} ${user.displayName} 1 0`);
                }
                break;
            }

            case 'SYN': {
                if (!st.authed) return;
                const user = this.getUser(st.email);
                const flEmails = Object.keys(user.FL);
                this.send(socket, `SYN ${trid} ${user.serial} ${flEmails.length}`);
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
                const newName = parts.slice(3).join(' ');
                const user = this.getUser(st.email);
                if (target === st.email) {
                    user.displayName = newName;
                    const onl = this.online.get(st.email);
                    if (onl) onl.displayName = newName;
                } else if (user.FL[target] !== undefined) {
                    user.FL[target] = newName;
                }
                user.serial++;
                this.saveStore();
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
                const name = parts.slice(4).join(' ') || target;
                if (!['FL', 'AL', 'BL'].includes(listName) || !target) return;
                const user = this.getUser(st.email);
                user[listName][target] = name;
                user.serial++;
                this.saveStore();
                this.send(socket, `ADD ${trid} ${listName} ${user.serial} ${target} ${name}`);
                if (listName === 'FL') {
                    // Remote (federated) target: ask the peer to record the
                    // reverse-list entry; presence arrives via the peer link.
                    const peer = this.peerForEmail(target);
                    if (peer) {
                        this.peerSend(peer, `ADDREQ ${st.email} ${target} ${this.b64e(user.displayName)}`);
                        const r = this.remote_presence.get(target);
                        if (r) this.send(socket, `ILN ${trid} NLN ${target} ${r.displayName}`);
                        break;
                    }
                    // Reverse list: target sees us in their RL
                    const tUser = this.getUser(target);
                    if (tUser.RL[st.email] === undefined) {
                        tUser.RL[st.email] = user.displayName;
                        tUser.serial++;
                        this.saveStore();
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
                if (!['FL', 'AL', 'BL', 'RL'].includes(listName) || !target) return;
                const user = this.getUser(st.email);
                delete user[listName][target];
                user.serial++;
                this.saveStore();
                this.send(socket, `REM ${trid} ${listName} ${user.serial} ${target}`);
                if (listName === 'FL') {
                    // Remote (federated) target: tell the peer to drop the
                    // reverse-list entry; show them offline locally.
                    const peer = this.peerForEmail(target);
                    if (peer) {
                        this.peerSend(peer, `REMREQ ${st.email} ${target}`);
                        if (this.remote_presence.has(target)) this.send(socket, `FLN ${target}`);
                        break;
                    }
                    const tUser = this.getUser(target);
                    if (tUser.RL[st.email] !== undefined) {
                        delete tUser.RL[st.email];
                        tUser.serial++;
                        this.saveStore();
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
                this.send(socket, `QNG ${trid}`);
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
        const owner = this.store.users[(ownerEmail || '').toLowerCase()];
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

    // Notify everyone who has `email` in their FL (and isn't blocked by them)
    broadcastPresence(email, kind) {
        const onl = this.online.get(email);
        for (const [otherEmail, other] of this.online.entries()) {
            if (otherEmail === email) continue;
            const otherUser = this.store.users[otherEmail];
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
            const name = onl ? onl.displayName : (this.store.users[email] || {}).displayName || email;
            for (const peer of this.peers) {
                this.peerSend(peer, `PRESENCE ${email} ${kind === 'FLN' ? 'FLN' : 'NLN'} ${this.b64e(name)}`);
            }
        }
    }

    // A remote user's presence changed (from a peer): notify local users
    // who have them in FL, and keep stored FL display names current.
    applyRemotePresence(email, kind, displayName, peer) {
        email = (email || '').toLowerCase();
        if (kind === 'FLN') {
            this.remote_presence.delete(email);
        } else {
            this.remote_presence.set(email, { status: 'NLN', displayName: displayName || email, peer });
        }
        let storeChanged = false;
        for (const [otherEmail, other] of this.online.entries()) {
            const otherUser = this.store.users[otherEmail];
            if (!otherUser || otherUser.FL[email] === undefined) continue;
            if (displayName && otherUser.FL[email] !== displayName) {
                otherUser.FL[email] = displayName;
                storeChanged = true;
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
                    const pUser = this.getUser(pEmail);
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
                // Remote (federated) target: open a cross-server session.
                const peer = this.peerForEmail(target);
                if (peer) {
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
                const tOnl = this.online.get(target);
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
            const nonce = crypto.randomBytes(16).toString('hex');
            socket._peer = { peer: null, authed: false, nonce };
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
            setTimeout(() => this.connectToPeer(peer), 10000);
        });
        socket.on('error', (err) => this.log('PEER outbound error:', err.message));
    }

    handlePeerDisconnect(socket) {
        const st = socket._peer;
        if (!st || !st.peer) return;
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
        if (cmd === 'AUTH' && !st.outbound && !st.authed) {
            const given = (parts[1] || '').toLowerCase();
            const peer = this.peers.find(p => this.peerHmac(p.secret, st.nonce) === given);
            if (!peer) {
                this.log('PEER AUTH failed from', socket.remoteAddress);
                try { socket.write('ERR\r\n'); } catch (e) {}
                socket.end();
                return;
            }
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
                const fromName = this.b64d(parts[3] || '') || from;
                if (!from || !to) break;
                const tUser = this.getUser(to);
                if (tUser.RL[from] === undefined) {
                    tUser.RL[from] = fromName;
                    tUser.serial++;
                    this.saveStore();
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
                const ok = parts[3] === 'OK';
                const toName = this.b64d(parts[4] || '');
                const status = parts[5] || '-';
                if (ok && to && status === 'NLN') {
                    this.applyRemotePresence(to, 'NLN', toName, peer);
                } else if (ok && to && toName) {
                    // Offline but known: keep the FL display name current
                    let changed = false;
                    for (const u of Object.values(this.store.users)) {
                        if (u.FL[to] !== undefined && u.FL[to] !== toName) { u.FL[to] = toName; changed = true; }
                    }
                    if (changed) this.saveStore();
                }
                break;
            }

            case 'REMREQ': {
                const from = (parts[1] || '').toLowerCase();
                const to = (parts[2] || '').toLowerCase();
                if (!from || !to) break;
                const tUser = this.getUser(to);
                if (tUser.RL[from] !== undefined) {
                    delete tUser.RL[from];
                    tUser.serial++;
                    this.saveStore();
                    const tOnl = this.online.get(to);
                    if (tOnl) this.send(tOnl.socket, `REM 0 RL ${tUser.serial} ${from}`);
                }
                break;
            }

            case 'CHATOPEN': {
                const sessId = parts[1] || '';
                const from = (parts[2] || '').toLowerCase();
                const to = (parts[3] || '').toLowerCase();
                const fromName = this.b64d(parts[4] || '') || from;
                const tOnl = this.online.get(to);
                if (!sessId || !from || !to || !tOnl) {
                    if (sessId) this.peerSend(peer, `CHATACK ${sessId} OFFLINE`);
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
                if (!sb || !sb.pendingCal) break;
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
                const name = this.b64d(parts[3] || '') || email;
                const sb = this.s2s_sessions.get(sessId);
                if (!sb || !email) break;
                for (const pSocket of sb.participants.values()) {
                    this.send(pSocket, `JOI ${email} ${name}`);
                }
                break;
            }

            case 'CHATMSG': {
                const sessId = parts[1] || '';
                const from = (parts[2] || '').toLowerCase();
                const sb = this.s2s_sessions.get(sessId);
                if (!sb || !from) break;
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
                if (!sb) break;
                sb.remote = null; // clear first so our disconnect doesn't echo
                this.s2s_sessions.delete(sessId);
                for (const pSocket of sb.participants.values()) {
                    this.send(pSocket, `BYE ${from}`);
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
