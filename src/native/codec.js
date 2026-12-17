// Independent JavaScript implementation of the MT5 native (desktop TCP)
// wire protocol subset needed for read-only account synchronization.
//
// Protocol facts (frame layout, cipher constructions, challenge programs,
// record offsets) were audited against the MIT-licensed broker-wire project
// (https://github.com/Jordan-Hall/broker-wire, commit
// 2fba380c98c97f308e33bb31bb23dbdb991ad881). This file is an independent
// reimplementation in JavaScript; no broker-wire code is vendored or called.
// Known-answer fixtures in the tests are the synthetic vectors published by
// that project under the MIT license.
//
// Safety: this module performs no network I/O by itself and never logs
// credentials, challenges, or key material.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const NATIVE_CLIENT_BUILD = 6182;
export const FRAME_HEADER_LEN = 9;
export const FRAME_COMPRESSED = 0x0001;
export const FRAME_FINAL = 0x0002;
export const MAX_FRAME_PAYLOAD = 4 * 1024 * 1024;
export const MAX_MESSAGE = 64 * 1024 * 1024;
export const ACCOUNT_REC_SIZE = 2996;

export const NativeCommand = Object.freeze({
  HELLO: 0,
  AUTH: 1,
  CERT_CONTINUATION: 2,
  PING: 10,
  ACCOUNT_STATE: 12,
  TRADE_UPDATE: 55,
  TRADE_REQUEST: 108,
});

const STARTUP_KEY = Buffer.from([
  0x41, 0xb6, 0x7f, 0x58, 0x38, 0x0c, 0xf0, 0x2d,
  0x7b, 0x39, 0x08, 0xfe, 0x21, 0xbb, 0x41, 0x58,
]);

function fail(message) {
  const error = new Error(message);
  error.code = 'NATIVE_PROTOCOL';
  return error;
}

function asBuffer(value, name) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw fail(`${name} must be bytes`);
}

