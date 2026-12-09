#!/usr/bin/env node
/**
 * Performance benchmarks.   npm run bench           (local, loopback)
 *                           npm run bench -- --host 192.168.1.20 --http 3000 --tcp 5050
 *
 * With no --host it starts its own throw-away server (temporary database), so
 * the numbers measure the software only (loopback, no Wi-Fi). Point it at the
 * laptop from another machine on the Wi-Fi to include the real network.
 *
 * Measures:
 *   1. bytes on the wire per message, JSON vs CBP
 *   2. codec CPU cost (encode + decode)
 *   3. end-to-end latency sender -> server -> recipient, per transport
 *   4. throughput (burst), per transport
 *   5. scalability: latency as the number of connected clients grows
 *   6. group fan-out vs direct message (additional-feature comparison)
 *   7. history sync: full vs incremental (persistence feature)
 * Results: bench/results.json and bench/RESULTS.md
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/app.js';
import { NodeChatClient } from '../client/node-client.js';
import * as json from '../shared/json-codec.js';
import * as cbp from '../shared/binary-codec.js';
import { newCid } from '../shared/protocol.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({
  options: {
    host: { type: 'string' },
    http: { type: 'string', default: '3000' },
    tcp: { type: 'string', default: '5050' },
    quick: { type: 'boolean', default: false },
  },
});
const Q = args.quick ? 0.25 : 1; // --quick shrinks every workload
const TRANSPORTS = ['ws-json', 'ws-cbp', 'tcp-cbp'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  const p = (q) => s[Math.min(s.length - 1, Math.floor(s.length * q))];
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  const r = (x) => +x.toFixed(3);
  return { n: s.length, mean: r(mean), p50: r(p(0.5)), p95: r(p(0.95)), p99: r(p(0.99)), max: r(s[s.length - 1]) };
};
const log = (...a) => console.log(...a);

let app = null;
let tmpDir = null;
let target;
if (args.host) {
  target = { host: args.host, httpPort: Number(args.http), tcpPort: Number(args.tcp) };
} else {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lanchat-bench-'));
  app = await createApp({ HTTP_PORT: 0, TCP_PORT: 0, DB_PATH: path.join(tmpDir, 'bench.db'), LOG_LEVEL: 'silent', discovery: false, HEARTBEAT_MS: 600000 });
  target = { host: '127.0.0.1', httpPort: app.httpPort, tcpPort: app.tcpPort };
}

let userN = 0;
const runId = Date.now().toString(36).slice(-4);
async function user(transport) {
  const c = new NodeChatClient({ ...target, transport });
  await c.connect();
  await c.register(`b${runId}_${++userN}`, 'benchpass', `Bench ${userN}`);
  return c;
}

const results = {
  environment: {
    date: new Date().toISOString(),
    node: process.version,
    platform: `${os.type()} ${os.release()} ${os.arch()}`,
    cpu: os.cpus()[0]?.model ?? 'unknown',
    cores: os.cpus().length,
    network: args.host ? `remote server ${args.host}` : 'loopback (127.0.0.1), server in the same process',
    storage: app?.storage.driver ?? 'remote',
  },
};

/* 1. Size on the wire */
log('1) bytes per message…');
{
  const ts = 1765280000123;
  const cid = '3f2b8c1e-9d4a-4c7b-8e2f-1a2b3c4d5e6f';
  const cases = {
    'SEND, 5-char body': { type: 'SEND', cid, to: 'u:bob', body: 'Hi :)' },
    'SEND, 50-char body': { type: 'SEND', cid, to: 'u:bob', body: 'x'.repeat(50) },
    'SEND, 500-char body': { type: 'SEND', cid, to: 'u:bob', body: 'x'.repeat(500) },
    'MSG (delivered), 50-char body': { type: 'MSG', seq: 12345, cid, from: 'alice', to: 'u:bob', body: 'x'.repeat(50), ts },
    ACK: { type: 'ACK', cid, seq: 12345, ts },
    PING: { type: 'PING', ts },
    'AUTH_OK (4 users, 1 group)': {
      type: 'AUTH_OK', token: 'x'.repeat(43), lastSeq: 12345, user: { username: 'alice', displayName: 'Alice Ahmed' },
      users: ['alice', 'bob', 'carol', 'dave'].map((u, i) => ({ username: u, displayName: `${u} name`, online: i % 2 === 0 })),
      groups: [{ id: 1, name: 'Networks Team', createdBy: 'alice', members: ['alice', 'bob', 'carol', 'dave'] }],
    },
  };
  results.size = Object.entries(cases).map(([name, msg]) => {
    const j = json.wireSize(json.encode(msg));
    const b = cbp.wireSize(cbp.encode(msg));
    return { message: name, jsonBytes: j, cbpBytes: b, cbpVsJson: `${(((b - j) / j) * 100).toFixed(1)}%` };
  });
  console.table(results.size);
}

