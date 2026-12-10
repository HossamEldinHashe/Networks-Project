/**
 * End-to-end tests against a real server on random ports.
 * Each test maps to an item of the grading checklist.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createApp } from '../server/app.js';
import { NodeChatClient } from '../client/node-client.js';
import * as cbp from '../shared/binary-codec.js';

const TRANSPORTS = ['ws-json', 'ws-cbp', 'tcp-cbp'];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lanchat-test-'));
const DB = path.join(tmp, 'test.db');
let app;
let n = 0;

const opts = { HTTP_PORT: 0, TCP_PORT: 0, DB_PATH: DB, LOG_LEVEL: 'silent', discovery: false, HEARTBEAT_MS: 60000 };
const startServer = async () => { app = await createApp(opts); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function client(transport = 'ws-json') {
  const c = new NodeChatClient({ httpPort: app.httpPort, tcpPort: app.tcpPort, transport });
  await c.connect();
  return c;
}
async function newUser(transport = 'ws-json') {
  const c = await client(transport);
  const name = `user${++n}_${transport.replace('-', '')}`.slice(0, 20);
  await c.register(name, 'secret1', `User ${n}`);
  return c;
}
/** Collect MSG frames received by `c` from now on. */
function inbox(c) {
  const list = [];
  c.on('MSG', (m) => list.push(m));
  return list;
}

