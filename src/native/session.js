// Native MT5 session client + LiteFinance broker adapter (isolated, opt-in).
//
// The adapter is disabled by default. Credential use requires BOTH
// `allowCredentialUse: true` and `endpointVerified: true` from the caller;
// trading additionally requires confirm + allowTrading + an idempotency key
// and a mandatory stop-loss for opening requests. Nothing here is wired into
// the existing WebTerminal WSS path or daemon.

import crypto from 'node:crypto';
import net from 'node:net';
import { openProxyTunnel, proxyForHost } from '../transport.js';
import {
  FRAME_COMPRESSED,
  FRAME_FINAL,
  MAX_MESSAGE,
  NATIVE_CLIENT_BUILD,
  NativeCommand,
  Reassembler,
  SessionCipher,
  authResultSummary,
  defaultEnvironment,
  decompressPayload,
  deriveSessionKey,
  deriveTradeKey,
  encodeTlvs,
  hardwareId,
  loadOrCreateDeviceIdentity,
  loginValueWrapper,
  makeAuth,
  makeCompressedPayload,
  makeHello,
  makeSyncRequest,
  packFrame,
  parseAccountRecord,
  parseAuthResult,
  parseChallenge,
  parseSynchronizedState,
  solveChallengeProgram,
  startupDecrypt,
  startupEncrypt,
  utf16leSanitized,
  validateAuthIdentity,
  validateDeviceId,
  FrameParser,
} from './codec.js';
import {
  ModernLoginRequiredError,
  assertLegacyChallengeUsable,
  assertModernLoginAvailable,
  classifyNativeChallenge,
  isDeterministicModernLoginError,
  modernLoginCapability,
  normalizeNativeLoginProtocol,
} from './modern-login.js';

export class NativeUnsupportedError extends Error {
  constructor(feature, reason) {
    super(`${feature} is not supported by the native adapter: ${reason}`);
    this.name = 'NativeUnsupportedError';
    this.code = 'UNSUPPORTED';
    this.feature = feature;
    this.reason = reason;
  }

  toJSON() {
    return { ok: false, code: this.code, feature: this.feature, reason: this.reason };
  }
}

function guardError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// ------------------------------------------------------------------ guards

export class CircuitBreaker {
  constructor({ failureThreshold = 3, cooldownMs = 60_000, now = Date.now } = {}) {
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.now = now;
    this.failures = 0;
    this.openUntil = 0;
  }

  assertClosed() {
    if (this.now() < this.openUntil) {
      throw guardError('CIRCUIT_OPEN', `native circuit breaker is open until ${new Date(this.openUntil).toISOString()}`);
    }
  }

  recordSuccess() {
    this.failures = 0;
    this.openUntil = 0;
  }

  recordFailure() {
    this.failures += 1;
    if (this.failures >= this.failureThreshold) this.openUntil = this.now() + this.cooldownMs;
  }

  health() {
    return { failures: this.failures, open: this.now() < this.openUntil, openUntil: this.openUntil || null };
  }
}

export class IdempotencyStore {
  constructor(maxEntries = 1024) {
    this.maxEntries = maxEntries;
    this.entries = new Map();
  }

  // Returns the previous result for a repeated key, or null and reserves it.
  claim(key, fingerprint) {
    if (!key || typeof key !== 'string') throw guardError('IDEMPOTENCY_KEY_REQUIRED', 'an idempotency key is required');
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw guardError('IDEMPOTENCY_CONFLICT', 'idempotency key was already used for a different request');
      }
      return existing;
    }
    const entry = { fingerprint, state: 'claimed', result: null };
    this.entries.set(key, entry);
    if (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
    return null;
  }

  complete(key, result) {
    const entry = this.entries.get(key);
    if (entry) {
      entry.state = 'completed';
      entry.result = result;
    }
  }

  fail(key, error) {
    const entry = this.entries.get(key);
    if (entry) {
      entry.state = 'unknown';
      entry.result = { ok: false, code: error.code || 'TRADE_UNKNOWN', message: error.message };
    }
  }
}

