import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MtUseDaemonClient } from './daemon-client.js';
import { runDir } from './session-state.js';
import { unsupportedError, validationError } from './errors.js';
import { timeframeName } from './constants.js';

// Backend that routes every call through the long-lived daemon instead
// of opening a fresh WSS connection per process. A one-shot CLI run on
// the direct backend performs a connect + LOGIN frame every time; the
// daemon holds ONE broker session (one login, token-resumed across
// restarts) and CLI/SDK calls become local socket RPCs with no broker
// login at all. Once a daemon socket is chosen there is deliberately
// NO fallback to the direct backend: a silent fallback would create a
// second concurrent broker session — the multi-device pattern prop
// analytics reject. Unsupported daemon operations fail with a
// structured UNSUPPORTED error instead.

export function discoverDaemonSocket(env = process.env) {
  if (env.MT_USE_SOCKET) return env.MT_USE_SOCKET;
  const candidates = [];
  try {
    for (const name of fs.readdirSync(runDir(env))) {
      if (/^mtused-.*\.sock$/.test(name)) candidates.push(path.join(runDir(env), name));
    }
  } catch { /* no run dir yet */ }
  candidates.push(path.join(env.XDG_RUNTIME_DIR || '/tmp', 'mt-use.sock'));
  candidates.push('/tmp/mt-use.sock');
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isSocket()) return candidate;
    } catch { /* keep looking */ }
  }
  return null;
}

// Hyphenated: the Go daemon's validatePlaceOrderType keys are
// 'buy-limit' etc. Underscored names were rejected as
// "invalid pending order" before any network call (2026-12-17 NY:
// gold Buy Limit 3669.004 via CLI failed twice, no order placed).
const PENDING_TYPES = {
  2: 'buy-limit', 3: 'sell-limit', 4: 'buy-stop', 5: 'sell-stop',
  6: 'buy-stop-limit', 7: 'sell-stop-limit',
};

export class DaemonBackend {
  constructor({ env = process.env, socketPath } = {}) {
    this.env = env;
    this.socketPath = socketPath || discoverDaemonSocket(env);
    if (!this.socketPath) throw validationError('No mt-use daemon socket found.');
    this.client = new MtUseDaemonClient({ socketPath: this.socketPath });
    this.viaDaemon = true;
  }

  async health() { return this.client.request('health'); }
  async snapshot(refresh = false) { return this.client.request('snapshot', { refresh }); }

  async initialize() {
    const health = await this.health();
    return {
      connected: Boolean(health.session_up ?? health.ok),
      logged_in: Boolean(health.session_up ?? health.ok),
      auth_method: health.auth_method || null,
      via_daemon: true,
      socket: this.socketPath,
      session_error: health.session_error || '',
    };
  }

  // The daemon already holds the one broker login; "login" here only
  // verifies that session and reports how it authenticated. It never
  // opens a second broker connection.
  async login() {
    const info = await this.initialize();
    if (!info.logged_in) {
      throw validationError(`Daemon broker session is not up: ${info.session_error || 'starting'}`);
    }
    const snap = await this.snapshot();
    return { ...info, account: snap.account || null };
  }

  async terminal_info() {
    const info = await this.initialize();
    return { ...info, protocol: 'daemon', name: 'mt-use daemon' };
  }

  async version() {
    const health = await this.health();
    return { client: 'mt-use daemon', implementation: health.implementation || 'go', protocol: 'daemon' };
  }

  async last_error() { return null; }

  async account_info() {
    const snap = await this.snapshot();
    return snap.account || null;
  }

  async positions_get(params = {}) {
    const snap = await this.snapshot();
    return filterBook(snap.positions || [], params);
  }

  async positions_total() { return (await this.positions_get()).length; }

  async orders_get(params = {}) {
    const snap = await this.snapshot();
    return filterBook(snap.orders || [], params);
  }

  async orders_total() { return (await this.orders_get()).length; }

  async symbol_info_tick(params = {}) {
    return this.client.request('quote.get', { symbol: params.symbol || 'XAUUSD' });
  }

  async symbol_select(params = {}) {
    await this.client.request('subscribe', { topics: ['*'] });
    return { symbol: params.symbol || 'XAUUSD', selected: true, via_daemon: true };
  }

  async symbol_info(params = {}) {
    return this.client.request('symbol.info', { symbol: params.symbol || 'XAUUSD' });
  }