function u64Number(value) {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

// ---------------------------------------------------------------- framing

export function packFrame({ command, sequence, flags = FRAME_FINAL, payload = Buffer.alloc(0) }) {
  const body = asBuffer(payload, 'payload');
  if (!Number.isInteger(command) || command < 0 || command > 255) throw fail('invalid frame command');
  if (!Number.isInteger(sequence) || sequence < 0 || sequence > 0xffff) throw fail('invalid frame sequence');
  if (body.length > MAX_FRAME_PAYLOAD) throw fail('frame payload exceeds limit');
  const out = Buffer.alloc(FRAME_HEADER_LEN + body.length);
  out[0] = command;
  out.writeInt32LE(body.length, 1);
  out.writeUInt16LE(sequence, 5);
  out.writeUInt16LE(flags & 0xffff, 7);
  body.copy(out, FRAME_HEADER_LEN);
  return out;
}

export class FrameParser {
  constructor(maxPayload = MAX_FRAME_PAYLOAD) {
    this.maxPayload = maxPayload;
    this.buffer = Buffer.alloc(0);
  }

  feed(data) {
    const chunk = asBuffer(data, 'data');
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    const frames = [];
    let offset = 0;
    while (this.buffer.length - offset >= FRAME_HEADER_LEN) {
      const size = this.buffer.readInt32LE(offset + 1);
      if (size < 0 || size > this.maxPayload) throw fail(`invalid payload length ${size}`);
      const end = offset + FRAME_HEADER_LEN + size;
      if (this.buffer.length < end) break;
      frames.push({
        command: this.buffer[offset],
        sequence: this.buffer.readUInt16LE(offset + 5),
        flags: this.buffer.readUInt16LE(offset + 7),
        payload: Buffer.from(this.buffer.subarray(offset + FRAME_HEADER_LEN, end)),
      });
      offset = end;
    }
    this.buffer = Buffer.from(this.buffer.subarray(offset));
    return frames;
  }

  finish() {
    if (this.buffer.length) throw fail(`stream ends with ${this.buffer.length} incomplete frame bytes`);
  }
}

export class Reassembler {
  constructor(maxMessage = MAX_MESSAGE, maxPending = 256) {
    this.maxMessage = maxMessage;
    this.maxPending = maxPending;
    this.pending = new Map();
  }

  push(frame, plainPayload) {
    const payload = asBuffer(plainPayload, 'plainPayload');
    const existing = this.pending.get(frame.sequence);
    if (!existing) {
      if (payload.length > this.maxMessage) throw fail('reassembled message exceeds limit');
      if (frame.flags & FRAME_FINAL) {
        return { command: frame.command, sequence: frame.sequence, payload: Buffer.from(payload), fragments: 1 };
      }
      if (this.pending.size >= this.maxPending) throw fail('too many pending fragmented messages');
      this.pending.set(frame.sequence, { command: frame.command, chunks: [Buffer.from(payload)], length: payload.length, fragments: 1 });
      return null;
    }
    if (existing.command !== frame.command) throw fail('command changed within a fragmented message');
    if (existing.length + payload.length > this.maxMessage) throw fail('reassembled message exceeds limit');
    existing.chunks.push(Buffer.from(payload));
    existing.length += payload.length;
    existing.fragments += 1;
    if (!(frame.flags & FRAME_FINAL)) return null;
    this.pending.delete(frame.sequence);
    return {
      command: frame.command,
      sequence: frame.sequence,
      payload: Buffer.concat(existing.chunks, existing.length),
      fragments: existing.fragments,
    };
  }
}

// ------------------------------------------------------------------- TLV

export function encodeTlvs(items) {
  const parts = [];
  for (const [tag, value] of items) {
    const body = asBuffer(value, `TLV ${tag} value`);
    const head = Buffer.alloc(5);
    head[0] = tag;
    head.writeInt32LE(body.length, 1);
    parts.push(head, body);
  }
  return Buffer.concat(parts);
}

export function parseTlvs(payload) {
  const data = asBuffer(payload, 'payload');
  const out = [];
  let offset = 0;
  while (offset < data.length) {
    if (data.length - offset < 5) throw fail('truncated TLV header');
    const tag = data[offset];
    const size = data.readInt32LE(offset + 1);
    offset += 5;
    if (size < 0 || size > data.length - offset) throw fail(`invalid size ${size} for TLV ${tag}`);
    out.push([tag, Buffer.from(data.subarray(offset, offset + size))]);
    offset += size;
  }
  return out;
}

// ------------------------------------------------------------------- MD5
// MD5 with a parameterizable initial state: the challenge response loads the
// password hash as the initial state and compresses the server challenge.

const MD5_K = [
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
export const MD5_INITIAL = Buffer.from('0123456789abcdeffedcba9876543210', 'hex');

function md5Block(state, block, offset) {
  const words = new Array(16);
  for (let i = 0; i < 16; i += 1) words[i] = block.readUInt32LE(offset + i * 4);
  let [a, b, c, d] = state;
  for (let i = 0; i < 64; i += 1) {
    let f;
    let g;
    if (i < 16) { f = (b & c) | (~b & d); g = i; }
    else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
    else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
    else { f = c ^ (b | ~d); g = (7 * i) % 16; }
    const sum = (a + f + MD5_K[i] + words[g]) >>> 0;
    const rotated = ((sum << MD5_S[i]) | (sum >>> (32 - MD5_S[i]))) >>> 0;
    a = d; d = c; c = b; b = (b + rotated) >>> 0;
  }
  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
}

export function md5WithState(data, initialDigest = MD5_INITIAL) {
  const input = asBuffer(data, 'data');
  const initial = asBuffer(initialDigest, 'initialDigest');
  if (initial.length !== 16) throw fail('MD5 initial state must be 16 bytes');
  const state = [0, 1, 2, 3].map((i) => initial.readUInt32LE(i * 4));
  const paddedLength = Math.ceil((input.length + 9) / 64) * 64;
  const padded = Buffer.alloc(paddedLength);
  input.copy(padded);
  padded[input.length] = 0x80;
  padded.writeBigUInt64LE(BigInt(input.length) * 8n, paddedLength - 8);
  for (let offset = 0; offset < paddedLength; offset += 64) md5Block(state, padded, offset);
  const out = Buffer.alloc(16);
  state.forEach((word, i) => out.writeUInt32LE(word, i * 4));
  return out;
}

export function md5(data) {
  return md5WithState(data, MD5_INITIAL);
}

// ------------------------------------------------------- identity / crypto

export function utf16leSanitized(text, maxCodeUnits = null) {
  let units = [];
  const value = String(text);
  for (let i = 0; i < value.length; i += 1) units.push(value.charCodeAt(i));
  if (maxCodeUnits !== null) units = units.slice(0, maxCodeUnits);
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i];
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 1 < units.length && units[i + 1] >= 0xdc00 && units[i + 1] <= 0xdfff) i += 1;
      else units[i] = 0xfffd;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      units[i] = 0xfffd;
    }
  }
  const out = Buffer.alloc(units.length * 2);
  units.forEach((unit, i) => out.writeUInt16LE(unit, i * 2));
  return out;
}

function loginBigInt(login) {
  const value = BigInt(login);
  if (value <= 0n || value > 0xffffffffffffffffn) throw fail('login must be a positive u64');
  return value;
}

export function passwordHash(login, password) {
  const head = Buffer.alloc(8);
  head.writeBigUInt64LE(loginBigInt(login));
  return md5(Buffer.concat([head, utf16leSanitized(password, 16), Buffer.from([0x4d, 0x00, 0x51, 0x00])]));
}

export function challengeResponse(login, password, challenge) {
  const serverChallenge = asBuffer(challenge, 'challenge');
  if (serverChallenge.length !== 16) throw fail('server challenge must be 16 bytes');
  return md5WithState(serverChallenge, passwordHash(login, password));
}

