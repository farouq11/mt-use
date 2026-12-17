import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { MtUseError } from './errors.js';
import { browserPageHeaders, openProxyTunnel, proxyForHost } from './transport.js';

// Discovery must leave from the same egress as the WSS: fetching the
// terminal page from the VM's rotating direct egress while the WSS
// runs through the stable tunnel would show the broker two different
// IPs for one session. When a proxy is configured, fetch through it.
async function proxiedFetch(url, { headers, timeoutMs, env }) {
  const target = new URL(url);
  const proxy = proxyForHost(env, target.hostname);
  if (!proxy) return null;
  const port = Number(target.port || 443);
  const tunnel = await openProxyTunnel(proxy, target.hostname, port, timeoutMs);
  const socket = tls.connect({ socket: tunnel, servername: target.hostname, rejectUnauthorized: true });
  // Speak HTTP/1.1 directly over the TLS socket: handing a
  // pre-connecting TLSSocket to https.request's agent races the
  // handshake (EPROTO "wrong version number" against this gateway).
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('Discovery request timed out.'));
    }, timeoutMs);
    const chunks = [];
    socket.on('error', (error) => { clearTimeout(timer); reject(error); });
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      clearTimeout(timer);
      const raw = Buffer.concat(chunks);
      const split = raw.indexOf('\r\n\r\n');
      if (split < 0) return reject(new Error('Discovery response was not HTTP.'));
      const head = raw.subarray(0, split).toString('latin1');
      const status = Number(head.split(' ')[1] || 0);
      let body = raw.subarray(split + 4);
      if (/transfer-encoding:\s*chunked/i.test(head)) body = decodeChunked(body);
      resolve({
        ok: status >= 200 && status < 300,
        status,
        text: async () => body.toString('utf8'),
      });
    });
    socket.on('secureConnect', () => {
      const lines = [
        `GET ${target.pathname + target.search} HTTP/1.1`,
        `Host: ${target.hostname}`,
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        'Connection: close',
        '', '',
      ];
      socket.write(lines.join('\r\n'));
    });
  });
}

function decodeChunked(buffer) {
  const parts = [];
  let offset = 0;
  while (offset < buffer.length) {
    const lineEnd = buffer.indexOf('\r\n', offset);
    if (lineEnd < 0) break;
    const size = parseInt(buffer.subarray(offset, lineEnd).toString('latin1'), 16);
    if (!Number.isFinite(size) || size <= 0) break;
    parts.push(buffer.subarray(lineEnd + 2, lineEnd + 2 + size));
    offset = lineEnd + 2 + size + 2;
  }
  return Buffer.concat(parts);
}

// Host discovery follows the observed MT5 web-terminal announcement format.
// It is a plain HTTPS network request: no browser, no remote JS execution.
export function parseTerminalParams(page) {
  const match = String(page).match(/__terminal_params\s*=\s*(\{.*?\})\s*;?\s*<\/script>/s);
  if (!match) return null;
  try { return JSON.parse(match[1]); } catch { return null; }
}

