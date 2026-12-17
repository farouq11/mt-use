import { assertNoPasswordParams } from './auth.js';
import { DirectBackend } from './direct.js';
import { DaemonBackend, discoverDaemonSocket } from './daemon-backend.js';
import { MockBackend } from './mock.js';
import {
  ACCOUNT_TRADE_MODE,
  COPY_TICKS,
  OFFICIAL_METHODS,
  ORDER_FILLING,
  ORDER_TIME,
  ORDER_TYPE,
  POSITION_TYPE,
  TRADE_ACTION,
  timeframeValue,
} from './constants.js';
import { MtUseError, safetyError, validationError } from './errors.js';
import { SafetyState } from './safety.js';
import { AccountRegistry } from './accounts.js';

const WRITE_METHODS = new Set([
  'login', 'shutdown', 'symbol_select', 'market_book_add', 'market_book_release', 'order_send',
]);
const TRADING_METHODS = new Set(['order_send']);

function boolEnv(env, name) {
  return ['1', 'true', 'yes'].includes(String(env[name] || '').toLowerCase());
}

function assertSymbol(symbol) {
  if (!symbol || typeof symbol !== 'string' || symbol.length > 32 || /[\s\0]/.test(symbol)) {
    throw validationError(`Invalid symbol: ${symbol}`);
  }
  return symbol;
}

function assertPositive(name, value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw validationError(`${name} must be a positive number.`);
  return n;
}

function optionalPrice(name, value) {
  if (value === undefined || value === null || value === 0 || value === '0') return 0;
  return assertPositive(name, value);
}

function validateStops(side, entry, sl, tp, { requireStopLoss = true } = {}) {
  if (requireStopLoss && !sl) {
    throw safetyError('Stop loss is required. Pass sl, or explicitly allowNoStopLoss for a deliberate exception.');
  }
  if (!entry) return;
  if (side === 'buy') {
    if (sl && sl >= entry) throw validationError('For a buy, stop loss must be below entry price.');
    if (tp && tp <= entry) throw validationError('For a buy, take profit must be above entry price.');
  } else {
    if (sl && sl <= entry) throw validationError('For a sell, stop loss must be above entry price.');
    if (tp && tp >= entry) throw validationError('For a sell, take profit must be below entry price.');
  }
}

function validateTradeContext({ info, tick, volume, entry, sl, tp, options = {}, env = {} }) {
  const min = Number(info?.volume_min || 0);
  const max = Number(info?.volume_max || 0);
  const step = Number(info?.volume_step || 0);
  if (min && volume < min) throw validationError(`Volume ${volume} is below symbol minimum ${min}.`);
  if (max && volume > max) throw validationError(`Volume ${volume} exceeds symbol maximum ${max}.`);
  if (step) {
    const units = volume / step;
    if (Math.abs(units - Math.round(units)) > 1e-8) {
      throw validationError(`Volume ${volume} does not match symbol volume step ${step}.`);
    }
  }
  // SYMBOL_TRADE_MODE: 0 disabled, 1 long only, 2 short only, 3 close only, 4 full.
  const tradeMode = Number(info?.trade_mode ?? 4);
  if (tradeMode === 0 || tradeMode === 3) {
    throw safetyError(`Symbol ${info?.name || ''} is not open for new entries (trade_mode=${tradeMode}).`);
  }
  const point = Number(info?.point || 0);
  const stopsLevel = Number(info?.trade_stops_level || 0) * point;
  if (entry && stopsLevel) {
    if (sl && Math.abs(entry - sl) < stopsLevel) throw validationError('Stop loss is inside the broker stops level.');
    if (tp && Math.abs(tp - entry) < stopsLevel) throw validationError('Take profit is inside the broker stops level.');
  }
  if (tick) {
    const maxAgeSec = Number(options.maxQuoteAgeSec ?? env.MT_USE_MAX_QUOTE_AGE_SEC ?? 0);
    const tickTime = Number(tick.time || 0);
    // Broker server time can differ from local UTC; only enforce when explicitly configured
    // and the timestamp is not implausibly in the future.
    if (maxAgeSec && tickTime) {
      const age = Math.floor(Date.now() / 1000) - tickTime;
      if (age > maxAgeSec && age < 7 * 24 * 3600) {
        throw safetyError(`Quote is stale (${age}s old, limit ${maxAgeSec}s).`);
      }
    }
    const maxSpreadPoints = Number(options.maxSpreadPoints ?? env.MT_USE_MAX_SPREAD_POINTS ?? 0);
    if (maxSpreadPoints && point) {
      const spreadPoints = (Number(tick.ask) - Number(tick.bid)) / point;
      if (spreadPoints > maxSpreadPoints) {
        throw safetyError(`Spread ${spreadPoints.toFixed(1)} points exceeds limit ${maxSpreadPoints}.`);
      }
    }
  }
}

