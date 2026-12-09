/**
 * Wires every server component together. Used by index.js (real server) and by
 * the tests/benchmarks (which start throw-away servers on random ports).
 */
import { config as defaults } from './config.js';
import { createLogger } from './logger.js';
import { Storage } from './storage.js';
import { Metrics } from './metrics.js';
import { ChatService } from './chat-service.js';
import { createHttpServer } from './http.js';
import { attachWebSocketGateway } from './ws-gateway.js';
import { startTcpGateway } from './tcp-gateway.js';
import { lanAddresses, startDiscoveryResponder } from './discovery.js';

/**
 * @param {Partial<typeof defaults> & {discovery?: boolean}} overrides
 */
export async function createApp(overrides = {}) {
  const cfg = { ...defaults, ...overrides };
  const log = createLogger(cfg.LOG_LEVEL);
  const storage = new Storage(cfg.DB_PATH);
  const metrics = new Metrics();
  const service = new ChatService({ storage, metrics, log });

  let httpPort = cfg.HTTP_PORT;
  let tcpPort = cfg.TCP_PORT;
  const getInfo = () => {
    const addrs = lanAddresses();
    const host = addrs[0]?.address ?? 'localhost';
    return {
      name: cfg.SERVER_NAME,
      httpPort,
      tcpPort,
      joinUrl: `http://${host}:${httpPort}/`,
      urls: addrs.map((a) => ({ iface: a.iface, url: `http://${a.address}:${httpPort}/` })),
      protocols: ['chat.json.v1 (WebSocket text)', 'chat.cbp.v1 (WebSocket binary)', 'chat.cbp.v1 (raw TCP)'],
    };
  };

  const httpServer = createHttpServer({ webDir: cfg.WEB_DIR, sharedDir: cfg.SHARED_DIR, service, getInfo, log });
  const ws = attachWebSocketGateway({ httpServer, service, metrics, log, heartbeatMs: cfg.HEARTBEAT_MS });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(cfg.HTTP_PORT, cfg.HOST, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  httpPort = httpServer.address().port;

  const tcp = await startTcpGateway({ port: cfg.TCP_PORT, host: cfg.HOST, service, metrics, log, idleMs: cfg.TCP_IDLE_MS });
  tcpPort = tcp.port;

  const discovery =
    cfg.discovery === false
      ? null
      : await startDiscoveryResponder({
          port: cfg.DISCOVERY_PORT,
          log,
          info: () => {
            const i = getInfo();
            return { service: 'lanchat', name: i.name, httpPort: i.httpPort, tcpPort: i.tcpPort, urls: i.urls };
          },
        });

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    service.closeAll();
    httpServer.closeSse();
    await Promise.allSettled([ws.close(), tcp.close(), discovery?.close()]);
    await new Promise((r) => {
      httpServer.close(() => r());
      httpServer.closeAllConnections?.();
    });
    metrics.stop();
    storage.close();
  }

  return { cfg, log, storage, metrics, service, httpServer, httpPort, tcpPort, discovery, getInfo, close };
}