export function validateTradeGuards(request, { confirm, allowTrading, readOnly }) {
  if (readOnly) throw guardError('READ_ONLY', 'account/session is read-only');
  if (confirm !== true) throw guardError('CONFIRM_REQUIRED', 'trade requires confirm: true');
  if (allowTrading !== true) throw guardError('ALLOW_TRADING_REQUIRED', 'trade requires allowTrading: true');
  const opening = ['market', 'pending'].includes(request.action);
  if (opening) {
    if (!request.symbol) throw guardError('SYMBOL_REQUIRED', 'symbol is required');
    if (!(request.volume > 0)) throw guardError('VOLUME_REQUIRED', 'positive volume is required');
    if (!(request.sl > 0)) throw guardError('MANDATORY_SL', 'opening a position/order requires a stop-loss');
  }
  if (request.action === 'pending' && !(request.price > 0)) {
    throw guardError('PRICE_REQUIRED', 'pending order requires a price');
  }
  if (['modify_position', 'close'].includes(request.action) && !request.positionTicket) {
    throw guardError('POSITION_REQUIRED', 'positionTicket is required');
  }
  if (['modify_order', 'cancel'].includes(request.action) && !request.orderTicket) {
    throw guardError('ORDER_REQUIRED', 'orderTicket is required');
  }
  return true;
}

export function validateQuoteQuality(quote, { maxAgeMs = 30_000, now = Date.now() } = {}) {
  if (!quote || !(quote.bid > 0) || !(quote.ask > 0) || quote.ask < quote.bid) {
    throw guardError('DATA_QUALITY', 'quote is missing, non-positive, or crossed');
  }
  if (quote.timeMs && now - quote.timeMs > maxAgeMs) {
    throw guardError('DATA_QUALITY', 'quote is stale');
  }
  return true;
}

// --------------------------------------------------------------- transport

export class TcpNativeTransport {
  constructor(socket) {
    this.socket = socket;
    this.parser = new FrameParser();
    this.queue = [];
    this.waiters = [];
    this.closed = false;
    socket.on('data', (chunk) => {
      try {
        for (const frame of this.parser.feed(chunk)) this.deliver(frame);
      } catch (error) {
        this.fail(error);
      }
    });
    socket.on('error', (error) => this.fail(error));
    socket.on('close', () => this.fail(guardError('CONNECTION_CLOSED', 'native TCP connection closed')));
  }

  static async connect({ host, port, timeoutMs = 15_000, env = process.env, proxy = undefined }) {
    const selectedProxy = proxy === undefined ? proxyForHost(env, host) : proxy;
    if (selectedProxy) {
      const socket = await openProxyTunnel(selectedProxy, host, port, timeoutMs);
      socket.setNoDelay(true);
      return new TcpNativeTransport(socket);
    }
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(guardError('CONNECT_TIMEOUT', `native TCP connect timed out for ${host}:${port}`));
      }, timeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.setNoDelay(true);
        resolve(new TcpNativeTransport(socket));
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  deliver(frame) {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(frame);
    else this.queue.push(frame);
  }

  fail(error) {
    if (this.closed) return;
    this.closed = true;
    this.error = error;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  async send(frame) {
    if (this.closed) throw this.error || guardError('CONNECTION_CLOSED', 'native TCP connection closed');
    await new Promise((resolve, reject) => {
      this.socket.write(packFrame(frame), (error) => (error ? reject(error) : resolve()));
    });
  }

  nextFrame(timeoutMs = 20_000) {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.closed) return Promise.reject(this.error);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
        reject(guardError('RECEIVE_TIMEOUT', 'native receive deadline exceeded'));
      }, timeoutMs);
      waiter.resolve = (frame) => { clearTimeout(timer); resolve(frame); };
      waiter.reject = (error) => { clearTimeout(timer); reject(error); };
      this.waiters.push(waiter);
    });
  }

  close() {
    this.socket.destroy();
    this.fail(guardError('CONNECTION_CLOSED', 'native TCP connection closed by client'));
  }
}

/**
 * Credential-free native hello probe.
 *
 * Sends only command 0 with a synthetic login (default 1) and reads the
 * 32-byte challenge reply. It never sends a password, challenge response,
 * account login, or trade. A valid reply proves the endpoint speaks the
 * native MT5 startup framing/cipher and issues a challenge; by itself it
 * does not prove the broker/server identity, which is only named in the
 * post-authentication result TLV 0.
 */
