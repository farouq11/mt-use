import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createClient } from './client.js';
import { MtUseError, validationError } from './errors.js';

export function encodeFrame(value) {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

export class FrameDecoder {
  constructor(onFrame, maxBytes = 8 * 1024 * 1024) {
    this.onFrame = onFrame;
    this.maxBytes = maxBytes;
    this.buffer = Buffer.alloc(0);
  }
  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length > this.maxBytes) throw validationError(`Daemon frame too large: ${length}`);
      if (this.buffer.length < 4 + length) return;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      this.onFrame(JSON.parse(body.toString('utf8')));
    }
  }
}

const now = () => Date.now();
const stamp = (value) => ({ value, received_at: now() });
const withAge = (entry) => entry ? { ...entry.value, received_at: entry.received_at, age_ms: Math.max(0, now() - entry.received_at), stale: now() - entry.received_at > 5000 } : null;

export class MtUseDaemon {
  constructor(options = {}) {
    this.socketPath = options.socketPath || process.env.MT_USE_SOCKET || path.join(process.env.XDG_RUNTIME_DIR || '/tmp', 'mt-use.sock');
    // The daemon owns the one direct broker session; its internal
    // client must never route through a daemon socket (its own stale
    // socket file could otherwise make it talk to itself).
    this.client = options.client || createClient({
      ...options,
      env: { ...(options.env || process.env), MT_USE_VIA_DAEMON: '0' },
    });
    this.mock = Boolean(options.mock ?? this.client.mock);
    this.symbols = options.symbols || ['XAUUSD'];
    this.quoteIntervalMs = Number(options.quoteIntervalMs ?? 250);
    this.stateIntervalMs = Number(options.stateIntervalMs ?? 2000);
    this.cache = { account: null, positions: null, orders: null, quotes: new Map(), candles: new Map() };
    this.clients = new Set();
    this.seq = 0;
    this.startedAt = null;
    this.lastError = null;
    this.timers = [];
    this.server = net.createServer((socket) => this.accept(socket));
  }