export function normalizeServerName(server) {
  return String(server || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function splitAddress(address) {
  const value = String(address || '').trim();
  const match = value.match(/^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/);
  if (!match) throw new MtUseError(`Invalid MT5 host: ${address}`, { code: 'VALIDATION_ERROR', exitCode: 2 });
  const port = match[2] ? Number(match[2]) : 443;
  if (port < 1 || port > 65535) throw new MtUseError(`Invalid MT5 port: ${port}`, { code: 'VALIDATION_ERROR', exitCode: 2 });
  return { host: match[1].toLowerCase(), port };
}

export function parseEndpoint(endpoint) {
  if (!endpoint) return null;
  let url;
  try { url = new URL(endpoint); } catch {
    throw new MtUseError('MT5_ENDPOINT must be a wss:// URL.', { code: 'VALIDATION_ERROR', exitCode: 2 });
  }
  if (url.protocol !== 'wss:' || url.username || url.password) {
    throw new MtUseError('MT5_ENDPOINT must be wss:// without embedded credentials.', { code: 'SAFETY_BLOCK', exitCode: 2 });
  }
  return {
    host: url.hostname.toLowerCase(),
    port: url.port ? Number(url.port) : 443,
    path: url.pathname || '/terminal',
  };
}

export const BUILTIN_SERVERS = Object.freeze({
  'FundedNext-Server': 'webterminal.fundednext.com',
  'FundedNext-Server 2': 'fn2mt5.fundednext.com',
  'FundedNext-Server 3': 'competition2.fundednext.com',
  'FundedNext-Server3': 'competition2.fundednext.com',
  'FeneFX-Server': 'terminal.fenefx.com',
  'Exness-MT5Real34': 'mt5real34.exwebterm.com',
});

// Broker host patterns verified against live /terminal announcements.
// Exness: Exness-MT5Real34 -> mt5real34.exwebterm.com,
// Exness-MT5Trial6 -> mt5trial6.exwebterm.com.
const BUILTIN_PATTERNS = Object.freeze({
  Exness: '{code}.exwebterm.com',
});

export function candidateAddresses(server, registry = {}) {
  const out = [];
  const exact = registry.servers?.[server] || BUILTIN_SERVERS[server];
  if (exact) out.push(exact);
  const [broker, ...rest] = String(server || '').split('-');
  const code = rest.join('-').replace(/[^A-Za-z0-9]/g, '');
  if (broker && code) {
    const pattern = registry.patterns?.[broker];
    if (pattern?.host) {
      const host = pattern.host.replaceAll('{code}', code.toLowerCase()).replaceAll('{broker}', broker.toLowerCase());
      out.push(pattern.port && pattern.port !== 443 ? `${host}:${pattern.port}` : host);
    }
    const builtinPattern = BUILTIN_PATTERNS[broker];
    if (builtinPattern) out.push(builtinPattern.replaceAll('{code}', code.toLowerCase()));
    out.push(`${code.toLowerCase()}.${broker.toLowerCase()}webterm.com`);
    out.push(`${code.toLowerCase()}.webterminal-${broker.toLowerCase()}.com`);
  }
  return [...new Set(out)];
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

export class Discovery {
  constructor({ env = process.env, home, fetchImpl = globalThis.fetch } = {}) {
    this.env = env;
    this.fetch = fetchImpl;
    this.home = home || env.MT_USE_HOME || path.join(os.homedir(), '.mt-use');
    this.cacheFile = path.join(this.home, 'discovery.json');
  }

  registry() {
    const merged = { servers: {}, patterns: {} };
    const files = [this.env.MT_USE_REGISTRY, this.cacheFile].filter(Boolean);
    for (const file of files) {
      const data = readJson(file);
      Object.assign(merged.servers, data.servers || {});
      Object.assign(merged.patterns, data.patterns || {});
    }
    return merged;
  }

  remember(endpoint) {
    try {
      const data = readJson(this.cacheFile);
      data.servers = { ...(data.servers || {}), [endpoint.server]: endpoint.port === 443 ? endpoint.host : `${endpoint.host}:${endpoint.port}` };
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true, mode: 0o700 });
      const tmp = `${this.cacheFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.cacheFile);
    } catch {}
  }

  async inspect({ host, port = 443, path: terminalPath = '/terminal' }, timeoutMs = 10_000) {
    const url = `https://${host}:${port}${terminalPath}`;
    let response;
    try {
      response = await proxiedFetch(url, { headers: browserPageHeaders(this.env), timeoutMs, env: this.env })
        || await this.fetch(url, {
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
          headers: browserPageHeaders(this.env),
        });
    } catch (error) {
      throw new MtUseError(`Could not verify MT5 host ${host}:${port}: ${error.message}`, {
        code: 'HOST_VERIFICATION_FAILED', exitCode: 3,
      });
    }
    if (!response.ok) {
      throw new MtUseError(`MT5 host verification failed for ${host}:${port}: HTTP ${response.status}`, {
        code: 'HOST_VERIFICATION_FAILED', exitCode: 3,
      });
    }
    const page = await response.text();
    const params = parseTerminalParams(page);
    if (!params) {
      throw new MtUseError(`Host ${host}:${port} did not announce an MT5 terminal.`, {
        code: 'HOST_VERIFICATION_FAILED', exitCode: 3,
      });
    }
    // A browser loads the terminal page's JS/CSS assets before it
    // opens the WSS. Mirror that subresource traffic (best-effort,
    // same egress) so the page-load → WSS sequence matches a real
    // terminal visit instead of a bare socket upgrade.
    await this.fetchPageAssets(page, url, timeoutMs).catch(() => {});
    return (params.servers || [])
      .filter((entry) => entry?.server)
      .map((entry) => ({
        host, port, path: terminalPath, server: entry.server,
        broker: params.broker?.name || '', build: Number(params.build || 0),
      }));
  }

  async fetchPageAssets(page, pageUrl, timeoutMs) {
    const assets = [...String(page).matchAll(/<(?:script|link)[^>]+(?:src|href)=["']([^"']+)["']/gi)]
      .map((match) => match[1])
      .filter((href) => /\.(?:js|css|wasm)(?:\?|$)/i.test(href))
      .slice(0, 8);
    const headers = {
      ...browserPageHeaders(this.env),
      accept: '*/*',
      referer: pageUrl,
      'sec-fetch-dest': 'script',
      'sec-fetch-mode': 'no-cors',
      'sec-fetch-site': 'same-origin',
    };
    delete headers['sec-fetch-user'];
    delete headers['upgrade-insecure-requests'];
    for (const href of assets) {
      const assetUrl = new URL(href, pageUrl).toString();
      const response = await proxiedFetch(assetUrl, { headers, timeoutMs, env: this.env })
        || await this.fetch(assetUrl, { headers, signal: AbortSignal.timeout(timeoutMs) }).catch(() => null);
      await response?.text?.().catch(() => {});
    }
  }

  async resolve({ server, host, endpoint } = {}) {
    const explicit = parseEndpoint(endpoint || this.env.MT5_ENDPOINT)
      || (host || this.env.MT5_HOST ? { ...splitAddress(host || this.env.MT5_HOST), path: '/terminal' } : null);
    const wanted = server || this.env.MT5_SERVER || '';
    if (explicit) {
      const announced = await this.inspect(explicit);
      const match = wanted
        ? announced.find((entry) => normalizeServerName(entry.server) === normalizeServerName(wanted))
        : announced[0];
      if (!match) {
        throw new MtUseError(
          `Host ${explicit.host}:${explicit.port} does not announce server ${wanted || '(unspecified)'}. Announced: ${announced.map((e) => e.server).join(', ') || 'none'}`,
          { code: 'HOST_SERVER_MISMATCH', exitCode: 3 },
        );
      }
      this.remember(match);
      return match;
    }
    if (!wanted) {
      throw new MtUseError('MT5_SERVER is required, or set MT5_HOST/MT5_ENDPOINT with MT5_SERVER for verification.', {
        code: 'CONFIGURATION_ERROR', exitCode: 2,
      });
    }
    const tried = [];
    for (const address of candidateAddresses(wanted, this.registry())) {
      tried.push(address);
      try {
        const announced = await this.inspect(splitAddress(address));
        const match = announced.find((entry) => normalizeServerName(entry.server) === normalizeServerName(wanted));
        if (match) {
          this.remember(match);
          return match;
        }
      } catch {}
    }
    throw new MtUseError(
      `No verified direct MT5 endpoint found for server ${wanted}. Tried: ${tried.join(', ') || 'none'}. Set MT5_HOST or MT5_ENDPOINT from the broker's terminal host.`,
      { code: 'SERVER_NOT_FOUND', exitCode: 3, details: { server: wanted, tried } },
    );
  }
}
