/**
 * Protocol 2: "chat.cbp.v1" — CBP, our own Compact Binary Protocol.
 *
 * Used over WebSocket binary frames (browser) AND over raw TCP (CLI client).
 *
 * ── Frame = 12-byte header + payload ─────────────────────────────────────────
 *   offset size  field
 *   0      1     magic    0xCB  (detects garbage / desynchronised streams)
 *   1      1     version  0x01
 *   2      1     type     message type code (see TYPES in protocol.js)
 *   3      1     flags    reserved, must be 0
 *   4      4     length   payload length in bytes, unsigned big-endian
 *   8      4     crc32    CRC-32 of the payload, unsigned big-endian
 *   12     n     payload
 *
 * ── Payload = field list ─────────────────────────────────────────────────────
 *   u16 fieldCount, then fieldCount times:  u8 fieldId | u8 tag | value
 *   Field names are replaced by 1-byte ids (FIELD_IDS) — this is where most of
 *   the size saving over JSON comes from.
 *
 * ── Value tags ───────────────────────────────────────────────────────────────
 *   0x01 STR   u16 byteLength + UTF-8 bytes
 *   0x02 U32   4 bytes (integers 0..4294967295)
 *   0x03 F64   8 bytes IEEE-754 (other numbers, e.g. millisecond timestamps)
 *   0x04 BOOL  1 byte (0/1)
 *   0x05 LIST  u16 count, then count times: u8 tag | value
 *   0x06 OBJ   u16 count, then count times: u8 fieldId | u8 tag | value
 *   0x07 NULL  no bytes
 *
 * All integers are big-endian ("network byte order").
 */
import { TYPES, TYPE_NAMES, ProtocolError, ERR, LIMITS } from './protocol.js';
import { crc32 } from './crc32.js';

export const NAME = 'chat.cbp.v1';
export const BINARY = true;

export const MAGIC = 0xcb;
export const VERSION = 0x01;
export const HEADER_SIZE = 12;

const TAG = Object.freeze({ STR: 1, U32: 2, F64: 3, BOOL: 4, LIST: 5, OBJ: 6, NULL: 7 });

/** Field name -> 1-byte id. Both sides must agree on this table. */
export const FIELD_IDS = Object.freeze({
  username: 1,
  password: 2,
  displayName: 3,
  token: 4,
  cid: 5,
  to: 6,
  body: 7,
  since: 8,
  ts: 9,
  name: 10,
  members: 11,
  seq: 12,
  from: 13,
  lastSeq: 14,
  count: 15,
  serverTs: 16,
  online: 17,
  user: 18,
  users: 19,
  groups: 20,
  group: 21,
  id: 22,
  code: 23,
  message: 24,
  more: 25,
  createdBy: 26,
});
const FIELD_NAMES = Object.freeze(Object.fromEntries(Object.entries(FIELD_IDS).map(([k, v]) => [v, k])));

const decoder = new TextDecoder('utf-8', { fatal: true });
const MAX_DEPTH = 4;

/* ───────────────────────────── encoding ───────────────────────────── */

/**
 * Byte writer over one reusable scratch buffer (grown when needed). encode()
 * runs synchronously, so sharing the scratch buffer is safe; the finished frame
 * is copied out with slice(). This avoids allocating a buffer per field.
 */
let scratch = new Uint8Array(4096);
let scratchView = new DataView(scratch.buffer);

