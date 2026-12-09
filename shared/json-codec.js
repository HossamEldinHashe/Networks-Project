/**
 * Protocol 1: "chat.json.v1" — JSON text messages over WebSocket.
 *
 * Wire format: one UTF-8 JSON object per WebSocket text frame.
 *     {"t":"SEND","cid":"9f1c...","to":"u:bob","body":"hello"}
 * "t" holds the message type name; the other keys are the message fields.
 *
 * WebSocket already delimits messages (each frame has its own length), so this
 * protocol needs no length prefix of its own. It is human-readable and easy to
 * debug, but larger and slower to parse than the binary protocol.
 */
import { TYPES, ProtocolError, ERR, LIMITS } from './protocol.js';

export const NAME = 'chat.json.v1';
export const BINARY = false;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * @param {{type: string}} msg
 * @returns {string} JSON text
 */
export function encode(msg) {
  const { type, ...fields } = msg;
  if (!(type in TYPES)) throw new ProtocolError(ERR.UNKNOWN_TYPE, `cannot encode type ${type}`);
  return JSON.stringify({ t: type, ...fields });
}

/**
 * @param {string|Uint8Array|ArrayBuffer} data a text frame (string) or raw bytes
 * @returns {{type: string}}
 */
export function decode(data) {
  let text = data;
  if (typeof text !== 'string') {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes.length > LIMITS.FRAME_MAX_BYTES) throw new ProtocolError(ERR.BAD_FRAME, 'frame too large');
    try {
      text = decoder.decode(bytes);
    } catch {
      throw new ProtocolError(ERR.BAD_FRAME, 'frame is not valid UTF-8');
    }
  }
  if (text.length > LIMITS.FRAME_MAX_BYTES) throw new ProtocolError(ERR.BAD_FRAME, 'frame too large');
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new ProtocolError(ERR.BAD_FRAME, 'frame is not valid JSON');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || typeof obj.t !== 'string') {
    throw new ProtocolError(ERR.BAD_FRAME, 'JSON frame must be an object with a string "t" field');
  }
  if (!(obj.t in TYPES)) throw new ProtocolError(ERR.UNKNOWN_TYPE, `unknown type "${obj.t}"`);
  const { t, ...fields } = obj;
  return { type: t, ...fields };
}

/** Size in bytes of the encoded message as it travels on the wire. */
export function wireSize(encoded) {
  return typeof encoded === 'string' ? encoder.encode(encoded).length : encoded.byteLength;
}
