// test-federation.js — host test for WTVMessenger federation (v0.2.0)
// Spins up TWO WTVMessenger instances peered with each other, then runs
// scripted MSNP3 clients (Alice on server A, Bob on server B) through
// cross-server buddy add, presence, and chat.
// Run: node test-federation.js   (expects WTVMessenger.js in the same folder)

const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const WTVMessenger = require('./WTVMessenger.js');

const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'msn-fedA-'));
const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'msn-fedB-'));
const SECRET = 'testsecret';

function fakeSession(email, domain, password) {
    const data = { messenger_email: email, messenger_domain: domain, messenger_password: password };
    return {
        getSessionData: (k) => data[k],
        decryptPassword: (c) => c // fake: stored value IS the password (real one is AES)
    };
}

function makeServer({ ns, sb, peer, domain, service, peerDomains, peerPort, tmp, sessions }) {
    const minisrv_config = {
        config: { SessionStore: 'SessionStore', keys: { user_data_key: 'test-key' }, domain_name: domain, service_name: service },
        services: {
            msnserver: {
                protocol: 'MSNP',
                handler_module: 'WTVMessenger',
                handler_handles_port: true,
                port: ns,
                switchboard_port: sb,
                peer_port: peer,
                advertise_host: '127.0.0.1',
                debug: false,
                peers: [{ domains: peerDomains, host: '127.0.0.1', port: peerPort, secret: SECRET }]
            }
        }
    };
    const wtvshared = { getAbsolutePath: (p) => path.join(tmp, p) };
    const server = new WTVMessenger(minisrv_config, 'msnserver', wtvshared, null, net, sessions);
    server.listen(ns, '127.0.0.1');
    return server;
}

const serverA = makeServer({
    ns: 11863, sb: 11864, peer: 11865, domain: 'a.local', service: 'ServerA',
    peerDomains: ['b.local', 'ServerB'], peerPort: 21865, tmp: tmpA,
    sessions: { 'ssid-alice': fakeSession('alice', 'a.local', 'alicepass') }
});
const serverB = makeServer({
    ns: 21863, sb: 21864, peer: 21865, domain: 'b.local', service: 'ServerB',
    peerDomains: ['a.local', 'ServerA'], peerPort: 11865, tmp: tmpB,
    sessions: { 'ssid-bob': fakeSession('bob', 'b.local', 'bobpass') }
});