function fillingFor(symbolInfo) {
  const mode = Number(symbolInfo?.filling_mode || 0);
  if (mode & 2) return ORDER_FILLING.IOC;
  if (mode & 1) return ORDER_FILLING.FOK;
  return undefined; // direct backend chooses protocol default by action
}

export class MtUseClient {
  constructor(options = {}) {
    this.env = { ...process.env, ...(options.env || {}) };
    this.accounts = options.accountRegistry || new AccountRegistry({
      env: this.env,
      filePath: options.accountsFile || null,
      vaultResolver: options.vaultResolver || null,
    });
    this.accountProfile = options.accountProfile || this.env.MT_USE_ACCOUNT || null;
    // Selected profile fills routing gaps only; explicit env always wins,
    // so pre-existing MT5_* setups are unchanged. Native profiles are never
    // silently routed into the WebTerminal client or given credentials here.
    if (!options.mock && !boolEnv(this.env, 'MT_USE_MOCK')) {
      const config = this.accounts.resolveConfig(this.accountProfile);
      this.accountConfig = config;
      if (config.profile && config.transport === 'web-terminal') {
        if (!this.env.MT5_LOGIN && config.login) this.env.MT5_LOGIN = String(config.login);
        if (!this.env.MT5_SERVER && config.server) this.env.MT5_SERVER = config.server;
        if (!this.env.MT5_HOST && config.host) this.env.MT5_HOST = config.host;
        if (!this.env.MT5_ENDPOINT && config.endpoint) this.env.MT5_ENDPOINT = config.endpoint;
        if (!this.env.MT5_PASSWORD && !this.env.MT5_PASSWORD_FILE) {
          if (config.credentialRef.type === 'file') this.env.MT5_PASSWORD_FILE = config.credentialRef.ref;
          if (config.credentialRef.type === 'env' && this.env[config.credentialRef.ref]) {
            this.env.MT5_PASSWORD = this.env[config.credentialRef.ref];
          }
        }
      }
    } else {
      this.accountConfig = null;
    }
    this.mock = options.mock ?? boolEnv(this.env, 'MT_USE_MOCK');
    this.allowTrading = options.allowTrading ?? boolEnv(this.env, 'MT_USE_ALLOW_TRADING');
    this.allowLive = options.allowLive ?? boolEnv(this.env, 'MT_USE_ALLOW_LIVE');
    this.maxVolume = Number(options.maxVolume ?? this.env.MT_USE_MAX_VOLUME ?? 1);
    this.timeoutMs = Number(options.timeoutMs ?? this.env.MT_USE_TIMEOUT_MS ?? 30_000);
    this.safety = new SafetyState({ home: options.home, env: this.env });
    // Backend selection: explicit backend > mock > daemon > direct.
    // When a daemon socket exists, route through it so CLI/SDK calls
    // never open a second broker connection (each direct run is a
    // connect + LOGIN frame). MT_USE_VIA_DAEMON=0 or an explicit
    // sessionFactory/discovery (tests, embedding) forces direct.
    const daemonSocket = !this.mock && !options.sessionFactory && !options.discovery
      && this.env.MT_USE_VIA_DAEMON !== '0'
      ? discoverDaemonSocket(this.env)
      : null;
    this.backend = options.backend || (this.mock
      ? new MockBackend({ env: this.env, home: options.home || this.safety.home })
      : daemonSocket
        ? new DaemonBackend({ env: this.env, socketPath: daemonSocket })
        : new DirectBackend({
            env: this.env,
            home: options.home || this.safety.home,
            timeoutMs: Math.min(this.timeoutMs, 15_000),
            discovery: options.discovery,
            sessionFactory: options.sessionFactory,
          }));
    this.lastEvent = null;
  }

