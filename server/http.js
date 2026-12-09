/**
 * HTTP server: serves the web client, the dashboard and the metrics API.
 *
 *   GET /                     web chat client (client/web/index.html)
 *   GET /dashboard            live server metrics page
 *   GET /shared/*             protocol/codec modules shared with the server
 *   GET /api/info             server name, LAN URLs, ports
 *   GET /api/metrics          metrics snapshot (JSON)
 *   GET /api/metrics/stream   metrics pushed every second (Server-Sent Events)
 *   GET /api/qr.svg           QR code of the join URL (scan with a phone)
 *   (Upgrade) /ws             WebSocket endpoint — handled by ws-gateway.js
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

/** Resolve a URL path inside `root`, refusing "../" escapes. */
function safeJoin(root, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  const full = path.resolve(root, '.' + path.posix.normalize('/' + decoded));
  return full === root || full.startsWith(root + path.sep) ? full : null;
}

function sendFile(res, file) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return notFound(res);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache', // always revalidate so phones pick up new code
    });
    fs.createReadStream(file).pipe(res);
  });
}

function notFound(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

function json(res, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

export function createHttpServer({ webDir, sharedDir, service, getInfo, log }) {
  const sseClients = new Set();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET' });
        return res.end();
      }
      if (p === '/api/info') return json(res, getInfo());
      if (p === '/api/metrics') return json(res, service.metricsSnapshot());
      if (p === '/api/metrics/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
        });
        res.write('retry: 2000\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
      if (p === '/api/qr.svg') {
        const target = url.searchParams.get('url') || getInfo().joinUrl;
        const svg = await QRCode.toString(target, { type: 'svg', margin: 1, width: 240 });
        res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
        return res.end(svg);
      }
      if (p === '/dashboard' || p === '/dashboard/') return sendFile(res, path.join(webDir, 'dashboard.html'));
      if (p.startsWith('/shared/')) {
        const file = safeJoin(sharedDir, p.slice('/shared'.length));
        return file ? sendFile(res, file) : notFound(res);
      }
      const file = safeJoin(webDir, p === '/' ? '/index.html' : p);
      return file ? sendFile(res, file) : notFound(res);
    } catch (err) {
      log.error('HTTP error:', err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  // push metrics to every open dashboard once per second
  const timer = setInterval(() => {
    if (!sseClients.size) return;
    const data = `data: ${JSON.stringify(service.metricsSnapshot())}\n\n`;
    for (const res of sseClients) res.write(data);
  }, 1000);
  timer.unref();

  server.closeSse = () => {
    clearInterval(timer);
    for (const res of sseClients) res.end();
    sseClients.clear();
  };
  return server;
}