/* 2. Codec CPU */
log('2) codec speed…');
{
  const msg = { type: 'MSG', seq: 12345, cid: newCid(), from: 'alice', to: 'u:bob', body: 'See you at the lab at 5pm?', ts: Date.now() };
  const N = Math.round(200000 * Q);
  const time = (fn) => { for (let i = 0; i < 2000; i++) fn(); const t = performance.now(); for (let i = 0; i < N; i++) fn(); return performance.now() - t; };
  const jEnc = json.encode(msg);
  const bEnc = cbp.encode(msg);
  results.codec = [
    { codec: 'JSON', encodeUs: +((time(() => json.encode(msg)) * 1000) / N).toFixed(3), decodeUs: +((time(() => json.decode(jEnc)) * 1000) / N).toFixed(3) },
    { codec: 'CBP', encodeUs: +((time(() => cbp.encode(msg)) * 1000) / N).toFixed(3), decodeUs: +((time(() => cbp.decode(bEnc)) * 1000) / N).toFixed(3) },
  ];
  console.table(results.codec);
}

/** Send `count` messages one at a time (next after previous arrives); returns latencies in ms. */
async function pingPongLatency(sender, receiver, to, count) {
  const lat = [];
  for (let i = 0; i < count; i++) {
    const cid = newCid();
    const got = receiver.waitFor('MSG', (m) => m.cid === cid, 10000);
    const t0 = performance.now();
    sender.send({ type: 'SEND', cid, to, body: `latency probe ${i}` });
    await got;
    lat.push(performance.now() - t0);
  }
  return lat;
}

/* 3. Latency per transport */
log('3) end-to-end latency per transport…');
results.latency = [];
for (const t of TRANSPORTS) {
  const a = await user(t);
  const b = await user(t);
  await pingPongLatency(a, b, `u:${b.user}`, 50); // warm-up
  const lat = await pingPongLatency(a, b, `u:${b.user}`, Math.round(1000 * Q));
  const rtt = [];
  for (let i = 0; i < Math.round(300 * Q); i++) rtt.push(await a.ping());
  results.latency.push({ transport: t, ...stats(lat), pingRttMean: stats(rtt).mean });
  await Promise.all([a.close(), b.close()]);
}
console.table(results.latency);

/* 4. Throughput */
log('4) throughput (burst)…');
results.throughput = [];
for (const t of TRANSPORTS) {
  const a = await user(t);
  const b = await user(t);
  const N = Math.round(5000 * Q);
  let got = 0;
  const done = new Promise((r) => b.on('MSG', () => { if (++got === N) r(); }));
  const bytes0 = b.bytesIn;
  const t0 = performance.now();
  for (let i = 0; i < N; i++) a.send({ type: 'SEND', cid: newCid(), to: `u:${b.user}`, body: `burst message number ${i}` });
  await done;
  const sec = (performance.now() - t0) / 1000;
  results.throughput.push({ transport: t, messages: N, seconds: +sec.toFixed(3), msgsPerSec: Math.round(N / sec), recvBytesPerMsg: Math.round((b.bytesIn - bytes0) / N) });
  await sleep(200);
  await Promise.all([a.close(), b.close()]);
}
console.table(results.throughput);

/* 5. Scalability */
log('5) scalability…');
results.scalability = [];
for (const N of [2, 10, 50, 100, 200].map((x) => Math.max(2, Math.round(x * (args.quick ? 0.5 : 1))))) {
  const clients = [];
  for (let i = 0; i < N; i++) clients.push(await user(i % 2 ? 'ws-cbp' : 'ws-json'));
  const lat = [];
  const sent = new Map();
  for (const c of clients) c.on('MSG', (m) => { const t0 = sent.get(m.cid); if (t0 !== undefined) lat.push(performance.now() - t0); });
  const PER = Math.round(20 * Q) || 5;
  // every client sends PER messages to random peers, one every 50 ms (staggered) — a busy chat room
  await Promise.all(clients.map(async (c, i) => {
    await sleep(Math.random() * 50);
    for (let k = 0; k < PER; k++) {
      let j = Math.floor(Math.random() * N);
      if (j === i) j = (j + 1) % N;
      const cid = newCid();
      sent.set(cid, performance.now());
      c.send({ type: 'SEND', cid, to: `u:${clients[j].user}`, body: `load ${i}-${k}` });
      await sleep(50);
    }
  }));
  const expected = N * PER;
  for (let w = 0; w < 100 && lat.length < expected; w++) await sleep(50);
  const proc = app ? app.metrics.processingStats() : null;
  results.scalability.push({ clients: N, messages: expected, delivered: lat.length, offeredMsgsPerSec: Math.round(N * 20), ...stats(lat), serverAvgHandlingMs: proc?.avgMs ?? null });
  await Promise.all(clients.map((c) => c.close()));
  await sleep(200);
}
console.table(results.scalability);