  accountAdd(profile, options = {}) { return this.accounts.add(profile, options); }
  accountList() { return this.accounts.list(); }
  accountSelect(name) { return this.accounts.select(name); }
  accountShow(name = null) { return this.accounts.show(name); }
  accountRemove(name, options = {}) { return this.accounts.remove(name, options); }
  accountResolveConfig(name = null) { return this.accounts.resolveConfig(name); }
  accountResolveCredential(name = null) { return this.accounts.resolveCredential(name); }

  async rpc(method, params = {}) {
    const fn = this.backend[method];
    if (typeof fn !== 'function') {
      throw validationError(`Unsupported MT5 method: ${method}`);
    }
    return fn.call(this.backend, params);
  }

  async call(method, params = {}, options = {}) {
    if (!OFFICIAL_METHODS.includes(method) && method !== 'status') {
      throw validationError(`Unsupported MT5 method: ${method}`);
    }
    assertNoPasswordParams(params);
    if (method === 'order_send' && !options._validatedOrderSend) {
      return this.sendOrder(params.request || params, options);
    }
    const kind = WRITE_METHODS.has(method) ? 'write' : 'read';
    if (TRADING_METHODS.has(method)) await this.assertTradingAllowed(options);
    if (method === 'login' && !options.confirm) {
      throw safetyError('Login requires explicit confirmation (confirm: true / --yes).');
    }
    this.lastEvent = this.safety.before(method, kind);
    try {
      const result = await this.rpc(method, params);
      this.safety.success();
      return result;
    } catch (error) {
      const expected = ['VALIDATION_ERROR', 'UNSUPPORTED', 'SAFETY_BLOCK', 'QUOTE_UNAVAILABLE'].includes(error?.code);
      if (!expected) this.safety.failure();
      throw error;
    }
  }

  async assertTradingAllowed(options = {}) {
    if (!this.allowTrading && !options.allowTrading) {
      throw safetyError('Trading is disabled. Enable MT_USE_ALLOW_TRADING=1 or pass --allow-trading for this command.');
    }
    if (!options.confirm) {
      throw safetyError('Trading requires explicit confirmation (confirm: true / --yes).');
    }
    const account = await this.accountInfo();
    if (!account) throw new MtUseError('No logged-in MT5 account was returned.', { code: 'NOT_LOGGED_IN', exitCode: 3 });
    const isDemo = Number(account.trade_mode) === ACCOUNT_TRADE_MODE.DEMO;
    if (!isDemo && !this.allowLive && !options.allowLive) {
      throw safetyError('Live/non-demo trading is blocked. Set MT_USE_ALLOW_LIVE=1 only after deliberate review.', {
        tradeMode: account.trade_mode,
        login: account.login,
        server: account.server,
      });
    }
    return account;
  }

  async sendOrder(request, options = {}) {
    const volume = request.volume === undefined ? undefined : assertPositive('volume', request.volume);
    if (volume !== undefined && volume > this.maxVolume && !options.allowOversize) {
      throw safetyError(`Volume ${volume} exceeds MT_USE_MAX_VOLUME=${this.maxVolume}.`);
    }
    const action = Number(request.action);
    const isEntry = ((action === TRADE_ACTION.DEAL || action === 3) && !request.position) || action === TRADE_ACTION.PENDING;
    if (isEntry && !Number(request.sl || 0) && !options.allowNoStopLoss) {
      throw safetyError('Stop loss is required for raw entry orders. Pass sl, or explicitly allowNoStopLoss.');
    }
    const key = options.idempotencyKey || request.idempotency_key;
    const clean = { ...request };
    delete clean.idempotency_key;
    if (key && !clean.comment) clean.comment = `mt-use:${String(key).slice(0, 24)}`;
    this.safety.reserveIdempotencyKey(key, 'order_send');
    try {
      const result = await this.call('order_send', { request: clean }, { ...options, _validatedOrderSend: true });
      this.safety.finishIdempotencyKey(key, 'completed', result);
      return result;
    } catch (error) {
      this.safety.finishIdempotencyKey(key, 'failed-or-unknown');
      throw error;
    }
  }