before(startServer);
after(async () => {
  await app?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('network/link: clients on all three transports connect and authenticate', async () => {
  for (const t of TRANSPORTS) {
    const c = await newUser(t);
    assert.ok(c.token, `${t} got a session token`);
    await c.close();
  }
});

test('auth: wrong password and duplicate username are refused; token resumes the session', async () => {
  const a = await newUser();
  const b = await client();
  await assert.rejects(b.login(a.user, 'wrong'), { code: 'INVALID_CREDENTIALS' });
  await assert.rejects(b.register(a.user, 'whatever'), { code: 'USERNAME_TAKEN' });
  await assert.rejects(b.register('NO SPACES!', 'whatever'), { code: 'BAD_REQUEST' });
  const ok = await b.login(a.user, 'secret1');
  assert.equal(ok.user.username, a.user);
  const c = await client('tcp-cbp');
  const resumed = await c.resume(a.token);
  assert.equal(resumed.user.username, a.user);
  await assert.rejects((await client()).resume('not-a-token'), { code: 'INVALID_TOKEN' });
  await Promise.all([a.close(), b.close(), c.close()]);
});

test('requests before login are refused', async () => {
  const c = await client();
  const err = c.waitFor('ERROR');
  c.send({ type: 'SEND', cid: 'abcdefgh123', to: 'u:x', body: 'hi' });
  assert.equal((await err).code, 'NOT_AUTHENTICATED');
  await c.close();
});

test('transport: bi-directional real-time DMs between every pair of transports', async () => {
  for (const ta of TRANSPORTS) {
    for (const tb of TRANSPORTS) {
      const a = await newUser(ta);
      const b = await newUser(tb);
      const inB = inbox(b);
      const inA = inbox(a);
      const ack1 = await a.sendChat(`u:${b.user}`, `hello from ${ta}`);
      const ack2 = await b.sendChat(`u:${a.user}`, `reply from ${tb} ✓`);
      await sleep(30);
      assert.equal(inB.length, 1, `${ta} -> ${tb}`);
      assert.equal(inB[0].body, `hello from ${ta}`);
      assert.equal(inB[0].from, a.user);
      assert.equal(inB[0].seq, ack1.seq);
      assert.equal(inA.length, 1, `${tb} -> ${ta}`);
      assert.equal(inA[0].body, `reply from ${tb} ✓`);
      assert.ok(ack2.seq > ack1.seq, 'seq increases');
      await Promise.all([a.close(), b.close()]);
    }
  }
});

test('transport: many simultaneous clients all exchange messages', async () => {
  const clients = await Promise.all(Array.from({ length: 30 }, (_, i) => newUser(TRANSPORTS[i % 3])));
  const boxes = clients.map(inbox);
  // everyone sends one message to the next client in the ring, concurrently
  await Promise.all(clients.map((c, i) => c.sendChat(`u:${clients[(i + 1) % clients.length].user}`, `ring ${i}`)));
  await sleep(100);
  boxes.forEach((box, i) => {
    const from = (i - 1 + clients.length) % clients.length;
    assert.equal(box.length, 1, `client ${i}`);
    assert.equal(box[0].body, `ring ${from}`);
  });
  assert.ok(app.service.connections.size >= 30);
  await Promise.all(clients.map((c) => c.close()));
});

test('offline sync: messages sent while offline arrive on reconnect, without duplicates', async () => {
  const a = await newUser('ws-json');
  const b = await newUser('ws-cbp');
  const bName = b.user;
  const bToken = b.token;
  // B is online and sees one message
  const live = inbox(b);
  await a.sendChat(`u:${bName}`, 'while online');
  await sleep(30);
  const lastSeq = live.at(-1).seq;
  // B goes offline (Wi-Fi lost: abrupt close), A keeps writing
  b.destroy();
  await sleep(50);
  for (let i = 0; i < 5; i++) await a.sendChat(`u:${bName}`, `offline ${i}`);
  // B reconnects on another transport with its token and asks for everything after lastSeq
  const b2 = await client('tcp-cbp');
  await b2.resume(bToken);
  const { messages } = await b2.sync(lastSeq);
  assert.deepEqual(messages.map((m) => m.body), ['offline 0', 'offline 1', 'offline 2', 'offline 3', 'offline 4']);
  assert.equal(new Set(messages.map((m) => m.seq)).size, 5, 'no duplicates');
  // a second sync from the newest seq returns nothing
  const again = await b2.sync(messages.at(-1).seq);
  assert.equal(again.messages.length, 0);
  await Promise.all([a.close(), b2.close()]);
});

test('no duplication: a retransmitted message (same cid) is stored and delivered once', async () => {
  const a = await newUser('tcp-cbp');
  const b = await newUser('ws-json');
  const inB = inbox(b);
  const before = app.storage.stats().messages;
  const cid = 'retry-cid-0001';
  const ack1 = await a.sendChat(`u:${b.user}`, 'only once', cid);
  const ack2 = await a.sendChat(`u:${b.user}`, 'only once', cid); // e.g. ACK was lost, client resends
  const ack3 = await a.sendChat(`u:${b.user}`, 'only once', cid);
  await sleep(50);
  assert.equal(ack1.seq, ack2.seq);
  assert.equal(ack2.seq, ack3.seq);
  assert.equal(inB.length, 1);
  assert.equal(app.storage.stats().messages, before + 1);
  assert.ok(app.metrics.c.duplicatesSuppressed >= 2);
  await Promise.all([a.close(), b.close()]);
});

test('no loss: 500 messages sent back-to-back all arrive, in order', async () => {
  const a = await newUser('ws-cbp');
  const b = await newUser('tcp-cbp');
  const inB = inbox(b);
  const N = 500;
  await Promise.all(Array.from({ length: N }, (_, i) => a.sendChat(`u:${b.user}`, `m${i}`)));
  await sleep(200);
  assert.equal(inB.length, N);
  assert.deepEqual(inB.map((m) => m.body), Array.from({ length: N }, (_, i) => `m${i}`));
  await Promise.all([a.close(), b.close()]);
});

test('multi-device: a message sent from one device appears on the same user\'s other device', async () => {
  const phone = await newUser('ws-json');
  const laptop = await client('ws-cbp');
  await laptop.resume(phone.token);
  const friend = await newUser('ws-json');
  const onLaptop = inbox(laptop);
  await phone.sendChat(`u:${friend.user}`, 'synced to my other device');
  await sleep(30);
  assert.equal(onLaptop.length, 1);
  assert.equal(onLaptop[0].from, phone.user);
  await Promise.all([phone.close(), laptop.close(), friend.close()]);
});

test('encapsulation: malformed frames get an ERROR and the connection keeps working', async () => {
  const j = await newUser('ws-json');
  let err = j.waitFor('ERROR');
  j.sendRaw('{this is not json');
  assert.equal((await err).code, 'BAD_FRAME');
  err = j.waitFor('ERROR');
  j.send({ type: 'SEND', cid: 'abcdefgh', to: 'u:x' }); // missing body
  assert.equal((await err).code, 'BAD_REQUEST');
  assert.ok((await j.ping()) >= 0, 'still alive');

  const w = await newUser('ws-cbp');
  const bad = cbp.encode({ type: 'PING', ts: 1 }).slice();
  bad[bad.length - 1] ^= 0xff; // corrupt payload -> CRC mismatch
  err = w.waitFor('ERROR');
  w.sendRaw(bad);
  assert.match((await err).message, /CRC/);
  assert.ok((await w.ping()) >= 0, 'still alive');
  await Promise.all([j.close(), w.close()]);
});

test('encapsulation: a corrupt TCP stream closes only that client', async () => {
  const victim = await newUser('tcp-cbp');
  const bystander = await newUser('tcp-cbp');
  const closed = new Promise((r) => victim.once('close', r));
  victim.sendRaw(Buffer.from('GET / HTTP/1.1\r\n\r\n'));
  await closed;
  assert.ok((await bystander.ping()) >= 0);
  await bystander.close();
});

test('graceful handling: abrupt disconnects do not disrupt other clients; presence updates', async () => {
  const a = await newUser('ws-json');
  const b = await newUser('tcp-cbp');
  const c = await newUser('ws-cbp');
  const offline = a.waitFor('PRESENCE', (p) => p.username === b.user && p.online === false);
  const beforeAbnormal = app.metrics.c.abnormalDisconnects;
  b.destroy(); // kill the TCP socket with no FIN-handshake at the app level
  c.destroy(); // kill a WebSocket without a close frame
  await offline;
  await sleep(50);
  assert.ok(app.metrics.c.abnormalDisconnects >= beforeAbnormal + 2);
  // A still works, and can message an offline user (stored for later)
  assert.ok((await a.ping()) >= 0);
  const ack = await a.sendChat(`u:${b.user}`, 'you will get this later');
  assert.ok(ack.seq > 0);
  await a.close();
});

test('raw half-open socket that never speaks is cleaned up without affecting others', async () => {
  const s = net.connect({ port: app.tcpPort, host: '127.0.0.1' });
  await new Promise((r) => s.once('connect', r));
  const a = await newUser('ws-json');
  s.destroy();
  await sleep(50);
  assert.ok((await a.ping()) >= 0);
  await a.close();
});

test('group chat: create, fan-out to all members on mixed transports, non-members refused', async () => {
  const owner = await newUser('ws-json');
  const m1 = await newUser('ws-cbp');
  const m2 = await newUser('tcp-cbp');
  const outsider = await newUser('ws-json');
  const g1 = m1.waitFor('GROUP');
  const g2 = m2.waitFor('GROUP');
  const group = await owner.createGroup('Project Team', [m1.user, m2.user, m2.user.toUpperCase()]);
  assert.deepEqual(group.members.sort(), [owner.user, m1.user, m2.user].sort());
  assert.equal((await g1).group.id, group.id);
  assert.equal((await g2).group.id, group.id);

  const in1 = inbox(m1);
  const in2 = inbox(m2);
  const inOut = inbox(outsider);
  await owner.sendChat(`g:${group.id}`, 'hello team');
  await m2.sendChat(`g:${group.id}`, 'hi from tcp');
  await sleep(50);
  assert.deepEqual(in1.map((m) => m.body), ['hello team', 'hi from tcp']);
  assert.deepEqual(in2.map((m) => m.body), ['hello team']);
  assert.equal(inOut.length, 0);
  await assert.rejects(outsider.sendChat(`g:${group.id}`, 'let me in'), { code: 'NOT_A_MEMBER' });
  await assert.rejects(owner.sendChat('g:999999', 'x'), { code: 'NO_SUCH_RECIPIENT' });
  await assert.rejects(owner.sendChat('u:nobody_here', 'x'), { code: 'NO_SUCH_RECIPIENT' });
  await Promise.all([owner.close(), m1.close(), m2.close(), outsider.close()]);
});

test('persistence: users, groups and history survive a server restart', async () => {
  const a = await newUser('ws-json');
  const b = await newUser('ws-cbp');
  const group = await a.createGroup('Persisted', [b.user]);
  await a.sendChat(`u:${b.user}`, 'before restart (dm)');
  await a.sendChat(`g:${group.id}`, 'before restart (group)');
  const bName = b.user;
  await Promise.all([a.close(), b.close()]);

  await app.close();
  await startServer(); // same DB file, new process state

  const b2 = await client('tcp-cbp');
  const auth = await b2.login(bName, 'secret1');
  assert.ok(auth.groups.some((g) => g.name === 'Persisted'));
  const { messages } = await b2.sync(0);
  const bodies = messages.map((m) => m.body);
  assert.ok(bodies.includes('before restart (dm)'));
  assert.ok(bodies.includes('before restart (group)'));
  await b2.close();
});

test('sync pages through large histories (more flag)', async () => {
  const a = await newUser('ws-cbp');
  const b = await newUser('ws-cbp');
  for (let i = 0; i < 1200; i += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, k) => a.sendChat(`u:${b.user}`, `h${i + k}`)));
  }
  await sleep(300); // let the live pushes of those messages arrive first
  const { messages } = await b.sync(0);
  assert.equal(messages.length, 1200);
  assert.equal(messages.at(-1).body, 'h1199');
  await Promise.all([a.close(), b.close()]);
});