  async start() {
    // Listen first, then bring the broker session up in a retry loop:
    // dying on a transient login failure made the supervisor restart
    // the process, and every restart is a fresh WSS upgrade + login
    // attempt on the broker log. One process retries with backoff
    // while health reports the session state.
    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true });
    try { fs.unlinkSync(this.socketPath); } catch {}
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.socketPath, resolve);
    });
    fs.chmodSync(this.socketPath, 0o600);
    this.startedAt = now();
    this.timers.push(setInterval(() => this.refreshQuotes(), this.quoteIntervalMs));
    this.timers.push(setInterval(() => this.refreshState(), this.stateIntervalMs));
    for (const timer of this.timers) timer.unref?.();
    this.sessionLoop();
    return this.health();
  }

  async sessionLoop() {
    let delay = 3_000;
    while (!this.stopped) {
      try {
        if (!this.mock) {
          await this.client.initialize();
          await this.client.login({}, { confirm: true });
        }
        await this.refreshState().catch((error) => { this.lastError = error.message; });
        for (const symbol of this.symbols) await this.refreshQuote(symbol).catch(() => {});
        this.sessionUp = true;
        this.lastError = null;
        return;
      } catch (error) {
        this.sessionUp = false;
        this.lastError = error.message;
        const dead = error.code === 'SESSION_DEAD' || this.client?.backend?.sessionDead;
        console.log(JSON.stringify({ event: dead ? 'session_dead' : 'session_start_failed', time: Date.now(), payload: { error: error.message, retry: !dead } }));
        if (dead) return; // Cmd15 is terminal: never re-login automatically.
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 60_000);
      }
    }
  }

  async stop() {
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    for (const socket of this.clients) socket.destroy();
    await new Promise((resolve) => this.server.close(resolve));
    try { fs.unlinkSync(this.socketPath); } catch {}
    await this.client.close();
  }

  health() {
    return {
      ok: true,
      daemon: 'mt-used',
      phase: 1,
      transport: 'unix-socket-length-prefixed-json',
      mock: this.mock,
      socket: this.socketPath,
      started_at: this.startedAt,
      uptime_ms: this.startedAt ? now() - this.startedAt : 0,
      clients: this.clients.size,
      seq: this.seq,
      last_error: this.lastError,
      session_up: Boolean(this.sessionUp && this.cache.account),
      auth_method: this.client?.backend?.lastAuthMethod || null,
      account: withAge(this.cache.account),
    };
  }

  snapshot() {
    return {
      health: this.health(),
      account: withAge(this.cache.account),
      positions: this.cache.positions?.value ?? [],
      orders: this.cache.orders?.value ?? [],
      quotes: Object.fromEntries([...this.cache.quotes].map(([symbol, entry]) => [symbol, withAge(entry)])),
      state_received_at: this.cache.account?.received_at ?? null,
    };
  }

  async refreshState() {
    const [account, positions, orders] = await Promise.all([
      this.client.accountInfo(),
      this.client.positionsGet(),
      this.client.ordersGet(),
    ]);
    const changed = JSON.stringify([account, positions, orders]) !== JSON.stringify([this.cache.account?.value, this.cache.positions?.value, this.cache.orders?.value]);
    this.cache.account = stamp(account);
    this.cache.positions = stamp(positions);
    this.cache.orders = stamp(orders);
    if (changed) this.broadcast('state', this.snapshot());
    return this.snapshot();
  }

  async refreshQuote(symbol) {
    const quote = await this.client.symbolInfoTick(symbol);
    const previous = this.cache.quotes.get(symbol)?.value;
    this.cache.quotes.set(symbol, stamp(quote));
    if (!previous || previous.bid !== quote.bid || previous.ask !== quote.ask) {
      this.broadcast('tick', { symbol, quote: withAge(this.cache.quotes.get(symbol)) });
    }
    return withAge(this.cache.quotes.get(symbol));
  }

  async refreshQuotes() {
    for (const symbol of this.symbols) {
      try { await this.refreshQuote(symbol); } catch (error) { this.lastError = error.message; }
    }
  }

  broadcast(type, payload) {
    const event = { event: type, seq: ++this.seq, time: now(), payload };
    for (const socket of this.clients) {
      if (socket.subscriptions?.has(type) || socket.subscriptions?.has('*')) socket.write(encodeFrame(event));
    }
    return event;
  }

  accept(socket) {
    socket.subscriptions = new Set();
    this.clients.add(socket);
    const decoder = new FrameDecoder((message) => {
      this.handle(socket, message).catch((error) => {
        socket.write(encodeFrame({ id: message?.id ?? null, ok: false, error: { code: error.code || 'ERROR', message: error.message } }));
      });
    });
    socket.on('data', (chunk) => {
      try { decoder.push(chunk); } catch (error) {
        socket.write(encodeFrame({ id: null, ok: false, error: { code: error.code || 'BAD_FRAME', message: error.message } }));
        socket.destroy();
      }
    });
    socket.on('close', () => this.clients.delete(socket));
    socket.on('error', () => this.clients.delete(socket));
  }

  async handle(socket, message) {
    const { id, method, params = {} } = message || {};
    if (!this.sessionUp && !['health', 'snapshot', 'subscribe'].includes(method)) {
      throw new MtUseError(`Broker session is not up yet: ${this.lastError || 'starting'}`, { code: 'SESSION_NOT_UP', exitCode: 3 });
    }
    let result;
    switch (method) {
      case 'health': result = this.health(); break;
      case 'snapshot': result = this.snapshot(); break;
      case 'account.get': result = withAge(this.cache.account) || (await this.refreshState()).account; break;
      case 'positions.get': result = this.cache.positions?.value ?? (await this.refreshState()).positions; break;
      case 'orders.get': result = this.cache.orders?.value ?? (await this.refreshState()).orders; break;
      case 'quote.get': {
        const symbol = params.symbol || 'XAUUSD';
        if (!this.symbols.includes(symbol)) this.symbols.push(symbol);
        result = withAge(this.cache.quotes.get(symbol)) || await this.refreshQuote(symbol);
        break;
      }
      case 'candles.get': {
        const symbol = params.symbol || 'XAUUSD';
        const timeframe = params.timeframe || 'M15';
        const count = Number(params.count || 100);
        const key = `${symbol}:${timeframe}:${count}`;
        const cached = this.cache.candles.get(key);
        if (cached && now() - cached.received_at < Number(params.max_age_ms ?? 5000)) {
          result = { candles: cached.value, received_at: cached.received_at, age_ms: now() - cached.received_at, cached: true };
        } else {
          const candles = await this.client.candles(symbol, timeframe, count);
          this.cache.candles.set(key, stamp(candles));
          result = { candles, received_at: now(), age_ms: 0, cached: false };
        }
        break;
      }
      case 'subscribe': {
        const topics = Array.isArray(params.topics) ? params.topics : [params.topic || '*'];
        for (const topic of topics) socket.subscriptions.add(topic);
        result = { subscribed: [...socket.subscriptions], snapshot: this.snapshot() };
        break;
      }
      case 'unsubscribe': {
        const topics = Array.isArray(params.topics) ? params.topics : [params.topic || '*'];
        for (const topic of topics) socket.subscriptions.delete(topic);
        result = { subscribed: [...socket.subscriptions] };
        break;
      }
      case 'order.place': {
        if (!params.confirm || !params.allow_trading || !params.idempotency_key) {
          throw new MtUseError('Daemon trading requires confirm, allow_trading and idempotency_key.', { code: 'SAFETY_BLOCK', exitCode: 2 });
        }
        const options = { confirm: true, allowTrading: true, sl: params.sl, tp: params.tp, deviation: params.deviation, comment: params.comment, idempotencyKey: params.idempotency_key };
        if (params.type === 'buy') result = await this.client.buy(params.symbol, Number(params.volume), options);
        else if (params.type === 'sell') result = await this.client.sell(params.symbol, Number(params.volume), options);
        else if (params.type === 'pending') result = await this.client.pending(params.pending_type, params.symbol, Number(params.volume), Number(params.price), options);
        else throw validationError(`Unsupported order type: ${params.type}`);
        await this.refreshState().catch(() => {});
        break;
      }
      case 'position.close': {
        if (!params.confirm || !params.allow_trading) throw new MtUseError('Daemon trading requires confirm and allow_trading.', { code: 'SAFETY_BLOCK', exitCode: 2 });
        result = await this.client.closePosition(Number(params.ticket), { confirm: true, allowTrading: true, volume: params.volume });
        await this.refreshState().catch(() => {});
        break;
      }
      case 'order.cancel': {
        if (!params.confirm || !params.allow_trading) throw new MtUseError('Daemon trading requires confirm and allow_trading.', { code: 'SAFETY_BLOCK', exitCode: 2 });
        result = await this.client.cancelOrder(Number(params.ticket), { confirm: true, allowTrading: true });
        await this.refreshState().catch(() => {});
        break;
      }
      default: throw validationError(`Unsupported daemon method: ${method}`);
    }
    socket.write(encodeFrame({ id, ok: true, result }));
  }
}

export function createDaemon(options) { return new MtUseDaemon(options); }