  // Connection / account
  initialize(params = {}) { return this.call('initialize', params); }
  async login(params = {}, options = {}) {
    const result = await this.call('login', params, options);
    const expectedLogin = params.login ?? this.env.MT5_LOGIN;
    const expectedServer = params.server ?? this.env.MT5_SERVER;
    const account = result?.account;
    if (expectedLogin && account && Number(account.login) !== Number(expectedLogin)) {
      throw safetyError(`Logged-in account ${account.login} does not match expected login ${expectedLogin}.`);
    }
    if (expectedServer && account?.server && String(account.server) !== String(expectedServer)) {
      throw safetyError(`Logged-in server ${account.server} does not match expected server ${expectedServer}.`);
    }
    return result;
  }
  shutdown() { return this.call('shutdown', {}); }
  // Explicit broker logout: forgets the persisted resume session.
  // shutdown()/close() only close the terminal and keep it resumable.
  async logout() { return this.backend.logout(); }
  version() { return this.call('version', {}); }
  lastError() { return this.call('last_error', {}); }
  accountInfo() { return this.call('account_info', {}); }
  terminalInfo() { return this.call('terminal_info', {}); }
  async status() {
    const version = await this.version().catch((e) => ({ error: e.message, code: e.code }));
    let account = null;
    let accountError = null;
    if (this.mock || this.env.MT5_LOGIN) {
      account = await this.accountInfo().catch((e) => {
        accountError = { error: e.message, code: e.code };
        return null;
      });
    } else if (this.env.MT5_SERVER || this.env.MT5_HOST || this.env.MT5_ENDPOINT) {
      await this.initialize().catch((e) => {
        accountError = { error: e.message, code: e.code };
      });
    }
    const terminal = await this.terminalInfo().catch((e) => ({ error: e.message, code: e.code }));
    return {
      mock: this.mock,
      protocol: this.mock ? 'mock' : 'direct-wss',
      configured: Boolean(this.mock || (this.env.MT5_LOGIN && (this.env.MT5_SERVER || this.env.MT5_HOST || this.env.MT5_ENDPOINT))),
      version,
      terminal,
      account,
      ...(accountError ? { account_error: accountError } : {}),
    };
  }
  check() { return this.status(); }

  // Symbols / market data
  symbolsTotal() { return this.call('symbols_total', {}); }
  symbolsGet(group = undefined) { return this.call('symbols_get', group ? { group } : {}); }
  symbolInfo(symbol) { return this.call('symbol_info', { symbol: assertSymbol(symbol) }); }
  symbolInfoTick(symbol) { return this.call('symbol_info_tick', { symbol: assertSymbol(symbol) }); }
  tick(symbol) { return this.symbolInfoTick(symbol); }
  quote(symbol) { return this.symbolInfoTick(symbol); }
  symbolSelect(symbol, enable = true) {
    return this.call('symbol_select', { symbol: assertSymbol(symbol), enable: Boolean(enable) });
  }
  marketBookAdd(symbol) { return this.call('market_book_add', { symbol: assertSymbol(symbol) }); }
  marketBookGet(symbol) { return this.call('market_book_get', { symbol: assertSymbol(symbol) }); }
  marketBookRelease(symbol) { return this.call('market_book_release', { symbol: assertSymbol(symbol) }); }