export async function probeNativeHello({
  host,
  port,
  login = 1,
  clientBuild = NATIVE_CLIENT_BUILD,
  timeoutMs = 15_000,
  env = process.env,
  proxy = undefined,
  transportFactory = null,
  randomBytes = crypto.randomBytes,
  loginProtocol = 'auto',
  modernLoginFixture = null,
} = {}) {
  const requestedLoginProtocol = normalizeNativeLoginProtocol(loginProtocol);
  if (requestedLoginProtocol === 'fb80') assertModernLoginAvailable({ fixture: modernLoginFixture });
  if (!host || !Number.isInteger(port)) throw guardError('BAD_ADDRESS', 'host and integer port are required');
  const started = Date.now();
  const transport = transportFactory
    ? await transportFactory({ host, port, timeoutMs, env, proxy })
    : await TcpNativeTransport.connect({ host, port, timeoutMs, env, proxy });
  try {
    const sequence = 1;
    await transport.send(makeHello({
      login,
      sequence,
      build: clientBuild,
      nonceByte: randomBytes(1)[0],
      randomWord: randomBytes(4).readUInt32LE(0),
    }));
    const frame = await transport.nextFrame(timeoutMs);
    if (frame.command !== NativeCommand.HELLO || frame.sequence !== sequence
      || !(frame.flags & FRAME_FINAL) || (frame.flags & FRAME_COMPRESSED)) {
      throw guardError('NATIVE_PROTOCOL', 'unexpected native hello reply frame');
    }
    const reply = parseChallenge(startupDecrypt(frame.payload));
    return {
      host,
      port,
      reachable: true,
      nativeHello: true,
      credentialSent: false,
      loginAttempted: false,
      syntheticLogin: login,
      requestedLoginProtocol,
      status: reply.status,
      loginClassification: classifyNativeChallenge(reply),
      challengeBytes: reply.challenge.length,
      buildFields: reply.buildFields,
      serverBuildCandidate: reply.serverBuildCandidate,
      identityProvenByHello: false,
      elapsedMs: Date.now() - started,
    };
  } finally {
    transport.close();
  }
}

// ------------------------------------------------------------------ market

export function makeSubscriptionPayload(symbolIds) {
  const out = Buffer.alloc(5 + symbolIds.length * 4);
  out[0] = 0x09;
  out.writeInt32LE(symbolIds.length, 1);
  symbolIds.forEach((id, i) => out.writeInt32LE(id, 5 + i * 4));
  return out;
}

class BitReader {
  constructor(data) {
    this.data = data;
    this.position = 0;
  }

  bits(count) {
    if (count > 64 || this.position + count > this.data.length * 8) throw guardError('NATIVE_PROTOCOL', 'truncated bit field');
    let value = 0n;
    for (let i = 0; i < count; i += 1) {
      const bit = (this.data[(this.position + i) >> 3] >> ((this.position + i) & 7)) & 1;
      value |= BigInt(bit) << BigInt(i);
    }
    this.position += count;
    return value;
  }

  packed(width, signed) {
    let units = 0n;
    for (;;) {
      const digit = this.bits(2);
      units += digit;
      if (2n * units > BigInt(width)) throw guardError('NATIVE_PROTOCOL', 'packed integer exceeds storage width');
      if (digit !== 3n) break;
    }
    const value = this.bits(Number(2n * units));
    if (signed && (value & (1n << BigInt(width - 1))) !== 0n) return value - (1n << BigInt(width));
    return value;
  }

  strictBoundary() {
    const end = 8 * (Math.floor(this.position / 8) + 1);
    this.bits(end - this.position);
  }
}

const LIVE_FIELDS = [
  [0, 'bidInteger', 64, true], [1, 'askInteger', 64, true], [2, 'lastInteger', 64, true],
  [3, 'wholeVolume', 64, false], [4, 'opaque4', 64, true], [5, 'opaque5', 16, true],
  [6, 'millisecondComponent', 64, true], [7, 'opaque7', 64, true], [8, 'fractionalVolume', 64, false],
];
const SNAPSHOT_ORDER = [
  ...Array.from({ length: 26 }, (_, i) => i), 27, 26,
  ...Array.from({ length: 13 }, (_, i) => i + 28),
];

