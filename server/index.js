#!/usr/bin/env node
/**
 * Start the chat server:   npm start
 * Then open the printed http://<laptop-ip>:3000 URL on each phone (or scan the QR code).
 */
import QRCode from 'qrcode';
import { createApp } from './app.js';

const app = await createApp().catch((err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\nPort ${err.port} is already in use. Stop the other server or run e.g. HTTP_PORT=3001 npm start\n`);
  } else {
    console.error('\nFailed to start:', err);
  }
  process.exit(1);
});

const info = app.getInfo();
const line = '─'.repeat(64);
console.log(`\n${line}\n  ${info.name} is running   (storage: ${app.storage.driver}, db: ${app.cfg.DB_PATH})\n${line}`);
if (info.urls.length === 0) {
  console.log('  No LAN address found — connect this laptop to Wi-Fi / hotspot first.');
} else {
  console.log('  Open on each phone (same Wi-Fi):');
  info.urls.forEach((u, i) => console.log(`   ${i === 0 ? '→' : ' '} ${u.url.padEnd(30)} (${u.iface})`));
}
console.log(`\n  Dashboard:   http://localhost:${app.httpPort}/dashboard`);
console.log(`  WebSocket:   ws://<ip>:${app.httpPort}/ws   [chat.json.v1 | chat.cbp.v1]`);
console.log(`  Raw TCP:     <ip>:${app.tcpPort}   [chat.cbp.v1]    (npm run cli)`);
console.log(`  Discovery:   UDP ${app.discovery ? app.discovery.port : 'disabled'}\n`);
if (info.urls.length) {
  console.log(`  Scan to join ${info.joinUrl}`);
  console.log(await QRCode.toString(info.joinUrl, { type: 'terminal', small: true }));
}
console.log(`${line}\n`);

let stopping = false;
async function shutdown(signal) {
  if (stopping) return process.exit(1); // second Ctrl+C: force quit
  stopping = true;
  app.log.info(`${signal} received, closing connections and database...`);
  const force = setTimeout(() => process.exit(1), 5000);
  force.unref();
  await app.close();
  app.log.info('bye');
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Last line of defence: log unexpected errors instead of taking every client down.
process.on('uncaughtException', (err) => app.log.error('uncaught exception:', err));
process.on('unhandledRejection', (err) => app.log.error('unhandled rejection:', err));