  rates(symbol, timeframe = 'M15', count = 100, options = {}) {
    const params = { symbol: assertSymbol(symbol), timeframe: timeframeValue(timeframe), count: Number(count) };
    if (options.from && options.to) return this.call('copy_rates_range', { ...params, date_from: options.from, date_to: options.to });
    if (options.from) return this.call('copy_rates_from', { ...params, date_from: options.from });
    return this.call('copy_rates_from_pos', { ...params, start_pos: Number(options.startPos || 0) });
  }
  candles(symbol, timeframe, count, options) { return this.rates(symbol, timeframe, count, options); }

  ticks(symbol, count = 100, options = {}) {
    const params = {
      symbol: assertSymbol(symbol),
      count: Number(count),
      flags: options.flags ?? COPY_TICKS.ALL,
    };
    if (options.from && options.to) return this.call('copy_ticks_range', { ...params, date_from: options.from, date_to: options.to });
    return this.call('copy_ticks_from', { ...params, date_from: options.from || new Date(Date.now() - 60_000).toISOString() });
  }

  // Orders / positions / history
  ordersTotal() { return this.call('orders_total', {}); }
  ordersGet(params = {}) { return this.call('orders_get', params); }
  positionsTotal() { return this.call('positions_total', {}); }
  positionsGet(params = {}) { return this.call('positions_get', params); }
  historyOrdersTotal(from, to) { return this.call('history_orders_total', { date_from: from, date_to: to }); }
  historyOrdersGet(params = {}) { return this.call('history_orders_get', params); }
  historyDealsTotal(from, to) { return this.call('history_deals_total', { date_from: from, date_to: to }); }
  historyDealsGet(params = {}) { return this.call('history_deals_get', params); }

  orderCalcMargin(action, symbol, volume, price) {
    return this.call('order_calc_margin', {
      action: typeof action === 'string' ? ORDER_TYPE[action.toUpperCase()] : action,
      symbol: assertSymbol(symbol), volume: assertPositive('volume', volume), price: assertPositive('price', price),
    });
  }
  orderCalcProfit(action, symbol, volume, priceOpen, priceClose) {
    return this.call('order_calc_profit', {
      action: typeof action === 'string' ? ORDER_TYPE[action.toUpperCase()] : action,
      symbol: assertSymbol(symbol), volume: assertPositive('volume', volume),
      price_open: assertPositive('price_open', priceOpen), price_close: assertPositive('price_close', priceClose),
    });
  }
  orderCheck(request) { return this.call('order_check', { request }); }

  async market(side, symbol, volume, options = {}) {
    assertSymbol(symbol);
    volume = assertPositive('volume', volume);
    const [tick, info] = await Promise.all([this.symbolInfoTick(symbol), this.symbolInfo(symbol)]);
    const price = side === 'buy' ? Number(tick.ask) : Number(tick.bid);
    const sl = optionalPrice('sl', options.sl);
    const tp = optionalPrice('tp', options.tp);
    validateStops(side, price, sl, tp, { requireStopLoss: !options.allowNoStopLoss });
    validateTradeContext({ info, tick, volume, entry: price, sl, tp, options, env: this.env });
    const request = {
      action: TRADE_ACTION.DEAL,
      symbol,
      volume,
      type: side === 'buy' ? ORDER_TYPE.BUY : ORDER_TYPE.SELL,
      price,
      sl,
      tp,
      deviation: Number(options.deviation ?? 20),
      magic: Number(options.magic ?? 260101),
      comment: options.comment || 'mt-use',
      type_time: ORDER_TIME.GTC,
      type_filling: options.filling ?? fillingFor(info),
    };
    if (options.checkOnly) return this.orderCheck(request);
    if (!options.skipOrderCheck) {
      try {
        const check = await this.orderCheck(request);
        if (Number(check?.retcode ?? 0) !== 0) {
          throw new MtUseError(`order_check rejected the order: ${check?.comment || check?.retcode}`, {
            code: 'ORDER_CHECK_REJECTED', exitCode: 4, details: check,
          });
        }
      } catch (error) {
        // Direct WSS has no server-side order_check command. Local symbol,
        // volume, stop-direction and quote validation above still applies;
        // do not pretend a server pre-check happened.
        if (error.code !== 'UNSUPPORTED') throw error;
      }
    }
    return this.sendOrder(request, options);
  }
  buy(symbol, volume, options) { return this.market('buy', symbol, volume, options); }
  sell(symbol, volume, options) { return this.market('sell', symbol, volume, options); }

