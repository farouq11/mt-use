import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { AesCipher, INITIAL_KEY, decodeFrame, encodeFrame } from './crypto.js';
import { CMD } from './protocol.js';
import { MtUseError, timeoutError } from './errors.js';

// The broker edge and prop-firm analytics fingerprint the HTTP layer of
// the WSS upgrade. A bot-looking User-Agent ("mt-use/0.2 direct-protocol")
// marked every connection as automation even when the protocol login
// resumed the same device. Present exactly what Chrome on Windows sends
// for a WebSocket upgrade — same header set, same order (captured
// Chromium handshake): note Chrome sends NO Referer, Accept-Language,
// Sec-CH-UA or Sec-Fetch on a WS upgrade; those belong to the discovery
// page GET. The identity is stable across restarts (it is part of the
// device identity) and MT_USE_USER_AGENT overrides the UA string.
export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function userAgent(env = process.env) {
  return String(env.MT_USE_USER_AGENT || '').trim() || DEFAULT_USER_AGENT;
}

// Browser navigation headers for the discovery page GET — the one
// request where Chrome does send client hints and Sec-Fetch headers.
// The Sec-CH-UA major is derived from the UA so the two never disagree.
export function browserPageHeaders(env = process.env) {
  const ua = userAgent(env);
  const major = ua.match(/Chrome\/(\d+)/)?.[1] || '131';
  return {
    'user-agent': ua,
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
    'accept-language': 'en-US,en;q=0.9',
    'sec-ch-ua': `"Google Chrome";v="${major}", "Chromium";v="${major}", "Not_A Brand";v="24"`,
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'none',
    'sec-fetch-user': '?1',
    'upgrade-insecure-requests': '1',
  };
}

export function upgradeRequestLines(endpoint, key, cookie, env = process.env) {
  const { host, port, path } = endpoint;
  const hostHeader = port === 443 ? host : `${host}:${port}`;
  const lines = [
    `GET ${path || '/terminal'} HTTP/1.1`,
    `Host: ${hostHeader}`,
    'Connection: Upgrade',
    'Pragma: no-cache',
    'Cache-Control: no-cache',
    `User-Agent: ${userAgent(env)}`,
    'Upgrade: websocket',
    `Origin: https://${hostHeader}`,
    'Sec-WebSocket-Version: 13',
    'Accept-Encoding: gzip, deflate, br, zstd',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits',
  ];
  if (cookie) lines.push(`Cookie: ${cookie}`);
  return lines;
}

function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | payload.length;
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  header[0] = 0x80 | opcode;
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

export function proxyForHost(env = process.env, host = '') {
  const noProxy = String(env.NO_PROXY || env.no_proxy || '')
    .split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
  const hostname = String(host).toLowerCase();
  if (noProxy.some((entry) => entry === '*' || hostname === entry || hostname.endsWith(`.${entry.replace(/^\./, '')}`))) {
    return null;
  }
  const raw = env.MT_USE_PROXY || env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || '';
  if (!raw) return null;
  let url;
  try { url = new URL(raw); } catch {
    throw new MtUseError('Proxy environment variable is not a valid URL.', { code: 'CONFIGURATION_ERROR', exitCode: 2 });
  }
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol) || !url.hostname) {
    throw new MtUseError('Only HTTP CONNECT and SOCKS5 proxies are supported for direct WSS.', { code: 'CONFIGURATION_ERROR', exitCode: 2 });
  }
  return {
    protocol: url.protocol,
    host: url.hostname,
    port: url.port ? Number(url.port) : (url.protocol.startsWith('socks') ? 1080 : (url.protocol === 'https:' ? 443 : 80)),
    username: decodeURIComponent(url.username || ''),
    password: decodeURIComponent(url.password || ''),
  };
}

