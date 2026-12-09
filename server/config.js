/**
 * Server configuration. Every value can be overridden with an environment
 * variable, e.g.  HTTP_PORT=8080 npm start
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const int = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  return n;
};

export const config = Object.freeze({
  ROOT,
  /** HTTP + WebSocket (phones connect here). 0 = pick a free port (tests). */
  HTTP_PORT: int('HTTP_PORT', 3000),
  /** Raw TCP port for the CBP binary protocol (CLI client). */
  TCP_PORT: int('TCP_PORT', 5050),
  /** UDP port answering LAN discovery broadcasts. */
  DISCOVERY_PORT: int('DISCOVERY_PORT', 41234),
  /** Interface to bind; 0.0.0.0 = every network interface (needed for phones). */
  HOST: process.env.HOST || '0.0.0.0',
  /** SQLite database file. ":memory:" keeps everything in RAM (tests). */
  DB_PATH: process.env.DB_PATH || path.join(ROOT, 'data', 'chat.db'),
  /** Server-to-client WebSocket ping interval; a client missing one pong is dropped. */
  HEARTBEAT_MS: int('HEARTBEAT_MS', 15000),
  /** Close a TCP client that sends nothing (not even PING) for this long. */
  TCP_IDLE_MS: int('TCP_IDLE_MS', 45000),
  SERVER_NAME: process.env.SERVER_NAME || 'LAN Chat',
  LOG_LEVEL: process.env.LOG_LEVEL || 'info',
  WEB_DIR: path.join(ROOT, 'client', 'web'),
  SHARED_DIR: path.join(ROOT, 'shared'),
});