export function decodeQuotes(data, command) {
  if (command !== 50 && command !== 51) throw guardError('NATIVE_PROTOCOL', 'quote command must be 50 or 51');
  if (data.length > 65_536) throw guardError('NATIVE_PROTOCOL', 'native quote packet exceeds 64 KiB');
  const reader = new BitReader(data);
  const rows = [];
  while (reader.position < data.length * 8) {
    if (rows.length >= 5000) throw guardError('NATIVE_PROTOCOL', 'quote record count exceeds maximum');
    const symbolId = Number(reader.packed(32, true));
    let seconds;
    let mask;
    const fields = {};
    let firstExtension;
    if (command === 50) {
      seconds = reader.packed(64, true);
      mask = reader.packed(64, false);
      for (const [bit, name, width, signed] of LIVE_FIELDS) {
        if (mask & (1n << BigInt(bit))) fields[name] = reader.packed(width, signed);
      }
      firstExtension = 9;
    } else {
      mask = reader.packed(64, false);
      seconds = reader.packed(64, true);
      for (const bit of SNAPSHOT_ORDER) {
        if (mask & (1n << BigInt(bit))) {
          const unsigned = (bit >= 9 && bit <= 15) || bit === 17;
          fields[`field${bit}`] = reader.packed(64, !unsigned);
        }
      }
      firstExtension = 41;
    }
    const extensions = {};
    for (let bit = firstExtension; bit < 64; bit += 1) {
      if (mask & (1n << BigInt(bit))) extensions[bit] = reader.packed(64, false);
    }
    if (command === 51) {
      for (const bit of [62, 63]) {
        if (mask & (1n << BigInt(bit))) extensions[`additional${bit}`] = reader.packed(64, false);
      }
    }
    reader.strictBoundary();
    const row = {
      command,
      symbolId,
      seconds: Number(seconds),
      mask: mask.toString(),
      fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.toString()])),
      extensions: Object.fromEntries(Object.entries(extensions).map(([k, v]) => [k, v.toString()])),
    };
    if (command === 50) {
      row.timeMs = Number(seconds * 1000n + (fields.millisecondComponent || 0n));
      if (fields.wholeVolume !== undefined || fields.fractionalVolume !== undefined) {
        row.volumeUnits = ((fields.wholeVolume || 0n) * 100_000_000n + (fields.fractionalVolume || 0n)).toString();
      }
    }
    rows.push(row);
  }
  return rows;
}

// ------------------------------------------------------------------- trade

const TRADE_ACTIONS = {
  market: 3,
  pending: 5,
  modify_position: 6,
  modify_order: 7,
  cancel: 8,
  close: 3,
};
const ORDER_TYPES = {
  buy: 0, sell: 1, buy_limit: 2, sell_limit: 3,
  buy_stop: 4, sell_stop: 5, buy_stop_limit: 6, sell_stop_limit: 7,
};

export function buildTradeRecord(fields) {
  const out = Buffer.alloc(800);
  const utf16Field = (offset, size, text) => {
    utf16leSanitized(text || '').copy(out, offset, 0, size);
  };
  out.writeInt32LE(fields.requestId || 0, 0);
  out.writeInt32LE(fields.tradeType || 0, 68);
  out.writeBigUInt64LE(BigInt(fields.login), 72);
  utf16Field(288, 64, fields.symbol);
  out.writeBigUInt64LE(BigInt(fields.volumeUnits || 0), 352);
  out.writeInt32LE(fields.digits || 0, 368);
  out.writeBigInt64LE(BigInt(fields.orderTicket || 0), 400);
  out.writeBigInt64LE(BigInt(fields.expirationTime || 0), 480);
  out.writeInt32LE(fields.orderType || 0, 488);
  out.writeInt32LE(fields.fillPolicy || 0, 492);
  out.writeInt32LE(fields.expirationType || 0, 496);
  out.writeInt32LE(fields.placedType || 0, 508);
  out.writeDoubleLE(fields.price || 0, 528);
  out.writeDoubleLE(fields.stopLimitPrice || 0, 536);
  out.writeDoubleLE(fields.sl || 0, 544);
  out.writeDoubleLE(fields.tp || 0, 552);
  out.writeBigUInt64LE(BigInt(fields.deviation || 0), 560);
  out.writeBigInt64LE(BigInt(fields.expertId || 0), 600);
  utf16Field(608, 64, fields.comment);
  out.writeBigInt64LE(BigInt(fields.positionTicket || 0), 672);
  out.writeBigInt64LE(BigInt(fields.oppositePositionTicket || 0), 680);
  return out;
}

export function makeSignedTradePayload(record, signingKey) {
  if (!Buffer.isBuffer(record) || record.length !== 800) throw guardError('NATIVE_PROTOCOL', 'expected 800-byte trade record');
  if (!signingKey || signingKey.length !== 32) throw guardError('NO_TRADE_KEY', 'no 32-byte trade signing key');
  const signature = crypto.createHmac('sha256', signingKey).update(record).digest();
  return Buffer.concat([Buffer.from([0]), record, encodeTlvs([[85, signature]])]);
}