// SOCKS5 CONNECT with a domain-name target (remote DNS, socks5h
// semantics): the broker sees one stable egress IP — the tunnel exit —
// instead of this VM's rotating direct egress, whose changes can
// invalidate the resume token and force a password login.
export function socks5Handshake(socket, proxy, host, port) {
  return new Promise((resolve, reject) => {
    let stage = 'greeting';
    let buffer = Buffer.alloc(0);
    const fail = (error) => { socket.off('data', onData); reject(error); };
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        if (stage === 'greeting') {
          if (buffer.length < 2) return;
          const [version, method] = buffer;
          buffer = buffer.subarray(2);
          if (version !== 5 || method === 0xff) return fail(new Error('SOCKS5: no acceptable auth method.'));
          if (method === 0x02) {
            stage = 'auth';
            const user = Buffer.from(proxy.username || '');
            const pass = Buffer.from(proxy.password || '');
            socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
            return;
          }
          stage = 'connect';
          sendConnect();
          return;
        }
        if (stage === 'auth') {
          if (buffer.length < 2) return;
          const status = buffer[1];
          buffer = buffer.subarray(2);
          if (status !== 0) return fail(new Error('SOCKS5: authentication failed.'));
          stage = 'connect';
          sendConnect();
          return;
        }
        if (stage === 'connect') {
          if (buffer.length < 4) return;
          const [, status, , atyp] = buffer;
          if (status !== 0) return fail(new Error(`SOCKS5: connect rejected (code ${status}).`));
          let addrLen;
          if (atyp === 1) addrLen = 4;
          else if (atyp === 4) addrLen = 16;
          else if (atyp === 3) {
            if (buffer.length < 5) return;
            addrLen = buffer[4] + 1;
          } else return fail(new Error(`SOCKS5: unknown address type ${atyp}.`));
          if (buffer.length < 4 + addrLen + 2) return;
          const rest = buffer.subarray(4 + addrLen + 2);
          socket.off('data', onData);
          if (rest.length) socket.unshift(rest);
          resolve();
        }
      } catch (error) {
        fail(error);
      }
    };
    const sendConnect = () => {
      const hostBytes = Buffer.from(host);
      socket.write(Buffer.concat([
        Buffer.from([5, 1, 0, 3, hostBytes.length]), hostBytes,
        Buffer.from([(port >> 8) & 0xff, port & 0xff]),
      ]));
    };
    socket.on('data', onData);
    socket.write(proxy.username
      ? Buffer.from([5, 2, 0, 2])
      : Buffer.from([5, 1, 0]));
  });
}