// ---- Tiny MSNP3 client (from test-msn.js) ----
let failures = 0;
class Client {
    constructor(name, nsPort) {
        this.name = name;
        this.nsPort = nsPort;
        this.trid = 0;
        this.lines = [];
        this.waiters = [];
        this.buffer = Buffer.alloc(0);
        this.payloadNeeded = 0;
    }
    connect(port) {
        return new Promise((resolve) => {
            this.socket = net.connect(port, '127.0.0.1', resolve);
            this.socket.on('data', (chunk) => {
                this.buffer = Buffer.concat([this.buffer, chunk]);
                this.pump();
            });
            this.socket.on('error', () => {});
        });
    }
    pump() {
        while (true) {
            if (this.payloadNeeded > 0) {
                if (this.buffer.length < this.payloadNeeded) return;
                const payload = this.buffer.slice(0, this.payloadNeeded).toString('latin1');
                this.buffer = this.buffer.slice(this.payloadNeeded);
                this.payloadNeeded = 0;
                this.deliver({ payload });
                continue;
            }
            const idx = this.buffer.indexOf('\r\n');
            if (idx === -1) return;
            const line = this.buffer.slice(0, idx).toString('latin1');
            this.buffer = this.buffer.slice(idx + 2);
            if (!line) continue;
            const parts = line.split(' ');
            if (parts[0] === 'MSG' && parts.length >= 4 && !isNaN(parseInt(parts[3], 10))) {
                this.payloadNeeded = parseInt(parts[3], 10);
                this.deliver({ line });
                continue;
            }
            this.deliver({ line });
        }
    }
    deliver(item) {
        const w = this.waiters.shift();
        if (w) w(item); else this.lines.push(item);
    }
    next() {
        if (this.lines.length) return Promise.resolve(this.lines.shift());
        return new Promise((res) => this.waiters.push(res));
    }
    async expect(prefix, label) {
        // Skip stray presence lines (a redundant NLN after ADD is normal)
        while (true) {
            const item = await this.next();
            const line = item.line || '';
            const isPresence = /^(NLN|ILN|FLN) /.test(line);
            const wantsPresence = ['NLN', 'ILN', 'FLN'].includes(prefix);
            if (isPresence && !wantsPresence) continue;
            const ok = line.startsWith(prefix);
            console.log(`${ok ? 'PASS' : 'FAIL'} [${this.name}] ${label}: ${line}`);
            if (!ok) failures++;
            return line;
        }
    }
    async expectOneOf(prefixes, label) {
        while (true) {
            const item = await this.next();
            const line = item.line || '';
            const isPresence = /^(NLN|ILN|FLN) /.test(line);
            const wantsPresence = prefixes.some(p => ['NLN', 'ILN', 'FLN'].includes(p));
            if (isPresence && !wantsPresence) continue;
            const ok = prefixes.some(p => line.startsWith(p));
            console.log(`${ok ? 'PASS' : 'FAIL'} [${this.name}] ${label}: ${line}`);
            if (!ok) failures++;
            return line;
        }
    }
    send(line) { this.socket.write(line + '\r\n'); }
    nextTrid() { return ++this.trid; }
    async login(email, password) {
        await this.connect(this.nsPort);
        this.send(`VER ${this.nextTrid()} MSNP3 CVR0`);
        await this.expect('VER', 'VER reply');
        this.send(`INF ${this.nextTrid()}`);
        await this.expect('INF', 'INF reply');
        this.send(`USR ${this.nextTrid()} MD5 I ${email}`);
        const chal = await this.expect('USR', 'challenge');
        const challenge = chal.split(' ')[4];
        const hash = crypto.createHash('md5').update(challenge + password).digest('hex');
        this.send(`USR ${this.nextTrid()} MD5 S ${hash}`);
        await this.expect('USR', 'login OK');
        this.send(`SYN ${this.nextTrid()} 0`);
        await this.expect('SYN', 'SYN reply');
        for (let i = 0; i < 4; i++) await this.expect('LST', 'LST line');
        this.send(`REA ${this.nextTrid()} ${email} ${this.name}Box`);
        await this.expect('REA', 'REA confirm');
        this.send(`CHG ${this.nextTrid()} NLN`);
        await this.expect('CHG', 'CHG confirm');
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await sleep(800); // listeners bind + peer link authenticates

    const alice = new Client('Alice', 11863);
    const bob = new Client('Bob', 21863);

    console.log('--- Alice logs in (server A) ---');
    await alice.login('alice@a.local', 'alicepass');

    console.log('--- Bob logs in (server B) ---');
    await bob.login('bob@b.local', 'bobpass');
    await sleep(300); // let Bob's PRESENCE reach A

    console.log('--- Alice adds Bob (cross-server) ---');
    alice.send(`ADD ${alice.nextTrid()} FL bob@b.local BobBox`);
    await alice.expect('ADD', 'ADD confirm');
    await alice.expectOneOf(['ILN', 'NLN'], 'Alice sees Bob online');
    await bob.expect('ADD', 'Bob notified of RL add');

    console.log('--- Bob adds Alice (cross-server) ---');
    bob.send(`ADD ${bob.nextTrid()} FL alice@a.local AliceBox`);
    await bob.expect('ADD', 'ADD confirm');
    await bob.expectOneOf(['ILN', 'NLN'], 'Bob sees Alice online');
    await alice.expect('ADD', 'Alice notified of RL add');

    console.log('--- Alice opens a chat with Bob (cross-server) ---');
    alice.send(`XFR ${alice.nextTrid()} SB`);
    const xfr = await alice.expect('XFR', 'XFR SB reply');
    const sbCookie = xfr.split(' ').pop();
    const aliceSB = new Client('AliceSB', 11863);
    await aliceSB.connect(11864);
    aliceSB.send(`USR ${aliceSB.nextTrid()} alice@a.local ${sbCookie}`);
    await aliceSB.expect('USR', 'SB USR OK');
    aliceSB.send(`CAL ${aliceSB.nextTrid()} bob@b.local`);
    await aliceSB.expect('CAL', 'CAL RINGING (after CHATACK)');
    const rng = await bob.expect('RNG', 'Bob gets RNG');
    const rngParts = rng.split(' ');
    const sessionId = rngParts[1];
    const bobCookie = rngParts[4];
    const bobSB = new Client('BobSB', 21863);
    await bobSB.connect(21864);
    bobSB.send(`ANS ${bobSB.nextTrid()} bob@b.local ${bobCookie} ${sessionId}`);
    await bobSB.expect('IRO', 'Bob sees Alice in session');
    await bobSB.expect('ANS', 'ANS OK');
    await aliceSB.expect('JOI', 'Alice sees Bob join');

    console.log('--- Messages both ways (cross-server) ---');
    const body1 = 'MIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nHello from Alice';
    aliceSB.send(`MSG ${aliceSB.nextTrid()} A ${Buffer.byteLength(body1)}`);
    aliceSB.socket.write(body1);
    await aliceSB.expect('ACK', 'Alice gets ACK');
    await bobSB.expect('MSG', 'Bob gets MSG header');
    const got1 = await bobSB.next();
    console.log(`${got1.payload && got1.payload.includes('Hello from Alice') ? 'PASS' : 'FAIL'} [BobSB] message body: ${JSON.stringify(got1.payload)}`);
    if (!got1.payload || !got1.payload.includes('Hello from Alice')) failures++;

    const body2 = 'MIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nHi Alice, Bob here';
    bobSB.send(`MSG ${bobSB.nextTrid()} N ${Buffer.byteLength(body2)}`);
    bobSB.socket.write(body2);
    await aliceSB.expect('MSG', 'Alice gets MSG header');
    const got2 = await aliceSB.next();
    console.log(`${got2.payload && got2.payload.includes('Hi Alice, Bob here') ? 'PASS' : 'FAIL'} [AliceSB] message body: ${JSON.stringify(got2.payload)}`);
    if (!got2.payload || !got2.payload.includes('Hi Alice, Bob here')) failures++;

    console.log('--- Bob leaves chat, then signs out ---');
    bobSB.send('OUT');
    await aliceSB.expect('BYE', 'Alice sees Bob leave');
    bob.send('OUT');
    await alice.expect('FLN', 'Alice sees Bob go offline (FLN)');

    console.log('--- Stores persisted? ---');
    const storeA = JSON.parse(fs.readFileSync(path.join(tmpA, 'SessionStore', 'minisrv_internal_msn', 'messenger.json'), 'utf8'));
    const storeB = JSON.parse(fs.readFileSync(path.join(tmpB, 'SessionStore', 'minisrv_internal_msn', 'messenger.json'), 'utf8'));
    const aOk = storeA.users['alice@a.local'] && storeA.users['alice@a.local'].FL['bob@b.local'] !== undefined;
    const bOk = storeB.users['bob@b.local'] && storeB.users['bob@b.local'].RL['alice@a.local'] !== undefined;
    console.log(`${aOk ? 'PASS' : 'FAIL'} server A store has Alice FL bob@b.local`);
    console.log(`${bOk ? 'PASS' : 'FAIL'} server B store has Bob RL alice@a.local`);
    if (!aOk) failures++;
    if (!bOk) failures++;

    console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} FAILURE(S)`);
    process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('TEST ERROR:', e); process.exit(1); });
