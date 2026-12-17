import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NativeSession,
  classifyModernLoginTransportError,
  connectNativeWithReconnect,
  createModernLoginTransport,
  modernLoginCapability,
  probeNativeHello,
  validateModernLoginFixture,
} from '../src/native/index.js';
import { LiteFinanceNativeAdapter } from '../src/native/litefinance/adapter.js';

const syntheticFixture = {
  protocol: 'fb80',
  source: 'synthetic unit-test transcript',
  license: 'test-only',
  serverBuild: 6230,
  syntheticCredentials: true,
  containsRealCredential: false,
  stages: [
    { name: 'hello', direction: 'client-to-server', hex: 'fb80' },
    { name: 'challenge', direction: 'server-to-client', hex: '0102' },
    { name: 'auth-proof', direction: 'client-to-server', hex: '0304' },
    { name: 'config-stream', direction: 'server-to-client', hex: '0506' },
  ],
};

test('FB80 capability is honest: fixture required, no legacy fallback', () => {
  const capability = modernLoginCapability();
  assert.equal(capability.implemented, false);
  assert.equal(capability.status, 'fixture-required');
  assert.equal(capability.legacyFallback, false);
  assert.equal(capability.credentialMayBeSent, false);
  assert.deepEqual(
    capability.fixtureRequired.map((stage) => stage.name),
    ['hello', 'challenge', 'auth-proof', 'config-stream'],
  );
});

test('FB80 fixture validator accepts only complete synthetic transcripts', () => {
  const summary = validateModernLoginFixture(syntheticFixture);
  assert.equal(summary.ok, true);
  assert.equal(summary.stages.length, 4);
  assert.throws(
    () => validateModernLoginFixture({ ...syntheticFixture, stages: syntheticFixture.stages.slice(0, 3) }),
    (error) => error.code === 'FB80_FIXTURE_INCOMPLETE',
  );
  assert.throws(
    () => validateModernLoginFixture({ ...syntheticFixture, password: 'never' }),
    (error) => error.code === 'FB80_FIXTURE_CREDENTIAL_FIELD',
  );
  assert.throws(
    () => validateModernLoginFixture({ ...syntheticFixture, containsRealCredential: true }),
    (error) => error.code === 'FB80_FIXTURE_UNSAFE',
  );
  assert.throws(
    () => createModernLoginTransport({ fixture: syntheticFixture }),
    (error) => error.code === 'FB80_CODEC_NOT_IMPLEMENTED' && error.credentialMayBeSent === false,
  );
});

test('explicit FB80 session sends no bytes without a proven codec', async () => {
  const sent = [];
  const session = new NativeSession({
    async send(frame) { sent.push(frame); },
    async nextFrame() { throw new Error('must not be called'); },
    close() {},
  }, { server: 'LiteFinance-MT5-Live', login: 12345, loginProtocol: 'fb80' });
  await assert.rejects(
    session.connectAndSync('ExamplePassword', { allowCredentialUse: true, endpointVerified: true }),
    (error) => error.code === 'FB80_FIXTURE_REQUIRED' && error.legacyFallback === false,
  );
  assert.deepEqual(sent, []);
  assert.equal(session.health().modernLogin.status, 'fixture-required');
});

test('FB80 probe/reconnect/adapter fail before opening a transport', async () => {
  let factoryCalls = 0;
  const transportFactory = async () => { factoryCalls += 1; throw new Error('must not open'); };
  await assert.rejects(
    probeNativeHello({ host: '198.51.100.10', port: 443, loginProtocol: 'fb80', transportFactory }),
    (error) => error.code === 'FB80_FIXTURE_REQUIRED',
  );
  await assert.rejects(
    connectNativeWithReconnect({
      transportFactory,
      password: 'ExamplePassword',
      sessionOptions: { server: 'LiteFinance-MT5-Live', login: 12345, loginProtocol: 'fb80' },
      authOptions: { allowCredentialUse: true, endpointVerified: true },
      sleep: async () => {},
    }),
    (error) => error.code === 'FB80_FIXTURE_REQUIRED',
  );
  const adapter = new LiteFinanceNativeAdapter({ enabled: true, login: 12345 });
  assert.equal(adapter.capabilities().loginProtocol, 'fb80');
  assert.equal(adapter.capabilities().liveLogin, 'blocked-fb80-fixture-required');
  await assert.rejects(
    adapter.connect({
      address: { host: '198.51.100.10', port: 443 },
      password: 'ExamplePassword',
      allowCredentialUse: true,
      endpointVerified: true,
      transportFactory,
    }),
    (error) => error.code === 'FB80_FIXTURE_REQUIRED',
  );
  assert.equal(factoryCalls, 0);
});

test('FB80 transport reset is retryable but never legacy fallback', () => {
  assert.deepEqual(
    classifyModernLoginTransportError(Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })),
    {
      protocol: 'fb80',
      retryable: true,
      legacyFallback: false,
      credentialMayBeSent: false,
      reason: 'transport-closed-during-fb80',
    },
  );
  assert.equal(classifyModernLoginTransportError(new Error('bad fixture')).retryable, false);
});
