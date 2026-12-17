import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { DaemonBackend, discoverDaemonSocket } from '../src/daemon-backend.js';
import { MtUseClient } from '../src/client.js';
import { encodeFrame, FrameDecoder } from '../src/daemon.js';

function fakeDaemon(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-use-daemon-'));
  const socketPath = path.join(dir, 'mtused-test.sock');
  const seen = [];
  const server = net.createServer((socket) => {
    const decoder = new FrameDecoder((message) => {
      seen.push(message);
      let result;
      if (message.method === 'health') result = { ok: true, session_up: true, auth_method: 'token', implementation: 'go' };
      else if (message.method === 'snapshot') result = { account: { login: 12345, server: 'Broker-Server' }, positions: [{ ticket: 7, symbol: 'XAUUSD' }], orders: [] };
      else if (message.method === 'quote.get') result = { symbol: message.params.symbol, bid: 1, ask: 2 };
      else if (message.method === 'order.place') result = { retcode: 10009 };
      else if (message.method === 'position.close') result = { retcode: 10009 };
      else result = {};
      socket.write(encodeFrame({ id: message.id, ok: true, result }));
    });
    socket.on('data', (chunk) => decoder.push(chunk));
  });
  return new Promise((resolve) => {
    server.listen(socketPath, () => {
      t.after(() => server.close());
      resolve({ dir, socketPath, seen });
    });
  });
}

test('daemon backend routes calls over the socket with no direct connection', async (t) => {
  const { socketPath, seen } = await fakeDaemon(t);
  const backend = new DaemonBackend({ env: {}, socketPath });
  const login = await backend.login();
  assert.equal(login.auth_method, 'token');
  assert.equal(login.account.login, 12345);
  assert.deepEqual(await backend.positions_get(), [{ ticket: 7, symbol: 'XAUUSD' }]);
  const placed = await backend.order_send({ request: { action: 1, type: 0, symbol: 'XAUUSD', volume: 0.01, sl: 1, comment: 'mt-use:key-1' } });
  assert.equal(placed.retcode, 10009);
  const place = seen.find((m) => m.method === 'order.place');
  assert.equal(place.params.idempotency_key, 'key-1');
  assert.equal(place.params.confirm, true);
  await assert.rejects(backend.history_orders_get(), (error) => error.code === 'UNSUPPORTED');
  await assert.rejects(backend.logout(), (error) => error.code === 'UNSUPPORTED');
  backend.close();
});

test('daemon backend sends hyphenated pending_type names the Go daemon accepts', async (t) => {
  const { socketPath, seen } = await fakeDaemon(t);
  const backend = new DaemonBackend({ env: {}, socketPath });
  // Regression 2026-12-17 NY: CLI pending buy-limit XAUUSDm 3669.004 was
  // forwarded as pending_type 'buy_limit' and the Go daemon rejected it
  // ("invalid pending order") before any network call; no order placed.
  for (const type of [2, 3, 4, 5, 6, 7]) {
    await backend.order_send({ request: { action: 5, type, symbol: 'XAUUSDm', volume: 0.01, price: 3669.004, sl: 3667.339, tp: 3675.065, comment: '' } });
  }
  const sent = seen.filter((m) => m.method === 'order.place').map((m) => m.params.pending_type);
  assert.deepEqual(sent, ['buy-limit', 'sell-limit', 'buy-stop', 'sell-stop', 'buy-stop-limit', 'sell-stop-limit']);
  assert.ok(seen.filter((m) => m.method === 'order.place').every((m) => m.params.type === 'pending'));
  backend.client.close();
});

test('client selects the daemon backend when a socket exists', async (t) => {
  const { dir, socketPath } = await fakeDaemon(t);
  assert.equal(discoverDaemonSocket({ MT_USE_RUN_DIR: dir }), socketPath);
  const client = new MtUseClient({ env: { MT_USE_RUN_DIR: dir, MT5_LOGIN: '12345', MT5_SERVER: 'Broker-Server' } });
  assert.equal(client.backend.viaDaemon, true);
  const info = await client.login({}, { confirm: true });
  assert.equal(info.auth_method, 'token');
  await client.close();
});

test('SOCKS5 tunnel sends a domain target (remote DNS)', async (t) => {
  const { openProxyTunnel, proxyForHost } = await import('../src/transport.js');
  let target = null;
  const server = net.createServer((socket) => {
    let stage = 0;
    socket.on('data', (chunk) => {
      if (stage === 0) {
        stage = 1;
        socket.write(Buffer.from([5, 0]));
        return;
      }
      const hostLength = chunk[4];
      target = chunk.subarray(5, 5 + hostLength).toString();
      socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0x1f, 0x90]));
      socket.write('tunneled');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const proxy = proxyForHost({ MT_USE_PROXY: `socks5h://127.0.0.1:${server.address().port}` }, 'terminal.example.com');
  const socket = await openProxyTunnel(proxy, 'terminal.example.com', 443, 5_000);
  const received = await new Promise((resolve) => socket.once('data', (chunk) => resolve(chunk.toString())));
  assert.equal(target, 'terminal.example.com');
  assert.equal(received, 'tunneled');
  socket.destroy();
});

test('permessage-deflate messages inflate back to the original frame', async () => {
  const { WssTransport } = await import('../src/transport.js');
  const transport = new WssTransport({ host: 'x', port: 443, path: '/terminal' });
  const original = Buffer.from('mt5 frame payload '.repeat(20));
  // RFC 7692 sender: raw deflate with Z_SYNC_FLUSH, last 4 bytes stripped.
  const deflated = await new Promise((resolve, reject) => {
    const deflater = zlib.createDeflateRaw();
    const chunks = [];
    deflater.on('data', (chunk) => chunks.push(chunk));
    deflater.on('error', reject);
    deflater.write(original, () => deflater.flush(zlib.constants.Z_SYNC_FLUSH, () => resolve(Buffer.concat(chunks))));
  });
  const stripped = deflated.subarray(0, deflated.length - 4);
  const received = [];
  transport.onMessage = (message) => received.push(message);
  // Single-frame binary message with RSV1 set, unmasked (server side).
  const header = Buffer.alloc(2);
  header[0] = 0x80 | 0x40 | 0x2;
  header[1] = stripped.length;
  transport.consume(Buffer.concat([header, stripped]));
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], original);
});

test('daemon backend sends timeframe names, not numeric MT5 codes', async (t) => {
  const { socketPath, seen } = await fakeDaemon(t);
  const backend = new DaemonBackend({ env: {}, socketPath });
  // client.rates() normalizes 'M1' to code 1 before the backend; the daemon
  // RPC expects the name and used to fall back to M15 silently.
  await backend.copy_rates_from_pos({ symbol: 'XAUUSDm', timeframe: 1, count: 5 });
  await backend.copy_rates_from_pos({ symbol: 'XAUUSDm', timeframe: 16388, count: 5 });
  await backend.copy_rates_from_pos({ symbol: 'XAUUSDm', timeframe: 'M3', count: 5 });
  const sent = seen.filter((m) => m.method === 'candles.get').map((m) => m.params.timeframe);
  assert.deepEqual(sent, ['M1', 'H4', 'M3']);
  await assert.rejects(
    () => backend.copy_rates_from_pos({ symbol: 'XAUUSDm', timeframe: 999, count: 5 }),
    (error) => error.code === 'VALIDATION_ERROR',
  );
  backend.client.close();
});