export function hardwareId(login) {
  let state = Number(loginBigInt(login) & 0xffffffffn) >>> 0;
  const material = Buffer.alloc(256);
  for (let i = 0; i < material.length; i += 1) {
    state = (Math.imul(state, 214013) + 2531011) >>> 0;
    material[i] = (state >>> 16) & 0xff;
  }
  const digest = md5(material);
  let sum = 0;
  for (let i = 1; i < 16; i += 1) sum += digest[i];
  digest[0] = sum & 0xff;
  return digest;
}

export function validateDeviceId(deviceId) {
  const id = asBuffer(deviceId, 'deviceId');
  if (id.length !== 16) throw fail('device id must be 16 bytes');
  let sum = 0;
  for (let i = 1; i < 16; i += 1) sum += id[i];
  if (id[0] !== (sum & 0xff)) throw fail('device id checksum mismatch');
  return Buffer.from(id);
}

/**
 * Persist the deterministic native device identity per server+login so every
 * restart presents the same device. The file holds no password or session
 * key; it is still written atomically with mode 0600.
 */
export function loadOrCreateDeviceIdentity(file, { server, login }) {
  if (!server || typeof server !== 'string') throw fail('server name is required for device identity');
  const expected = hardwareId(login);
  if (fs.existsSync(file)) {
    const stat = fs.statSync(file);
    if ((stat.mode & 0o077) !== 0) throw fail('device identity file must not be group/other accessible');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed.server !== server || String(parsed.login) !== String(login)) {
      throw fail('device identity file belongs to a different server/login');
    }
    const stored = validateDeviceId(Buffer.from(String(parsed.device_id || ''), 'hex'));
    if (!stored.equals(expected)) throw fail('stored device identity does not match this login');
    return stored;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({
    server,
    login: String(login),
    device_id: expected.toString('hex'),
  }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return expected;
}

// ----------------------------------------------------------------- ciphers

export function startupCrypt(data, key = STARTUP_KEY, decrypt = false) {
  const input = asBuffer(data, 'data');
  const keyBytes = asBuffer(key, 'key');
  if (!keyBytes.length) throw fail('empty cipher key');
  const out = Buffer.alloc(input.length);
  let previous = 0;
  for (let i = 0; i < input.length; i += 1) {
    const mask = (previous + keyBytes[i % keyBytes.length]) & 0xff;
    if (decrypt) {
      out[i] = input[i] ^ mask;
      previous = input[i];
    } else {
      previous = input[i] ^ mask;
      out[i] = previous;
    }
  }
  return out;
}

export const startupEncrypt = (data, key) => startupCrypt(data, key, false);
export const startupDecrypt = (data, key) => startupCrypt(data, key, true);

export class SessionCipher {
  constructor(key) {
    const keyBytes = asBuffer(key, 'session key');
    if (!keyBytes.length) throw fail('empty session key');
    this.key = Buffer.from(keyBytes);
    this.previousPlain = 0;
    this.position = 0;
  }

  crypt(data, decrypt) {
    const input = asBuffer(data, 'data');
    const out = Buffer.alloc(input.length);
    let previous = this.previousPlain;
    for (let i = 0; i < input.length; i += 1) {
      const mask = (previous + this.key[(this.position + i) % this.key.length]) & 0xff;
      const plain = decrypt ? input[i] ^ mask : input[i];
      out[i] = decrypt ? plain : plain ^ mask;
      previous = plain;
    }
    this.previousPlain = previous;
    this.position += input.length;
    return out;
  }

  encrypt(data) { return this.crypt(data, false); }
  decrypt(data) { return this.crypt(data, true); }

  destroy() {
    this.key.fill(0);
    this.previousPlain = 0;
    this.position = 0;
  }
}

export function deriveSessionKey(login, password, tag7Value) {
  const material = asBuffer(tag7Value, 'TLV 7');
  if (!material.length) throw fail('session key TLV 7 is empty');
  const padded = Buffer.alloc(Math.ceil(material.length / 16) * 16);
  material.copy(padded);
  const cipher = crypto.createCipheriv('aes-128-cbc', passwordHash(login, password), Buffer.alloc(16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]);
}

export function deriveTradeKey(login, password, tag27Value) {
  const digest = passwordHash(login, password);
  const transformed = startupDecrypt(asBuffer(tag27Value, 'TLV 27'), digest);
  return crypto.createHash('sha256').update(transformed).update(digest).digest();
}

// ------------------------------------------------------------ auth frames

export function makeHello({ login, sequence, build = NATIVE_CLIENT_BUILD, deviceId, nonceByte, randomWord }) {
  const id = deviceId ? validateDeviceId(deviceId) : hardwareId(login);
  const payload = Buffer.alloc(34);
  payload[0] = nonceByte & 0xff;
  payload[1] = 0;
  payload.writeUInt16LE(build, 2);
  payload.writeUInt16LE(0x514d, 4);
  payload.writeBigUInt64LE(loginBigInt(login), 6);
  id.copy(payload, 14);
  payload.writeUInt32LE(randomWord >>> 0, 30);
  return { command: NativeCommand.HELLO, sequence, flags: FRAME_FINAL, payload: startupEncrypt(payload) };
}

export function makeAuth({ login, password, challenge, sequence, clientChallenge, nonceWord }) {
  const client = asBuffer(clientChallenge, 'clientChallenge');
  if (client.length !== 16) throw fail('client challenge must be 16 bytes');
  const payload = Buffer.alloc(34);
  payload.writeUInt16LE(nonceWord & 0xffff, 0);
  challengeResponse(login, password, challenge).copy(payload, 2);
  client.copy(payload, 18);
  return { command: NativeCommand.AUTH, sequence, flags: FRAME_FINAL, payload: startupEncrypt(payload) };
}

export function parseChallenge(payload) {
  const data = asBuffer(payload, 'challenge reply');
  if (data.length !== 32) throw fail('plaintext challenge reply must be exactly 32 bytes');
  const buildFields = [6, 24, 26, 28, 30].map((offset) => data.readInt16LE(offset));
  const serverBuildCandidate = buildFields.every((value) => value === buildFields[0] && value > 0)
    ? buildFields[0]
    : null;
  return {
    status: data.readInt32LE(2),
    challenge: Buffer.from(data.subarray(8, 24)),
    buildFields,
    serverBuildCandidate,
  };
}

export function parseAuthResult(payload) {
  const data = asBuffer(payload, 'auth result');
  if (data.length < 44) throw fail('plaintext authentication result is shorter than 44 bytes');
  return {
    status: data.readInt32LE(4),
    serverBuild: data.readInt16LE(24),
    secondaryBuild: data.readInt16LE(26),
    tlvs: parseTlvs(data.subarray(44)),
  };
}

export function authResultSummary(result) {
  return {
    status: result.status,
    serverBuild: result.serverBuild,
    recordBuild: result.secondaryBuild,
    certificateRequired: result.status === 1003,
    tags: result.tlvs.map(([tag, value]) => [tag, value.length]),
  };
}

function exactlyOneTlv(result, tag) {
  const values = result.tlvs.filter(([candidate]) => candidate === tag);
  if (values.length !== 1) throw fail(`authentication result must contain exactly one TLV ${tag}`);
  return values[0][1];
}

export function validateAuthIdentity(result, expectedServer) {
  const nameBytes = exactlyOneTlv(result, 0);
  const expected = utf16leSanitized(expectedServer);
  if (!nameBytes.equals(expected)) throw fail('native server identity does not match the expected server');
  return {
    tag28Program: exactlyOneTlv(result, 28),
    tag35Program: exactlyOneTlv(result, 35),
  };
}

// ------------------------------------------------------- challenge programs
// Build-6182 tag-28/tag-35 programs: 24-byte little-endian instruction
// triples, wrapping 64-bit arithmetic (BigInt masked to u64).

const U64_MASK = (1n << 64n) - 1n;
export const CHALLENGE_LOGIN_SEED = 0xc9d1c26516d7n;
const CHALLENGE_FINAL_XOR = 0xc9d140050011n;

export function solveChallengeProgram(version, program, seed = CHALLENGE_LOGIN_SEED) {
  const data = asBuffer(program, 'challenge program');
  if (!data.length || data.length > 64 * 1024 || data.length % 24 !== 0) {
    throw fail('invalid native challenge program length');
  }
  if (version !== 28 && version !== 35) throw fail('challenge version must be 28 or 35');
  const shift = version === 28 ? 11n : 17n;
  const accumulatorOperand = version === 28 ? 252n : 242n;
  let value = (seed ^ (version === 28 ? 0x16bbb956877806n : 0x674af6c7862323n)) & U64_MASK;
  const wrap = (x) => x & U64_MASK;
  for (let offset = 0; offset < data.length; offset += 24) {
    const word0 = data.readBigUInt64LE(offset);
    const left = data.readBigUInt64LE(offset + 8);
    const right = data.readBigUInt64LE(offset + 16);
    const opcode = Number((word0 >> shift) & 255n);
    const a = ((left >> shift) & 255n) === accumulatorOperand ? value : left;
    if (version === 28) {
      switch (opcode) {
        case 39: value = wrap((a & right) ^ 5n); break;
        case 98: value = wrap(a | right); break;
        case 214: value = wrap(a ^ right ^ 5n); break;
        case 113: value = wrap(a + right); break;
        case 63: value = wrap(wrap(a - right) ^ 5n); break;
        case 51: value = wrap(a << (right % 16n)); break;
        case 205: value = wrap((a >> (right % 16n)) ^ 5n); break;
        case 88: value = wrap(a ^ right); break;
        case 25: value = wrap(((a | 0xc8n) & right) ^ 5n); break;
        case 80: value = wrap(a | right | 0x28000000n); break;
        case 118: value = wrap(wrap((a ^ 0x760000000000n) + (right ^ 0x3b0n)) ^ 5n); break;
        case 74: value = wrap(wrap(a ^ 0x12800n) - right); break;
        case 220: value = wrap((a & 0xf732673211279323n) ^ right ^ 5n); break;
        case 237: value = wrap((a / 237n) ^ right); break;
        case 7: value = wrap(a ^ (right / 7n) ^ 5n); break;
        case 106: return wrap(value ^ seed ^ CHALLENGE_FINAL_XOR);
        default: break;
      }
    } else {
      switch (opcode) {
        case 34: value = wrap(a & right); break;
        case 147: value = wrap(a | right); break;
        case 194: value = wrap(a ^ right); break;
        case 127: value = wrap(a + right); break;
        case 78: value = wrap(a - right); break;
        case 56: value = wrap(a << (right % 24n)); break;
        case 171: value = wrap(a >> (right % 24n)); break;
        case 50: value = wrap((a | (0x32n << 37n)) ^ (right | 0x32n)); break;
        case 17: value = wrap((a | (17n << 43n)) & (right | (17n << 12n))); break;
        case 95: value = wrap(a | right | (95n << 52n) | (95n << 18n)); break;
        case 154: value = wrap(wrap(a ^ (154n << 35n)) + (right ^ (154n << 7n))); break;
        case 39: value = wrap(wrap(a ^ (39n << 40n)) - (right ^ (39n << 21n))); break;
        case 226: value = wrap((wrap(a ^ (226n << 40n)) % 226n) ^ right); break;
        case 206: value = wrap((a / 206n) ^ right); break;
        case 134: value = wrap(a ^ (right / 134n)); break;
        case 114: {
          const low = ((left >> 14n) & 255n) === 83n ? 0n : left & 0xffffffffn;
          return wrap(value ^ seed ^ CHALLENGE_FINAL_XOR ^ low ^ (right & 0xffffffff00000000n));
        }
        default: break;
      }
    }
  }
  return value;
}

// ------------------------------------------------------------ sync request

const LOGIN_K = 371664536245528874n;
const LOGIN_J = 1185773498152003n;

export function loginValueWrapper({ login, clientBuild, serverBuild, challenge, answer28, answer35 }) {
  const l = loginBigInt(login);
  const c = BigInt(clientBuild);
  const q = asBuffer(challenge, 'challenge').readBigUInt64LE(0);
  const wrap = (x) => x & U64_MASK;
  let x = BigInt(answer28) & U64_MASK;
  if (serverBuild >= 5409) x = wrap(x + BigInt(serverBuild & 7));
  const loginId = wrap(x ^ l ^ c ^ q ^ LOGIN_K);
  let y = BigInt(answer35) & U64_MASK;
  y ^= l ^ c ^ q;
  if (serverBuild >= 4852) {
    y ^= LOGIN_J;
    if (serverBuild >= 5409) y = wrap(y + BigInt(serverBuild & 7));
  }
  const extendedLoginId = wrap(y ^ LOGIN_K);
  const tag = (id) => {
    const out = Buffer.alloc(8);
    out.writeBigUInt64LE(wrap(id ^ LOGIN_K));
    return out;
  };
  return { loginId, extendedLoginId, tag88Value: tag(loginId), tag134Value: tag(extendedLoginId) };
}

function i64Bytes(value) {
  const out = Buffer.alloc(8);
  out.writeBigInt64LE(BigInt(value));
  return out;
}
function u64Bytes(value) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value) & U64_MASK);
  return out;
}
function u32Bytes(value) {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value >>> 0);
  return out;
}

