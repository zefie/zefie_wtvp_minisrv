'use strict';
/**
 * WTVAdminAPI - backend for the PC admin realtime API (pc_services /admin/api).
 *
 * Holds an in-memory ring buffer of recent console output (stdout + stderr) so
 * tools/log_analyzer.js can stream it live instead of reading a log file, plus
 * the authentication guard and the live stats builder used by the API script.
 *
 * This module is a singleton: app.js installs the console hook at startup and
 * the ServiceVault script reaches the same instance through require().
 */
const crypto = require('crypto');
const os = require('os');

class WTVAdminAPI {
    constructor() {
        this.lines = [];
        this.seq = 0;
        this.max = 20000;
        this.installed = false;
        this.partial = { 0: '', 1: '' };
        this.instance = crypto.randomBytes(8).toString('hex'); // changes every server start
        this.startedAt = Date.now();
        this.failures = new Map(); // ip -> { count, first, lockedUntil }
    }

    // ---------------------------------------------------------------- console capture

    install(maxLines) {
        if (this.installed) return;
        this.installed = true;
        this.max = Math.max(1000, parseInt(maxLines, 10) || 20000);
        const self = this;
        for (const [name, fd] of [['stdout', 0], ['stderr', 1]]) {
            const stream = process[name];
            const original = stream.write;
            stream.write = function (chunk, encoding, cb) {
                try { self.capture(fd, chunk, encoding); } catch (e) { /* never break console output */ }
                return original.apply(stream, arguments);
            };
        }
    }

