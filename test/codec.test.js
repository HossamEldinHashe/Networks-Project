/** Encapsulation tests for both application-layer protocols. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as json from '../shared/json-codec.js';
import * as cbp from '../shared/binary-codec.js';
import { Deframer } from '../shared/framer.js';
import { crc32 } from '../shared/crc32.js';
import { ProtocolError, validateClientMessage } from '../shared/protocol.js';

const SAMPLES = [
  { type: 'REGISTER', username: 'alice', password: 'pässwörd', displayName: 'Alice 🙂' },
  { type: 'LOGIN', username: 'bob', password: 'x'.repeat(100) },
  { type: 'RESUME', token: 'abcDEF123_-' },
  { type: 'SEND', cid: '0123456789abcdef', to: 'u:bob', body: 'مرحبا — hello\nnew line "quotes" \\ 😀' },
  { type: 'SYNC', since: 0 },
  { type: 'SYNC', since: 123456 },
  { type: 'PING', ts: 1765280000123 },
  { type: 'CREATE_GROUP', name: 'Team', members: ['bob', 'carol'] },
  { type: 'LOGOUT' },
  {
    type: 'AUTH_OK', token: 't', lastSeq: 42,
    user: { username: 'alice', displayName: 'Alice' },
    users: [{ username: 'alice', displayName: 'Alice', online: true }, { username: 'bob', displayName: 'Bob', online: false }],
    groups: [{ id: 1, name: 'Team', createdBy: 'alice', members: ['alice', 'bob'] }],
  },
  { type: 'AUTH_ERR', code: 'INVALID_CREDENTIALS', message: 'nope' },
  { type: 'MSG', seq: 7, cid: 'abcdefgh', from: 'alice', to: 'g:1', body: '', ts: 1765280000123 },
  { type: 'ACK', cid: 'abcdefgh', seq: 4294967295, ts: 1765280000123 },
  { type: 'SYNC_END', lastSeq: 9, count: 3, more: false },
  { type: 'PONG', ts: 1.5, serverTs: 1765280000999 },
  { type: 'PRESENCE', username: 'bob', displayName: 'Bob', online: false },
  { type: 'GROUP', group: { id: 3, name: 'G', createdBy: 'a', members: [] } },
  { type: 'ERROR', code: 'BAD_FRAME', message: 'x', cid: null },
];

for (const codec of [json, cbp]) {
  test(`${codec.NAME}: every message type survives encode -> decode unchanged`, () => {
    for (const msg of SAMPLES) assert.deepEqual(codec.decode(codec.encode(msg)), msg, msg.type);
  });
  test(`${codec.NAME}: unknown type cannot be encoded`, () => {
    assert.throws(() => codec.encode({ type: 'NOPE' }), ProtocolError);
  });
}

test('json: garbage is rejected with ProtocolError, not a crash', () => {
  for (const bad of ['', 'not json', '[]', '{"x":1}', '{"t":"NOPE"}', '{"t":5}', 'null']) {
    assert.throws(() => json.decode(bad), ProtocolError, bad);
  }
});

test('cbp: header layout is exactly as documented', () => {
  const frame = cbp.encode({ type: 'PING', ts: 5 });
  const v = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  assert.equal(v.getUint8(0), 0xcb);
  assert.equal(v.getUint8(1), 1);
  assert.equal(v.getUint8(2), 0x06); // PING
  assert.equal(v.getUint8(3), 0);
  assert.equal(v.getUint32(4), frame.length - 12);
  assert.equal(v.getUint32(8), crc32(frame.subarray(12)));
  // payload: 1 field | id 9 (ts) | tag U32 | 00 00 00 05
  assert.deepEqual([...frame.subarray(12)], [0, 1, 9, 2, 0, 0, 0, 5]);
});

test('cbp: a single flipped bit is caught by the CRC', () => {
  const frame = cbp.encode({ type: 'SEND', cid: 'abcdefgh', to: 'u:bob', body: 'hello' });
  for (let i = 12; i < frame.length; i++) {
    const copy = frame.slice();
    copy[i] ^= 0x01;
    assert.throws(() => cbp.decode(copy), /CRC/);
  }
});

test('cbp: bad magic, bad version, truncation and wrong length are rejected', () => {
  const frame = cbp.encode({ type: 'SYNC', since: 1 });
  const badMagic = frame.slice(); badMagic[0] = 0x00;
  const badVer = frame.slice(); badVer[1] = 9;
  assert.throws(() => cbp.decode(badMagic), /magic/);
  assert.throws(() => cbp.decode(badVer), /version/);
  assert.throws(() => cbp.decode(frame.subarray(0, 5)), /shorter/);
  assert.throws(() => cbp.decode(frame.subarray(0, frame.length - 1)), /length/);
});

test('cbp: CRC-32 matches the standard check value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('cbp is smaller than json for a typical chat message', () => {
  const m = { type: 'MSG', seq: 1234, cid: '3f2b8c1e-9d4a-4c7b-8e2f-1a2b3c4d5e6f', from: 'alice', to: 'u:bob', body: 'See you at 5?', ts: Date.now() };
  assert.ok(cbp.encode(m).length < new TextEncoder().encode(json.encode(m)).length);
});

test('deframer: frames split at every byte boundary and glued together are recovered', () => {
  const msgs = SAMPLES.slice(0, 8);
  const stream = Buffer.concat(msgs.map((m) => Buffer.from(cbp.encode(m))));
  // one byte at a time
  let d = new Deframer();
  let out = [];
  for (const b of stream) out.push(...d.push(Buffer.from([b])));
  assert.deepEqual(out.map((f) => cbp.decode(f)), msgs);
  assert.equal(d.pending, 0);
  // everything in one chunk
  d = new Deframer();
  out = d.push(stream);
  assert.deepEqual(out.map((f) => cbp.decode(f)), msgs);
  // random chunk sizes
  d = new Deframer();
  out = [];
  for (let i = 0; i < stream.length;) {
    const n = 1 + Math.floor(Math.random() * 40);
    out.push(...d.push(stream.subarray(i, i + n)));
    i += n;
  }
  assert.deepEqual(out.map((f) => cbp.decode(f)), msgs);
});

test('deframer: corrupt header is fatal (stream cannot be resynchronised)', () => {
  const d = new Deframer();
  assert.throws(() => d.push(Buffer.from('GET / HTTP/1.1\r\n\r\n')), (e) => e.fatal === true);
});

test('validateClientMessage rejects wrong types and server-only messages', () => {
  assert.equal(validateClientMessage({ type: 'SEND', cid: 'abcdefgh', to: 'u:b', body: 'x' }), null);
  assert.match(validateClientMessage({ type: 'SEND', cid: 'abcdefgh', to: 'u:b' }), /body/);
  assert.match(validateClientMessage({ type: 'SEND', cid: 1, to: 'u:b', body: 'x' }), /cid/);
  assert.match(validateClientMessage({ type: 'SYNC', since: 'x' }), /since/);
  assert.match(validateClientMessage({ type: 'CREATE_GROUP', name: 'g', members: [1] }), /members/);
  assert.match(validateClientMessage({ type: 'MSG' }), /unknown/);
  assert.equal(validateClientMessage({ type: 'REGISTER', username: 'a', password: 'b' }), null);
});

test('cbp: hand-written UTF-8 writer is byte-identical to TextEncoder', () => {
  const te = new TextEncoder();
  const td = new TextDecoder();
  const samples = ['', 'ascii', 'é ñ ü', 'مرحبا بالعالم', '中文字符', '😀👍🏽🇪🇬', 'a\u0000b', '\ud800', 'x\udc00y', '\ud83d', 'end\ud83d'];
  // plus random strings drawn from the whole UTF-16 range (including lone surrogates)
  for (let k = 0; k < 300; k++) {
    let s = '';
    const len = Math.floor(Math.random() * 40);
    for (let i = 0; i < len; i++) s += String.fromCharCode(Math.floor(Math.random() * 0x10000));
    samples.push(s);
  }
  for (const s of samples) {
    const frame = cbp.encode({ type: 'RESUME', token: s });
    // payload = u16 count | u8 id | u8 tag | u16 len | bytes
    const bytes = frame.subarray(12 + 6);
    assert.deepEqual([...bytes], [...te.encode(s)], JSON.stringify(s));
    assert.equal(cbp.decode(frame).token, td.decode(te.encode(s)));
  }
});

test('cbp: frames are independent copies (shared scratch buffer is not leaked)', () => {
  const a = cbp.encode({ type: 'PING', ts: 1 });
  const aCopy = [...a];
  cbp.encode({ type: 'SEND', cid: 'abcdefgh', to: 'u:x', body: 'y'.repeat(10000) }); // forces scratch growth
  assert.deepEqual([...a], aCopy);
  assert.equal(cbp.decode(a).ts, 1);
});
