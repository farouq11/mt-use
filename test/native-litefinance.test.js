import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FrameParser,
  SessionCipher,
  challengeResponse,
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
  md5,
  packFrame,
  parseChallenge,
  parseSynchronizedState,
  passwordHash,
  solveChallengeProgram,
  startupDecrypt,
  startupEncrypt,
} from '../src/native/codec.js';
import {
  CircuitBreaker,
  NativeSession,
  NativeUnsupportedError,
  buildTradeRecord,
  connectNativeWithReconnect,
  decodeQuotes,
  makeBarMonthRequest,
  makeSignedTradePayload,
  makeSubscriptionPayload,
  makeTradeHistoryRequest,
  parseTradeUpdate35,
  probeNativeHello,
  validateQuoteQuality,
  validateTradeGuards,
} from '../src/native/session.js';

const hex = (buffer) => Buffer.from(buffer).toString('hex');

test('native known-answer fixtures: md5, password hash, challenge, device id', () => {
  assert.equal(hex(md5(Buffer.alloc(0))), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(hex(passwordHash(12345678, 'ExamplePassword')), 'fb4823de3770686792d6b73aec3396f9');
  const challenge = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
  assert.equal(hex(challengeResponse(12345678, 'ExamplePassword', challenge)), '6adecffd4d9459a1de1621b4323809c3');
  assert.equal(hex(hardwareId(12345678)), 'cf7445431d288e5e9c813a2af6c8ea79');
});

test('native framing, startup cipher and session cipher fixtures', () => {
  assert.equal(hex(packFrame({ command: 0x32, sequence: 0x1234, flags: 2, payload: Buffer.from('abc') })),
    '320300000034120200616263');
  assert.equal(hex(startupEncrypt(Buffer.from('hello'))), '29ba55c196');
  assert.equal(startupDecrypt(Buffer.from('29ba55c196', 'hex')).toString(), 'hello');
  const cipher = new SessionCipher(Buffer.from('41b67f58380cf02d7b3908fe21bb4158', 'hex'));
  assert.equal(hex(cipher.encrypt(Buffer.from('hello'))), '297b88a8cb');

  const parser = new FrameParser();
  const raw = packFrame({ command: 12, sequence: 7, flags: 2, payload: Buffer.from('payload') });
  assert.deepEqual(parser.feed(raw.subarray(0, 5)), []);
  const frames = parser.feed(raw.subarray(5));
  assert.equal(frames[0].payload.toString(), 'payload');
  parser.finish();
  assert.throws(() => new FrameParser().feed(Buffer.from([1, 0xff, 0xff, 0xff, 0xff, 0, 0, 2, 0])), /invalid payload length/);
});

test('hello and auth frames reproduce synthetic conformance vectors', () => {
  const hello = makeHello({
    login: 12345678, sequence: 1, build: 5500,
    deviceId: Buffer.from('cf7445431d288e5e9c813a2af6c8ea79', 'hex'),
    nonceByte: 90, randomWord: 305419896,
  });
  assert.equal(hex(packFrame(hello)),
    '0022000000010002001bd12c9184c1ff4d74adb5b3d48f1f0301f46eeea8ea46f257ba34faf1d56e90e589');
  const auth = makeAuth({
    login: 12345678, password: 'ExamplePassword',
    challenge: Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex'),
    sequence: 2,
    clientChallenge: Buffer.from('101112131415161718191a1b1c1d1e1f', 'hex'),
    nonceWord: 4660,
  });
  assert.equal(hex(packFrame(auth)),
    '0122000000020002007539d2f4e3124fe83ad20414147b8ede160f9ee70d0aee0e9fcfcfd4efb1ee5b8227');
});

test('session and trade key derivation fixtures', () => {
  assert.equal(hex(deriveSessionKey(12345678, 'ExamplePassword', Buffer.from([0]))),
    '15643cc783ab813e27e8dd486ea7dfc5');
  const tag27 = Buffer.from('202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f', 'hex');
  assert.equal(hex(deriveTradeKey(12345678, 'ExamplePassword', tag27)),
    'ee47d3d1b093ebb78e800fd4cf6b817f50d498a2cb874b3d7e74451d18122050');
});

test('challenge programs and login wrapper', () => {
  const zeroProgram = Buffer.alloc(24);
  assert.equal(typeof solveChallengeProgram(28, zeroProgram), 'bigint');
  assert.equal(typeof solveChallengeProgram(35, zeroProgram), 'bigint');
  assert.throws(() => solveChallengeProgram(28, Buffer.alloc(25)), /invalid native challenge/);
  const values = loginValueWrapper({
    login: 12345678, clientBuild: 5500, serverBuild: 4199,
    challenge: Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex'),
    answer28: 18446744073709551614n, answer35: 81985529216486895n,
  });
  assert.equal(values.loginId, 18289557989361181670n);
  assert.equal(values.extendedLoginId, 219878749281440247n);
  assert.equal(hex(values.tag88Value), 'cc8a41fcfbfaf9f8');
  const sync = makeSyncRequest({
    login: 12345678, clientBuild: 6182, serverBuild: 5830,
    unixSeconds: 1700000000, loginValues: values, environmentText: 'file=test\t',
  });
  assert.ok(sync.length > 100);
});

test('LZO store/decompress roundtrip and envelope validation', () => {
  for (const size of [0, 1, 100, 238, 239, 5000]) {
    const data = Buffer.from(Array.from({ length: size }, (_, i) => (i * 37 + 5) & 0xff));
    assert.deepEqual(decompressPayload(makeCompressedPayload(data)), data);
  }
  assert.throws(() => decompressPayload(Buffer.from([1, 2, 3])), /size fields/);
});

function accountStream() {
  const parts = [Buffer.alloc(4), Buffer.from([37])];
  const record = Buffer.alloc(2996);
  record.writeBigUInt64LE(12345n, 0);
  record.writeDoubleLE(812.5, 1836);
  record.writeInt32LE(1000, 2020);
  parts.push(record);
  // one position
  const position = Buffer.alloc(672);
  position.writeBigUInt64LE(777n, 0);
  Buffer.from('XAUUSD', 'utf16le').copy(position, 120);
  position.writeInt32LE(0, 184);
  position.writeDoubleLE(3700.5, 192);
  position.writeBigUInt64LE(1000000n, 224);
  position.writeDoubleLE(-12.5, 232);
  const head = Buffer.alloc(9);
  head[0] = 36;
  head.writeInt32LE(0, 1);
  head.writeInt32LE(1, 5);
  parts.push(head, position);
  return Buffer.concat(parts);
}

test('sync parser reads account and positions, fails closed on unknown tags', () => {
  const state = parseSynchronizedState(accountStream(), 5830);
  assert.equal(state.account.login, 12345);
  assert.equal(state.account.balance, 812.5);
  assert.equal(state.positions.length, 1);
  assert.equal(state.positions[0].symbol, 'XAUUSD');
  assert.equal(state.positions[0].volume, 1000000);
  assert.throws(() => parseSynchronizedState(Buffer.concat([accountStream(), Buffer.from([255])]), 5830),
    /unsupported synchronization tag/);
  assert.throws(() => parseSynchronizedState(accountStream(), 4000), /4072/);
});

test('device identity persists with 0600 and rejects mismatch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-use-native-'));
  const file = path.join(dir, 'identity.json');
  const first = loadOrCreateDeviceIdentity(file, { server: 'LiteFinance-MT5-Live', login: 12345 });
  const second = loadOrCreateDeviceIdentity(file, { server: 'LiteFinance-MT5-Live', login: 12345 });
  assert.deepEqual(first, second);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.throws(() => loadOrCreateDeviceIdentity(file, { server: 'Other-Live', login: 12345 }), /different server/);
});