class Writer {
  constructor() { this.pos = 0; }
  ensure(n) {
    if (this.pos + n <= scratch.length) return;
    let size = scratch.length * 2;
    while (size < this.pos + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(scratch.subarray(0, this.pos));
    scratch = next;
    scratchView = new DataView(next.buffer);
  }
  u8(v) { this.ensure(1); scratch[this.pos++] = v; }
  u16(v) { this.ensure(2); scratchView.setUint16(this.pos, v); this.pos += 2; }
  u32(v) { this.ensure(4); scratchView.setUint32(this.pos, v); this.pos += 4; }
  f64(v) { this.ensure(8); scratchView.setFloat64(this.pos, v); this.pos += 8; }
  /** UTF-8 encode `str` in place, prefixed by its u16 byte length. Same output as TextEncoder. */
  str(str) {
    this.ensure(2 + str.length * 3); // worst case: 3 bytes per UTF-16 unit
    const lenPos = this.pos;
    let p = this.pos + 2;
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c < 0x80) { scratch[p++] = c; continue; }
      if (c < 0x800) { scratch[p++] = 0xc0 | (c >> 6); scratch[p++] = 0x80 | (c & 63); continue; }
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        const d = str.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) { // surrogate pair -> one 4-byte code point
          c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
          i++;
          scratch[p++] = 0xf0 | (c >> 18); scratch[p++] = 0x80 | ((c >> 12) & 63);
          scratch[p++] = 0x80 | ((c >> 6) & 63); scratch[p++] = 0x80 | (c & 63);
          continue;
        }
      }
      if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd; // lone surrogate -> replacement char
      scratch[p++] = 0xe0 | (c >> 12); scratch[p++] = 0x80 | ((c >> 6) & 63); scratch[p++] = 0x80 | (c & 63);
    }
    const byteLength = p - lenPos - 2;
    if (byteLength > 0xffff) throw new ProtocolError(ERR.BAD_REQUEST, 'string longer than 65535 bytes');
    scratchView.setUint16(lenPos, byteLength);
    this.pos = p;
  }
}

function writeValue(w, value, depth) {
  if (depth > MAX_DEPTH) throw new ProtocolError(ERR.BAD_REQUEST, 'value nested too deeply');
  if (value === null || value === undefined) {
    w.u8(TAG.NULL);
  } else if (typeof value === 'string') {
    w.u8(TAG.STR); w.str(value);
  } else if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= 0 && value <= 0xffffffff) { w.u8(TAG.U32); w.u32(value); }
    else { w.u8(TAG.F64); w.f64(value); }
  } else if (typeof value === 'boolean') {
    w.u8(TAG.BOOL); w.u8(value ? 1 : 0);
  } else if (Array.isArray(value)) {
    if (value.length > 0xffff) throw new ProtocolError(ERR.BAD_REQUEST, 'list too long');
    w.u8(TAG.LIST); w.u16(value.length);
    for (const item of value) writeValue(w, item, depth + 1);
  } else if (typeof value === 'object') {
    w.u8(TAG.OBJ); writeFields(w, value, depth + 1);
  } else {
    throw new ProtocolError(ERR.BAD_REQUEST, `cannot encode a ${typeof value}`);
  }
}

function writeFields(w, obj, depth) {
  const countPos = w.pos;
  w.u16(0); // field count, patched below
  let count = 0;
  for (const key in obj) {
    const value = obj[key];
    if (value === undefined || !Object.prototype.hasOwnProperty.call(obj, key)) continue;
    const id = FIELD_IDS[key];
    if (id === undefined) throw new ProtocolError(ERR.BAD_REQUEST, `field "${key}" has no CBP id`);
    w.u8(id);
    writeValue(w, value, depth);
    count++;
  }
  scratchView.setUint16(countPos, count);
}

/**
 * Encode a logical message into one CBP frame.
 * @param {{type: string}} msg
 * @returns {Uint8Array}
 */
export function encode(msg) {
  const { type, ...fields } = msg;
  const code = TYPES[type];
  if (code === undefined) throw new ProtocolError(ERR.UNKNOWN_TYPE, `cannot encode type ${type}`);

  const w = new Writer();
  // Reserve the header, write the payload, then fill the header in.
  w.ensure(HEADER_SIZE);
  w.pos = HEADER_SIZE;
  writeFields(w, fields, 0);
  const payloadLength = w.pos - HEADER_SIZE;
  if (payloadLength > LIMITS.FRAME_MAX_BYTES) throw new ProtocolError(ERR.BAD_REQUEST, 'message too large');

  const frame = scratch.slice(0, w.pos); // copy out of the shared scratch buffer
  const view = new DataView(frame.buffer);
  view.setUint8(0, MAGIC);
  view.setUint8(1, VERSION);
  view.setUint8(2, code);
  view.setUint8(3, 0);
  view.setUint32(4, payloadLength);
  view.setUint32(8, crc32(frame.subarray(HEADER_SIZE)));
  return frame;
}

