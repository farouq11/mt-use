import { validationError } from './errors.js';

export const TIMEFRAMES = Object.freeze({
  M1: 1, M2: 2, M3: 3, M4: 4, M5: 5, M6: 6, M10: 10, M12: 12,
  M15: 15, M20: 20, M30: 30,
  H1: 16385, H2: 16386, H3: 16387, H4: 16388, H6: 16390, H8: 16392, H12: 16396,
  D1: 16408, W1: 32769, MN1: 49153,
});

export const TRADE_ACTION = Object.freeze({
  DEAL: 1,
  PENDING: 5,
  SLTP: 6,
  MODIFY: 7,
  REMOVE: 8,
  CLOSE_BY: 10,
});

export const ORDER_TYPE = Object.freeze({
  BUY: 0,
  SELL: 1,
  BUY_LIMIT: 2,
  SELL_LIMIT: 3,
  BUY_STOP: 4,
  SELL_STOP: 5,
  BUY_STOP_LIMIT: 6,
  SELL_STOP_LIMIT: 7,
  CLOSE_BY: 8,
});

export const ORDER_TIME = Object.freeze({
  GTC: 0,
  DAY: 1,
  SPECIFIED: 2,
  SPECIFIED_DAY: 3,
});

export const ORDER_FILLING = Object.freeze({
  FOK: 0,
  IOC: 1,
  RETURN: 2,
  BOC: 3,
});

export const POSITION_TYPE = Object.freeze({ BUY: 0, SELL: 1 });

export const ACCOUNT_TRADE_MODE = Object.freeze({ DEMO: 0, CONTEST: 1, REAL: 2 });

export const COPY_TICKS = Object.freeze({ ALL: -1, INFO: 1, TRADE: 2 });

export const OFFICIAL_METHODS = Object.freeze([
  'initialize', 'login', 'shutdown', 'version', 'last_error',
  'account_info', 'terminal_info',
  'symbols_total', 'symbols_get', 'symbol_info', 'symbol_info_tick', 'symbol_select',
  'market_book_add', 'market_book_get', 'market_book_release',
  'copy_rates_from', 'copy_rates_from_pos', 'copy_rates_range',
  'copy_ticks_from', 'copy_ticks_range',
  'orders_total', 'orders_get',
  'order_calc_margin', 'order_calc_profit', 'order_check', 'order_send',
  'positions_total', 'positions_get',
  'history_orders_total', 'history_orders_get',
  'history_deals_total', 'history_deals_get',
]);

export function timeframeValue(value = 'M15') {
  if (typeof value === 'number') return value;
  const key = String(value).toUpperCase();
  if (!(key in TIMEFRAMES)) throw validationError(`Unknown timeframe: ${value}`, { timeframe: value });
  return TIMEFRAMES[key];
}

export function timeframeName(value = 'M15') {
  if (typeof value === 'number') {
    const name = Object.keys(TIMEFRAMES).find((key) => TIMEFRAMES[key] === value);
    if (!name) throw validationError(`Unknown timeframe: ${value}`, { timeframe: value });
    return name;
  }
  const key = String(value).toUpperCase();
  if (!(key in TIMEFRAMES)) throw validationError(`Unknown timeframe: ${value}`, { timeframe: value });
  return key;
}