export function makeSyncRequest({ login, clientBuild, serverBuild, unixSeconds, loginValues, environmentText }) {
  const emptyMd5 = md5(Buffer.alloc(0));
  const modern = clientBuild > 4200 && serverBuild >= 4200;
  const loginBytes = u64Bytes(loginBigInt(login));
  const items = [
    [34, i64Bytes(-1)],
    [39, u32Bytes(0)],
    [108, md5(loginBytes).subarray(0, 8)],
    [139, Buffer.concat([loginBytes, u64Bytes(0)])],
    [22, Buffer.concat([Buffer.from([0]), i64Bytes(0)])],
    [24, i64Bytes(unixSeconds)],
  ];
  if (modern) {
    items.push([132, Buffer.alloc(0)]);
    items.push([127, Buffer.concat([utf16leSanitized(environmentText || ''), Buffer.from([0, 0])])]);
  }
  items.push([7, Buffer.concat([i64Bytes(0), u32Bytes(0), emptyMd5, emptyMd5])]);
  items.push([40, Buffer.concat([i64Bytes(0), u32Bytes(0), emptyMd5])]);
  items.push([103, Buffer.concat([i64Bytes(0), u32Bytes(0)])]);
  items.push([17, Buffer.from('f6eb0645cd1274f152d99793cbd8dad8', 'hex')]);
  items.push([88, loginValues.tag88Value]);
  if (modern) items.push([134, loginValues.tag134Value]);
  return encodeTlvs(items);
}