export function parseTradeUpdate35(body) {
  if (body.length < 5 || body[0] !== 35) throw guardError('NATIVE_PROTOCOL', 'not a subtype-35 trade update');
  const count = body.readInt32LE(1);
  if (count <= 0) throw guardError('NATIVE_PROTOCOL', 'trade update count must be positive');
  const remaining = body.length - 5;
  if (remaining % count !== 0) throw guardError('NATIVE_PROTOCOL', 'trade update body not divisible by count');
  const stride = remaining / count;
  if (stride < 1212) throw guardError('NATIVE_PROTOCOL', 'trade update stride below the 1212-byte base');
  const results = [];
  for (let i = 0; i < count; i += 1) {
    const rec = body.subarray(5 + i * stride, 5 + (i + 1) * stride);
    const request = rec.subarray(152, 952);
    const result = rec.subarray(952, 1212);
    const status = result.readInt32LE(0);
    results.push({
      requestId: request.readInt32LE(0),
      status,
      final: status >= 10004,
      success: status >= 10008 && status <= 10010,
      deal: Number(result.readBigUInt64LE(4)),
      ticket: Number(result.readBigUInt64LE(12)),
      volume: Number(result.readBigUInt64LE(20)),
      price: result.readDoubleLE(28),
    });
  }
  return results;
}

// ----------------------------------------------------------------- history

export function makeTradeHistoryRequest(subtype, fromTime, toTime) {
  if (![32, 33].includes(subtype)) throw guardError('NATIVE_PROTOCOL', 'trade history subtype must be 32 (orders) or 33 (deals)');
  const out = Buffer.alloc(21);
  out[0] = subtype;
  out.writeBigInt64LE(BigInt(fromTime), 1);
  out.writeBigInt64LE(BigInt(toTime), 9);
  out.writeUInt32LE(0, 17);
  return out;
}

export function dateToken(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1970 || year > 2097 || date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw guardError('NATIVE_PROTOCOL', 'invalid calendar date');
  }
  return ((year - 1970) << 9) | (month << 5) | day;
}

export function makeBarMonthRequest(symbol, year, month, day) {
  const field = utf16leSanitized(symbol);
  if (field.length > 64) throw guardError('NATIVE_PROTOCOL', 'symbol exceeds 64 bytes');
  const out = Buffer.alloc(69);
  out[0] = 0x09;
  field.copy(out, 1);
  out.writeUInt16LE(548, 65);
  out.writeUInt16LE(dateToken(year, month, day), 67);
  return out;
}

// ----------------------------------------------------------------- session

export class NativeSession {
  constructor(transport, {
    server,
    login,
    clientBuild = NATIVE_CLIENT_BUILD,
    deviceId,
    deviceIdentityFile,
    environmentText,
    expectedServerBuild = null,
    loginProtocol = 'auto',
    modernLoginFixture = null,
    randomBytes = crypto.randomBytes,
    now = Date.now,
  } = {}) {
    if (!transport) throw guardError('TRANSPORT_REQUIRED', 'a native transport is required');
    if (!server) throw guardError('SERVER_REQUIRED', 'expected server name is required');
    if (clientBuild !== NATIVE_CLIENT_BUILD) {
      throw new NativeUnsupportedError('client-build', `challenge programs are only verified for build ${NATIVE_CLIENT_BUILD}`);
    }
    this.transport = transport;
    this.server = server;
    this.login = login;
    this.clientBuild = clientBuild;
    this.deviceId = deviceId
      ? validateDeviceId(deviceId)
      : deviceIdentityFile
        ? loadOrCreateDeviceIdentity(deviceIdentityFile, { server, login })
        : hardwareId(login);
    this.environmentText = environmentText || defaultEnvironment(clientBuild);
    this.expectedServerBuild = expectedServerBuild;
    this.loginProtocol = normalizeNativeLoginProtocol(loginProtocol);
    this.modernLoginFixture = modernLoginFixture;
    this.loginClassification = null;
    this.randomBytes = randomBytes;
    this.now = now;
    this.sequence = 1;
    this.state = 'connected';
    this.summary = null;
    this.buildUnverified = false;
    this.reassembler = new Reassembler();
    this.idempotency = new IdempotencyStore();
    this.requestCounter = 0;
  }

  nextSequence() {
    const sequence = this.sequence;
    this.sequence = (this.sequence + 1) & 0xffff;
    if (this.sequence === 0) this.sequence = 1;
    return sequence;
  }

