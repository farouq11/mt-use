import { AuthState } from './auth.js';
import { loadSessionState, usableToken } from './session-state.js';
import { Discovery } from './discovery.js';
import { MtUseError, unsupportedError, validationError } from './errors.js';
import {
  CMD, PROTOCOL_ACTION, initPayload, loginPayload, parseTicks, parseTradeResult,
  parseTradeTransactions,
} from './protocol.js';
import { Mt5Session } from './transport.js';
import { fetchAccount, fetchHistory, fetchTradingSnapshot, summarizeAccount } from './operations/account.js';
import { fetchCandles } from './operations/market.js';
import { fetchSymbolInfos, fetchSymbols, subscribeSymbols } from './operations/symbols.js';
import { sendTrade } from './operations/trading.js';
import { ORDER_FILLING, ORDER_TIME, TIMEFRAMES, timeframeValue } from './constants.js';

function toEpochSeconds(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'number') return Math.floor(value > 1e12 ? value / 1000 : value);
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw validationError(`Invalid date: ${value}`);
  return Math.floor(parsed / 1000);
}

function wildcardFilter(items, group) {
  if (!group) return items;
  const pattern = new RegExp(`^${String(group).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`, 'i');
  return items.filter((item) => pattern.test(item.name || item.symbol || ''));
}

export class DirectBackend {
  constructor({ env = process.env, home, timeoutMs = 15_000, discovery, sessionFactory } = {}) {
    this.env = env;
    this.timeoutMs = timeoutMs;
    this.auth = new AuthState(env);
    this.discovery = discovery || new Discovery({ env, home });
    this.sessionFactory = sessionFactory || ((endpoint, options) => new Mt5Session(endpoint, options));
    this.endpoint = null;
    this.session = null;
    this.loggedIn = false;
    this.symbols = [];
    this.symbolMap = new Map();
    this.taMap = new Map();
    this.symbolInfos = new Map();
    this.latestTicks = new Map();
    this.tickWaiters = new Map();
    this.positions = new Map();
    this.orders = new Map();
    this.bookSeeded = false;
    this.leverage = 0;
    this.lastError = { code: 0, message: 'ok' };
    this.heartbeatTimer = null;
    this.heartbeatFailures = 0;
    this.reconnecting = null;
    this.serverTimeOffset = null;
  }

  async initialize(params = {}) {
    if (this.session?.isOpen) return this.connectionInfo();
    // Pin the broker host that minted the persisted token: resuming on
    // a different announced host risks a token rejection, and a
    // rejection forces the one password login we exist to avoid.
    let preferredHost = params.host;
    if (!preferredHost && !params.endpoint && !this.env.MT5_HOST && !this.env.MT5_ENDPOINT) {
      const login = this.auth.configuredLogin(params);
      const serverName = params.server || this.env.MT5_SERVER || '';
      if (login && serverName) {
        preferredHost = loadSessionState(this.env, serverName, login)?.host || undefined;
      }
    }
    this.endpoint = await this.discovery.resolve({
      server: params.server,
      host: preferredHost,
      endpoint: params.endpoint,
    });
    // Load the persisted resume identity (token/cookie/device) before
    // connecting, so the WSS upgrade carries the stored wt_dtoken and
    // login resumes the previous session instead of a fresh password
    // login on a fresh device.
    const login = this.auth.configuredLogin(params);
    if (login) this.auth.loadPersisted(this.endpoint.server, login);
    this.session = this.sessionFactory(this.endpoint, {
      timeoutMs: this.timeoutMs,
      env: this.env,
      onFrame: (frame) => this.dispatch(frame),
    });
    this.initSent = false;
    await this.session.connect(this.auth.cookie);
    this.auth.cookie = this.session.cookie;
    if (usableToken(this.auth.token)) this.auth.persist();
    return this.connectionInfo();
  }

  connectionInfo() {
    return {
      connected: Boolean(this.session?.isOpen),
      logged_in: this.loggedIn,
      // How the current session authenticated: 'token' means the stored
      // session resumed (no new password login on the broker log),
      // 'password' means a fresh login happened. Surfaced so login
      // churn is provable instead of guessed.
      auth_method: this.lastAuthMethod || null,
      login: this.auth.loginId || this.auth.configuredLogin() || null,
      server: this.endpoint?.server || this.env.MT5_SERVER || null,
      host: this.endpoint?.host || null,
      port: this.endpoint?.port || null,
      server_id: this.session?.serverId || null,
      protocol: 'direct-wss',
    };
  }