export async function openProxyTunnel(proxy, host, port, timeoutMs = 15_000) {
  const socket = net.connect({ host: proxy.host, port: proxy.port });
  socket.setTimeout(timeoutMs);
  await new Promise((resolve, reject) => {
    const fail = (error) => { socket.destroy(); reject(error); };
    socket.once('error', fail);
    socket.once('timeout', () => fail(new Error('Proxy CONNECT timed out.')));
    socket.once('connect', () => {
      if (proxy.protocol.startsWith('socks')) {
        socks5Handshake(socket, proxy, host, port).then(() => {
          socket.setTimeout(0);
          resolve();
        }, fail);
        return;
      }
      const lines = [
        `CONNECT ${host}:${port} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Proxy-Connection: Keep-Alive',
      ];
      if (proxy.username || proxy.password) {
        const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
        lines.push(`Proxy-Authorization: Basic ${auth}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      let data = Buffer.alloc(0);
      const onData = (chunk) => {
        data = Buffer.concat([data, chunk]);
        const split = data.indexOf('\r\n\r\n');
        if (split < 0) {
          if (data.length > 65_536) fail(new Error('Oversized proxy CONNECT response.'));
          return;
        }
        socket.off('data', onData);
        const head = data.subarray(0, split).toString('latin1');
        const status = Number(head.match(/^HTTP\/1\.[01] (\d+)/)?.[1] || 0);
        if (status !== 200) {
          fail(new Error(`Proxy CONNECT rejected with HTTP ${status || 'unknown'}.`));
          return;
        }
        if (data.length > split + 4) socket.unshift(data.subarray(split + 4));
        socket.setTimeout(0);
        resolve();
      };
      socket.on('data', onData);
    });
  });
  return socket;
}

async function connectTls(endpoint, env, timeoutMs) {
  const { host, port } = endpoint;
  const proxy = proxyForHost(env, host);
  if (!proxy) {
    return tls.connect({ host, port, servername: host, rejectUnauthorized: true });
  }
  const tunnel = await openProxyTunnel(proxy, host, port, timeoutMs);
  return tls.connect({ socket: tunnel, servername: host, rejectUnauthorized: true });
}

export class WssTransport {
  constructor(endpoint, { timeoutMs = 15_000, env = process.env } = {}) {
    this.endpoint = endpoint;
    this.timeoutMs = timeoutMs;
    this.env = env;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = null;
    this.cookie = null;
    this.onMessage = null;
    this.onClose = null;
    this.closed = true;
  }

  get isOpen() { return Boolean(this.socket && !this.closed); }

  async open(cookie = null) {
    const { host, port, path } = this.endpoint;
    const key = crypto.randomBytes(16).toString('base64');
    await new Promise((resolve, reject) => {
      let settled = false;
      let handshake = Buffer.alloc(0);
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { this.socket?.destroy(); } catch {}
        reject(error);
      };
      const timer = setTimeout(() => fail(new MtUseError(`Timed out connecting to ${host}:${port}.`, {
        code: 'CONNECTION_TIMEOUT', exitCode: 5,
      })), this.timeoutMs);
      // TLS certificate and hostname verification are always on. There is no
      // insecure mode: a mismatch must fail closed before credentials are sent.
      // On Muse's server egress goes through an HTTP CONNECT proxy; the TLS
      // session still terminates at the broker host, not at the proxy.
      connectTls(this.endpoint, this.env, this.timeoutMs).then((socket) => {
        this.socket = socket;
        const sendUpgrade = () => {
        const lines = upgradeRequestLines(this.endpoint, key, cookie, this.env);
        this.socket.write(`${lines.join('\r\n')}\r\n\r\n`);
        };
        if (this.socket.authorized || this.socket.encrypted) sendUpgrade();
        else this.socket.once('secureConnect', sendUpgrade);
        this.socket.setKeepAlive(true, 15_000);
      this.socket.on('error', (error) => {
        if (!settled) fail(new MtUseError(`WSS connection failed: ${error.message}`, {
          code: 'CONNECTION_FAILED', exitCode: 3,
        }));
        else this.handleClose(error);
      });
      this.socket.on('close', () => this.handleClose());
      this.socket.on('data', (chunk) => {
        if (settled) {
          this.consume(chunk);
          return;
        }
        handshake = Buffer.concat([handshake, chunk]);
        const split = handshake.indexOf('\r\n\r\n');
        if (split < 0) {
          if (handshake.length > 65_536) fail(new Error('Oversized WSS handshake response.'));
          return;
        }
        const head = handshake.subarray(0, split).toString('latin1');
        const status = Number(head.match(/^HTTP\/1\.[01] (\d+)/)?.[1] || 0);
        if (status !== 101) {
          fail(new MtUseError(`WSS upgrade rejected with HTTP ${status || 'unknown'}.`, {
            code: 'CONNECTION_FAILED', exitCode: 3,
          }));
          return;
        }
        const expectedAccept = crypto.createHash('sha1')
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest('base64');
        const acceptLine = head.split('\r\n').find((line) => /^sec-websocket-accept:/i.test(line));
        if (!acceptLine || acceptLine.slice(acceptLine.indexOf(':') + 1).trim() !== expectedAccept) {
          fail(new MtUseError('WSS upgrade response failed Sec-WebSocket-Accept verification.', {
            code: 'CONNECTION_FAILED', exitCode: 3,
          }));
          return;
        }
        const cookieLine = head.split('\r\n').find((line) => /^set-cookie:/i.test(line) && /wt_dtoken=/.test(line));
        this.cookie = cookieLine
          ? cookieLine.slice(cookieLine.indexOf(':') + 1).split(';')[0].trim()
          : cookie;
        settled = true;
        this.closed = false;
        clearTimeout(timer);
        resolve();
        const rest = handshake.subarray(split + 4);
        if (rest.length) this.consume(rest);
      });
      }).catch((error) => fail(new MtUseError(`WSS connection failed: ${error.message}`, {
        code: 'CONNECTION_FAILED', exitCode: 3,
      })));
    });
  }

  handleClose(error) {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.(error);
  }

  consume(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const fin = Boolean(first & 0x80);
      const rsv1 = Boolean(first & 0x40);
      const opcode = first & 0x0f;
      const masked = Boolean(second & 0x80);
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < offset + 2) return;
        length = this.buffer.readUInt16BE(offset); offset += 2;
      } else if (length === 127) {
        if (this.buffer.length < offset + 8) return;
        const bigLength = this.buffer.readBigUInt64BE(offset); offset += 8;
        if (bigLength > 64n * 1024n * 1024n) {
          this.close();
          return;
        }
        length = Number(bigLength);
      }
      let mask;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        mask = this.buffer.subarray(offset, offset + 4); offset += 4;
      }
      if (this.buffer.length < offset + length) return;
      let payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      this.buffer = this.buffer.subarray(offset + length);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];

      if (opcode === 0x9) { // ping
        this.sendRaw(encodeWsFrame(0xA, payload));
        continue;
      }
      if (opcode === 0x8) {
        this.close();
        continue;
      }
      if (opcode === 0xA) continue;
      if (opcode === 0x0) {
        this.fragments.push(payload);
        if (fin) {
          const message = Buffer.concat(this.fragments);
          this.fragments = [];
          this.fragmentOpcode = null;
          this.deliverMessage(message, this.fragmentCompressed);
          this.fragmentCompressed = false;
        }
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) this.deliverMessage(payload, rsv1);
        else {
          this.fragmentOpcode = opcode;
          this.fragmentCompressed = rsv1;
          this.fragments = [payload];
        }
      }
    }
  }

  // permessage-deflate (RFC 7692): RSV1 on the first frame of a message
  // marks the whole message as raw-deflate compressed with the
  // 00 00 FF FF tail stripped. Chrome offers the extension on every
  // upgrade; a gateway that accepts it may compress, so inflate here.
  deliverMessage(message, compressed) {
    if (!compressed) {
      this.onMessage?.(message);
      return;
    }
    try {
      // Z_SYNC_FLUSH: a sync-flushed stream has no final block, so a
      // plain inflateRawSync (Z_FINISH) throws "unexpected end of file".
      const inflated = zlib.inflateRawSync(
        Buffer.concat([message, Buffer.from([0x00, 0x00, 0xff, 0xff])]),
        { finishFlush: zlib.constants.Z_SYNC_FLUSH },
      );
      this.onMessage?.(inflated);
    } catch {
      this.close();
    }
  }

  sendRaw(buffer) {
    if (!this.isOpen) throw new MtUseError('MT5 WSS connection is not open.', { code: 'CONNECTION_LOST', exitCode: 3 });
    this.socket.write(buffer);
  }

  sendBinary(buffer) { this.sendRaw(encodeWsFrame(0x2, buffer)); }

  close() {
    const socket = this.socket;
    this.socket = null;
    this.closed = true;
    if (socket) {
      try { socket.write(encodeWsFrame(0x8)); } catch {}
      try { socket.end(); } catch {}
      setTimeout(() => { try { socket.destroy(); } catch {} }, 250).unref?.();
    }
  }
}

