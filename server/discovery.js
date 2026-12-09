/**
 * Network-layer helpers: finding our LAN address and letting clients find us.
 *
 *  - lanAddresses(): the laptop's IPv4 addresses on the local network. Phones
 *    must use one of these (not "localhost", which on a phone means the phone).
 *  - UDP discovery: a client broadcasts "LANCHAT_DISCOVER" to 255.255.255.255
 *    on DISCOVERY_PORT; every server on the subnet answers (unicast) with its
 *    address and ports. Browsers cannot send UDP, so phones use the QR code
 *    instead; the CLI client uses this.
 */
import os from 'node:os';
import dgram from 'node:dgram';

export const DISCOVER_REQUEST = 'LANCHAT_DISCOVER';

/** Private-range addresses first (192.168/16, 10/8, 172.16/12), then anything else. */
export function lanAddresses() {
  const out = [];
  for (const [iface, infos] of Object.entries(os.networkInterfaces())) {
    for (const info of infos ?? []) {
      const v4 = info.family === 'IPv4' || info.family === 4;
      if (v4 && !info.internal) out.push({ iface, address: info.address, netmask: info.netmask });
    }
  }
  const rank = ({ address, iface }) => {
    // virtual adapters (Docker, VirtualBox, VMware, WSL) are rarely what phones can reach
    const virtual = /docker|veth|vbox|vmnet|virtual|wsl|br-|hyper-v|vethernet/i.test(iface) ? 10 : 0;
    if (address.startsWith('192.168.')) return 0 + virtual;
    if (address.startsWith('10.')) return 1 + virtual;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 2 + virtual;
    if (address.startsWith('169.254.')) return 20; // link-local: no DHCP, usually useless
    return 5 + virtual;
  };
  return out.sort((a, b) => rank(a) - rank(b));
}

/**
 * Answer discovery broadcasts.
 * @returns {Promise<{close: () => Promise<void>} | null>} null if the port is busy
 */
export function startDiscoveryResponder({ port, info, log }) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('message', (buf, rinfo) => {
      if (buf.toString('utf8').trim() !== DISCOVER_REQUEST) return;
      const reply = Buffer.from(JSON.stringify({ ...info(), seenFrom: rinfo.address }));
      sock.send(reply, rinfo.port, rinfo.address);
      log.debug(`discovery request from ${rinfo.address}:${rinfo.port}`);
    });
    sock.once('error', (err) => {
      log.warn(`UDP discovery disabled (${err.code || err.message})`);
      try { sock.close(); } catch { /* ignore */ }
      resolve(null);
    });
    sock.bind(port, () => {
      sock.removeAllListeners('error');
      sock.on('error', (err) => log.warn(`UDP discovery error: ${err.message}`));
      resolve({ port: sock.address().port, close: () => new Promise((r) => sock.close(() => r())) });
    });
  });
}
