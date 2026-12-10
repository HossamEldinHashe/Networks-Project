/**
 * Chat business logic — protocol- and transport-independent.
 *
 * Guarantees implemented here:
 *  - No message loss: a message is written to SQLite BEFORE the sender gets an
 *    ACK. Clients keep a message in their outbox until the ACK arrives and
 *    resend it after a reconnect.
 *  - No duplication: every message carries a client-generated id (cid).
 *    UNIQUE(sender, cid) in the database turns a resend into a no-op; the
 *    server just re-ACKs it with the original seq and does not deliver it again.
 *  - Offline sync: each stored message gets a global, increasing seq. A client
 *    that reconnects sends SYNC{since: lastSeqItSaw} and receives what it missed.
 *  - Isolation: an exception while handling one request is caught and answered
 *    with ERROR; it never crashes the server or affects other connections.
 */
import { performance } from 'node:perf_hooks';
import { LIMITS, ERR, addr, validateClientMessage, ProtocolError } from '../shared/protocol.js';
import { hashPassword, verifyPassword, newToken } from './auth.js';

const AUTH_TYPES = new Set(['REGISTER', 'LOGIN', 'RESUME']);

export class ChatService {
  /**
   * @param {object} o
   * @param {import('./storage.js').Storage} o.storage
   * @param {import('./metrics.js').Metrics} o.metrics
   * @param {ReturnType<import('./logger.js').createLogger>} o.log
   */
  constructor({ storage, metrics, log }) {
    this.storage = storage;
    this.metrics = metrics;
    this.log = log;
    /** @type {Set<import('./connection.js').Connection>} */
    this.connections = new Set();
    /** username -> every open, authenticated connection of that user (one per device) */
    this.byUser = new Map();
  }

  /* ───────────────────────── connection lifecycle ───────────────────────── */

  addConnection(conn) {
    this.connections.add(conn);
    this.metrics.inc('connectionsTotal');
    this.log.info(`+ conn #${conn.id} ${conn.protocol} from ${conn.remoteAddress} (${this.connections.size} active)`);
  }

  /**
   * Called exactly once when a socket closes, cleanly or not. Only this
   * connection's state is removed; every other connection keeps working.
   */
  removeConnection(conn, { abnormal = false, reason = '' } = {}) {
    if (!this.connections.has(conn)) return;
    conn.open = false;
    this.connections.delete(conn);
    this.detach(conn);
    this.metrics.inc('disconnects');
    if (abnormal) this.metrics.inc('abnormalDisconnects');
    this.log.info(
      `- conn #${conn.id} ${conn.user ?? '(anonymous)'} ${abnormal ? 'dropped' : 'closed'}${reason ? ` (${reason})` : ''}` +
        ` (${this.connections.size} active)`,
    );
  }

  /** Entry point for every received frame, from any gateway. */
  handleFrame(conn, data) {
    const size = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
    conn.noteIncoming(size);
    let msg;
    try {
      msg = conn.codec.decode(data);
    } catch (err) {
      this.metrics.inc('decodeErrors');
      const code = err instanceof ProtocolError ? err.code : ERR.BAD_FRAME;
      this.log.warn(`conn #${conn.id}: undecodable frame (${err.message})`);
      // The frame boundary is still known (WebSocket frame, or a TCP frame the
      // deframer already cut out), so we report the error and keep the connection.
      conn.send({ type: 'ERROR', code, message: err.message });
      return;
    }
    conn.enqueue(() => this.dispatch(conn, msg));
  }

  /* ─────────────────────────────── dispatch ─────────────────────────────── */

  async dispatch(conn, msg) {
    if (!conn.open) return;
    const started = performance.now();
    try {
      const problem = validateClientMessage(msg);
      if (problem) return this.fail(conn, ERR.BAD_REQUEST, problem, msg.cid);
      if (!AUTH_TYPES.has(msg.type) && msg.type !== 'PING' && !conn.user) {
        return this.fail(conn, ERR.NOT_AUTHENTICATED, 'log in first', msg.cid);
      }
      switch (msg.type) {
        case 'REGISTER': return await this.onRegister(conn, msg);
        case 'LOGIN': return await this.onLogin(conn, msg);
        case 'RESUME': return this.onResume(conn, msg);
        case 'SEND': return this.onSend(conn, msg);
        case 'SYNC': return this.onSync(conn, msg);
        case 'PING': return conn.send({ type: 'PONG', ts: msg.ts, serverTs: Date.now() });
        case 'CREATE_GROUP': return this.onCreateGroup(conn, msg);
        case 'LOGOUT': return this.onLogout(conn);
        default: return this.fail(conn, ERR.UNKNOWN_TYPE, `unhandled type ${msg.type}`);
      }
    } catch (err) {
      this.log.error(`conn #${conn.id}: error handling ${msg.type}:`, err);
      this.fail(conn, ERR.INTERNAL, 'internal server error', msg.cid);
    } finally {
      // scrypt is deliberately slow, so auth requests are left out of the processing-time metric
      if (!AUTH_TYPES.has(msg.type)) this.metrics.recordProcessing(performance.now() - started);
    }
  }

