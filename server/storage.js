/**
 * Persistent storage (SQLite).
 *
 * Uses the `better-sqlite3` package when it is installed, otherwise Node's
 * built-in `node:sqlite` (Node >= 22.13). Both expose the same small API
 * (prepare().run/get/all, exec, close), so the rest of the code does not care.
 *
 * The server is the single source of truth: every chat message gets a
 * server-assigned, strictly increasing sequence number `seq`. Clients remember
 * the highest seq they have seen and ask for "everything after seq N" when they
 * reconnect — that is how offline sync works.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function openDriver(file) {
  // SQLITE_DRIVER=node forces the built-in module (used to test the fallback path)
  if (process.env.SQLITE_DRIVER !== 'node') {
    try {
      const Better = require('better-sqlite3');
      return { db: new Better(file), driver: 'better-sqlite3' };
    } catch {
      /* not installed or native build missing: fall back to the built-in module */
    }
  }
  // node:sqlite prints an "experimental" warning on load; hide only that one.
  const originalEmit = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    const text = typeof warning === 'string' ? warning : warning?.message;
    if (text && text.includes('SQLite')) return;
    return originalEmit.call(process, warning, ...rest);
  };
  try {
    const { DatabaseSync } = require('node:sqlite');
    return { db: new DatabaseSync(file), driver: 'node:sqlite' };
  } catch (err) {
    throw new Error(
      'No SQLite driver available. Use Node.js 22.13+ (built-in node:sqlite) or run "npm install better-sqlite3". ' +
        `Cause: ${err.message}`,
    );
  } finally {
    process.emitWarning = originalEmit;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  username     TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  pass_hash    TEXT NOT NULL,
  salt         TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  username   TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_groups (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(username),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_members (
  group_id INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  username TEXT    NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  PRIMARY KEY (group_id, username)
);
-- seq: global order of every message (AUTOINCREMENT = never reused).
-- UNIQUE(sender, cid): a retransmitted message is detected and not stored twice.
CREATE TABLE IF NOT EXISTS messages (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  cid       TEXT    NOT NULL,
  sender    TEXT    NOT NULL REFERENCES users(username),
  recipient TEXT    NOT NULL,             -- 'u:<username>' or 'g:<groupId>'
  body      TEXT    NOT NULL,
  ts        INTEGER NOT NULL,             -- server receive time, ms since epoch
  UNIQUE (sender, cid)
);
CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages(recipient, seq);
CREATE INDEX IF NOT EXISTS idx_messages_sender    ON messages(sender, seq);
CREATE INDEX IF NOT EXISTS idx_members_user       ON group_members(username);
`;

const toMessage = (row) =>
  row && { seq: row.seq, cid: row.cid, from: row.sender, to: row.recipient, body: row.body, ts: row.ts };

export class Storage {
  /** @param {string} file path to the .db file, or ":memory:" */
  constructor(file) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    const { db, driver } = openDriver(file);
    this.db = db;
    this.driver = driver;
    this.file = file;
    if (file !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;');
    this.db.exec(SCHEMA);

    const p = (sql) => this.db.prepare(sql);
    this.q = {
      insertUser: p('INSERT INTO users (username, display_name, pass_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)'),
      getUser: p('SELECT username, display_name, pass_hash, salt FROM users WHERE username = ?'),
      listUsers: p('SELECT username, display_name FROM users ORDER BY username'),
      insertSession: p('INSERT INTO sessions (token, username, created_at) VALUES (?, ?, ?)'),
      sessionUser: p('SELECT username FROM sessions WHERE token = ?'),
      deleteSession: p('DELETE FROM sessions WHERE token = ?'),
      insertGroup: p('INSERT INTO chat_groups (name, created_by, created_at) VALUES (?, ?, ?)'),
      insertMember: p('INSERT OR IGNORE INTO group_members (group_id, username) VALUES (?, ?)'),
      getGroup: p('SELECT id, name, created_by FROM chat_groups WHERE id = ?'),
      groupMembers: p('SELECT username FROM group_members WHERE group_id = ? ORDER BY username'),
      groupsOf: p(`SELECT g.id, g.name, g.created_by FROM chat_groups g
                   JOIN group_members m ON m.group_id = g.id WHERE m.username = ? ORDER BY g.id`),
      isMember: p('SELECT 1 AS ok FROM group_members WHERE group_id = ? AND username = ?'),
      insertMessage: p(`INSERT INTO messages (cid, sender, recipient, body, ts) VALUES (?, ?, ?, ?, ?)
                        ON CONFLICT (sender, cid) DO NOTHING`),
      messageByCid: p('SELECT * FROM messages WHERE sender = ? AND cid = ?'),
      messageBySeq: p('SELECT * FROM messages WHERE seq = ?'),
      // Every message the user may see: sent by them, sent to them, or sent to one of their groups.
      messagesSince: p(`SELECT * FROM messages
                        WHERE seq > ?
                          AND (sender = ? OR recipient = ?
                               OR recipient IN (SELECT 'g:' || group_id FROM group_members WHERE username = ?))
                        ORDER BY seq LIMIT ?`),
      maxSeq: p('SELECT COALESCE(MAX(seq), 0) AS seq FROM messages'),
      countMessages: p('SELECT COUNT(*) AS n FROM messages'),
      countUsers: p('SELECT COUNT(*) AS n FROM users'),
      countGroups: p('SELECT COUNT(*) AS n FROM chat_groups'),
    };
  }

  /** Run fn inside one SQLite transaction (all-or-nothing). */
  transaction(fn) {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /* users & sessions */
  createUser({ username, displayName, passHash, salt }) {
    this.q.insertUser.run(username, displayName, passHash, salt, Date.now());
  }
  getUser(username) {
    const r = this.q.getUser.get(username);
    return r && { username: r.username, displayName: r.display_name, passHash: r.pass_hash, salt: r.salt };
  }
  listUsers() {
    return this.q.listUsers.all().map((r) => ({ username: r.username, displayName: r.display_name }));
  }
  createSession(token, username) {
    this.q.insertSession.run(token, username, Date.now());
  }
  sessionUser(token) {
    return this.q.sessionUser.get(token)?.username ?? null;
  }
  deleteSession(token) {
    this.q.deleteSession.run(token);
  }

  /* groups */
  createGroup(name, createdBy, members) {
    return this.transaction(() => {
      const id = Number(this.q.insertGroup.run(name, createdBy, Date.now()).lastInsertRowid);
      for (const m of new Set([createdBy, ...members])) this.q.insertMember.run(id, m);
      return this.getGroup(id);
    });
  }
  getGroup(id) {
    const g = this.q.getGroup.get(id);
    if (!g) return null;
    return { id: g.id, name: g.name, createdBy: g.created_by, members: this.groupMembers(id) };
  }
  groupMembers(id) {
    return this.q.groupMembers.all(id).map((r) => r.username);
  }
  groupsOf(username) {
    return this.q.groupsOf.all(username).map((g) => ({
      id: g.id, name: g.name, createdBy: g.created_by, members: this.groupMembers(g.id),
    }));
  }
  isMember(groupId, username) {
    return !!this.q.isMember.get(groupId, username);
  }

  /* messages */

  /**
   * Store a message exactly once.
   * @returns {{message: object, duplicate: boolean}} duplicate=true when the same
   *   (sender, cid) was already stored — the existing row is returned unchanged.
   */
  insertMessage({ cid, sender, recipient, body, ts }) {
    const res = this.q.insertMessage.run(cid, sender, recipient, body, ts);
    if (res.changes === 0) {
      return { message: toMessage(this.q.messageByCid.get(sender, cid)), duplicate: true };
    }
    return { message: toMessage(this.q.messageBySeq.get(Number(res.lastInsertRowid))), duplicate: false };
  }

  /** Up to `limit` messages visible to `username` with seq > since, oldest first. */
  messagesSince(username, since, limit) {
    return this.q.messagesSince.all(since, username, `u:${username}`, username, limit).map(toMessage);
  }

  maxSeq() { return this.q.maxSeq.get().seq; }
  stats() {
    return {
      messages: this.q.countMessages.get().n,
      users: this.q.countUsers.get().n,
      groups: this.q.countGroups.get().n,
    };
  }

  close() {
    try { this.db.close(); } catch { /* already closed */ }
  }
}
