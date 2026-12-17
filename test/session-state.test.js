import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DirectBackend } from '../src/direct.js';
import { CMD } from '../src/protocol.js';
import { deviceIdPath, loadSessionState, runDir, sessionStatePath } from '../src/session-state.js';
import { initPayload } from '../src/protocol.js';
import { upgradeRequestLines, userAgent } from '../src/transport.js';

// Login payload layout (src/protocol.js loginPayload): password wchar at
// 4 (64 bytes), device ID at 212 (16 bytes), token at 744 (160 bytes).
const passwordOf = (payload) => payload.subarray(4, 68).toString('utf16le').split('\0')[0];
const deviceOf = (payload) => payload.subarray(212, 228);
const tokenOf = (payload) => payload.subarray(744, 904);

function loginFrame(fill) {
  const payload = Buffer.alloc(168);
  payload.fill(fill, 0, 160);
  payload.writeBigUInt64LE(42n, 160);
  return { status: 0, payload };
}

function harness(env, loginResponder) {
  const seen = { connectCookies: [], logins: [] };
  const sessionFactory = () => {
    const session = {
      isOpen: false,
      cookie: null,
      serverId: 1,
      async connect(cookie) {
        seen.connectCookies.push(cookie);
        session.cookie = 'wt_dtoken=rotated-cookie';
        session.isOpen = true;
      },
      async request(cmd, payload) {
        if (cmd === CMD.LOGIN) {
          seen.logins.push(payload);
          return loginResponder(payload, seen.logins.length);
        }
        return { status: 0, payload: Buffer.alloc(0) };
      },
      close() { session.isOpen = false; },
    };
    return session;
  };
  const backend = new DirectBackend({
    env,
    discovery: { resolve: async () => ({ server: 'Broker-Server', host: 'broker.example.com', port: 443, path: '/terminal' }) },
    sessionFactory,
  });
  backend.refreshSymbols = async () => [];
  backend.accountInfo = async () => ({ login: 12345, server: 'Broker-Server' });
  backend.refreshBook = async () => null;
  return { backend, seen };
}

function tempEnv(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-use-session-'));
  return {
    dir,
    env: {
      MT5_LOGIN: '12345',
      MT5_SESSION_FILE: path.join(dir, 'run', '.session.json'),
      MT5_DEVICE_ID_FILE: path.join(dir, 'run', '.device-id'),
      ...extra,
    },
  };
}

test('password login once, then restart resumes token+cookie+device without password', async () => {
  const { env } = tempEnv({ MT5_PASSWORD: 'secret' });
  const first = harness(env, () => loginFrame(0x11));
  await first.backend.login();
  assert.equal(first.seen.logins.length, 1);
  assert.equal(passwordOf(first.seen.logins[0]), 'secret');
  const device = deviceOf(first.seen.logins[0]);
  await first.backend.close();

  const state = loadSessionState(env, 'Broker-Server', 12345);
  assert.ok(state?.token, 'session token persisted');
  assert.equal(fs.statSync(env.MT5_SESSION_FILE).mode & 0o777, 0o600);

  // Restart: no password in env at all. Must resume, not re-login.
  const { MT5_PASSWORD, ...noPasswordEnv } = env;
  const second = harness(noPasswordEnv, () => loginFrame(0x22));
  await second.backend.login();
  assert.equal(second.seen.connectCookies[0], 'wt_dtoken=rotated-cookie');
  assert.equal(second.seen.logins.length, 1);
  assert.equal(passwordOf(second.seen.logins[0]), '', 'resume must not send the password');
  assert.ok(tokenOf(second.seen.logins[0]).every((b) => b === 0x11), 'stored token sent');
  assert.ok(deviceOf(second.seen.logins[0]).equals(device), 'same device identity across restarts');
  await second.backend.close();

  const rotated = loadSessionState(env, 'Broker-Server', 12345);
  assert.ok(rotated.token.every((b) => b === 0x22), 'rotated token persisted for the next restart');
});