  async pending(type, symbol, volume, price, options = {}) {
    assertSymbol(symbol);
    const typeKey = String(type).toUpperCase().replaceAll('-', '_');
    if (!(typeKey in ORDER_TYPE) || ['BUY', 'SELL', 'CLOSE_BY'].includes(typeKey)) {
      throw validationError(`Invalid pending order type: ${type}`);
    }
    volume = assertPositive('volume', volume);
    price = assertPositive('price', price);
    const side = typeKey.startsWith('BUY') ? 'buy' : 'sell';
    const sl = optionalPrice('sl', options.sl);
    const tp = optionalPrice('tp', options.tp);
    validateStops(side, price, sl, tp, { requireStopLoss: !options.allowNoStopLoss });
    const [info, tick] = await Promise.all([this.symbolInfo(symbol), this.symbolInfoTick(symbol)]);
    validateTradeContext({ info, tick, volume, entry: price, sl, tp, options, env: this.env });
    const request = {
      action: TRADE_ACTION.PENDING,
      symbol,
      volume,
      type: ORDER_TYPE[typeKey],
      price,
      stoplimit: optionalPrice('stoplimit', options.stoplimit),
      sl,
      tp,
      deviation: Number(options.deviation ?? 20),
      magic: Number(options.magic ?? 260101),
      comment: options.comment || 'mt-use',
      type_time: options.expiration ? ORDER_TIME.SPECIFIED : ORDER_TIME.GTC,
      expiration: options.expiration || 0,
      type_filling: options.filling ?? fillingFor(info),
    };
    if (options.checkOnly) return this.orderCheck(request);
    if (!options.skipOrderCheck) {
      try {
        const check = await this.orderCheck(request);
        if (Number(check?.retcode ?? 0) !== 0) {
          throw new MtUseError(`order_check rejected the pending order: ${check?.comment || check?.retcode}`, {
            code: 'ORDER_CHECK_REJECTED', exitCode: 4, details: check,
          });
        }
      } catch (error) {
        // Direct WSS has no server-side order_check command. Local symbol,
        // volume, stop-direction and quote validation above still applies;
        // do not pretend a server pre-check happened.
        if (error.code !== 'UNSUPPORTED') throw error;
      }
    }
    return this.sendOrder(request, options);
  }

  async closePosition(ticket, options = {}) {
    const positions = await this.positionsGet({ ticket: Number(ticket) });
    const position = Array.isArray(positions) ? positions[0] : positions;
    if (!position) throw validationError(`Position not found: ${ticket}`);
    const isBuy = Number(position.type) === POSITION_TYPE.BUY;
    const [tick, info] = await Promise.all([
      this.symbolInfoTick(position.symbol),
      this.symbolInfo(position.symbol),
    ]);
    const request = {
      action: TRADE_ACTION.DEAL,
      symbol: position.symbol,
      volume: options.volume ? assertPositive('volume', options.volume) : Number(position.volume),
      type: isBuy ? ORDER_TYPE.SELL : ORDER_TYPE.BUY,
      position: Number(position.ticket),
      price: isBuy ? Number(tick.bid) : Number(tick.ask),
      deviation: Number(options.deviation ?? 20),
      magic: Number(options.magic ?? position.magic ?? 260101),
      comment: options.comment || 'mt-use close',
      type_time: ORDER_TIME.GTC,
      type_filling: options.filling ?? fillingFor(info),
    };
    return this.sendOrder(request, options);
  }