export function defaultEnvironment(clientBuild = NATIVE_CLIENT_BUILD) {
  return `file=mt-use-native\tversion=${clientBuild}\tos_ver=${process.platform}\t`;
}

// -------------------------------------------------------------------- LZO

export function lzo1xDecompress(data, expectedSize, maxOutput = MAX_MESSAGE) {
  const input = asBuffer(data, 'compressed data');
  if (expectedSize < 0 || expectedSize > maxOutput) throw fail('invalid decompressed size');
  if (input.length < 3 || input[input.length - 3] !== 0x11 || input[input.length - 2] !== 0 || input[input.length - 1] !== 0) {
    throw fail('missing LZO1X end marker');
  }
  let pos = 0;
  const out = [];
  const readByte = () => {
    if (pos >= input.length) throw fail('truncated LZO instruction');
    return input[pos++];
  };
  const readWord = () => readByte() | (readByte() << 8);
  const lengthExtension = (value, mask) => {
    if (value !== 0) return value;
    let acc = mask;
    for (;;) {
      const extra = readByte();
      if (extra !== 0) return acc + extra;
      acc += 255;
      if (acc > maxOutput) throw fail('excessive LZO length extension');
    }
  };
  const literal = (length) => {
    if (length > input.length - pos || out.length + length > expectedSize) {
      throw fail('LZO literal exceeds input or declared output');
    }
    for (let i = 0; i < length; i += 1) out.push(input[pos++]);
  };
  const match = (distance, length) => {
    if (distance < 1 || distance > out.length || out.length + length > expectedSize) {
      throw fail('invalid LZO match');
    }
    for (let i = 0; i < length; i += 1) out.push(out[out.length - distance]);
  };

  let state = 0;
  if (input[0] > 17) {
    const count = readByte() - 17;
    literal(count);
    state = Math.min(count, 4);
  }
  for (;;) {
    const token = readByte();
    let distance;
    let length;
    let following;
    if (token < 16) {
      if (state === 0) {
        literal(lengthExtension(token, 15) + 3);
        state = 4;
        continue;
      }
      distance = (token >> 2) + (readByte() << 2) + (state === 4 ? 2049 : 1);
      length = state === 4 ? 3 : 2;
      following = token & 3;
    } else if (token < 32) {
      length = lengthExtension(token & 7, 7) + 2;
      const operand = readWord();
      distance = 16384 + ((token & 8) << 11) + (operand >> 2);
      following = operand & 3;
      if (distance === 16384) {
        if (token !== 17 || operand !== 0 || pos !== input.length || out.length !== expectedSize) {
          throw fail('invalid LZO termination or output length');
        }
        return Buffer.from(out);
      }
    } else if (token < 64) {
      length = lengthExtension(token & 31, 31) + 2;
      const operand = readWord();
      distance = (operand >> 2) + 1;
      following = operand & 3;
    } else {
      length = (token >> 5) + 1;
      distance = ((token >> 2) & 7) + (readByte() << 3) + 1;
      following = token & 3;
    }
    match(distance, length);
    literal(following);
    state = following;
  }
}