export class Mt5Session {
  constructor(endpoint, { timeoutMs = 15_000, onFrame = null, env = process.env } = {}) {
    this.endpoint = endpoint;
    this.timeoutMs = timeoutMs;
    this.env = env;
    this.onFrame = onFrame;
    this.transport = null;
    this.cipher = new AesCipher(INITIAL_KEY);
    this.serverId = 0;
    this.cookie = null;
    this.queue = [];
    this.waiters = new Map();
    this.requestChain = Promise.resolve();
    this.lastFrameAt = 0;
  }

  get isOpen() { return Boolean(this.transport?.isOpen); }

  async connect(cookie = this.cookie) {
    this.close();
    this.cipher = new AesCipher(INITIAL_KEY);
    this.transport = new WssTransport(this.endpoint, { timeoutMs: this.timeoutMs, env: this.env });
    this.transport.onMessage = (message) => this.receive(message);
    this.transport.onClose = () => this.rejectWaiters(new MtUseError('MT5 WSS connection closed.', {
      code: 'CONNECTION_LOST', exitCode: 3,
    }));
    await this.transport.open(cookie);
    this.cookie = this.transport.cookie || cookie;
    const hello = await this.request(CMD.HELLO, Buffer.alloc(64), { timeoutMs: this.timeoutMs, bypassChain: true, allowTimeoutNull: true, operation: 'MT5 hello handshake' });
    if (!hello || hello.status !== 0 || hello.payload.length < 98) {
      this.close();
      throw new MtUseError('MT5 direct-protocol hello handshake failed.', {
        code: 'HANDSHAKE_FAILED', exitCode: 3,
      });
    }
    this.serverId = hello.payload.readUInt16LE(0);
    this.cipher = new AesCipher(hello.payload.subarray(66, 98));
    return { server_id: this.serverId, endpoint: this.endpoint };
  }