  dispatch(frame) {
    if (frame.cmd === CMD.LOGIN_STATUS) {
      // Cmd 15 login-status push: state 0 is the healthy notification
      // sent during successful login (verified live on Exness demo);
      // only a nonzero state is forced logout/session expiry.
      const state = frame.payload?.length >= 4 ? frame.payload.readUInt32LE(0) : null;
      if (state === 0) return;
      this.sessionDead = true;
      this.loggedIn = false;
      this.lastError = { code: 'SESSION_DEAD', message: 'server forced logout (cmd 15); not re-logging in automatically' };
      this.stopHeartbeat();
      this.session?.close();
      return;
    }
    if (frame.cmd === CMD.TICK) {
      for (const tick of parseTicks(frame.payload, this.taMap)) {
        tick.received_at = Date.now();
        this.latestTicks.set(tick.symbol, tick);
        const waiters = this.tickWaiters.get(tick.symbol) || [];
        this.tickWaiters.delete(tick.symbol);
        waiters.forEach((resolve) => resolve(tick));
      }
    } else if (frame.cmd === CMD.TRADE_TRANSACTION) {
      for (const event of parseTradeTransactions(frame.payload, this.leverage)) {
        if (event.position) {
          if (event.position_removed) this.positions.delete(event.position.ticket);
          else this.positions.set(event.position.ticket, event.position);
        }
        if (event.order) {
          const order = event.order;
          if ([0, 1, 3].includes(order.state) && order.type >= 2) this.orders.set(order.ticket, order);
          else this.orders.delete(order.ticket);
        }
      }
    } else if (frame.cmd === CMD.TRADE_RESULT) {
      // Session queue/waiters own final trade results; parsing here only
      // validates that pushed reports are recognizable.
      parseTradeResult(frame.payload, true);
    }
  }

  // Resume with the stored token first. The password is used exactly
  // once when there is no token, or when the server explicitly rejects
  // the token (expired/revoked). A timeout/transport error is NOT a
  // rejection and must not turn into a fresh password login.
  // Cmd 29 pre-login init, sent once per connection exactly like the
  // web terminal: with the entered password on a password login, with
  // an empty password on a token resume. Best-effort: the server
  // accepts cmd 28 without it, so an INIT failure never blocks or
  // reroutes authentication.
  async sendInit(withPassword) {
    if (this.initSent) return;
    this.initSent = true;
    try {
      await this.session.request(CMD.INIT, initPayload({
        password: withPassword ? this.auth.password() : '',
        deviceId: this.auth.deviceId,
      }), { timeoutMs: Math.min(this.timeoutMs, 5_000), allowTimeoutNull: true, operation: 'MT5 session init' });
    } catch { /* proceed to login; INIT is a mirror, not a gate */ }
  }

  async authenticate(login) {
    const resuming = usableToken(this.auth.token) && this.auth.loginId === login;
    await this.sendInit(!resuming);
    if (resuming) {
      const frame = await this.session.request(CMD.LOGIN, loginPayload({
        login,
        token: this.auth.token,
        um: this.auth.um,
        deviceId: this.auth.deviceId,
        host: this.endpoint.host,
      }), { timeoutMs: this.timeoutMs, allowTimeoutNull: true, operation: 'MT5 session resume' });
      if (frame?.status === 0) {
        this.auth.cookie = this.session.cookie;
        this.auth.acceptLogin(login, this.endpoint.server, frame.payload, this.endpoint.host);
        this.loggedIn = true;
        this.lastAuthMethod = 'token';
        return 'token';
      }
      if (!frame) {
        throw new MtUseError('MT5 session resume timed out; password login not attempted.', {
          code: 'SESSION_RESUME_TIMEOUT', exitCode: 3,
        });
      }
      this.auth.token = null;
      this.auth.um = 0n;
    }
    const password = this.auth.password();
    const frame = await this.session.request(CMD.LOGIN, loginPayload({
      login,
      password,
      deviceId: this.auth.deviceId,
      host: this.endpoint.host,
    }), { timeoutMs: this.timeoutMs, allowTimeoutNull: true, operation: 'MT5 login' });
    if (!frame || frame.status !== 0) {
      this.lastError = { code: frame?.status ?? 'timeout', message: 'login failed' };
      throw new MtUseError(`MT5 direct login failed (status=${frame?.status ?? 'timeout'}).`, {
        code: 'LOGIN_FAILED', exitCode: 3,
      });
    }
    this.auth.cookie = this.session.cookie;
    this.auth.acceptLogin(login, this.endpoint.server, frame.payload, this.endpoint.host);
    this.loggedIn = true;
    this.lastAuthMethod = 'password';
    return 'password';
  }

