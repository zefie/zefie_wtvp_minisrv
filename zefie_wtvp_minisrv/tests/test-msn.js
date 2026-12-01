// test-msn.js — host test for WTVMSN.js
// Spins up the module with fake minisrv plumbing, then runs two scripted
// MSNP3 clients (Alice, Bob) through the exact sequence the WebTV box used
// in the 2026-12-01 sniff, plus contact add, presence, and a chat session.
// Run: node test-msn.js   (expects WTVMSN.js in the same folder)

const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const WTVMessenger = require('./WTVMessenger.js');

const NS_PORT = 11863;
const SB_PORT = 11864;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msn-test-'));

// ---- Fake minisrv plumbing ----
const minisrv_config = {
    config: { SessionStore: 'SessionStore', keys: { user_data_key: 'test-key' } },
    services: {
        msnserver: {
            protocol: 'MSNP',
            handler_module: 'WTVMSN',
            handler_handles_port: true,
            port: NS_PORT,
            switchboard_port: SB_PORT,
            advertise_host: '127.0.0.1',
            debug: false
        }
    }
};
const wtvshared = { getAbsolutePath: (p) => path.join(tmp, p) };

function fakeSession(email, domain, password) {
    const data = { messenger_email: email, messenger_domain: domain, messenger_password: password };
    return {
        getSessionData: (k) => data[k],
        decryptPassword: (c) => c // fake: stored value IS the password (real one is AES)
    };
}
const ssid_sessions = {
    'ssid-alice': fakeSession('alice', 'test.local', 'alicepass'),
    'ssid-bob': fakeSession('bob', 'test.local', 'bobpass')
};

const server = new WTVMessenger(minisrv_config, 'msnserver', wtvshared, null, net, ssid_sessions);
server.listen(NS_PORT, '127.0.0.1'); // app.js does this for handler_handles_port modules

// ---- Tiny MSNP3 client ----
class Client {
    constructor(name) {
        this.name = name;
        this.trid = 0;
        this.lines = [];
        this.waiters = [];
        this.buffer = Buffer.alloc(0);
        this.payloadNeeded = 0;
        this.pendingPayload = null;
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
        const item = await this.next();
        const line = item.line || '';
        const ok = line.startsWith(prefix);
        console.log(`${ok ? 'PASS' : 'FAIL'} [${this.name}] ${label}: ${line}`);
        if (!ok) { failures++; }
        return line;
    }
    send(line) {
        this.socket.write(line + '\r\n');
    }
    nextTrid() { return ++this.trid; }
    async login(email, password) {
        await this.connect(NS_PORT);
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

let failures = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await sleep(300); // let listeners bind

    const alice = new Client('Alice');
    const bob = new Client('Bob');

    console.log('--- Alice logs in ---');
    await alice.login('alice@test.local', 'alicepass');

    console.log('--- Bob logs in ---');
    await bob.login('bob@test.local', 'bobpass');

    console.log('--- Alice adds Bob ---');
    alice.send(`ADD ${alice.nextTrid()} FL bob@test.local BobBox`);
    await alice.expect('ADD', 'ADD confirm');
    await alice.expect('ILN', 'Alice sees Bob online (ILN)');
    await bob.expect('ADD', 'Bob notified of RL add');

    console.log('--- Bob adds Alice (so presence flows both ways) ---');
    bob.send(`ADD ${bob.nextTrid()} FL alice@test.local AliceBox`);
    await bob.expect('ADD', 'ADD confirm');
    await bob.expect('ILN', 'Bob sees Alice online (ILN)');
    await alice.expect('ADD', 'Alice notified of RL add');

    console.log('--- Alice opens a chat with Bob ---');
    alice.send(`XFR ${alice.nextTrid()} SB`);
    const xfr = await alice.expect('XFR', 'XFR SB reply');
    const sbCookie = xfr.split(' ').pop();
    const aliceSB = new Client('AliceSB');
    await aliceSB.connect(SB_PORT);
    aliceSB.send(`USR ${aliceSB.nextTrid()} alice@test.local ${sbCookie}`);
    await aliceSB.expect('USR', 'SB USR OK');
    aliceSB.send(`CAL ${aliceSB.nextTrid()} bob@test.local`);
    await aliceSB.expect('CAL', 'CAL RINGING');
    const rng = await bob.expect('RNG', 'Bob gets RNG');
    const rngParts = rng.split(' ');
    const sessionId = rngParts[1];
    const bobCookie = rngParts[4];
    const bobSB = new Client('BobSB');
    await bobSB.connect(SB_PORT);
    bobSB.send(`ANS ${bobSB.nextTrid()} bob@test.local ${bobCookie} ${sessionId}`);
    await bobSB.expect('IRO', 'Bob sees Alice in session');
    await bobSB.expect('ANS', 'ANS OK');
    await aliceSB.expect('JOI', 'Alice sees Bob join');

    console.log('--- Messages both ways ---');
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

    console.log('--- Store persisted? ---');
    const storeFile = path.join(tmp, 'SessionStore', 'minisrv_internal_msn', 'messenger.json');
    const storeOk = fs.existsSync(storeFile) && JSON.parse(fs.readFileSync(storeFile, 'utf8')).users['alice@test.local'];
    console.log(`${storeOk ? 'PASS' : 'FAIL'} store file written with Alice's data`);
    if (!storeOk) failures++;

    console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} FAILURE(S)`);
    process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('TEST ERROR:', e); process.exit(1); });