  receive(message) {
    const frame = decodeFrame(this.cipher, message);
    if (!frame) return;
    this.lastFrameAt = Date.now();
    const waiters = this.waiters.get(frame.cmd);
    if (waiters?.length) {
      const waiter = waiters.shift();
      if (!waiters.length) this.waiters.delete(frame.cmd);
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
    } else {
      this.queue.push(frame);
      if (this.queue.length > 2000) this.queue.splice(0, this.queue.length - 2000);
    }
    this.onFrame?.(frame);
  }

  rejectWaiters(error) {
    for (const waiters of this.waiters.values()) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
    }
    this.waiters.clear();
  }

  send(cmd, payload = Buffer.alloc(0)) {
    if (!this.isOpen) throw new MtUseError('MT5 session is not connected.', { code: 'CONNECTION_LOST', exitCode: 3 });
    this.transport.sendBinary(encodeFrame(this.cipher, cmd, payload));
  }

  drop(...cmds) {
    const before = this.queue.length;
    this.queue = this.queue.filter((frame) => !cmds.includes(frame.cmd));
    return before - this.queue.length;
  }

  waitFor(cmd, timeoutMs = this.timeoutMs, { throwOnTimeout = false, operation = `MT5 command ${cmd}` } = {}) {
    const queuedIndex = this.queue.findIndex((frame) => frame.cmd === cmd);
    if (queuedIndex >= 0) return Promise.resolve(this.queue.splice(queuedIndex, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const waiters = this.waiters.get(cmd) || [];
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        if (!waiters.length) this.waiters.delete(cmd);
        if (throwOnTimeout) reject(timeoutError(operation, timeoutMs, { command: cmd }));
        else resolve(null);
      }, timeoutMs);
      const waiters = this.waiters.get(cmd) || [];
      waiters.push(waiter);
      this.waiters.set(cmd, waiters);
    });
  }

  async requestNow(cmd, payload, timeoutMs, options = {}) {
    this.drop(cmd);
    const reply = this.waitFor(cmd, timeoutMs, {
      throwOnTimeout: !options.allowTimeoutNull,
      operation: options.operation || `MT5 command ${cmd}`,
    });
    try {
      this.send(cmd, payload);
    } catch (error) {
      reply.catch(() => {});
      throw error;
    }
    return reply;
  }

  request(cmd, payload = Buffer.alloc(0), { timeoutMs = this.timeoutMs, bypassChain = false, allowTimeoutNull = false, operation } = {}) {
    if (bypassChain) return this.requestNow(cmd, payload, timeoutMs, { allowTimeoutNull, operation });
    const run = () => this.requestNow(cmd, payload, timeoutMs, { allowTimeoutNull, operation });
    const result = this.requestChain.then(run, run);
    this.requestChain = result.then(() => undefined, () => undefined);
    return result;
  }

  close() {
    this.rejectWaiters(new MtUseError('MT5 session closed.', { code: 'CONNECTION_LOST', exitCode: 3 }));
    this.transport?.close();
    this.transport = null;
    this.queue = [];
  }
}