export function decompressPayload(payload, maxOutput = MAX_MESSAGE) {
  const data = asBuffer(payload, 'compressed payload');
  if (data.length < 8) throw fail('compressed payload lacks its two size fields');
  const expected = data.readInt32LE(0);
  const compressed = data.readInt32LE(4);
  if (compressed < 0 || compressed !== data.length - 8) {
    throw fail('compressed payload length does not match its envelope');
  }
  return lzo1xDecompress(data.subarray(8), expected, maxOutput);
}

export function lzo1xStore(data) {
  const input = asBuffer(data, 'data');
  if (!input.length) return Buffer.from([0x11, 0x00, 0x00]);
  const parts = [];
  if (input.length <= 238) {
    parts.push(Buffer.from([input.length + 17]));
  } else {
    const remaining = input.length - 18;
    const zeros = Math.floor((remaining - 1) / 255);
    parts.push(Buffer.from([0, ...Array(zeros).fill(0), ((remaining - 1) % 255) + 1]));
  }
  parts.push(input, Buffer.from([0x11, 0x00, 0x00]));
  return Buffer.concat(parts);
}

export function makeCompressedPayload(data) {
  const input = asBuffer(data, 'data');
  const compressed = lzo1xStore(input);
  const head = Buffer.alloc(8);
  head.writeInt32LE(input.length, 0);
  head.writeInt32LE(compressed.length, 4);
  return Buffer.concat([head, compressed]);
}

// --------------------------------------------------------- sync state parse

function recordText(record, offset, size) {
  const units = [];
  for (let i = offset; i + 1 < offset + size; i += 2) {
    const unit = record.readUInt16LE(i);
    if (unit === 0) break;
    units.push(unit);
  }
  return String.fromCharCode(...units);
}

