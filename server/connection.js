/**
 * One connected client, independent of transport and protocol.
 *
 * The WebSocket and TCP gateways each create a Connection and give it two
 * functions: sendRaw (write bytes to the socket) and closeRaw. The chat service
 * only ever talks to Connection objects, so the same business logic serves
 * ws-json, ws-cbp and tcp-cbp clients — and they can all chat with each other.
 */
let nextId = 1;

export class Connection {
  /**
   * @param {object} o
   * @param {'ws-json'|'ws-cbp'|'tcp-cbp'} o.protocol
   * @param {object} o.codec   json-codec or binary-codec module
   * @param {string} o.remoteAddress
   * @param {(data: string|Uint8Array) => void} o.sendRaw
   * @param {(code?: number, reason?: string) => void} o.closeRaw
   * @param {import('./metrics.js').Metrics} o.metrics
   */
  constructor({ protocol, codec, remoteAddress, sendRaw, closeRaw, metrics }) {
    this.id = nextId++;
    this.protocol = protocol;
    this.codec = codec;
    this.remoteAddress = (remoteAddress || '?').replace(/^::ffff:/, '');
    this.sendRaw = sendRaw;
    this.closeRaw = closeRaw;
    this.metrics = metrics;
    this.connectedAt = Date.now();
    this.lastSeen = this.connectedAt;
    this.open = true;
    /** username once authenticated, otherwise null */
    this.user = null;
    this.token = null;
    this.rttMs = null;
    this.stats = { framesIn: 0, framesOut: 0, bytesIn: 0, bytesOut: 0 };
    /** Requests of one connection are handled strictly one after another (keeps TCP order). */
    this.queue = Promise.resolve();
  }

  /** Encode and send a logical message. Returns false if the socket is gone. */
  send(msg) {
    if (!this.open) return false;
    const encoded = this.codec.encode(msg);
    const size = this.codec.wireSize(encoded);
    try {
      this.sendRaw(encoded);
    } catch {
      return false; // socket died between the check and the write; 'close' will clean up
    }
    this.stats.framesOut++;
    this.stats.bytesOut += size;
    this.metrics.frameOut(this.protocol, size);
    return true;
  }

  noteIncoming(size) {
    this.lastSeen = Date.now();
    this.stats.framesIn++;
    this.stats.bytesIn += size;
    this.metrics.frameIn(this.protocol, size);
  }

  /** Queue a task so it runs after every earlier request of this connection. */
  enqueue(task) {
    this.queue = this.queue.then(task, task);
    return this.queue;
  }

  close(code = 1000, reason = '') {
    if (!this.open) return;
    try {
      this.closeRaw(code, reason);
    } catch {
      /* ignore */
    }
  }

  /** Row for the dashboard's connection table. */
  describe() {
    return {
      id: this.id,
      user: this.user,
      protocol: this.protocol,
      remoteAddress: this.remoteAddress,
      connectedSec: Math.round((Date.now() - this.connectedAt) / 1000),
      idleSec: Math.round((Date.now() - this.lastSeen) / 1000),
      rttMs: this.rttMs,
      ...this.stats,
    };
  }
}