  async login(params = {}) {
    if (this.sessionDead) throw new MtUseError(this.lastError?.message || 'server forced logout (cmd 15); not re-logging in automatically', { code: 'SESSION_DEAD', exitCode: 3 });
    await this.initialize(params);
    const login = this.auth.configuredLogin(params);
    if (!login) throw validationError('MT5_LOGIN is required for direct login.');
    if (!this.auth.deviceId) this.auth.loadPersisted(this.endpoint.server, login);
    await this.authenticate(login);
    await this.refreshSymbols();
    const account = await this.accountInfo();
    return { ...this.connectionInfo(), account };
  }

  async ensureLoggedIn(params = {}) {
    if (this.sessionDead) throw new MtUseError(this.lastError?.message || 'server forced logout (cmd 15); not re-logging in automatically', { code: 'SESSION_DEAD', exitCode: 3 });
    if (this.loggedIn && this.session?.isOpen) return;
    await this.initialize(params);
    const login = this.auth.configuredLogin(params) || this.auth.loginId;
    if (!login) throw validationError('MT5_LOGIN is required for direct login.');
    if (!this.auth.deviceId) this.auth.loadPersisted(this.endpoint.server, login);
    await this.authenticate(login);
    await this.refreshSymbols();
    await this.refreshBook();
  }

  async reconnect() {
    if (this.sessionDead) throw new MtUseError(this.lastError?.message || 'server forced logout (cmd 15); not re-logging in automatically', { code: 'SESSION_DEAD', exitCode: 3 });
    if (this.reconnecting) return this.reconnecting;
    this.reconnecting = (async () => {
      const endpoint = this.endpoint;
      const login = this.auth.loginId || this.auth.configuredLogin();
      this.session?.close();
      this.session = null;
      this.loggedIn = false;
      this.bookSeeded = false;
      if (endpoint && login) {
        this.endpoint = endpoint;
        this.session = this.sessionFactory(endpoint, {
          timeoutMs: this.timeoutMs,
          env: this.env,
          onFrame: (frame) => this.dispatch(frame),
        });
        this.initSent = false;
        await this.session.connect(this.auth.cookie);
        this.auth.cookie = this.session.cookie;
        if (usableToken(this.auth.token)) this.auth.persist();
        await this.authenticate(login);
        await this.refreshSymbols();
        await this.refreshBook();
        return this.connectionInfo();
      }
      return this.login({ login });
    })();
    try { return await this.reconnecting; } finally { this.reconnecting = null;
    this.serverTimeOffset = null; }
  }