  fail(conn, code, message, cid) {
    this.metrics.inc('requestErrors');
    conn.send({ type: 'ERROR', code, message, ...(cid ? { cid } : {}) });
  }

  authFail(conn, code, message) {
    this.metrics.inc('requestErrors');
    conn.send({ type: 'AUTH_ERR', code, message });
  }

  /* ──────────────────────────── authentication ──────────────────────────── */

  async onRegister(conn, { username, password, displayName }) {
    username = username.trim().toLowerCase();
    displayName = (displayName ?? '').trim() || username;
    if (!LIMITS.USERNAME_RE.test(username)) {
      return this.authFail(conn, ERR.BAD_REQUEST, 'Username: 3-20 characters, a-z, 0-9 or _');
    }
    if (password.length < LIMITS.PASSWORD_MIN || password.length > LIMITS.PASSWORD_MAX) {
      return this.authFail(conn, ERR.BAD_REQUEST, `Password: ${LIMITS.PASSWORD_MIN}-${LIMITS.PASSWORD_MAX} characters`);
    }
    if (displayName.length > LIMITS.DISPLAY_NAME_MAX) {
      return this.authFail(conn, ERR.BAD_REQUEST, `Display name: at most ${LIMITS.DISPLAY_NAME_MAX} characters`);
    }
    if (this.storage.getUser(username)) return this.authFail(conn, ERR.USERNAME_TAKEN, 'Username already taken');

    const { passHash, salt } = await hashPassword(password);
    try {
      this.storage.createUser({ username, displayName, passHash, salt });
    } catch (err) {
      // two phones registering the same name at the same moment
      if (String(err.message).includes('UNIQUE')) return this.authFail(conn, ERR.USERNAME_TAKEN, 'Username already taken');
      throw err;
    }
    this.log.info(`new user "${username}"`);
    const token = newToken();
    this.storage.createSession(token, username);
    this.authenticate(conn, username, token);
  }

  async onLogin(conn, { username, password }) {
    username = username.trim().toLowerCase();
    const user = this.storage.getUser(username);
    // same answer for "no such user" and "wrong password": do not reveal which usernames exist
    if (!user || !(await verifyPassword(password, user.passHash, user.salt))) {
      return this.authFail(conn, ERR.INVALID_CREDENTIALS, 'Wrong username or password');
    }
    const token = newToken();
    this.storage.createSession(token, username);
    this.authenticate(conn, username, token);
  }

  onResume(conn, { token }) {
    const username = this.storage.sessionUser(token);
    if (!username) return this.authFail(conn, ERR.INVALID_TOKEN, 'Session expired, please log in again');
    this.authenticate(conn, username, token);
  }

  authenticate(conn, username, token) {
    if (!conn.open) return;
    if (conn.user) this.detach(conn); // re-login on the same socket
    const devices = this.byUser.get(username) ?? new Set();
    const wasOnline = devices.size > 0;
    devices.add(conn);
    this.byUser.set(username, devices);
    conn.user = username;
    conn.token = token;

    const me = this.storage.getUser(username);
    conn.send({
      type: 'AUTH_OK',
      token,
      user: { username, displayName: me.displayName },
      users: this.storage.listUsers().map((u) => ({ ...u, online: this.byUser.has(u.username) })),
      groups: this.storage.groupsOf(username),
      lastSeq: this.storage.maxSeq(),
    });
    if (!wasOnline) this.broadcastPresence(username, me.displayName, true);
    this.log.info(`conn #${conn.id} authenticated as "${username}" (${devices.size} device(s))`);
  }

  /** Remove a connection from its user's device set; announce "offline" when it was the last one. */
  detach(conn) {
    const username = conn.user;
    if (!username) return;
    const devices = this.byUser.get(username);
    if (devices) {
      devices.delete(conn);
      if (devices.size === 0) {
        this.byUser.delete(username);
        const u = this.storage.getUser(username);
        this.broadcastPresence(username, u?.displayName ?? username, false);
      }
    }
    conn.user = null;
    conn.token = null;
  }

  onLogout(conn) {
    if (conn.token) this.storage.deleteSession(conn.token);
    this.detach(conn);
  }

  broadcastPresence(username, displayName, online) {
    const msg = { type: 'PRESENCE', username, displayName, online };
    for (const c of this.connections) if (c.user && c.user !== username) c.send(msg);
  }

  /* ─────────────────────────────── messaging ─────────────────────────────── */