/* ───────────────────────────── decoding ───────────────────────────── */

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = 0;
  }
  need(n) {
    if (this.pos + n > this.bytes.length) throw new ProtocolError(ERR.BAD_FRAME, 'payload truncated');
  }
  u8() { this.need(1); return this.view.getUint8(this.pos++); }
  u16() { this.need(2); const v = this.view.getUint16(this.pos); this.pos += 2; return v; }
  u32() { this.need(4); const v = this.view.getUint32(this.pos); this.pos += 4; return v; }
  f64() { this.need(8); const v = this.view.getFloat64(this.pos); this.pos += 8; return v; }
  str(n) {
    this.need(n);
    const slice = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    try { return decoder.decode(slice); } catch { throw new ProtocolError(ERR.BAD_FRAME, 'invalid UTF-8 in string'); }
  }
}

function readValue(r, tag, depth) {
  if (depth > MAX_DEPTH) throw new ProtocolError(ERR.BAD_FRAME, 'value nested too deeply');
  switch (tag) {
    case TAG.STR: return r.str(r.u16());
    case TAG.U32: return r.u32();
    case TAG.F64: return r.f64();
    case TAG.BOOL: return r.u8() !== 0;
    case TAG.NULL: return null;
    case TAG.LIST: {
      const n = r.u16();
      const out = [];
      for (let i = 0; i < n; i++) out.push(readValue(r, r.u8(), depth + 1));
      return out;
    }
    case TAG.OBJ: return readFields(r, depth + 1);
    default: throw new ProtocolError(ERR.BAD_FRAME, `unknown value tag 0x${tag.toString(16)}`);
  }
}

function readFields(r, depth) {
  const n = r.u16();
  const out = {};
  for (let i = 0; i < n; i++) {
    const id = r.u8();
    const name = FIELD_NAMES[id];
    if (name === undefined) throw new ProtocolError(ERR.BAD_FRAME, `unknown field id ${id}`);
    out[name] = readValue(r, r.u8(), depth);
  }
  return out;
}

/**
 * Validate a 12-byte header.
 * @returns {{code: number, length: number, crc: number}}
 */
export function parseHeader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, HEADER_SIZE);
  // A bad magic/version/length means we cannot find the next frame boundary,
  // so on a TCP stream these errors are fatal (the connection must be closed).
  if (view.getUint8(0) !== MAGIC) throw new ProtocolError(ERR.BAD_FRAME, 'bad magic byte', { fatal: true });
  if (view.getUint8(1) !== VERSION) throw new ProtocolError(ERR.BAD_FRAME, 'unsupported version', { fatal: true });
  const length = view.getUint32(4);
  if (length > LIMITS.FRAME_MAX_BYTES) throw new ProtocolError(ERR.BAD_FRAME, 'frame too large', { fatal: true });
  return { code: view.getUint8(2), length, crc: view.getUint32(8) };
}

/**
 * Decode exactly one complete CBP frame.
 * @param {Uint8Array|ArrayBuffer} data
 * @returns {{type: string}}
 */
export function decode(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length < HEADER_SIZE) throw new ProtocolError(ERR.BAD_FRAME, 'frame shorter than header');
  const { code, length, crc } = parseHeader(bytes);
  if (bytes.length !== HEADER_SIZE + length) {
    throw new ProtocolError(ERR.BAD_FRAME, `length field says ${length} but payload is ${bytes.length - HEADER_SIZE}`);
  }
  const payload = bytes.subarray(HEADER_SIZE);
  if (crc32(payload) !== crc) throw new ProtocolError(ERR.BAD_FRAME, 'CRC mismatch (payload corrupted)');
  const type = TYPE_NAMES[code];
  if (!type) throw new ProtocolError(ERR.UNKNOWN_TYPE, `unknown type code 0x${code.toString(16)}`);
  const r = new Reader(payload);
  const fields = readFields(r, 0);
  if (r.pos !== payload.length) throw new ProtocolError(ERR.BAD_FRAME, 'trailing bytes after payload');
  return { type, ...fields };
}

export function wireSize(encoded) {
  return encoded.byteLength;
}