// Mock native server speaking the same codec: hello -> challenge,
// auth -> auth result (tags 0/7/27/28/35), sync -> account stream.
function mockTransport({ server = 'LiteFinance-MT5-Live', login = 12345, password = 'ExamplePassword', challengeStatus = 0 } = {}) {
  const sent = [];
  const queue = [];
  const waiters = [];
  const challenge = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
  let sessionKey = null;
  const deliver = (frame) => {
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else queue.push(frame);
  };
  return {
    sent,
    async send(frame) {
      sent.push(frame);
      if (frame.command === 0) {
        const reply = Buffer.alloc(32);
        reply.writeInt32LE(challengeStatus, 2);
        challenge.copy(reply, 8);
        deliver({ command: 0, sequence: frame.sequence, flags: 2, payload: startupEncrypt(reply) });
      } else if (frame.command === 1) {
        const head = Buffer.alloc(44);
        head.writeInt32LE(0, 4);
        head.writeInt16LE(5830, 24);
        head.writeInt16LE(5830, 26);
        const tag7 = Buffer.from([1, 2, 3, 4]);
        const tag27 = Buffer.alloc(32, 9);
        sessionKey = deriveSessionKey(login, password, tag7);
        const payload = Buffer.concat([head, encodeTlvs([
          [0, Buffer.from(server, 'utf16le')],
          [7, tag7],
          [27, tag27],
          [28, Buffer.alloc(24)],
          [35, Buffer.alloc(24)],
        ])]);
        deliver({ command: 1, sequence: frame.sequence, flags: 2, payload: startupEncrypt(payload) });
      } else if (frame.command === 12) {
        const cipher = new SessionCipher(sessionKey);
        deliver({
          command: 12, sequence: frame.sequence, flags: 2,
          payload: cipher.encrypt(accountStream()),
        });
      } else if (frame.command === 108) {
        const cipher = new SessionCipher(sessionKey);
        // NOTE: mock uses a fresh RX cipher; the client TX position has
        // advanced past the sync request, so only frame shape is asserted.
        deliver({ command: 55, sequence: frame.sequence, flags: 2, payload: cipher.encrypt(Buffer.from([35])) });
      }
    },
    nextFrame() {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve) => waiters.push(resolve));
    },
    close() {},
  };
}

