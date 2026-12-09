/**
 * Browser transport: one WebSocket to the server, speaking either protocol.
 *
 *  - Sub-protocol negotiation: we offer "chat.json.v1" or "chat.cbp.v1" in the
 *    WebSocket handshake; the server answers with the one it accepted.
 *  - Auto-reconnect with exponential back-off (0.5 s, 1 s, 2 s, 4 s, max 5 s, + jitter)
 *    so phones that lose Wi-Fi or get backgrounded come back on their own.
 *  - Application-level heartbeat: PING every 10 s. If nothing at all is received
 *    for 25 s the socket is treated as dead and re-opened. (Browsers cannot see
 *    WebSocket ping/pong control frames, so we use our own PING/PONG messages.)
 *
 * Events (EventTarget): 'state' {detail: 'connecting'|'open'|'closed'},
 *                       'message' {detail: decoded message}, 'decode-error'.
 */
import * as json from '/shared/json-codec.js';
import * as cbp from '/shared/binary-codec.js';

export const PROTOCOLS = { json, cbp };

const PING_EVERY_MS = 10_000;
const DEAD_AFTER_MS = 25_000;
const MAX_BACKOFF_MS = 5_000;

export class Transport extends EventTarget {
  /** @param {{url: string, protocol: 'json'|'cbp'}} o */
  constructor({ url, protocol = 'json' }) {
    super();
    this.url = url;
    this.protocol = protocol;
    this.codec = PROTOCOLS[protocol];
    this.ws = null;
    this.state = 'closed';
    this.stopped = true;
    this.attempt = 0;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.lastHeard = 0;
    this.resetStats();
  }

  resetStats() {
    this.stats = { framesIn: 0, framesOut: 0, bytesIn: 0, bytesOut: 0, reconnects: 0 };
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.heartbeatTimer);
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.onclose = ws.onmessage = ws.onerror = ws.onopen = null;
      try { ws.close(1000, 'bye'); } catch { /* ignore */ }
    }
    this.setState('closed');
  }

  /** Switch protocol: close and reconnect with the other codec. */
  setProtocol(protocol) {
    if (!PROTOCOLS[protocol] || protocol === this.protocol) return;
    this.stop();
    this.protocol = protocol;
    this.codec = PROTOCOLS[protocol];
    this.resetStats();
    this.attempt = 0;
    this.start();
  }

  /** Reconnect immediately if we are not connected (called when the phone comes back online / to the foreground). */
  kick() {
    if (this.stopped) return;
    if (this.state === 'open') {
      // The socket may be a zombie after the phone slept: probe it now.
      this.send({ type: 'PING', ts: Date.now() });
      const sentAt = Date.now();
      setTimeout(() => {
        if (this.state === 'open' && this.lastHeard < sentAt) this.ws?.close(4000, 'probe timeout');
      }, 3000);
      return;
    }
    if (this.state === 'closed') {
      clearTimeout(this.reconnectTimer);
      this.attempt = 0;
      this.connect();
    }
  }

  /** The OS reported no network: the socket is dead even if the browser has not noticed yet. */
  drop() {
    if (this.ws && this.state !== 'closed') this.ws.close(4002, 'network offline'); // -> onclose -> reconnect loop
  }

  setState(s) {
    if (this.state === s) return;
    this.state = s;
    this.dispatchEvent(new CustomEvent('state', { detail: s }));
  }

  connect() {
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    if (navigator.onLine === false) {
      // No network interface at all: do not hammer the socket; re-check every 5 s
      // (the 'online' event normally calls kick() before that).
      this.setState('closed');
      this.reconnectTimer = setTimeout(() => this.connect(), MAX_BACKOFF_MS);
      return;
    }
    this.setState('connecting');
    let ws;
    try {
      ws = new WebSocket(this.url, [this.codec.NAME]);
    } catch {
      this.scheduleReconnect();
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      if (ws.protocol && ws.protocol !== this.codec.NAME) console.warn('server picked', ws.protocol);
      this.attempt = 0;
      this.lastHeard = Date.now();
      this.setState('open');
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => this.heartbeat(), PING_EVERY_MS);
    };

    ws.onmessage = (ev) => {
      this.lastHeard = Date.now();
      const data = ev.data;
      this.stats.framesIn++;
      this.stats.bytesIn += typeof data === 'string' ? new TextEncoder().encode(data).length : data.byteLength;
      let msg;
      try {
        msg = this.codec.decode(data);
      } catch (err) {
        console.warn('undecodable frame', err);
        this.dispatchEvent(new CustomEvent('decode-error', { detail: err }));
        return;
      }
      this.dispatchEvent(new CustomEvent('message', { detail: msg }));
    };

    ws.onerror = () => { /* 'close' always follows; handled there */ };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(this.heartbeatTimer);
      this.setState('closed');
      this.scheduleReconnect();
    };
  }

  scheduleReconnect() {
    if (this.stopped) return;
    const delay = Math.min(MAX_BACKOFF_MS, 500 * 2 ** this.attempt) + Math.random() * 300;
    this.attempt++;
    this.stats.reconnects++;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  heartbeat() {
    if (this.state !== 'open') return;
    if (Date.now() - this.lastHeard > DEAD_AFTER_MS) {
      this.ws?.close(4001, 'heartbeat timeout'); // triggers reconnect
      return;
    }
    this.send({ type: 'PING', ts: Date.now() });
  }

  /** @returns {boolean} false if not connected (caller keeps the message queued) */
  send(msg) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const encoded = this.codec.encode(msg);
    this.ws.send(encoded);
    this.stats.framesOut++;
    this.stats.bytesOut += this.codec.wireSize(encoded);
    return true;
  }
}
