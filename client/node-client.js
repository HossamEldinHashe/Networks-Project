/**
 * Node.js chat client used by the CLI, the automated tests and the benchmarks.
 * Speaks all three transport/protocol combinations:
 *   ws-json  WebSocket + chat.json.v1
 *   ws-cbp   WebSocket + chat.cbp.v1
 *   tcp-cbp  raw TCP   + chat.cbp.v1 (with stream de-framing)
 */
import { EventEmitter } from 'node:events';
import net from 'node:net';
import WebSocket from 'ws';
import * as json from '../shared/json-codec.js';
import * as cbp from '../shared/binary-codec.js';
import { Deframer } from '../shared/framer.js';
import { newCid } from '../shared/protocol.js';

export class NodeChatClient extends EventEmitter {
  /**
   * @param {{host?: string, httpPort?: number, tcpPort?: number, transport?: 'ws-json'|'ws-cbp'|'tcp-cbp'}} o
   */
  constructor({ host = '127.0.0.1', httpPort = 3000, tcpPort = 5050, transport = 'ws-json' } = {}) {
    super();
    this.setMaxListeners(1000);
    this.host = host;
    this.httpPort = httpPort;
    this.tcpPort = tcpPort;
    this.transport = transport;
    this.codec = transport === 'ws-json' ? json : cbp;
    this.bytesIn = 0;
    this.bytesOut = 0;
    this.open = false;
    this.user = null;
    this.token = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const onMessage = (data) => {
        let msg;
        try {
          msg = this.codec.decode(data);
        } catch (err) {
          this.emit('decodeError', err);
          return;
        }
        this.emit('message', msg);
        this.emit(msg.type, msg);
      };

      if (this.transport === 'tcp-cbp') {
        const sock = net.connect({ host: this.host, port: this.tcpPort });
        sock.setNoDelay(true);
        const deframer = new Deframer();
        this.sock = sock;
        sock.once('connect', () => { this.open = true; resolve(this); });
        sock.once('error', (err) => { if (!this.open) reject(err); });
        sock.on('error', (err) => this.emit('socketError', err));
        sock.on('data', (chunk) => {
          this.bytesIn += chunk.length;
          let frames;
          try { frames = deframer.push(chunk); } catch (err) { this.emit('decodeError', err); sock.destroy(); return; }
          for (const f of frames) onMessage(f);
        });
        sock.on('close', () => { this.open = false; this.emit('close'); });
        this._write = (frame) => sock.write(frame);
        this._close = () => sock.end();
        this._destroy = () => sock.destroy();
      } else {
        const url = `ws://${this.host}:${this.httpPort}/ws`;
        const ws = new WebSocket(url, [this.codec.NAME]);
        this.ws = ws;
        ws.once('open', () => {
          this.open = true;
          if (ws.protocol !== this.codec.NAME) this.emit('warning', `server chose "${ws.protocol}"`);
          resolve(this);
        });
        ws.once('error', (err) => { if (!this.open) reject(err); });
        ws.on('error', (err) => this.emit('socketError', err));
        ws.on('message', (data, isBinary) => {
          this.bytesIn += data.length;
          onMessage(isBinary ? data : data.toString('utf8'));
        });
        ws.on('close', (code) => { this.open = false; this.emit('close', code); });
        this._write = (encoded) => ws.send(encoded, { binary: this.codec.BINARY });
        this._close = () => ws.close(1000);
        this._destroy = () => ws.terminate();
      }
    });
  }

  /** Send a raw logical message. */
  send(msg) {
    const encoded = this.codec.encode(msg);
    this.bytesOut += this.codec.wireSize(encoded);
    this._write(encoded);
  }

  /** Send raw bytes/text, bypassing the codec (used to test malformed frames). */
  sendRaw(data) {
    this._write(data);
  }

  /** Resolve with the first message of `type` (optionally matching `pred`), or reject after `ms`. */
  waitFor(type, pred = () => true, ms = 5000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.off(type, handler); reject(new Error(`timeout waiting for ${type}`)); }, ms);
      const handler = (msg) => {
        if (!pred(msg)) return;
        clearTimeout(timer);
        this.off(type, handler);
        resolve(msg);
      };
      this.on(type, handler);
    });
  }

  /**
   * Send `msg` and resolve with the first incoming message for which
   * `match(m)` returns 'ok', reject if it returns 'err'. One listener, removed on settle.
   */
  request(msg, match, ms = 10000) {
    return new Promise((resolve, reject) => {
      const done = () => { clearTimeout(timer); this.off('message', handler); };
      const timer = setTimeout(() => { done(); reject(new Error(`timeout waiting for reply to ${msg.type}`)); }, ms);
      const handler = (m) => {
        const verdict = match(m);
        if (verdict === 'ok') { done(); resolve(m); }
        else if (verdict === 'err') { done(); reject(Object.assign(new Error(m.message), { code: m.code })); }
      };
      this.on('message', handler);
      this.send(msg);
    });
  }

  async _auth(msg) {
    const m = await this.request(msg, (r) => (r.type === 'AUTH_OK' ? 'ok' : r.type === 'AUTH_ERR' ? 'err' : null));
    this.user = m.user.username;
    this.token = m.token;
    return m;
  }

  register(username, password, displayName) {
    return this._auth({ type: 'REGISTER', username, password, displayName });
  }
  login(username, password) {
    return this._auth({ type: 'LOGIN', username, password });
  }
  resume(token) {
    return this._auth({ type: 'RESUME', token });
  }

  /** Send a chat message; resolves with the ACK (rejects on an ERROR for this cid). */
  sendChat(to, body, cid = newCid()) {
    return this.request({ type: 'SEND', cid, to, body }, (m) =>
      m.cid !== cid ? null : m.type === 'ACK' ? 'ok' : m.type === 'ERROR' ? 'err' : null);
  }

  /** Fetch every message after `since`; follows `more` pages. */
  async sync(since = 0) {
    const out = [];
    for (;;) {
      const collect = (m) => out.push(m);
      this.on('MSG', collect);
      const end = this.waitFor('SYNC_END', () => true, 15000);
      this.send({ type: 'SYNC', since });
      const e = await end.finally(() => this.off('MSG', collect));
      since = e.lastSeq;
      if (!e.more) return { messages: out, lastSeq: since };
    }
  }

  async ping() {
    const ts = Date.now();
    const t0 = process.hrtime.bigint();
    const pong = this.waitFor('PONG', (m) => m.ts === ts);
    this.send({ type: 'PING', ts });
    await pong;
    return Number(process.hrtime.bigint() - t0) / 1e6;
  }

  createGroup(name, members) {
    const g = this.waitFor('GROUP', (m) => m.group.name === name && m.group.createdBy === this.user);
    this.send({ type: 'CREATE_GROUP', name, members });
    return g.then((m) => m.group);
  }

  /** Orderly close (WebSocket close handshake / TCP FIN). */
  close() {
    return new Promise((resolve) => {
      if (!this.open) return resolve();
      this.once('close', () => resolve());
      this._close();
    });
  }

  /** Abrupt close — simulates a phone losing Wi-Fi or being killed. */
  destroy() {
    this._destroy?.();
  }
}