    capture(fd, chunk, encoding) {
        let str;
        if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) str = Buffer.from(chunk).toString('utf8');
        else str = String(chunk);
        if (typeof encoding === 'string' && encoding !== 'utf8' && encoding !== 'utf-8' && Buffer.isBuffer(chunk)) str = chunk.toString(encoding);
        const parts = (this.partial[fd] + str).split('\n');
        this.partial[fd] = parts.pop();
        if (this.partial[fd].length > 65536) { parts.push(this.partial[fd]); this.partial[fd] = ''; }
        if (!parts.length) return;
        const t = Date.now();
        for (let line of parts) {
            if (line.endsWith('\r')) line = line.slice(0, -1);
            if (line.length > 8192) line = line.slice(0, 8192) + '…';
            this.lines.push({ s: ++this.seq, t, e: fd, l: line });
        }
        if (this.lines.length > this.max * 1.1) this.lines.splice(0, this.lines.length - this.max);
    }

    /**
     * Lines with sequence number greater than `since`.
     * @param {number} since last sequence number the client already has
     * @param {number} limit max lines to return
     */
    getLines(since, limit) {
        since = Math.max(0, parseInt(since, 10) || 0);
        limit = Math.min(Math.max(parseInt(limit, 10) || 2000, 1), 10000);
        const arr = this.lines;
        // binary search first index with s > since
        let lo = 0, hi = arr.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (arr[mid].s <= since) lo = mid + 1; else hi = mid;
        }
        const out = arr.slice(lo, lo + limit);
        const first = arr.length ? arr[0].s : this.seq + 1;
        return {
            instance: this.instance,
            capturing: this.installed,
            first,
            last: this.seq,
            gap: since > 0 && since < first - 1, // client fell behind and lines were dropped from the buffer
            more: lo + limit < arr.length,
            lines: out
        };
    }

    // ---------------------------------------------------------------- auth

    static normalizeIp(ip) {
        return String(ip || '').replace(/^::ffff:/i, '');
    }

    static isLoopback(ip) {
        return ip === '127.0.0.1' || ip === '::1' || /^127\./.test(ip);
    }

    /**
     * Validates a request. Returns { ok: true } or { ok: false, status, error }.
     * @param {object} minisrv_config
     * @param {object} wtvshared
     * @param {object} socket the PC request socket
     * @param {object} request_headers lower-cased request headers
     */
    authorize(minisrv_config, wtvshared, socket, request_headers) {
        const pcadmin = minisrv_config.config.pc_admin || {};
        const api = pcadmin.api || {};
        const ip = WTVAdminAPI.normalizeIp(socket && socket.remoteAddress);
        const deny = (status, error, log) => {
            if (log) console.warn(` * PC Admin API rejected request from ${ip}: ${error}`);
            return { ok: false, status, error };
        };

        if (!pcadmin.enabled || !api.enabled) return deny(404, 'Not found', false);

        // IP whitelist (shared with the rest of PC admin)
        const whitelist = pcadmin.ip_whitelist ? Object.values(pcadmin.ip_whitelist) : [];
        if (whitelist.length) {
            const allowed = whitelist.some((net) => {
                try { return wtvshared.isInSubnet(ip, String(net)); } catch (e) { return false; }
            });
            if (!allowed) return deny(403, 'IP not in pc_admin.ip_whitelist', true);
        }

        // transport
        // TLS on this socket, or terminated by a trusted reverse proxy that said so (X-Forwarded-Proto: https)
        const encrypted = !!(socket && (socket.encrypted || socket.ssl || socket.minisrv_forwarded_https));
        if (api.require_https !== false && !encrypted && !WTVAdminAPI.isLoopback(ip)) {
            return deny(403, 'HTTPS required (pc_admin.api.require_https) for non-localhost clients', true);
        }

        // lockout
        const now = Date.now();
        const maxFail = Math.max(1, parseInt(api.max_failures, 10) || 5);
        const lockMs = Math.max(1, parseFloat(api.lockout_minutes) || 15) * 60000;
        const rec = this.failures.get(ip);
        if (rec && rec.lockedUntil > now) return deny(429, 'Too many failed attempts, try again later', false);

        // key
        const key = String(api.api_key || '');
        if (key.length < 24) return deny(503, 'pc_admin.api.api_key is not set or shorter than 24 characters', true);
        const header = String(request_headers.authorization || '');
        const m = /^Bearer\s+(\S+)$/i.exec(header);
        const given = m ? m[1] : (request_headers['x-api-key'] ? String(request_headers['x-api-key']) : '');
        const h1 = crypto.createHash('sha256').update(given).digest();
        const h2 = crypto.createHash('sha256').update(key).digest();
        if (!given || !crypto.timingSafeEqual(h1, h2)) {
            let r = this.failures.get(ip);
            if (!r || now - r.first > lockMs) r = { count: 0, first: now, lockedUntil: 0 };
            r.count++;
            if (r.count >= maxFail) r.lockedUntil = now + lockMs;
            this.failures.set(ip, r);
            if (this.failures.size > 10000) this.failures.clear();
            return deny(401, given ? `Invalid API key (attempt ${r.count}/${maxFail})` : 'Missing API key', true);
        }
        this.failures.delete(ip);
        return { ok: true, ip };
    }

    // ---------------------------------------------------------------- stats

    buildStats(minisrv_config, wtvshared, ssid_sessions, socket_sessions) {
        const mem = process.memoryUsage();
        const sessions = [];
        const hide = minisrv_config.config.hide_ssid_in_logs;
        for (const ssid of Object.keys(ssid_sessions || {})) {
            const s = ssid_sessions[ssid];
            if (!s) continue;
            let entry = { ssid: hide ? wtvshared.filterSSID(ssid) : ssid };
            try {
                entry.ip = WTVAdminAPI.normalizeIp(typeof s.getClientAddress === 'function' ? s.getClientAddress() : '');
                entry.connections = typeof s.currentConnections === 'function' ? s.currentConnections() : null;
                entry.registered = !!(s.getSessionData && s.getSessionData('registered'));
                entry.logged_in = !!(s.isUserLoggedIn && s.isUserLoggedIn());
                entry.user_id = s.user_id != null ? s.user_id : null;
                entry.username = (s.getSessionData && s.getSessionData('subscriber_username')) || null;
                entry.lockdown = !!s.lockdown;
            } catch (e) { entry.error = e.message; }
            sessions.push(entry);
        }
        let sockets = 0;
        for (const k of Object.keys(socket_sessions || {})) if (socket_sessions[k]) sockets++;
        const services = Object.entries(minisrv_config.services || {}).map(([name, svc]) => ({
            name, port: svc.port || null, pc: !!svc.pc_services, disabled: !!svc.disabled, protocol: svc.protocol || (svc.pc_services ? 'http' : 'wtvp')
        }));
        return {
            instance: this.instance,
            now: Date.now(),
            version: minisrv_config.version,
            node: process.versions.node,
            pid: process.pid,
            platform: `${os.platform()} ${os.release()} (${os.arch()})`,
            uptime_s: Math.round(process.uptime()),
            started_at: this.startedAt,
            memory: { rss: mem.rss, heap_used: mem.heapUsed, heap_total: mem.heapTotal, external: mem.external },
            cpu: process.cpuUsage(),
            loadavg: os.loadavg(),
            system_memory: { total: os.totalmem(), free: os.freemem() },
            sessions: { count: sessions.length, logged_in: sessions.filter((s) => s.logged_in).length, list: sessions },
            sockets,
            services,
            log_buffer: { capturing: this.installed, lines: this.lines.length, max: this.max, first: this.lines.length ? this.lines[0].s : null, last: this.seq }
        };
    }
}

module.exports = new WTVAdminAPI();
module.exports.WTVAdminAPI = WTVAdminAPI;