test('metrics: endpoint reports connections, rates, bytes per protocol', async () => {
  const a = await newUser('ws-json');
  const res = await fetch(`http://127.0.0.1:${app.httpPort}/api/metrics`);
  const m = await res.json();
  assert.ok(m.connections.active >= 1);
  assert.ok(m.connections.byProtocol['ws-json'] >= 1);
  assert.ok(m.totals.chatMessages > 0);
  assert.ok(m.perProtocol.bytesOut['ws-cbp'] > 0);
  assert.equal(typeof m.rates.bytesInPerSec, 'number');
  assert.ok(Array.isArray(m.connectionList));
  assert.equal(m.storage.driver.length > 0, true);
  await a.close();
});

test('http: serves the web client and refuses path traversal', async () => {
  const base = `http://127.0.0.1:${app.httpPort}`;
  assert.equal((await fetch(`${base}/`)).status, 200);
  assert.equal((await fetch(`${base}/shared/protocol.js`)).status, 200);
  assert.equal((await fetch(`${base}/dashboard`)).status, 200);
  assert.equal((await fetch(`${base}/api/qr.svg`)).headers.get('content-type'), 'image/svg+xml');
  assert.equal((await fetch(`${base}/%2e%2e/package.json`)).status, 404);
  assert.equal((await fetch(`${base}/shared/%2e%2e%2fpackage.json`)).status, 404);
});