export function parseAccountRecord(record) {
  const data = asBuffer(record, 'account record');
  if (data.length < ACCOUNT_REC_SIZE) throw fail(`account record is ${data.length} bytes, need ${ACCOUNT_REC_SIZE}`);
  const tradeFlags = data.readInt32LE(456);
  return {
    login: u64Number(data.readBigUInt64LE(0)),
    balance: data.readDoubleLE(1836),
    credit: data.readDoubleLE(1844),
    blocked: data.readDoubleLE(1928),
    leverage: data.readInt32LE(2020),
    tradeFlags,
    readOnly: (tradeFlags & 8) !== 0,
  };
}

export function parseOrderRecord(record) {
  const data = asBuffer(record, 'order record');
  if (data.length !== 636) throw fail('order record must be 636 bytes');
  return {
    ticket: u64Number(data.readBigUInt64LE(0)),
    symbol: recordText(data, 88, 64),
    kind: data.readInt32LE(184),
    state: data.readInt32LE(268),
    time: Number(data.readBigInt64LE(160)),
    timeDone: Number(data.readBigInt64LE(176)),
    expiration: Number(data.readBigInt64LE(168)),
    price: data.readDoubleLE(212),
    stopLimit: data.readDoubleLE(220),
    sl: data.readDoubleLE(236),
    tp: data.readDoubleLE(244),
    volume: u64Number(data.readBigUInt64LE(260)),
    volumeInitial: u64Number(data.readBigUInt64LE(252)),
    magic: Number(data.readBigInt64LE(272)),
    comment: recordText(data, 288, 64),
  };
}

export function parsePositionRecord(record) {
  const data = asBuffer(record, 'position record');
  if (data.length !== 672) throw fail('position record must be 672 bytes');
  return {
    ticket: u64Number(data.readBigUInt64LE(0)),
    order: u64Number(data.readBigUInt64LE(88)),
    position: u64Number(data.readBigUInt64LE(288)),
    symbol: recordText(data, 120, 64),
    kind: data.readInt32LE(184),
    entry: data.readInt32LE(188),
    time: Number(data.readBigInt64LE(104)),
    timeMs: Number(data.readBigInt64LE(548)),
    priceOpen: data.readDoubleLE(192),
    price: data.readDoubleLE(200),
    sl: data.readDoubleLE(208),
    tp: data.readDoubleLE(216),
    volume: u64Number(data.readBigUInt64LE(224)),
    profit: data.readDoubleLE(232),
    commission: data.readDoubleLE(256),
    swap: data.readDoubleLE(272),
    magic: Number(data.readBigInt64LE(280)),
    comment: recordText(data, 296, 64),
  };
}

class SyncReader {
  constructor(stream) {
    this.data = asBuffer(stream, 'sync stream');
    this.offset = 0;
  }

  get remaining() { return this.data.length - this.offset; }

  take(size) {
    if (size < 0 || size > this.remaining) throw fail('truncated synchronization record');
    const value = this.data.subarray(this.offset, this.offset + size);
    this.offset += size;
    return value;
  }

  word() { return this.take(4).readInt32LE(0); }

  count() {
    const count = this.word();
    if (count < 0 || count > this.remaining) throw fail('invalid synchronization count');
    return count;
  }

  array(stride) {
    const count = this.count();
    this.take(count * stride);
    return count;
  }

  changed() {
    const status = this.word();
    if (status === 0) return true;
    if (status === 1) return false;
    throw fail(`unsupported synchronization collection status ${status}`);
  }

  symbolFoundation() {
    const termsRecord = this.take(4228);
    const terms = {
      currency: recordText(termsRecord, 3080, 64),
      currencyDigits: termsRecord.readInt32LE(3144),
      accountingMethod: termsRecord.readInt32LE(3552),
      marginMode: termsRecord.readInt32LE(3564),
    };
    this.array(1228);
    const firstGroups = this.count();
    for (let i = 0; i < firstGroups; i += 1) { this.take(908); this.array(160); }
    this.take(656);
    const secondGroups = this.count();
    for (let i = 0; i < secondGroups; i += 1) { this.take(932); this.array(160); }
    const symbols = [];
    let presence = 'unchanged';
    if (this.changed()) {
      presence = 'provided';
      const count = this.count();
      for (let i = 0; i < count; i += 1) {
        const info = this.take(1952);
        const group = this.take(1228);
        const digits = info.readInt32LE(1424);
        if (digits < 0 || digits > 12) throw fail('invalid symbol digits');
        symbols.push({
          id: info.readInt32LE(1444),
          name: recordText(info, 8, 64),
          digits,
          point: info.readDoubleLE(1428),
          contractSize: info.readDoubleLE(1648),
          tickSize: info.readDoubleLE(1640),
          tickValue: info.readDoubleLE(1632),
          baseCurrency: recordText(info, 1288, 32),
          profitCurrency: recordText(info, 1320, 32),
          marginCurrency: recordText(info, 1352, 32),
          calculationMode: info.readInt32LE(1660),
          executionMode: group.readInt32LE(316),
          tradeMode: group.readInt32LE(304),
          fillingFlags: group.readInt32LE(320),
          orderFlags: group.readInt32LE(328),
          volumeMin: u64Number(info.readBigUInt64LE(744)),
          volumeMax: u64Number(info.readBigUInt64LE(752)),
          volumeStep: u64Number(info.readBigUInt64LE(760)),
          stopsLevel: group.readInt32LE(308),
          freezeLevel: group.readInt32LE(312),
        });
        for (let j = 0; j < 7; j += 1) { this.array(40); this.array(40); }
        this.take(80);
      }
      this.array(4);
    }
    if (this.changed()) this.array(392);
    return { terms, symbols, presence };
  }