  async closeBy(ticket, oppositeTicket, options = {}) {
    const positions = await this.positionsGet({ ticket: Number(ticket) });
    const position = Array.isArray(positions) ? positions[0] : positions;
    if (!position) throw validationError(`Position not found: ${ticket}`);
    return this.sendOrder({
      action: TRADE_ACTION.CLOSE_BY,
      symbol: position.symbol,
      position: Number(ticket),
      position_by: Number(oppositeTicket),
      magic: Number(options.magic ?? position.magic ?? 260101),
      comment: options.comment || 'mt-use close-by',
    }, options);
  }

  async modifyPosition(ticket, { sl, tp } = {}, options = {}) {
    const positions = await this.positionsGet({ ticket: Number(ticket) });
    const position = Array.isArray(positions) ? positions[0] : positions;
    if (!position) throw validationError(`Position not found: ${ticket}`);
    const nextSl = sl === undefined ? Number(position.sl || 0) : optionalPrice('sl', sl);
    const nextTp = tp === undefined ? Number(position.tp || 0) : optionalPrice('tp', tp);
    const side = Number(position.type) === POSITION_TYPE.BUY ? 'buy' : 'sell';
    const tick = await this.symbolInfoTick(position.symbol);
    const reference = side === 'buy' ? Number(tick.bid) : Number(tick.ask);
    validateStops(side, reference, nextSl, nextTp, { requireStopLoss: !options.allowNoStopLoss });
    return this.sendOrder({
      action: TRADE_ACTION.SLTP,
      symbol: position.symbol,
      position: Number(ticket),
      sl: nextSl,
      tp: nextTp,
      magic: Number(options.magic ?? position.magic ?? 260101),
      comment: options.comment || 'mt-use modify-sltp',
    }, options);
  }

  async modifyOrder(ticket, changes = {}, options = {}) {
    const orders = await this.ordersGet({ ticket: Number(ticket) });
    const order = Array.isArray(orders) ? orders[0] : orders;
    if (!order) throw validationError(`Pending order not found: ${ticket}`);
    const price = changes.price === undefined ? Number(order.price_open) : assertPositive('price', changes.price);
    const sl = changes.sl === undefined ? Number(order.sl || 0) : optionalPrice('sl', changes.sl);
    const tp = changes.tp === undefined ? Number(order.tp || 0) : optionalPrice('tp', changes.tp);
    const side = [ORDER_TYPE.BUY_LIMIT, ORDER_TYPE.BUY_STOP, ORDER_TYPE.BUY_STOP_LIMIT].includes(Number(order.type)) ? 'buy' : 'sell';
    validateStops(side, price, sl, tp, { requireStopLoss: !options.allowNoStopLoss });
    return this.sendOrder({
      action: TRADE_ACTION.MODIFY,
      symbol: order.symbol,
      order: Number(ticket),
      price,
      stoplimit: changes.stoplimit === undefined ? Number(order.price_stoplimit || 0) : optionalPrice('stoplimit', changes.stoplimit),
      sl,
      tp,
      type_time: changes.expiration ? ORDER_TIME.SPECIFIED : Number(order.type_time || ORDER_TIME.GTC),
      expiration: changes.expiration || Number(order.time_expiration || 0),
      magic: Number(options.magic ?? order.magic ?? 260101),
      comment: options.comment || 'mt-use modify-order',
    }, options);
  }

  async cancelOrder(ticket, options = {}) {
    const orders = await this.ordersGet({ ticket: Number(ticket) });
    const order = Array.isArray(orders) ? orders[0] : orders;
    if (!order) throw validationError(`Pending order not found: ${ticket}`);
    return this.sendOrder({
      action: TRADE_ACTION.REMOVE,
      symbol: order.symbol,
      order: Number(ticket),
      magic: Number(options.magic ?? order.magic ?? 260101),
      comment: options.comment || 'mt-use cancel',
    }, options);
  }

  limits() { return this.safety.limits(); }
  resetBreaker() { return this.safety.resetBreaker(); }
  resetLimits() { return this.safety.resetLimits(); }

  async close() {
    await this.backend.close?.();
  }
}

export function createClient(options) {
  return new MtUseClient(options);
}
