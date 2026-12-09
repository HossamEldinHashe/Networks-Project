/**
 * WebSocket gateway (used by the phone web clients).
 *
 * WebSocket = an HTTP/1.1 request that is "upgraded" into a full-duplex,
 * message-framed channel on top of the same TCP connection. The client lists
 * the application protocols it speaks in the Sec-WebSocket-Protocol header;
 * we pick one, which decides the codec for this connection:
 *     chat.json.v1 -> JSON text frames      (metrics label "ws-json")
 *     chat.cbp.v1  -> CBP binary frames     (metrics label "ws-cbp")
 *
 * Dead-peer detection: every HEARTBEAT_MS the server sends a WebSocket ping.
 * A client that has not answered the previous ping with a pong is terminated.
 * This matters on phones: if Wi-Fi drops, no TCP FIN is ever sent, so without
 * heartbeats the server would believe the client is still online. The time
 * between ping and pong is also recorded as the connection's RTT.
 */
import { performance } from 'node:perf_hooks';
import { WebSocketServer } from 'ws';
import { CODECS, SHORT } from '../shared/codecs.js';
import { LIMITS } from '../shared/protocol.js';
import { Connection } from './connection.js';

export function attachWebSocketGateway({ httpServer, service, metrics, log, heartbeatMs }) {
  const wss = new WebSocketServer({
    server: httpServer,
    path: '/ws',
    maxPayload: LIMITS.FRAME_MAX_BYTES,
    // Choose the first sub-protocol we support from the client's list.
    handleProtocols: (offered) => {
      for (const p of offered) if (CODECS[p]) return p;
      return false; // none offered/supported: no header, we default to JSON below
    },
  });

  wss.on('connection', (ws, req) => {
    const codecName = CODECS[ws.protocol] ? ws.protocol : SHORT.json;
    const codec = CODECS[codecName];
    const conn = new Connection({
      protocol: codecName === SHORT.cbp ? 'ws-cbp' : 'ws-json',
      codec,
      remoteAddress: req.socket.remoteAddress,
      sendRaw: (data) => {
        if (ws.readyState === ws.OPEN) ws.send(data, { binary: codec.BINARY });
      },
      closeRaw: (code, reason) => ws.close(code, reason),
      metrics,
    });
    service.addConnection(conn);

    let alive = true;
    let pingSentAt = 0;
    const ping = () => {
      pingSentAt = performance.now();
      try { ws.ping(); } catch { /* socket already closing */ }
    };
    ws.on('pong', () => {
      alive = true;
      conn.rttMs = +(performance.now() - pingSentAt).toFixed(2);
    });
    ws._heartbeat = () => {
      if (!alive) {
        metrics.inc('heartbeatTimeouts');
        log.warn(`conn #${conn.id} (${conn.user ?? 'anonymous'}) missed heartbeat, terminating`);
        ws.terminate(); // no close handshake: the peer is unreachable anyway
        return;
      }
      alive = false;
      ping();
    };
    ping(); // first RTT sample right away

    ws.on('message', (data, isBinary) => {
      // A text frame on the binary protocol (or vice versa) is rejected by the codec.
      service.handleFrame(conn, codec.BINARY || isBinary ? data : data.toString('utf8'));
    });

    ws.on('error', (err) => log.warn(`conn #${conn.id} socket error: ${err.message}`));

    ws.on('close', (code, reasonBuf) => {
      // 1000 = normal closure, 1001 = going away (tab closed / server stopping).
      // 1006 = connection dropped without a close frame (Wi-Fi lost, app killed).
      const abnormal = code !== 1000 && code !== 1001;
      service.removeConnection(conn, { abnormal, reason: `code ${code}${reasonBuf?.length ? ` ${reasonBuf}` : ''}` });
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) ws._heartbeat?.();
  }, heartbeatMs);
  heartbeat.unref();

  return {
    wss,
    close: () =>
      new Promise((resolve) => {
        clearInterval(heartbeat);
        for (const ws of wss.clients) ws.terminate();
        wss.close(() => resolve());
      }),
  };
}