  routing() {
    const head = this.take(532);
    const timezone = head.readInt32LE(396);
    const points = [];
    const count = this.count();
    for (let i = 0; i < count; i += 1) {
      const name = recordText(this.take(268), 0, 64);
      const addresses = [];
      const addressCount = this.count();
      for (let j = 0; j < addressCount; j += 1) {
        const address = recordText(this.take(148), 0, 128);
        if (address && !addresses.includes(address)) addresses.push(address);
      }
      points.push({ name, addresses });
    }
    return { timezone, points };
  }

  auxiliary() {
    if (!this.changed()) return;
    const count = this.count();
    for (let i = 0; i < count; i += 1) {
      this.take(100);
      this.array(128);
      this.array(128);
    }
    this.array(4);
  }

  collection103() {
    if (!this.changed()) return;
    const count = this.count();
    for (let i = 0; i < count; i += 1) {
      this.take(1240);
      this.array(1);
      for (const size of [256, 256, 292, 292]) this.array(size);
    }
    this.array(8);
    this.take(16);
  }

  collection120() {
    const count = this.count();
    for (let i = 0; i < count; i += 1) {
      this.take(776);
      let size = this.count();
      if (size === 0) size = this.count();
      this.take(size);
      for (const stride of [528, 208, 112]) this.array(stride);
    }
  }

  blobs() {
    const count = this.count();
    for (let i = 0; i < count; i += 1) {
      this.take(20);
      const size = this.count();
      this.take(104);
      this.take(size);
    }
  }
}

/**
 * Parse a complete modern command-12 synchronization stream. Every section
 * is structurally consumed before returning; unknown tags fail closed.
 */
export function parseSynchronizedState(stream, recordBuild) {
  if (recordBuild < 4072) throw fail('account synchronization requires record build 4072 or newer');
  const reader = new SyncReader(stream);
  const status = reader.word();
  if (status !== 0) throw fail(`account synchronization rejected with status ${status}`);
  const sections = {
    account: 'absent', terms: 'absent', symbols: 'absent',
    orders: 'absent', positions: 'absent', routing: 'absent',
  };
  let account = null;
  let terms = null;
  let symbols = [];
  const orders = [];
  const positions = [];
  let serverTimezoneMinutes = null;
  let accessPoints = [];
  while (reader.remaining > 0) {
    let tag = reader.take(1)[0];
    if (tag === 0) {
      while (tag !== 23) tag = reader.take(1)[0];
    }
    switch (tag) {
      case 7: {
        if (terms) throw fail('duplicate symbol foundation');
        const foundation = reader.symbolFoundation();
        terms = foundation.terms;
        symbols = foundation.symbols;
        sections.terms = 'provided';
        sections.symbols = foundation.presence;
        break;
      }
      case 17: reader.array(90); break;
      case 23: {
        const routing = reader.routing();
        serverTimezoneMinutes = routing.timezone;
        accessPoints = routing.points;
        sections.routing = 'provided';
        break;
      }
      case 24: reader.array(136); break;
      case 31:
      case 36: {
        reader.word();
        const count = reader.count();
        if (tag === 31) {
          sections.orders = 'provided';
          for (let i = 0; i < count; i += 1) orders.push(parseOrderRecord(reader.take(636)));
        } else {
          sections.positions = 'provided';
          for (let i = 0; i < count; i += 1) positions.push(parsePositionRecord(reader.take(672)));
        }
        break;
      }
      case 37: {
        if (account) throw fail('duplicate account in synchronization');
        account = parseAccountRecord(reader.take(ACCOUNT_REC_SIZE));
        sections.account = 'provided';
        break;
      }
      case 40: reader.auxiliary(); break;
      case 103: reader.collection103(); break;
      case 105: reader.array(128); break;
      case 120: reader.collection120(); break;
      case 121:
      case 128: reader.blobs(); break;
      case 132: reader.take(3084); reader.array(1288); break;
      case 139: reader.take(16); break;
      default: throw fail(`unsupported synchronization tag ${tag}`);
    }
  }
  if (!account) throw fail('synchronization contains no account record');
  return { sections, account, terms, symbols, orders, positions, serverTimezoneMinutes, accessPoints };
}