test('native session authenticates and synchronizes against a mock server', async () => {
  const transport = mockTransport();
  const session = new NativeSession(transport, { server: 'LiteFinance-MT5-Live', login: 12345 });
  await assert.rejects(session.authenticate('ExamplePassword'), /CREDENTIAL_USE_NOT_AUTHORIZED|requires allowCredentialUse/);
  const state = await session.connectAndSync('ExamplePassword', {
    allowCredentialUse: true, endpointVerified: true,
  });
  assert.equal(state.account.balance, 812.5);
  assert.equal(state.positions[0].symbol, 'XAUUSD');
  assert.equal(session.health().state, 'ready');
  assert.equal(session.health().buildUnverified, true);
  session.close();
});

test('native session stops before credential use on modern-login status 1035', async () => {
  const transport = mockTransport({ challengeStatus: 1035 });
  const session = new NativeSession(transport, { server: 'LiteFinance-MT5-Live', login: 12345 });
  await assert.rejects(
    session.connectAndSync('ExamplePassword', { allowCredentialUse: true, endpointVerified: true }),
    (error) => error.code === 'MODERN_LOGIN_REQUIRED'
      && error.details.protocol === 'fb80'
      && error.details.credentialMayBeSent === false,
  );
  // Regression: only the legacy hello was sent; no auth frame (command 1),
  // hence no password-derived challenge response left the client.
  assert.deepEqual(transport.sent.map((frame) => frame.command), [0]);
  session.close();
});

test('native session rejects a mismatched server identity', async () => {
  const transport = mockTransport({ server: 'OtherBroker-Live' });
  const session = new NativeSession(transport, { server: 'LiteFinance-MT5-Live', login: 12345 });
  await assert.rejects(
    session.connectAndSync('ExamplePassword', { allowCredentialUse: true, endpointVerified: true }),
    /server identity does not match/,
  );
});