  startHeartbeat(intervalMs = 30_000, { autoReconnect = false } = {}) {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(async () => {
      try {
        const frame = await this.ping();
        if (!frame) throw new Error('ping timeout');
        this.heartbeatFailures = 0;
      } catch {
        this.heartbeatFailures += 1;
        if (autoReconnect && !this.sessionDead && this.heartbeatFailures >= 2) {
          this.heartbeatFailures = 0;
          await this.reconnect().catch(() => {});
        }
      }
    }, intervalMs);
    this.heartbeatTimer.unref?.();
    return { heartbeat: true, interval_ms: intervalMs, auto_reconnect: autoReconnect };
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  async ping() {
    await this.initialize();
    return this.session.request(CMD.PING, Buffer.alloc(0), { timeoutMs: 5_000, allowTimeoutNull: true, operation: 'MT5 ping' });
  }

  async logout() {
    this.stopHeartbeat();
    if (this.session?.isOpen) {
      await this.session.request(CMD.LOGOUT, Buffer.alloc(0), { timeoutMs: 3_000, allowTimeoutNull: true, operation: 'MT5 logout' }).catch(() => null);
    }
    // Explicit logout forgets the resume state: the next start is a real
    // password login, like logging out of a human terminal.
    this.auth.forgetPersisted();
    this.session?.close();
    this.session = null;
    this.loggedIn = false;
    this.bookSeeded = false;
    return { connected: false, logged_in: false };
  }

  // Shutdown/close is closing the terminal, not logging out: the
  // persisted token/cookie/device stay valid for the next start.
  async shutdown() {
    await this.close();
    return { connected: false, logged_in: false };
  }
  async close() {
    this.stopHeartbeat();
    this.auth.persist();
    this.session?.close();
    this.session = null;
    this.loggedIn = false;
  }

  async version() {
    return { client: 'mt-use direct-wss', protocol: 'mt5-webterminal-wss', build: this.endpoint?.build || null };
  }

  async last_error() { return this.lastError; }

  async terminal_info() {
    return {
      ...this.connectionInfo(),
      name: 'mt-use direct protocol client',
      company: '',
      language: 'Node.js',
      trade_allowed: this.loggedIn,
    };
  }

  async account_info() { return this.accountInfo(); }
  async accountInfo() {
    await this.ensureLoggedIn();
    const account = await fetchAccount(this.session, this.auth.loginId);
    if (!account) throw new MtUseError('MT5 account record was not returned.', { code: 'ACCOUNT_UNAVAILABLE', exitCode: 3 });
    account.login = this.auth.loginId;
    account.server = account.server || this.endpoint.server;
    this.leverage = account.leverage || this.leverage;
    if (!this.bookSeeded) await this.refreshBook();
    return summarizeAccount(account, [...this.positions.values()]);
  }

  async refreshSymbols() {
    this.symbols = await fetchSymbols(this.session);
    this.symbolMap = new Map(this.symbols.map((s) => [s.name, s]));
    this.taMap = new Map(this.symbols.map((s) => [s.ta, s]));
    return this.symbols;
  }

  async ensureSymbols() {
    await this.ensureLoggedIn();
    if (!this.symbols.length) await this.refreshSymbols();
  }

  async symbols_total() {
    await this.ensureSymbols();
    return this.symbols.length;
  }

  async symbols_get(params = {}) {
    await this.ensureSymbols();
    return wildcardFilter(this.symbols, params.group).map((s) => ({ ...s }));
  }

  async symbol_info(params = {}) {
    await this.ensureSymbols();
    const symbol = this.symbolMap.get(params.symbol);
    if (!symbol) throw validationError(`Unknown symbol: ${params.symbol}`);
    if (!this.symbolInfos.has(symbol.name)) {
      const infos = await fetchSymbolInfos(this.session, [symbol]);
      if (infos[symbol.name]) this.symbolInfos.set(symbol.name, infos[symbol.name]);
    }
    const info = this.symbolInfos.get(symbol.name);
    if (!info) throw new MtUseError(`Symbol specification unavailable: ${symbol.name}`, { code: 'SYMBOL_INFO_UNAVAILABLE', exitCode: 3 });
    return { ...info };
  }

  async symbol_select(params = {}) {
    await this.ensureSymbols();
    const symbol = this.symbolMap.get(params.symbol);
    if (!symbol) throw validationError(`Unknown symbol: ${params.symbol}`);
    if (params.enable === false) throw unsupportedError('symbol_select unsubscribe');
    await fetchSymbolInfos(this.session, [symbol]);
    subscribeSymbols(this.session, [symbol]);
    return { symbol: symbol.name, selected: true, subscribed: true };
  }

  async symbol_info_tick(params = {}) {
    await this.ensureSymbols();
    const symbol = this.symbolMap.get(params.symbol);
    if (!symbol) throw validationError(`Unknown symbol: ${params.symbol}`);
    await this.symbol_info(params);
    subscribeSymbols(this.session, [symbol]);
    const cached = this.latestTicks.get(symbol.name);
    if (cached && Date.now() - (cached.received_at || 0) < 1_000) {
      return { ...cached, age_ms: Date.now() - cached.received_at, stale: false };
    }
    const tick = await new Promise((resolve) => {
      const waiters = this.tickWaiters.get(symbol.name) || [];
      waiters.push(resolve);
      this.tickWaiters.set(symbol.name, waiters);
      setTimeout(() => resolve(this.latestTicks.get(symbol.name) || null), Math.min(this.timeoutMs, 10_000));
    });
    if (!tick) throw new MtUseError(`No tick received for ${symbol.name}. Market may be closed or symbol not streaming.`, {
      code: 'QUOTE_UNAVAILABLE', exitCode: 3,
    });
    tick.received_at = tick.received_at || Date.now();
    return { ...tick, age_ms: Math.max(0, Date.now() - tick.received_at), stale: Date.now() - tick.received_at >= 1_000 };
  }

  async detectServerTimeOffset(symbol) {
    const now = Math.floor(Date.now() / 1000);
    const candles = await fetchCandles(this.session, symbol, TIMEFRAMES.M1, now + 1800, now + 14400);
    if (!candles.length) { this.serverTimeOffset = 0; return 0; }
    const currentMinute = now - (now % 60);
    this.serverTimeOffset = Math.round((candles.at(-1).time - currentMinute) / 3600) * 3600;
    return this.serverTimeOffset;
  }

  async rates(params = {}, mode = 'pos') {
    await this.ensureSymbols();
    const symbol = params.symbol;
    if (!this.symbolMap.has(symbol)) throw validationError(`Unknown symbol: ${symbol}`);
    const timeframe = timeframeValue(params.timeframe || 'M15');
    const count = Number(params.count || 100);
    if (this.serverTimeOffset === null) await this.detectServerTimeOffset(symbol);
    const to = toEpochSeconds(params.date_to, Math.floor(Date.now() / 1000) + (this.serverTimeOffset || 0));
    let from;
    let candles;
    if (mode === 'range') {
      from = toEpochSeconds(params.date_from, to - 7 * 86400);
      candles = await fetchCandles(this.session, symbol, timeframe, from, to);
    } else if (mode === 'from') {
      from = toEpochSeconds(params.date_from, to - 7 * 86400);
      candles = await fetchCandles(this.session, symbol, timeframe, from, to);
    } else {
      const seconds = { 1: 60, 2: 120, 3: 180, 4: 240, 5: 300, 6: 360, 10: 600, 12: 720, 15: 900, 20: 1200, 30: 1800, 16385: 3600, 16386: 7200, 16387: 10800, 16388: 14400, 16390: 21600, 16392: 28800, 16396: 43200, 16408: 86400, 32769: 604800, 49153: 2592000 }[timeframe] || 3600;
      const wanted = count + Number(params.start_pos || 0);
      // Start with a narrow window. The previous fixed seven-day window made
      // M1 x100 download roughly 10,000 candles before slicing to 100.
      // Expand only when market closures leave too few candles.
      let windowSeconds = Math.max(seconds * 10, wanted * seconds * 3);
      for (let attempt = 0; attempt < 5; attempt++) {
        from = Math.max(0, to - windowSeconds);
        candles = await fetchCandles(this.session, symbol, timeframe, from, to);
        if (candles.length >= wanted || windowSeconds >= 90 * 86400) break;
        windowSeconds = Math.min(90 * 86400, windowSeconds * 4);
      }
    }
    if (mode === 'pos') {
      const startPos = Number(params.start_pos || 0);
      candles = candles.slice(0, Math.max(0, candles.length - startPos)).slice(-count);
    } else if (count && mode === 'from') {
      candles = candles.slice(0, count);
    }
    return candles;
  }

  async copy_rates_from_pos(params) { return this.rates(params, 'pos'); }
  async copy_rates_from(params) { return this.rates(params, 'from'); }
  async copy_rates_range(params) { return this.rates(params, 'range'); }
  async copy_ticks_from() { throw unsupportedError('historical copy_ticks_from'); }
  async copy_ticks_range() { throw unsupportedError('historical copy_ticks_range'); }
  async market_book_add() { throw unsupportedError('market_book_add'); }
  async market_book_get() { throw unsupportedError('market_book_get'); }
  async market_book_release() { throw unsupportedError('market_book_release'); }
  async order_calc_margin() { throw unsupportedError('order_calc_margin'); }
  async order_calc_profit() { throw unsupportedError('order_calc_profit'); }
  async order_check() { throw unsupportedError('server-side order_check'); }

  async refreshBook() {
    const snapshot = await fetchTradingSnapshot(this.session, this.leverage);
    if (snapshot) {
      this.positions = new Map(snapshot.positions.map((p) => [p.ticket, p]));
      this.orders = new Map(snapshot.orders.map((o) => [o.ticket, o]));
      this.bookSeeded = true;
    }
    return snapshot;
  }

  async ensureBook() {
    await this.ensureLoggedIn();
    if (!this.bookSeeded) await this.refreshBook();
  }

  filterBook(items, params = {}) {
    let out = items;
    if (params.ticket) out = out.filter((item) => item.ticket === Number(params.ticket));
    if (params.symbol) out = out.filter((item) => item.symbol === params.symbol);
    if (params.group) out = wildcardFilter(out, params.group);
    return out.map((item) => ({ ...item }));
  }

  async positions_total() { await this.ensureBook(); return this.positions.size; }
  async positions_get(params = {}) { await this.ensureBook(); return this.filterBook([...this.positions.values()], params); }
  async orders_total() { await this.ensureBook(); return this.orders.size; }
  async orders_get(params = {}) { await this.ensureBook(); return this.filterBook([...this.orders.values()], params); }

  async history(params = {}) {
    await this.ensureLoggedIn();
    const to = toEpochSeconds(params.date_to, Math.floor(Date.now() / 1000));
    const from = toEpochSeconds(params.date_from, to - 30 * 86400);
    const history = await fetchHistory(this.session, from, to);
    const filter = (items) => {
      let out = items;
      if (params.ticket) out = out.filter((item) => item.ticket === Number(params.ticket) || item.order === Number(params.ticket));
      if (params.position) out = out.filter((item) => item.position_id === Number(params.position));
      if (params.group) out = wildcardFilter(out, params.group);
      return out;
    };
    return { deals: filter(history.deals), orders: filter(history.orders) };
  }

  async history_orders_get(params = {}) { return (await this.history(params)).orders; }
  async history_deals_get(params = {}) { return (await this.history(params)).deals; }
  async history_orders_total(params = {}) { return (await this.history_orders_get(params)).length; }
  async history_deals_total(params = {}) { return (await this.history_deals_get(params)).length; }

  async order_send(params = {}) {
    await this.ensureLoggedIn();
    await this.ensureBook();
    const input = params.request || params;
    const actionMap = {
      1: PROTOCOL_ACTION.DEAL,
      3: PROTOCOL_ACTION.DEAL,
      5: PROTOCOL_ACTION.PENDING,
      6: PROTOCOL_ACTION.SLTP,
      7: PROTOCOL_ACTION.MODIFY,
      8: PROTOCOL_ACTION.REMOVE,
    };
    if (Number(input.action) === 10) throw unsupportedError('true close-by (TRADE_ACTION_CLOSE_BY)');
    const action = actionMap[Number(input.action)];
    if (!action) throw validationError(`Unsupported trade action: ${input.action}`);
    const request = { ...input, action };
    const symbol = this.symbolMap.get(request.symbol);
    if (!symbol && request.symbol) {
      await this.refreshSymbols();
    }
    const knownSymbol = this.symbolMap.get(request.symbol);
    if (request.order) {
      const order = this.orders.get(Number(request.order));
      if (order) {
        request.type = request.type ?? order.type;
        request.volume = request.volume ?? order.volume;
        request.price = request.price ?? order.price_open;
        request.symbol = request.symbol || order.symbol;
      }
    }
    if (request.type_filling === undefined || request.type_filling === null) {
      request.type_filling = action === PROTOCOL_ACTION.DEAL ? ORDER_FILLING.FOK : ORDER_FILLING.RETURN;
    }
    if (request.type_time === undefined || request.type_time === null) request.type_time = ORDER_TIME.GTC;
    if (request.expiration && typeof request.expiration === 'string') {
      request.expiration = toEpochSeconds(request.expiration, 0);
      request.type_time = ORDER_TIME.SPECIFIED;
    }
    const result = await sendTrade(this.session, request, knownSymbol?.digits || 0, this.timeoutMs);
    // Do not re-seed from CMD_INIT_TRADING here: that snapshot can be static
    // for the session. CMD_TRADE_TRANSACTION events maintain the live book;
    // a fresh CLI process gets a fresh snapshot after login.
    return result;
  }
}