  async symbols_total() { throw unsupportedError('symbols_total via daemon (use symbol_info)'); }
  async symbols_get() { throw unsupportedError('symbols_get via daemon (use symbol_info)'); }

  async copy_rates_from_pos(params = {}) {
    return this.client.request('candles.get', {
      symbol: params.symbol || 'XAUUSD',
      // client.rates() normalizes to the numeric MT5 code; the daemon RPC
      // expects the name. Passing the number through made the Go daemon
      // silently fall back to M15 for every CLI candles request.
      timeframe: timeframeName(params.timeframe ?? 'M15'),
      count: params.count || 100,
    });
  }

  async copy_rates_from(params = {}) { return this.copy_rates_from_pos(params); }
  async copy_rates_range(params = {}) { return this.copy_rates_from_pos(params); }
  async copy_ticks_from() { throw unsupportedError('historical copy_ticks_from'); }
  async copy_ticks_range() { throw unsupportedError('historical copy_ticks_range'); }
  async market_book_add() { throw unsupportedError('market_book_add'); }
  async market_book_get() { throw unsupportedError('market_book_get'); }
  async market_book_release() { throw unsupportedError('market_book_release'); }
  async order_calc_margin() { throw unsupportedError('order_calc_margin'); }
  async order_calc_profit() { throw unsupportedError('order_calc_profit'); }
  async order_check() { throw unsupportedError('server-side order_check'); }
  async history_orders_get() { throw unsupportedError('history via daemon (daemon has no history RPC yet)'); }
  async history_deals_get() { throw unsupportedError('history via daemon (daemon has no history RPC yet)'); }
  async history_orders_total() { throw unsupportedError('history via daemon (daemon has no history RPC yet)'); }
  async history_deals_total() { throw unsupportedError('history via daemon (daemon has no history RPC yet)'); }

  async order_send(params = {}) {
    const input = params.request || params;
    const action = Number(input.action);
    const key = String(input.comment || '').startsWith('mt-use:')
      ? String(input.comment).slice('mt-use:'.length)
      : crypto.randomUUID();
    const trading = { confirm: true, allow_trading: true, idempotency_key: key };
    if (action === 10) throw unsupportedError('true close-by (TRADE_ACTION_CLOSE_BY)');
    if (action === 1 || action === 3) {
      if (input.position) {
        return this.client.request('position.close', {
          ...trading, ticket: Number(input.position), volume: Number(input.volume || 0),
        });
      }
      return this.client.request('order.place', {
        ...trading,
        type: Number(input.type) === 1 ? 'sell' : 'buy',
        symbol: input.symbol, volume: Number(input.volume),
        price: Number(input.price || 0), sl: Number(input.sl || 0), tp: Number(input.tp || 0),
        deviation: Number(input.deviation || 0), comment: input.comment || '',
      });
    }
    if (action === 5) {
      const pendingType = PENDING_TYPES[Number(input.type)];
      if (!pendingType) throw validationError(`Unsupported pending order type: ${input.type}`);
      return this.client.request('order.place', {
        ...trading, type: 'pending', pending_type: pendingType,
        symbol: input.symbol, volume: Number(input.volume),
        price: Number(input.price || 0), sl: Number(input.sl || 0), tp: Number(input.tp || 0),
        deviation: Number(input.deviation || 0), comment: input.comment || '',
      });
    }
    if (action === 6) {
      return this.client.request('position.modify', {
        ...trading, ticket: Number(input.position), sl: Number(input.sl || 0), tp: Number(input.tp || 0),
      });
    }
    if (action === 8) {
      return this.client.request('order.cancel', { ...trading, ticket: Number(input.order) });
    }
    throw unsupportedError(`trade action ${action} via daemon`);
  }

  // Closing the CLI must never log the shared daemon session out or
  // shut the daemon down: it only drops the local socket.
  async shutdown() { this.client.close(); return { shutdown: false, via_daemon: true }; }
  async close() { this.client.close(); }
  async logout() {
    throw unsupportedError('logout via daemon (would kill the shared session; stop the daemon explicitly instead)');
  }
}

function filterBook(rows, params = {}) {
  let out = rows;
  if (params.symbol) out = out.filter((row) => row.symbol === params.symbol);
  if (params.ticket) out = out.filter((row) => Number(row.ticket) === Number(params.ticket));
  return out;
}