  onSend(conn, { cid, to, body }) {
    if (!LIMITS.CID_RE.test(cid)) return this.fail(conn, ERR.BAD_REQUEST, 'invalid cid', cid);
    if (!body.trim()) return this.fail(conn, ERR.BAD_REQUEST, 'empty message', cid);
    if (body.length > LIMITS.BODY_MAX_CHARS) {
      return this.fail(conn, ERR.BAD_REQUEST, `message longer than ${LIMITS.BODY_MAX_CHARS} characters`, cid);
    }

    const target = addr.parse(to);
    let recipients; // usernames that must receive the message
    if (target?.kind === 'user') {
      if (!this.storage.getUser(target.id)) return this.fail(conn, ERR.NO_SUCH_RECIPIENT, `no user "${target.id}"`, cid);
      recipients = [target.id, conn.user];
    } else if (target?.kind === 'group') {
      const group = this.storage.getGroup(target.id);
      if (!group) return this.fail(conn, ERR.NO_SUCH_RECIPIENT, `no group ${target.id}`, cid);
      if (!group.members.includes(conn.user)) return this.fail(conn, ERR.NOT_A_MEMBER, 'you are not in this group', cid);
      recipients = group.members;
    } else {
      return this.fail(conn, ERR.BAD_REQUEST, 'recipient must be "u:<username>" or "g:<groupId>"', cid);
    }

    // 1) persist (idempotent)  2) ACK the sender  3) push to everyone else online
    const { message, duplicate } = this.storage.insertMessage({ cid, sender: conn.user, recipient: to, body, ts: Date.now() });
    conn.send({ type: 'ACK', cid, seq: message.seq, ts: message.ts });
    if (duplicate) {
      // A resend of something already stored (its ACK was lost). Everyone online
      // already has it, and offline devices will get it through SYNC.
      this.metrics.inc('duplicatesSuppressed');
      return;
    }
    this.metrics.inc('chatMessages');
    this.deliver({ type: 'MSG', ...message }, recipients, conn);
  }

  /** Push a frame to every online device of the given users, except `skip` (the sender's socket). */
  deliver(frame, usernames, skip) {
    for (const username of new Set(usernames)) {
      const devices = this.byUser.get(username);
      if (!devices) continue; // offline: will receive it via SYNC on reconnect
      for (const c of devices) {
        if (c === skip) continue;
        if (c.send(frame) && frame.type === 'MSG') this.metrics.inc('deliveries');
      }
    }
  }

  onSync(conn, { since }) {
    since = Math.max(0, Math.floor(since));
    this.metrics.inc('syncRequests');
    const rows = this.storage.messagesSince(conn.user, since, LIMITS.SYNC_PAGE);
    for (const m of rows) conn.send({ type: 'MSG', ...m });
    this.metrics.inc('syncMessages', rows.length);
    conn.send({
      type: 'SYNC_END',
      lastSeq: rows.length ? rows[rows.length - 1].seq : since,
      count: rows.length,
      more: rows.length === LIMITS.SYNC_PAGE, // client asks again from lastSeq
    });
  }

  /* ──────────────────────────────── groups ──────────────────────────────── */

  onCreateGroup(conn, { name, members }) {
    name = name.trim();
    if (!name || name.length > LIMITS.GROUP_NAME_MAX) {
      return this.fail(conn, ERR.BAD_REQUEST, `group name: 1-${LIMITS.GROUP_NAME_MAX} characters`);
    }
    const wanted = [...new Set(members.map((m) => m.trim().toLowerCase()))].filter((m) => m && m !== conn.user);
    if (wanted.length + 1 > LIMITS.GROUP_MAX_MEMBERS) return this.fail(conn, ERR.BAD_REQUEST, 'too many members');
    const unknown = wanted.filter((m) => !this.storage.getUser(m));
    if (unknown.length) return this.fail(conn, ERR.NO_SUCH_RECIPIENT, `unknown user(s): ${unknown.join(', ')}`);

    const group = this.storage.createGroup(name, conn.user, wanted);
    this.log.info(`group ${group.id} "${group.name}" created by ${conn.user} with [${group.members.join(', ')}]`);
    // every member's devices (including the creator's) learn about the group
    this.deliver({ type: 'GROUP', group }, group.members, null);
  }

  /* ──────────────────────────────── metrics ─────────────────────────────── */

  metricsSnapshot(extra = {}) {
    return this.metrics.snapshot(this.connections, {
      storage: { ...this.storage.stats(), lastSeq: this.storage.maxSeq(), driver: this.storage.driver },
      ...extra,
    });
  }

  /** Close every client (server shutdown). 1001 = "going away". */
  closeAll() {
    for (const c of [...this.connections]) c.close(1001, 'server shutting down');
  }
}