  async startupReply(command, sequence) {
    const frame = await this.transport.nextFrame();
    if (frame.command !== command || frame.sequence !== sequence
      || !(frame.flags & FRAME_FINAL) || (frame.flags & FRAME_COMPRESSED)) {
      throw guardError('NATIVE_PROTOCOL', 'unexpected authentication reply frame');
    }
    return startupDecrypt(frame.payload);
  }

  async authenticate(password, { allowCredentialUse = false, endpointVerified = false } = {}) {
    if (this.state !== 'connected') throw guardError('BAD_STATE', 'authentication requires a new connection');
    if (!allowCredentialUse || !endpointVerified) {
      throw guardError(
        'CREDENTIAL_USE_NOT_AUTHORIZED',
        'native credential use requires allowCredentialUse and a corroborated endpoint (endpointVerified)',
      );
    }
    if (this.loginProtocol === 'fb80') {
      // No guessed FB80 bytes and no credential-derived material leave the
      // process until a byte-exact fixture-backed codec exists.
      assertModernLoginAvailable({ fixture: this.modernLoginFixture });
    }
    if (this.loginProtocol === 'legacy' && this.expectedServerBuild >= 5990) {
      throw new ModernLoginRequiredError({ status: 1035, serverBuild: this.expectedServerBuild });
    }
    this.state = 'failed';
    const helloSequence = this.nextSequence();
    await this.transport.send(makeHello({
      login: this.login,
      sequence: helloSequence,
      build: this.clientBuild,
      deviceId: this.deviceId,
      nonceByte: this.randomBytes(1)[0],
      randomWord: this.randomBytes(4).readUInt32LE(0),
    }));
    const challengeReply = parseChallenge(await this.startupReply(NativeCommand.HELLO, helloSequence));
    // Status 1035 on modern (build >= 5990 / LiteFinance 6230) access points
    // is legacy-login rejection, not a usable challenge: public production
    // notes tie 1035 to the doomed legacy path when the modern FB80 hello
    // was not used, and the authorized legacy auth frame was closed before
    // any auth result. Stop here, before sending a password-derived frame.
    this.loginClassification = assertLegacyChallengeUsable(challengeReply);
    this.challengeStatus = challengeReply.status;
    this.serverChallenge = challengeReply.challenge;

    const authSequence = this.nextSequence();
    await this.transport.send(makeAuth({
      login: this.login,
      password,
      challenge: this.serverChallenge,
      sequence: authSequence,
      clientChallenge: this.randomBytes(16),
      nonceWord: this.randomBytes(2).readUInt16LE(0),
    }));
    const result = parseAuthResult(await this.startupReply(NativeCommand.AUTH, authSequence));
    this.summary = authResultSummary(result);
    if (result.status === 1003) {
      throw new NativeUnsupportedError('certificate-auth', 'server requires a client certificate; enrollment is not implemented');
    }
    if (result.status !== 0) throw guardError('AUTH_REJECTED', `authentication rejected with status ${result.status}`);
    if (result.serverBuild <= 0 || result.secondaryBuild < 4072) {
      throw guardError('UNSUPPORTED_BUILD', `unsupported server/record build ${result.serverBuild}/${result.secondaryBuild}`);
    }
    if (this.expectedServerBuild !== null
      && (result.serverBuild !== this.expectedServerBuild || result.secondaryBuild !== this.expectedServerBuild)) {
      throw guardError('BUILD_MISMATCH', 'server build does not match the configured profile');
    }
    this.buildUnverified = this.expectedServerBuild === null;
    const { tag28Program, tag35Program } = validateAuthIdentity(result, this.server);
    const tag7 = result.tlvs.filter(([tag]) => tag === 7).at(-1)?.[1];
    if (!tag7) throw guardError('NATIVE_PROTOCOL', 'auth result missing session-key TLV 7');
    const tag27 = result.tlvs.filter(([tag]) => tag === 27).at(-1)?.[1];
    this.sessionKey = deriveSessionKey(this.login, password, tag7);
    this.tradeKey = tag27 ? deriveTradeKey(this.login, password, tag27) : null;
    this.tx = new SessionCipher(this.sessionKey);
    this.rx = new SessionCipher(this.sessionKey);
    this.serverBuild = result.serverBuild;
    this.recordBuild = result.secondaryBuild;
    this.answer28 = solveChallengeProgram(28, tag28Program);
    this.answer35 = solveChallengeProgram(35, tag35Program);
    this.state = 'authenticated';
    return { serverBuild: this.serverBuild, recordBuild: this.recordBuild, buildUnverified: this.buildUnverified, summary: this.summary };
  }

