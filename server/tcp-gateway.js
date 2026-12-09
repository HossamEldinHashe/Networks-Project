/**
 * Raw TCP gateway: CBP binary protocol directly on a TCP socket (CLI client).
 *
 * Unlike WebSocket, TCP gives us a byte stream with no message boundaries, so
 * the Deframer uses the length field of each CBP header to cut the stream back
 * into frames. If a header is corrupt (bad magic/version/length) we can no
 * longer find the next frame boundary, so the connection is closed.
 *
 * Socket options:
 *  - setNoDelay(true): disable Nagle's algorithm. Nagle delays small writes to
 *    batch them, which adds latency to short chat messages.
 *  - setKeepAlive: OS-level probes on idle connections.
 *  - setTimeout(TCP_IDLE_MS): the CLI pings every 15 s; silence for 45 s means
 *    the peer is gone (e.g. Wi-Fi lost), so we destroy the socket.
 */
import net from 'node:net';
import * as cbp from '../shared/binary-codec.js';
import { Deframer } from '../shared/framer.js';
import { ERR } from '../shared/protocol.js';
import { Connection } from './connection.js';

export function startTcpGateway({ port, host, service, metrics, log, idleMs }) {
  const sockets = new Set();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 10_000);
    socket.setTimeout(idleMs);

    let cleanEnd = false;
    let broken = false; // set once the byte stream is corrupt; later bytes are ignored
    const deframer = new Deframer();
    const conn = new Connection({
      protocol: 'tcp-cbp',
      codec: cbp,
      remoteAddress: socket.remoteAddress,
      sendRaw: (frame) => {
        if (!socket.destroyed && socket.writable) socket.write(frame);
      },
      closeRaw: () => {
        cleanEnd = true;
        socket.end(); // send FIN after queued data is flushed
        setTimeout(() => socket.destroy(), 1000).unref();
      },
      metrics,
    });
    service.addConnection(conn);

    socket.on('data', (chunk) => {
      if (broken) return;
      let frames;
      try {
        frames = deframer.push(chunk);
      } catch (err) {
        // corrupt stream: we cannot resynchronise, so report and disconnect
        broken = true;
        metrics.inc('decodeErrors');
        log.warn(`conn #${conn.id}: corrupt TCP stream (${err.message}), closing`);
        conn.send({ type: 'ERROR', code: ERR.BAD_FRAME, message: err.message });
        conn.close();
        return;
      }
      for (const frame of frames) service.handleFrame(conn, frame);
    });

    socket.on('timeout', () => {
      metrics.inc('heartbeatTimeouts');
      log.warn(`conn #${conn.id} (${conn.user ?? 'anonymous'}) idle for ${idleMs} ms, closing`);
      socket.destroy();
    });

    socket.on('end', () => {
      cleanEnd = true; // peer sent FIN: orderly shutdown
      socket.end();
    });

    socket.on('error', (err) => log.warn(`conn #${conn.id} socket error: ${err.code || err.message}`));

    socket.on('close', (hadError) => {
      sockets.delete(socket);
      service.removeConnection(conn, { abnormal: hadError || !cleanEnd, reason: hadError ? 'socket error' : '' });
    });
  });

  server.on('error', (err) => log.error(`TCP gateway error: ${err.message}`));

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve({
        server,
        port: server.address().port,
        close: () =>
          new Promise((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}