test('trade guards: confirm, allowTrading, mandatory SL, idempotency', async () => {
  assert.throws(() => validateTradeGuards(
    { action: 'market', symbol: 'XAUUSD', volume: 0.01, sl: 0 },
    { confirm: true, allowTrading: true, readOnly: false },
  ), /stop-loss/);
  assert.throws(() => validateTradeGuards(
    { action: 'market', symbol: 'XAUUSD', volume: 0.01, sl: 3600 },
    { confirm: false, allowTrading: true, readOnly: false },
  ), /confirm/);

  const transport = mockTransport();
  const session = new NativeSession(transport, { server: 'LiteFinance-MT5-Live', login: 12345 });
  await session.connectAndSync('ExamplePassword', { allowCredentialUse: true, endpointVerified: true });
  const request = { action: 'market', type: 'buy', symbol: 'XAUUSD', volume: 0.01, sl: 3600, tp: 3800 };
  const first = await session.trade(request, { confirm: true, allowTrading: true, idempotencyKey: 'k1' });
  assert.equal(first.sent, true);
  const replay = await session.trade(request, { confirm: true, allowTrading: true, idempotencyKey: 'k1' });
  assert.equal(replay.idempotentReplay, true);
  await assert.rejects(
    session.trade({ ...request, volume: 0.02 }, { confirm: true, allowTrading: true, idempotencyKey: 'k1' }),
    /different request/,
  );
  session.close();
});

test('trade record, signing, update parsing, market/history builders', () => {
  const record = buildTradeRecord({
    requestId: 42, tradeType: 3, login: 12345, symbol: 'XAUUSD',
    volumeUnits: 1000000, digits: 2, orderType: 0, sl: 3600, tp: 3800,
    orderTicket: 123, positionTicket: 456,
  });
  assert.equal(record.length, 800);
  assert.equal(record.readBigUInt64LE(72), 12345n);
  assert.equal(record.readBigInt64LE(400), 123n);
  assert.equal(record.readBigInt64LE(672), 456n);
  const signed = makeSignedTradePayload(record, Buffer.alloc(32, 7));
  assert.equal(signed.length, 838);
  assert.equal(signed[801], 85);

  const update = Buffer.alloc(5 + 1212);
  update[0] = 35;
  update.writeInt32LE(1, 1);
  update.writeInt32LE(42, 5 + 152);
  update.writeInt32LE(10009, 5 + 952);
  update.writeBigUInt64LE(555n, 5 + 952 + 12);
  const [result] = parseTradeUpdate35(update);
  assert.equal(result.success, true);
  assert.equal(result.ticket, 555);

  assert.equal(makeSubscriptionPayload([1, 200]).toString('hex'), '090200000001000000c8000000');
  assert.equal(makeTradeHistoryRequest(32, 1700000000, 1700086400).toString('hex'),
    '2000f1536500000000804255650000000000000000');
  assert.equal(makeBarMonthRequest('EURUSD', 2026, 9, 16).length, 69);
  assert.deepEqual(decodeQuotes(Buffer.alloc(0), 50), []);
  assert.equal(validateQuoteQuality({ bid: 3700, ask: 3700.2, timeMs: Date.now() }), true);
  assert.throws(() => validateQuoteQuality({ bid: 3701, ask: 3700 }), /crossed/);
});

test('circuit breaker and reconnect with fresh authentication', async () => {
  const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 1000 });
  breaker.recordFailure();
  breaker.recordFailure();
  assert.throws(() => breaker.assertClosed(), /circuit breaker is open/);

  let attempts = 0;
  const { session, attempts: used } = await connectNativeWithReconnect({
    transportFactory: async () => {
      attempts += 1;
      if (attempts === 1) {
        return {
          async send() { throw new Error('connection reset'); },
          async nextFrame() { throw new Error('connection reset'); },
          close() {},
        };
      }
      return mockTransport();
    },
    password: 'ExamplePassword',
    sessionOptions: { server: 'LiteFinance-MT5-Live', login: 12345 },
    authOptions: { allowCredentialUse: true, endpointVerified: true },
    sleep: async () => {},
  });
  assert.equal(used, 2);
  assert.equal(session.health().state, 'ready');
  session.close();
});

