/**
 * Logical message definitions shared by the client and the server.
 *
 * Both application-layer protocols (JSON and CBP binary) carry exactly the same
 * logical messages. A message in memory is a plain object:
 *     { type: 'SEND', cid: '...', to: 'u:bob', body: 'hi' }
 * A codec turns that object into bytes and back. Only the wire format differs.
 */

/** Message types and their numeric codes (the code is used by the binary protocol). */
export const TYPES = Object.freeze({
  // client -> server
  REGISTER: 0x01, // { username, password, displayName }
  LOGIN: 0x02, // { username, password }
  RESUME: 0x03, // { token }
  SEND: 0x04, // { cid, to, body }
  SYNC: 0x05, // { since }
  PING: 0x06, // { ts }
  CREATE_GROUP: 0x07, // { name, members }
  LOGOUT: 0x08, // {}

  // server -> client
  AUTH_OK: 0x81, // { token, user, users, groups, lastSeq }
  AUTH_ERR: 0x82, // { code, message }
  MSG: 0x83, // { seq, cid, from, to, body, ts }
  ACK: 0x84, // { cid, seq, ts }
  SYNC_END: 0x85, // { lastSeq, count, more }
  PONG: 0x86, // { ts, serverTs }
  PRESENCE: 0x87, // { username, displayName, online }
  GROUP: 0x88, // { group }
  ERROR: 0x89, // { code, message, cid? }
});

/** Reverse lookup: numeric code -> name. */
export const TYPE_NAMES = Object.freeze(
  Object.fromEntries(Object.entries(TYPES).map(([name, code]) => [code, name])),
);

/** Limits enforced by the server (and checked early by the client). */
export const LIMITS = Object.freeze({
  BODY_MAX_CHARS: 2000,
  USERNAME_RE: /^[a-z0-9_]{3,20}$/,
  DISPLAY_NAME_MAX: 40,
  PASSWORD_MIN: 4,
  PASSWORD_MAX: 128,
  GROUP_NAME_MAX: 40,
  GROUP_MAX_MEMBERS: 100,
  CID_RE: /^[A-Za-z0-9_-]{8,64}$/,
  SYNC_PAGE: 500,
  FRAME_MAX_BYTES: 256 * 1024, // largest frame either side will accept
});

/** Error codes sent in ERROR / AUTH_ERR messages. */
export const ERR = Object.freeze({
  BAD_FRAME: 'BAD_FRAME', // could not decode (bad magic, CRC, JSON...)
  BAD_REQUEST: 'BAD_REQUEST', // decoded, but fields are wrong
  UNKNOWN_TYPE: 'UNKNOWN_TYPE',
  NOT_AUTHENTICATED: 'NOT_AUTHENTICATED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  USERNAME_TAKEN: 'USERNAME_TAKEN',
  INVALID_TOKEN: 'INVALID_TOKEN',
  NO_SUCH_RECIPIENT: 'NO_SUCH_RECIPIENT',
  NOT_A_MEMBER: 'NOT_A_MEMBER',
  INTERNAL: 'INTERNAL',
});

/**
 * Which fields each client->server message must have, with their JS type.
 * The server validates every decoded message against this table before using it,
 * so a malicious or buggy client cannot crash the server with wrong types.
 */
export const CLIENT_SCHEMAS = Object.freeze({
  REGISTER: { username: 'string', password: 'string', displayName: 'string?' },
  LOGIN: { username: 'string', password: 'string' },
  RESUME: { token: 'string' },
  SEND: { cid: 'string', to: 'string', body: 'string' },
  SYNC: { since: 'number' },
  PING: { ts: 'number' },
  CREATE_GROUP: { name: 'string', members: 'string[]' },
  LOGOUT: {},
});

/**
 * Check a decoded client message against CLIENT_SCHEMAS.
 * @returns {string|null} an error description, or null if the message is valid
 */
export function validateClientMessage(msg) {
  if (!msg || typeof msg !== 'object') return 'message is not an object';
  const schema = CLIENT_SCHEMAS[msg.type];
  if (!schema) return `unknown or server-only type "${msg.type}"`;
  for (const [field, spec] of Object.entries(schema)) {
    const optional = spec.endsWith('?');
    const kind = optional ? spec.slice(0, -1) : spec;
    const value = msg[field];
    if (value === undefined || value === null) {
      if (optional) continue;
      return `missing field "${field}"`;
    }
    if (kind === 'string[]') {
      if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
        return `field "${field}" must be a list of strings`;
      }
    } else if (kind === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return `field "${field}" must be a finite number`;
      }
    } else if (typeof value !== kind) {
      return `field "${field}" must be a ${kind}`;
    }
  }
  return null;
}

/** Conversation address helpers. A DM is "u:<username>", a group is "g:<id>". */
export const addr = Object.freeze({
  user: (username) => `u:${username}`,
  group: (id) => `g:${id}`,
  parse(address) {
    if (typeof address !== 'string') return null;
    if (address.startsWith('u:') && address.length > 2) return { kind: 'user', id: address.slice(2) };
    if (/^g:\d+$/.test(address)) return { kind: 'group', id: Number(address.slice(2)) };
    return null;
  },
});

/** Generate a client message id (cid). Unique per sender; used for de-duplication. */
export function newCid() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') {
    try {
      return c.randomUUID();
    } catch {
      /* randomUUID needs a secure context in some browsers; fall through */
    }
  }
  if (c && typeof c.getRandomValues === 'function') {
    const b = c.getRandomValues(new Uint8Array(16));
    return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/** Thrown by codecs when bytes cannot be decoded. */
export class ProtocolError extends Error {
  constructor(code, message, { fatal = false } = {}) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
    /** fatal = the byte stream can no longer be trusted (e.g. TCP framing lost) */
    this.fatal = fatal;
  }
}