  async synchronize() {
    if (this.state !== 'authenticated') throw guardError('BAD_STATE', 'synchronization requires password authentication');
    this.state = 'failed';
    const values = loginValueWrapper({
      login: this.login,
      clientBuild: this.clientBuild,
      serverBuild: this.serverBuild,
      challenge: this.serverChallenge,
      answer28: this.answer28,
      answer35: this.answer35,
    });
    const body = makeSyncRequest({
      login: this.login,
      clientBuild: this.clientBuild,
      serverBuild: this.serverBuild,
      unixSeconds: Math.floor(this.now() / 1000),
      loginValues: values,
      environmentText: this.environmentText,
    });
    const sequence = this.nextSequence();
    await this.transport.send({
      command: NativeCommand.ACCOUNT_STATE,
      sequence,
      flags: FRAME_FINAL,
      payload: this.tx.encrypt(body),
    });
    const chunks = [];
    let total = 0;
    for (;;) {
      const frame = await this.transport.nextFrame(60_000);
      if (frame.command === NativeCommand.PING && frame.payload.length === 0) continue;
      if (frame.command !== NativeCommand.ACCOUNT_STATE || frame.sequence !== sequence) {
        throw guardError('NATIVE_PROTOCOL', 'unexpected frame during account synchronization');
      }
      const plain = this.rx.decrypt(frame.payload);
      const bytes = (frame.flags & FRAME_COMPRESSED)
        ? decompressPayload(plain, MAX_MESSAGE - total)
        : plain;
      total += bytes.length;
      if (total > MAX_MESSAGE) throw guardError('NATIVE_PROTOCOL', 'synchronization exceeds message limit');
      chunks.push(bytes);
      if (frame.flags & FRAME_FINAL) break;
    }
    const payload = Buffer.concat(chunks, total);
    const state = parseSynchronizedState(payload, this.recordBuild);
    if (String(state.account.login) !== String(this.login)) {
      throw guardError('ACCOUNT_MISMATCH', 'synchronized account does not match requested login');
    }
    this.syncState = state;
    this.account = state.account;
    this.readOnly = state.account.readOnly;
    this.state = 'ready';
    return state;
  }

  async connectAndSync(password, options) {
    await this.authenticate(password, options);
    return this.synchronize();
  }

  async sendRequest(command, payload, { compressed = false } = {}) {
    if (this.state !== 'ready') throw guardError('BAD_STATE', 'synchronize before sending session requests');
    const sequence = this.nextSequence();
    const body = compressed ? makeCompressedPayload(payload) : payload;
    await this.transport.send({
      command,
      sequence,
      flags: FRAME_FINAL | (compressed ? FRAME_COMPRESSED : 0),
      payload: this.tx.encrypt(body),
    });
    return sequence;
  }

  async nextMessage(timeoutMs = 20_000) {
    if (this.state !== 'ready') throw guardError('BAD_STATE', 'synchronize before receiving session messages');
    for (;;) {
      const frame = await this.transport.nextFrame(timeoutMs);
      const plain = this.rx.decrypt(frame.payload);
      const bytes = (frame.flags & FRAME_COMPRESSED) ? decompressPayload(plain) : plain;
      const message = this.reassembler.push(frame, bytes);
      if (!message) continue;
      if (message.command === NativeCommand.TRADE_UPDATE && message.payload[0] === 19) {
        const count = message.payload.readInt32LE(1);
        const stride = 216 + 2996;
        for (let i = 0; i < count; i += 1) {
          const record = message.payload.subarray(5 + i * stride + 216, 5 + (i + 1) * stride);
          const update = parseAccountRecord(record);
          if (String(update.login) !== String(this.login)) {
            throw guardError('ACCOUNT_MISMATCH', 'account update does not match authenticated login');
          }
          this.account = update;
          this.readOnly = this.readOnly || update.readOnly;
        }
      }
      return message;
    }
  }

  async ping() {
    return this.sendRequest(NativeCommand.PING, Buffer.alloc(0));
  }

  async subscribeQuotes(symbolIds) {
    return this.sendRequest(105, makeSubscriptionPayload(symbolIds));
  }

