/**
 * Real-time server metrics for monitoring and debugging.
 *
 * Counters are incremented by the gateways (bytes/frames) and by the chat
 * service (messages, duplicates, errors). Once per second we take a snapshot
 * of the counters, so rates (messages/s, bytes/s) are simple differences.
 */
const PROTOCOLS = ['ws-json', 'ws-cbp', 'tcp-cbp'];
const HISTORY_SECONDS = 60;
const LATENCY_SAMPLES = 1000;

const zeroByProtocol = () => Object.fromEntries(PROTOCOLS.map((p) => [p, 0]));

export class Metrics {
  constructor() {
    this.startedAt = Date.now();
    this.c = {
      connectionsTotal: 0,
      disconnects: 0,
      abnormalDisconnects: 0, // dropped without a clean close (Wi-Fi lost, app killed, timeout)
      framesIn: 0,
      framesOut: 0,
      bytesIn: 0,
      bytesOut: 0,
      chatMessages: 0, // new messages stored
      deliveries: 0, // MSG frames pushed to recipients in real time
      duplicatesSuppressed: 0, // retransmissions recognised by (sender, cid)
      decodeErrors: 0,
      requestErrors: 0,
      syncRequests: 0,
      syncMessages: 0, // messages replayed to reconnecting clients
      heartbeatTimeouts: 0,
    };
    this.bytesInBy = zeroByProtocol();
    this.bytesOutBy = zeroByProtocol();
    this.framesInBy = zeroByProtocol();
    this.framesOutBy = zeroByProtocol();
    this.procTimes = []; // ring buffer of request handling times (ms)
    this.procIdx = 0;
    this.history = []; // [{t, framesIn, framesOut, bytesIn, bytesOut, chatMessages}]
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
    this.tick();
  }

  inc(name, n = 1) {
    this.c[name] += n;
  }

  frameIn(protocol, bytes) {
    this.c.framesIn++; this.c.bytesIn += bytes;
    this.framesInBy[protocol]++; this.bytesInBy[protocol] += bytes;
  }

  frameOut(protocol, bytes) {
    this.c.framesOut++; this.c.bytesOut += bytes;
    this.framesOutBy[protocol]++; this.bytesOutBy[protocol] += bytes;
  }

  /** Time the server spent handling one request (decode excluded). */
  recordProcessing(ms) {
    if (this.procTimes.length < LATENCY_SAMPLES) this.procTimes.push(ms);
    else this.procTimes[this.procIdx] = ms;
    this.procIdx = (this.procIdx + 1) % LATENCY_SAMPLES;
  }

  tick() {
    const { framesIn, framesOut, bytesIn, bytesOut, chatMessages } = this.c;
    this.history.push({ t: Date.now(), framesIn, framesOut, bytesIn, bytesOut, chatMessages });
    if (this.history.length > HISTORY_SECONDS + 1) this.history.shift();
  }

  /** Average per-second rate over the last `seconds` seconds. */
  rate(field, seconds) {
    const h = this.history;
    if (h.length < 2) return 0;
    const last = h[h.length - 1];
    const first = h[Math.max(0, h.length - 1 - seconds)];
    const dt = (last.t - first.t) / 1000;
    return dt > 0 ? (last[field] - first[field]) / dt : 0;
  }

  processingStats() {
    const s = [...this.procTimes].sort((a, b) => a - b);
    if (!s.length) return { avgMs: 0, p95Ms: 0, maxMs: 0, samples: 0 };
    const avg = s.reduce((a, b) => a + b, 0) / s.length;
    return {
      avgMs: +avg.toFixed(3),
      p95Ms: +s[Math.min(s.length - 1, Math.floor(s.length * 0.95))].toFixed(3),
      maxMs: +s[s.length - 1].toFixed(3),
      samples: s.length,
    };
  }

  /**
   * Full metrics document (served at /api/metrics and pushed to the dashboard).
   * @param {Iterable<import('./connection.js').Connection>} connections
   * @param {object} extra storage stats etc.
   */
  snapshot(connections, extra = {}) {
    const conns = [...connections];
    const activeBy = zeroByProtocol();
    for (const c of conns) activeBy[c.protocol]++;
    const onlineUsers = new Set(conns.filter((c) => c.user).map((c) => c.user));
    const mem = process.memoryUsage();
    const rtts = conns.map((c) => c.rttMs).filter((x) => typeof x === 'number');
    return {
      serverTime: Date.now(),
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      connections: {
        active: conns.length,
        authenticated: conns.filter((c) => c.user).length,
        byProtocol: activeBy,
        onlineUsers: onlineUsers.size,
        total: this.c.connectionsTotal,
        disconnects: this.c.disconnects,
        abnormalDisconnects: this.c.abnormalDisconnects,
        heartbeatTimeouts: this.c.heartbeatTimeouts,
        avgRttMs: rtts.length ? +(rtts.reduce((a, b) => a + b, 0) / rtts.length).toFixed(2) : null,
      },
      rates: {
        framesInPerSec: +this.rate('framesIn', 1).toFixed(1),
        framesOutPerSec: +this.rate('framesOut', 1).toFixed(1),
        bytesInPerSec: Math.round(this.rate('bytesIn', 1)),
        bytesOutPerSec: Math.round(this.rate('bytesOut', 1)),
        chatMessagesPerSec: +this.rate('chatMessages', 1).toFixed(1),
        chatMessagesPerSec10s: +this.rate('chatMessages', 10).toFixed(2),
        bytesInPerSec10s: Math.round(this.rate('bytesIn', 10)),
        bytesOutPerSec10s: Math.round(this.rate('bytesOut', 10)),
      },
      totals: { ...this.c },
      perProtocol: {
        bytesIn: { ...this.bytesInBy },
        bytesOut: { ...this.bytesOutBy },
        framesIn: { ...this.framesInBy },
        framesOut: { ...this.framesOutBy },
        avgBytesPerFrameOut: Object.fromEntries(
          PROTOCOLS.map((p) => [p, this.framesOutBy[p] ? Math.round(this.bytesOutBy[p] / this.framesOutBy[p]) : null]),
        ),
      },
      processing: this.processingStats(),
      history: this.history.slice(1).map((h, i) => ({
        t: h.t,
        chatMessages: h.chatMessages - this.history[i].chatMessages,
        bytesIn: h.bytesIn - this.history[i].bytesIn,
        bytesOut: h.bytesOut - this.history[i].bytesOut,
      })),
      process: { rssMB: +(mem.rss / 1048576).toFixed(1), heapUsedMB: +(mem.heapUsed / 1048576).toFixed(1) },
      connectionList: conns.map((c) => c.describe()),
      ...extra,
    };
  }

  stop() {
    clearInterval(this.timer);
  }
}