test('unsupported features are structured, not faked', () => {
  const error = new NativeUnsupportedError('certificate-auth', 'not implemented');
  assert.deepEqual(error.toJSON(), {
    ok: false, code: 'UNSUPPORTED', feature: 'certificate-auth', reason: 'not implemented',
  });
});

import { LiteFinanceNativeAdapter } from '../src/native/litefinance/adapter.js';
import { routeBroker } from '../src/native/litefinance/daemon-route.js';

test('daemon routing: LiteFinance native is opt-in, other servers unchanged', () => {
  assert.equal(routeBroker({ server: 'LiteFinance-MT5-Live' }).route, 'disabled');
  assert.equal(routeBroker({ server: 'LiteFinance-MT5-Live', nativeEnabled: true }).route, 'native');
  assert.equal(routeBroker({ server: 'Exness-MT5Trial16', nativeEnabled: true }).route, 'webterminal-wss');
  assert.equal(routeBroker({ server: 'FeneFX-Server', nativeEnabled: true }).route, 'webterminal-wss');
});

test('adapter is disabled by default and reports structured unsupported features', async () => {
  const adapter = new LiteFinanceNativeAdapter({ login: 12345 });
  assert.equal(adapter.health().enabled, false);
  assert.equal(adapter.capabilities().liveLogin, 'blocked-fb80-fixture-required');
  await assert.rejects(
    adapter.connect({ address: { host: '127.0.0.1', port: 443 }, password: 'x' }),
    (error) => error.code === 'UNSUPPORTED',
  );
  assert.throws(() => adapter.candles(), (error) => error.code === 'UNSUPPORTED');
  assert.throws(() => adapter.orderCheck(), (error) => error.code === 'UNSUPPORTED');
  assert.throws(() => adapter.closeBy(), (error) => error.code === 'UNSUPPORTED');
});

import {
  LITEFINANCE_CORROBORATED_ENDPOINTS,
  LITEFINANCE_UNVERIFIED_ENDPOINTS,
  corroboratedLiteFinanceEndpoint,
} from '../src/native/litefinance/endpoints.js';

test('credential-free hello probe parses status/build and sends no auth', async () => {
  const plain = Buffer.alloc(32);
  plain.writeInt32LE(1035, 2);
  for (const offset of [6, 24, 26, 28, 30]) plain.writeInt16LE(6230, offset);
  Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex').copy(plain, 8);
  assert.equal(parseChallenge(plain).serverBuildCandidate, 6230);

  let sent = null;
  const result = await probeNativeHello({
    host: '198.51.100.10', port: 443,
    randomBytes: (n) => Buffer.alloc(n, 7),
    transportFactory: async () => ({
      async send(frame) { sent = frame; },
      async nextFrame() {
        return { command: 0, sequence: 1, flags: 2, payload: startupEncrypt(plain) };
      },
      close() {},
    }),
  });
  assert.equal(sent.command, 0);
  assert.equal(result.nativeHello, true);
  assert.equal(result.credentialSent, false);
  assert.equal(result.loginAttempted, false);
  assert.equal(result.status, 1035);
  assert.equal(result.serverBuildCandidate, 6230);
  assert.equal(result.identityProvenByHello, false);
});

test('LiteFinance corroborated endpoint registry is explicit', () => {
  assert.equal(LITEFINANCE_CORROBORATED_ENDPOINTS.length, 8);
  assert.equal(LITEFINANCE_UNVERIFIED_ENDPOINTS.length, 0);
  assert.equal(corroboratedLiteFinanceEndpoint({ host: '18.198.252.47', port: 1965 }).endpointVerified, true);
  assert.equal(corroboratedLiteFinanceEndpoint({ host: '15.229.23.254', port: 1950 }).endpointVerified, true);
  assert.equal(corroboratedLiteFinanceEndpoint({ host: '203.0.113.1', port: 443 }), null);
});
