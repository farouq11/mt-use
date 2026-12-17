import net from 'node:net';

export function parseNativeAddress(address) {
  const value = String(address || '').trim();
  const match = value.match(/^([A-Za-z0-9.-]+|\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/);
  if (!match) throw new Error('Native address must be host[:port] or IPv4[:port], without credentials or a path.');
  const port = match[2] ? Number(match[2]) : 443;
  if (port < 1 || port > 65535) throw new Error(`Invalid native port: ${port}`);
  return { host: match[1].toLowerCase(), port };
}

/**
 * Reachability only. This intentionally sends no bytes and therefore cannot
 * authenticate, leak a password, create a broker session, or trade.
 */
export function probeNativeTcp(address, { timeoutMs = 5_000, connectImpl = net.connect } = {}) {
  const { host, port } = parseNativeAddress(address);
  return new Promise((resolve, reject) => {
    const socket = connectImpl({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Native TCP probe timed out for ${host}:${port}`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.end();
      resolve({ host, port, reachable: true, bytesSent: 0, authenticated: false });
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

export class NativeMt5Route {
  constructor({ address } = {}) {
    this.address = address ? parseNativeAddress(address) : null;
    this.state = 'unverified';
  }

  async authenticate() {
    throw new Error(
      'Native MT5 authentication is disabled in this prototype: the proprietary ' +
      'codec, challenge flow, device identity and LiteFinance access address ' +
      'must be independently verified before any credential is used.',
    );
  }

  async placeOrder() {
    throw new Error('Trading is disabled in this isolated prototype.');
  }
}