test('explicit token rejection falls back to exactly one password login', async () => {
  const { env } = tempEnv({ MT5_PASSWORD: 'secret' });
  const first = harness(env, () => loginFrame(0x11));
  await first.backend.login();
  await first.backend.close();

  const second = harness(env, (payload, attempt) => (
    attempt === 1 ? { status: 5, payload: Buffer.alloc(0) } : loginFrame(0x33)
  ));
  await second.backend.login();
  assert.equal(second.seen.logins.length, 2);
  assert.equal(passwordOf(second.seen.logins[0]), '');
  assert.equal(passwordOf(second.seen.logins[1]), 'secret');
});

test('token resume timeout does not fall back to password login', async () => {
  const { env } = tempEnv({ MT5_PASSWORD: 'secret' });
  const first = harness(env, () => loginFrame(0x11));
  await first.backend.login();
  await first.backend.close();

  const second = harness(env, () => null); // timeout frame
  await assert.rejects(second.backend.login(), /password login not attempted/);
  assert.equal(second.seen.logins.length, 1, 'no fresh password login on transport failure');
});

test('close keeps the session resumable, explicit logout forgets it', async () => {
  const { env } = tempEnv({ MT5_PASSWORD: 'secret' });
  const first = harness(env, () => loginFrame(0x11));
  await first.backend.login();
  await first.backend.shutdown();
  assert.ok(loadSessionState(env, 'Broker-Server', 12345)?.token, 'shutdown must not forget the session');

  const second = harness(env, () => loginFrame(0x22));
  await second.backend.login();
  await second.backend.logout();
  assert.equal(loadSessionState(env, 'Broker-Server', 12345), null, 'logout forgets the session');
});

test('resume state paths anchor to the package run dir, not the CWD', () => {
  const before = process.cwd();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-use-cwd-'));
  try {
    process.chdir(elsewhere);
    const session = sessionStatePath({}, 'Broker-Server', 12345);
    const device = deviceIdPath({}, 'Broker-Server', 12345);
    assert.ok(path.isAbsolute(session), 'session path is absolute');
    assert.equal(path.dirname(session), path.dirname(device), 'session and device share one run dir');
    assert.notEqual(path.dirname(session), path.join(elsewhere, 'run'), 'CWD does not move the state');
    assert.equal(runDir({ MT_USE_RUN_DIR: '/tmp/fixed-run' }), '/tmp/fixed-run', 'MT_USE_RUN_DIR wins');
    assert.equal(sessionStatePath({ MT_USE_RUN_DIR: '/tmp/fixed-run' }, 'Broker-Server', 12345),
      path.join('/tmp/fixed-run', '.session-Broker-Server-12345.json'));
  } finally {
    process.chdir(before);
  }
});

test('cmd 29 init payload mirrors the login layout up to the URL field', () => {
  const deviceId = Buffer.alloc(16, 7);
  const payload = initPayload({ password: 'secret', deviceId });
  assert.equal(payload.length, 744);
  assert.equal(payload.subarray(4, 68).toString('utf16le').split('\0')[0], 'secret');
  assert.deepEqual(payload.subarray(196, 212), deviceId);
  const resumed = initPayload({ password: '', deviceId });
  assert.equal(resumed.subarray(4, 68).toString('utf16le').split('\0')[0], '');
});

test('WSS upgrade matches Chrome exactly: header set and order', () => {
  const lines = upgradeRequestLines(
    { host: 'terminal.example.com', port: 443, path: '/terminal' }, 'dGhlIHNhbXBsZSBub25jZQ==', 'wt_dtoken=abc', {},
  );
  assert.deepEqual(lines, [
    'GET /terminal HTTP/1.1',
    'Host: terminal.example.com',
    'Connection: Upgrade',
    'Pragma: no-cache',
    'Cache-Control: no-cache',
    'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Upgrade: websocket',
    'Origin: https://terminal.example.com',
    'Sec-WebSocket-Version: 13',
    'Accept-Encoding: gzip, deflate, br, zstd',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits',
    'Cookie: wt_dtoken=abc',
  ]);
  const head = lines.join('\r\n');
  assert.doesNotMatch(head, /mt-use|direct-protocol|Referer|Accept-Language|Sec-CH-UA|Sec-Fetch/);
  assert.equal(userAgent({ MT_USE_USER_AGENT: 'Custom/1.0' }), 'Custom/1.0', 'env override wins');
});