/* 6. Group fan-out vs DM */
log('6) group fan-out vs direct message…');
results.groupFanout = [];
{
  const a = await user('ws-json');
  const b = await user('ws-json');
  const dm = await pingPongLatency(a, b, `u:${b.user}`, Math.round(300 * Q));
  results.groupFanout.push({ recipients: 1, kind: 'direct message', ...stats(dm) });
  await Promise.all([a.close(), b.close()]);
}
for (const size of [2, 5, 10, 25, 50]) {
  const members = [];
  for (let i = 0; i < size; i++) members.push(await user(i % 2 ? 'ws-cbp' : 'ws-json'));
  const owner = await user('ws-json');
  const group = await owner.createGroup(`bench-${size}`, members.map((m) => m.user));
  await sleep(50);
  const lat = [];
  for (let i = 0; i < Math.round(200 * Q); i++) {
    const cid = newCid();
    const all = Promise.all(members.map((m) => m.waitFor('MSG', (x) => x.cid === cid, 10000)));
    const t0 = performance.now();
    owner.send({ type: 'SEND', cid, to: `g:${group.id}`, body: `fan-out ${i}` });
    await all; // time until the LAST member has it
    lat.push(performance.now() - t0);
  }
  results.groupFanout.push({ recipients: size, kind: 'group (time to last member)', ...stats(lat) });
  await Promise.all([...members, owner].map((c) => c.close()));
}
console.table(results.groupFanout);

/* 7. Sync: full history vs incremental */
log('7) history sync, full vs incremental…');
results.sync = [];
for (const H of [1000, 5000].map((x) => Math.round(x * Q))) {
  for (const t of ['ws-json', 'ws-cbp']) {
    const a = await user(t);
    const b = await user(t);
    for (let i = 0; i < H; i += 250) {
      await Promise.all(Array.from({ length: Math.min(250, H - i) }, (_, k) => a.sendChat(`u:${b.user}`, `history message ${i + k} with a realistic length`)));
    }
    await sleep(300);
    const reader = new NodeChatClient({ ...target, transport: t });
    await reader.connect();
    await reader.resume(b.token);
    let bytes0 = reader.bytesIn;
    let t0 = performance.now();
    const full = await reader.sync(0);
    const fullMs = performance.now() - t0;
    const fullBytes = reader.bytesIn - bytes0;
    const since = full.messages[full.messages.length - 11].seq; // pretend we missed only the last 10
    bytes0 = reader.bytesIn;
    t0 = performance.now();
    const inc = await reader.sync(since);
    const incMs = performance.now() - t0;
    results.sync.push({
      history: H, transport: t,
      fullSyncMs: +fullMs.toFixed(1), fullSyncKB: +(fullBytes / 1024).toFixed(1), fullMsgs: full.messages.length,
      incrementalMs: +incMs.toFixed(2), incrementalBytes: reader.bytesIn - bytes0, incrementalMsgs: inc.messages.length,
    });
    await Promise.all([a.close(), b.close(), reader.close()]);
  }
}
console.table(results.sync);

/* write results */
fs.writeFileSync(path.join(HERE, 'results.json'), JSON.stringify(results, null, 2));
const table = (rows) => {
  const cols = Object.keys(rows[0]);
  return [`| ${cols.join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${cols.map((c) => r[c]).join(' | ')} |`)].join('\n');
};
const md = `# Benchmark results

Generated by \`npm run bench\` on ${results.environment.date}.

- Node ${results.environment.node} · ${results.environment.platform} · ${results.environment.cpu} (${results.environment.cores} cores)
- Network: **${results.environment.network}**. Loopback numbers measure the software only; Wi-Fi adds the radio
  round trip (measure it with the in-app *Network test* near and far from the access point).
- Latencies in milliseconds; sender and receiver timed with the same clock.

## 1. Bytes on the wire per message (application payload, excluding WebSocket/TCP/IP headers)
${table(results.size)}

## 2. Codec CPU cost (microseconds per operation)
${table(results.codec)}

## 3. End-to-end latency sender → server → recipient
${table(results.latency)}

## 4. Throughput (one sender, burst)
${table(results.throughput)}

## 5. Scalability (each client sends 1 msg / 50 ms to random peers)
${table(results.scalability)}

## 6. Group fan-out vs direct message (additional feature)
${table(results.groupFanout)}

## 7. History sync: full vs incremental (persistence feature)
${table(results.sync)}
`;
fs.writeFileSync(path.join(HERE, 'RESULTS.md'), md);
log(`\nwrote bench/results.json and bench/RESULTS.md`);

if (app) await app.close();
if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
process.exit(0);