  async trade(request, { confirm, allowTrading, idempotencyKey } = {}) {
    if (this.state !== 'ready') throw guardError('BAD_STATE', 'synchronize before trading');
    validateTradeGuards(request, { confirm, allowTrading, readOnly: this.readOnly });
    if (!this.tradeKey) throw guardError('NO_TRADE_KEY', 'server did not provide a trade signing key (TLV 27)');
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const previous = this.idempotency.claim(idempotencyKey, fingerprint);
    if (previous) return { ...previous.result, idempotentReplay: true, state: previous.state };
    const symbol = this.syncState?.symbols.find((candidate) => candidate.name === request.symbol);
    const volumeUnits = request.volumeUnits
      ?? Math.round((request.volume || 0) * 100_000_000);
    const orderType = request.orderType ?? ORDER_TYPES[request.type] ?? 0;
    const record = buildTradeRecord({
      requestId: ++this.requestCounter,
      tradeType: TRADE_ACTIONS[request.action],
      login: this.login,
      symbol: request.symbol || '',
      volumeUnits,
      digits: request.digits ?? symbol?.digits ?? 0,
      orderType,
      fillPolicy: request.fillPolicy ?? 0,
      expirationType: request.expirationType ?? 0,
      expirationTime: request.expirationTime ?? 0,
      price: request.price ?? 0,
      stopLimitPrice: request.stopLimitPrice ?? 0,
      sl: request.sl ?? 0,
      tp: request.tp ?? 0,
      deviation: request.deviation ?? 0,
      expertId: request.expertId ?? 0,
      comment: request.comment || '',
      orderTicket: request.orderTicket ?? 0,
      positionTicket: request.positionTicket ?? 0,
      oppositePositionTicket: request.oppositePositionTicket ?? 0,
      placedType: request.placedType ?? 0,
    });
    const payload = makeSignedTradePayload(record, this.tradeKey);
    try {
      const sequence = await this.sendRequest(NativeCommand.TRADE_REQUEST, payload, { compressed: true });
      const result = { ok: true, sent: true, sequence, requestId: this.requestCounter, outcome: 'awaiting_trade_update' };
      this.idempotency.complete(idempotencyKey, result);
      return result;
    } catch (error) {
      // A write failure after transmission begins has an unknown outcome;
      // never retry automatically.
      this.idempotency.fail(idempotencyKey, error);
      this.state = 'failed';
      throw error;
    }
  }

  health() {
    return {
      ok: this.state === 'ready',
      state: this.state,
      server: this.server,
      clientBuild: this.clientBuild,
      serverBuild: this.serverBuild || null,
      recordBuild: this.recordBuild || null,
      buildUnverified: this.buildUnverified,
      readOnly: this.readOnly ?? null,
      loginProtocol: this.loginProtocol,
      loginClassification: this.loginClassification,
      modernLogin: modernLoginCapability(this.modernLoginFixture),
      authSummary: this.summary,
    };
  }

  close() {
    this.tx?.destroy();
    this.rx?.destroy();
    this.sessionKey?.fill(0);
    this.tradeKey?.fill(0);
    this.transport.close?.();
    this.state = 'closed';
  }
}

/**
 * Reconnect with a fresh native authentication per connection. Native MT5
 * has no token-resume in this path: the stable device identity is reused,
 * but the password challenge runs again on every connection.
 */
export async function connectNativeWithReconnect({
  transportFactory,
  password,
  sessionOptions,
  authOptions,
  maxAttempts = 3,
  backoffMs = [1000, 2000, 4000],
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  circuitBreaker = new CircuitBreaker(),
}) {
  if (normalizeNativeLoginProtocol(sessionOptions?.loginProtocol) === 'fb80') {
    assertModernLoginAvailable({ fixture: sessionOptions?.modernLoginFixture || null });
  }
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    circuitBreaker.assertClosed();
    const transport = await transportFactory(attempt);
    const session = new NativeSession(transport, sessionOptions);
    try {
      const state = await session.connectAndSync(password, authOptions);
      circuitBreaker.recordSuccess();
      return { session, state, attempts: attempt + 1 };
    } catch (error) {
      lastError = error;
      if (isDeterministicModernLoginError(error)) {
        session.close();
        throw error;
      }
      circuitBreaker.recordFailure();
      session.close();
      if (attempt + 1 < maxAttempts) await sleep(backoffMs[Math.min(attempt, backoffMs.length - 1)]);
    }
  }
  throw lastError;
}
