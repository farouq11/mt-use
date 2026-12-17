import zlib from 'node:zlib';

// Binary layouts and command IDs are protocol facts ported to Node.js from
// the MIT-licensed mt5direct documentation/source. See NOTICE.md.
export const CMD = Object.freeze({
  HELLO: 0, LOGOUT: 2, ACCOUNT: 3, INIT_TRADING: 4, HISTORY: 5,
  SUBSCRIBE: 7, TICK: 8, SYMBOL_TYPES: 9, TRADE_TRANSACTION: 10, LOGIN_STATUS: 15,
  CANDLES: 11, TRADE: 12, RESOLVE: 18, TRADE_RESULT: 19,
  LOGIN: 28, INIT: 29, SYMBOLS: 34, PING: 51,
});

export const EXEC = Object.freeze({ INSTANT_NOPX: 0, INSTANT_PX: 1, MARKET: 3, EXCHANGE: 4 });
export const PROTOCOL_ACTION = Object.freeze({ DEAL: 3, PENDING: 5, SLTP: 6, MODIFY: 7, REMOVE: 8 });
export const RETCODES = Object.freeze({
  0: 'PENDING', 10001: 'ON_THE_WAY', 10002: 'ACCEPTED', 10003: 'PROCESSED',
  10004: 'REQUOTE', 10006: 'REJECTED', 10007: 'CANCELED',
  10008: 'PLACED', 10009: 'DONE', 10011: 'DONE_PARTIAL', 10012: 'TIMEOUT',
  10013: 'INVALID', 10014: 'INVALID_VOLUME', 10015: 'INVALID_PRICE',
  10016: 'INVALID_SLTP', 10017: 'TRADE_DISABLED', 10018: 'MARKET_CLOSED',
  10019: 'NO_MONEY', 10020: 'PRICE_CHANGED', 10021: 'OFF_QUOTES',
  10022: 'INVALID_EXPIRATION', 10023: 'ORDER_CHANGED',
  10024: 'TOO_FREQUENT_REQUESTS', 10025: 'NO_CHANGES',
  10026: 'ALGO_DISABLED_SERVER', 10027: 'ALGO_DISABLED_CLIENT',
  10028: 'ORDER_LOCKED', 10029: 'ORDER_FROZEN', 10030: 'UNSUPPORTED_FILLING',
  10031: 'CONNECTION_LOST', 10033: 'ORDERS_LIMIT', 10034: 'VOLUME_LIMIT',
  10035: 'INVALID_ORDER_TYPE', 10036: 'POSITION_CLOSED',
  10038: 'INVALID_CLOSE_VOLUME', 10040: 'LIMIT_POSITIONS',
  10041: 'CANCEL_REJECTED', 10042: 'LONG_ONLY', 10043: 'SHORT_ONLY',
  10044: 'CLOSE_ONLY',
});
export const retcodeName = (code) => RETCODES[code] || `UNKNOWN_${code}`;

export const FIELD = Object.freeze({ UINT32: 6, FLOAT64: 8, WCHAR: 11, BUFFER: 12, INT64: 17, UINT64: 18 });
export const volToRaw = (lots) => BigInt(Math.round(Number(lots) * 1e8));
export const rawToVol = (raw) => Number(raw) / 1e8;

function fixed(buffer, pad) {
  if (!pad) return buffer;
  if (buffer.length >= pad) return buffer.subarray(0, pad);
  return Buffer.concat([buffer, Buffer.alloc(pad - buffer.length)]);
}

export function serialize(fields) {
  const parts = [];
  for (const [type, value = 0, pad] of fields) {
    if (type === FIELD.UINT32) {
      const b = Buffer.alloc(4); b.writeUInt32LE(Number(value) >>> 0); parts.push(b);
    } else if (type === FIELD.FLOAT64) {
      const b = Buffer.alloc(8); b.writeDoubleLE(Number(value)); parts.push(b);
    } else if (type === FIELD.INT64) {
      const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(value)); parts.push(b);
    } else if (type === FIELD.UINT64) {
      const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); parts.push(b);
    } else if (type === FIELD.WCHAR) {
      parts.push(fixed(Buffer.from(String(value || ''), 'utf16le'), pad));
    } else if (type === FIELD.BUFFER) {
      parts.push(fixed(Buffer.isBuffer(value) ? value : Buffer.alloc(0), pad));
    } else {
      throw new Error(`Unknown serializer field type: ${type}`);
    }
  }
  return Buffer.concat(parts);
}

export class BinaryReader {
  constructor(data) { this.data = Buffer.isBuffer(data) ? data : Buffer.from(data || []); }
  get length() { return this.data.length; }
  u16(off) { return this.data.readUInt16LE(off); }
  u32(off) { return this.data.readUInt32LE(off); }
  i32(off) { return this.data.readInt32LE(off); }
  i64(off) { return Number(this.data.readBigInt64LE(off)); }
  u64(off) { return Number(this.data.readBigUInt64LE(off)); }
  f64(off) { return this.data.readDoubleLE(off); }
  wchar(off, length) {
    if (off + length > this.data.length) return '';
    return this.data.subarray(off, off + length).toString('utf16le').split('\0')[0];
  }
}

const cleanLevel = (v) => (v > 0 && v < 1e10 ? v : 0);
const ORDER_TYPE_NAMES = ['BUY', 'SELL', 'BUY_LIMIT', 'SELL_LIMIT', 'BUY_STOP', 'SELL_STOP', 'BUY_STOP_LIMIT', 'SELL_STOP_LIMIT', 'CLOSE_BY'];
const ORDER_STATE_NAMES = ['STARTED', 'PLACED', 'CANCELED', 'PARTIAL', 'FILLED', 'REJECTED'];

export function loginPayload({ login, password = '', token = Buffer.alloc(0), um = 0, deviceId, host }) {
  return serialize([
    [FIELD.UINT32, 0],
    [FIELD.WCHAR, password, 64],
    [FIELD.WCHAR, '', 128],
    [FIELD.BUFFER, deviceId, 16],
    [FIELD.WCHAR, '', 64],
    [FIELD.WCHAR, '', 64],
    [FIELD.UINT64, 0],
    [FIELD.WCHAR, '', 128],
    [FIELD.UINT32, Math.min(String(host).length, 128)],
    [FIELD.WCHAR, host, 256],
    [FIELD.UINT64, BigInt(login)],
    [FIELD.BUFFER, token.subarray(0, 160), 160],
    [FIELD.UINT64, BigInt(um)],
    [FIELD.UINT64, 0],
  ]);
}

// Cmd 29 (INIT) is the web terminal's pre-login session init: same
// field layout as the login payload up to the URL field, then a zero
// u64 where the login number would sit. The official terminal sends
// it after bootstrap and before cmd 28 (pymt5 mirrors the terminal JS;
// mt5direct proves the server also accepts login without it).
export function initPayload({ password = '', deviceId }) {
  return serialize([
    [FIELD.UINT32, 0],
    [FIELD.WCHAR, password, 64],
    [FIELD.WCHAR, '', 128],
    [FIELD.BUFFER, deviceId, 16],
    [FIELD.WCHAR, '', 64],
    [FIELD.WCHAR, '', 64],
    [FIELD.UINT64, 0],
    [FIELD.WCHAR, '', 128],
    [FIELD.UINT32, 0],
    [FIELD.WCHAR, '', 256],
    [FIELD.UINT64, 0],
  ]);
}

export function tradePayload(request, digits = 0) {
  return serialize([
    [FIELD.UINT32, 0],
    [FIELD.UINT32, request.action],
    [FIELD.WCHAR, request.symbol || '', 64],
    [FIELD.UINT64, volToRaw(request.volume || 0)],
    [FIELD.UINT32, digits],
    [FIELD.INT64, BigInt(request.order || 0)],
    [FIELD.UINT32, request.type || 0],
    [FIELD.UINT32, request.type_filling ?? 0],
    [FIELD.UINT32, request.type_time || 0],
    [FIELD.UINT32, request.flags ?? 2],
    [FIELD.UINT32, 0],
    [FIELD.FLOAT64, request.price || 0],
    [FIELD.FLOAT64, request.stoplimit || request.price_trigger || 0],
    [FIELD.FLOAT64, request.sl || 0],
    [FIELD.FLOAT64, request.tp || 0],
    [FIELD.UINT32, request.deviation || 0],
    [FIELD.FLOAT64, 0],
    [FIELD.FLOAT64, 0],
    [FIELD.WCHAR, request.comment || '', 64],
    [FIELD.UINT64, BigInt(request.position || 0)],
    [FIELD.UINT64, BigInt(request.position_by || 0)],
    [FIELD.UINT32, request.expiration || 0],
  ]);
}

export function candlePayload(symbol, timeframe, from, to) {
  const tail = Buffer.alloc(10);
  tail.writeUInt16LE(timeframe, 0);
  tail.writeUInt32LE(from >>> 0, 2);
  tail.writeUInt32LE(to >>> 0, 6);
  return Buffer.concat([serialize([[FIELD.WCHAR, symbol, 64]]), tail]);
}

export function taPayload(values) {
  const b = Buffer.alloc(4 + values.length * 4);
  b.writeUInt32LE(values.length, 0);
  values.forEach((v, i) => b.writeUInt32LE(v >>> 0, 4 + i * 4));
  return b;
}

export function parseAccount(frame, login = 0) {
  if (!frame || frame.status !== 0 || frame.payload.length < 89) return null;
  const r = new BinaryReader(frame.payload);
  const n = r.length;
  const accountType = n >= 97 ? r.u32(89) : 0;
  return {
    login: Number(login || 0),
    balance: r.f64(9),
    credit: r.f64(17),
    currency: r.wchar(25, 64),
    account_type: accountType,
    // Preserve mt-use's public convention: 0 demo, 2 real. Protocol type 2 is demo.
    trade_mode: accountType === 2 ? 0 : 2,
    leverage: n >= 97 ? r.u32(93) : 0,
    group: n >= 353 ? r.wchar(97, 256) : '',
    server_id: n >= 355 ? r.u16(353) : 0,
    server: n >= 483 ? r.wchar(355, 128) : '',
    company: n >= 611 ? r.wchar(483, 128) : '',
    stopout_level: n >= 760 ? r.f64(752) : 0,
  };
}

export function summarizeAccount(account, positions) {
  const profit = positions.reduce((sum, p) => sum + Number(p.profit || 0), 0);
  const margin = positions.reduce((sum, p) => sum + Number(p.margin || 0), 0);
  const equity = account.balance + account.credit + profit;
  return {
    ...account,
    equity,
    margin,
    margin_free: equity - margin,
    margin_level: margin > 0 ? (equity / margin) * 100 : 0,
    profit,
    positions_count: positions.length,
  };
}

export function parseSymbols(payload) {
  if (!payload || payload.length < 8) return [];
  const data = zlib.inflateSync(payload.subarray(4));
  if (data.length < 4) return [];
  const count = data.readUInt32LE(0);
  const records = data.subarray(4);
  const recordSize = count ? Math.floor(records.length / count) : 0;
  const r = new BinaryReader(records);
  const symbols = [];
  for (let i = 0; i < count; i++) {
    const off = i * recordSize;
    if (recordSize < 460 || off + 460 > records.length) break;
    const name = r.wchar(off, 64);
    if (!name) continue;
    symbols.push({
      name,
      description: r.wchar(off + 64, 128),
      digits: r.u32(off + 192),
      ta: r.u32(off + 196),
      path: r.wchar(off + 200, 256),
      index: i,
    });
  }
  return symbols;
}

export function parseSymbolInfos(payload, symbols) {
  const out = {};
  if (!payload || payload.length < 4) return out;
  const data = payload.subarray(4);
  symbols.forEach((symbol, index) => {
    const record = data.subarray(index * 3068, (index + 1) * 3068);
    if (record.length < 3068) return;
    const r = new BinaryReader(record);
    const contractSize = r.f64(1456);
    const tickSize = 10 ** (-symbol.digits);
    out[symbol.name] = {
      name: symbol.name,
      description: symbol.description,
      path: symbol.path,
      digits: symbol.digits,
      point: tickSize,
      trade_contract_size: contractSize,
      contract_size: contractSize,
      trade_tick_size: tickSize,
      trade_tick_value: contractSize * tickSize,
      tick_size: tickSize,
      tick_value: contractSize * tickSize,
      trade_mode: r.u32(1800),
      volume_min: rawToVol(r.u64(1872)),
      volume_max: rawToVol(r.u64(1880)),
      volume_step: rawToVol(r.u64(1888)),
      // Not decoded by the observed protocol; do not invent broker values.
      trade_stops_level: 0,
      filling_mode: 0,
      sessions: Array.from({ length: 7 }, (_, day) => {
        const off = 2164 + day * 64;
        return { day, start_minutes: r.u16(off), end_minutes: r.u16(off + 2) };
      }),
    };
  });
  return out;
}

export function parseTicks(payload, taLookup) {
  const ticks = [];
  const r = new BinaryReader(payload);
  for (let off = 0; off + 50 <= payload.length; off += 50) {
    const ta = r.u32(off);
    const symbol = taLookup.get(ta);
    const digits = symbol?.digits ?? 5;
    const scale = 10 ** digits;
    const bidRaw = r.f64(off + 12);
    const askRaw = r.f64(off + 20);
    const bid = bidRaw / scale;
    const ask = askRaw / scale;
    const receivedAt = Date.now();
    const rawTime = r.i64(off + 36);
    const rawSpread = r.u16(off + 48);
    const spreadPrice = ask >= bid ? ask - bid : 0;
    ticks.push({
      symbol: symbol?.name || `#${ta}`,
      ta,
      digits,
      bid,
      ask,
      last: r.f64(off + 28),
      time: rawTime > 0 ? rawTime : Math.floor(receivedAt / 1000),
      time_source: rawTime > 0 ? 'broker' : 'received_at',
      flags: r.u32(off + 44),
      spread: rawSpread > 0 ? rawSpread : Math.round(spreadPrice * scale),
      spread_price: Number(spreadPrice.toFixed(digits)),
      received_at: receivedAt,
    });
  }
  return ticks;
}

export function parseCandles(payload) {
  const r = new BinaryReader(payload);
  const candles = [];
  for (let off = 0; off + 48 <= payload.length; off += 48) {
    candles.push({
      time: r.i32(off), open: r.f64(off + 4), high: r.f64(off + 12),
      low: r.f64(off + 20), close: r.f64(off + 28),
      tick_volume: r.i64(off + 36), spread: r.i32(off + 44), real_volume: 0,
    });
  }
  return candles;
}

export function parsePositionRecord(record, leverage = 0) {
  if (!record || record.length < 344) return null;
  const r = new BinaryReader(record.subarray(0, 344));
  const ticket = r.i64(0);
  if (ticket <= 0) return null;
  const volume = rawToVol(r.u64(124));
  const priceCurrent = r.f64(100);
  const contractSize = r.f64(252);
  return {
    ticket,
    time: r.u32(16),
    time_update: r.u32(20),
    symbol: r.wchar(24, 64),
    type: r.u32(88),
    type_name: r.u32(88) === 0 ? 'BUY' : 'SELL',
    volume,
    price_open: r.f64(92),
    price_current: priceCurrent,
    sl: cleanLevel(r.f64(108)),
    tp: cleanLevel(r.f64(116)),
    profit: r.f64(132),
    comment: r.wchar(188, 64),
    contract_size: contractSize,
    digits: r.u32(260),
    margin: contractSize > 0 && leverage > 0 ? (volume * contractSize * priceCurrent) / leverage : 0,
  };
}

export function parsePositions(payload, leverage = 0) {
  if (!payload || payload.length < 4) return [];
  const count = payload.readUInt32LE(0);
  const positions = [];
  for (let i = 0; i < count; i++) {
    const base = 4 + i * 344;
    if (base + 344 > payload.length) break;
    const position = parsePositionRecord(payload.subarray(base, base + 344), leverage);
    if (position) positions.push(position);
  }
  return positions;
}

function orderFields(record) {
  const r = new BinaryReader(record.subarray(0, 356));
  const ticket = r.i64(0);
  if (ticket <= 0) return null;
  const type = r.u32(148);
  const state = r.u32(220);
  return {
    ticket,
    order: ticket,
    symbol: r.wchar(72, 64),
    time_setup: r.u32(136),
    time_done: r.u32(144),
    type,
    type_name: ORDER_TYPE_NAMES[type] || `TYPE_${type}`,
    type_filling: r.u32(152),
    price_open: r.f64(164),
    price: r.f64(164),
    price_current: r.f64(180),
    sl: cleanLevel(r.f64(188)),
    tp: cleanLevel(r.f64(196)),
    volume_initial: rawToVol(r.u64(204)),
    volume: rawToVol(r.u64(204)),
    volume_current: rawToVol(r.u64(212)),
    state,
    state_name: ORDER_STATE_NAMES[state] || `STATE_${state}`,
    position_id: r.i64(232),
    comment: r.wchar(240, 64),
    contract_size: r.f64(304),
    digits: r.u32(312),
  };
}

function parseOrderRecords(data, count) {
  const orders = [];
  for (let i = 0; i < count; i++) {
    const off = i * 356;
    if (off + 356 > data.length) break;
    const order = orderFields(data.subarray(off, off + 356));
    if (order) orders.push(order);
  }
  return orders;
}

export function parsePendingOrders(payload) {
  if (!payload || payload.length < 8) return [];
  const after = 4 + payload.readUInt32LE(0) * 344;
  if (after + 4 > payload.length) return [];
  return parseOrderRecords(payload.subarray(after + 4), payload.readUInt32LE(after));
}

export function parseDealRecord(record) {
  const r = new BinaryReader(record.subarray(0, 356));
  const type = r.u32(152);
  const entry = r.u32(156);
  return {
    ticket: r.i64(0),
    deal: r.i64(0),
    order: r.i64(72),
    time: r.u32(80),
    symbol: r.wchar(88, 64),
    type,
    type_name: type === 0 ? 'BUY' : 'SELL',
    entry,
    entry_name: entry === 0 ? 'IN' : 'OUT',
    price: r.f64(160),
    price_position: r.f64(168),
    sl: cleanLevel(r.f64(176)),
    tp: cleanLevel(r.f64(184)),
    volume: rawToVol(r.u64(192)),
    profit: r.f64(200),
    position_id: r.i64(248),
    comment: r.wchar(256, 64),
    contract_size: r.f64(320),
    digits: r.u32(328),
  };
}

export function parseHistory(payload) {
  if (!payload || payload.length < 4) return { deals: [], orders: [] };
  const dealCount = payload.readUInt32LE(0);
  let off = 4;
  const deals = [];
  for (let i = 0; i < dealCount && off + 356 <= payload.length; i++, off += 356) {
    deals.push(parseDealRecord(payload.subarray(off, off + 356)));
  }
  const orders = off + 4 <= payload.length
    ? parseOrderRecords(payload.subarray(off + 4), payload.readUInt32LE(off))
    : [];
  return { deals, orders };
}

export function parseTradeAck(frame) {
  const retcode = frame?.payload?.length >= 4 ? frame.payload.readUInt32LE(0) : null;
  return { retcode, retcode_str: retcode === null ? null : retcodeName(retcode), comment: retcode === null ? '' : retcodeName(retcode) };
}

export function parseTradeResult(payload, includeInFlight = false) {
  if (!payload || payload.length < 380) return null;
  const r = new BinaryReader(payload);
  const off = 252;
  const retcode = r.u32(off);
  if (!includeInFlight && [10001, 10002, 10003].includes(retcode)) return null;
  const result = { retcode, retcode_str: retcodeName(retcode), comment: retcodeName(retcode) };
  if ([10009, 10011].includes(retcode)) {
    Object.assign(result, {
      deal: r.i64(off + 4),
      order: r.i64(off + 12),
      volume: rawToVol(r.i64(off + 20)),
      price: r.f64(off + 28),
      bid: r.f64(off + 40),
      ask: r.f64(off + 48),
      comment: r.wchar(off + 64, 64) || retcodeName(retcode),
    });
  }
  return result;
}

export function parseTradeTransactions(payload, leverage = 0) {
  const events = [];
  let off = 0;
  while (off + 12 <= payload.length) {
    const kind = payload.readUInt32LE(off);
    const seq = payload.readUInt32LE(off + 4);
    const flag = payload.readUInt32LE(off + 8);
    off += 12;
    if (kind === 0 || kind === 1) {
      const record = payload.subarray(off, off + 356);
      off += 356;
      events.push({ kind, seq, flag, order: record.length === 356 ? orderFields(record) : null });
    } else if (kind === 2) {
      const dealRecord = payload.subarray(off, off + 356); off += 356;
      const positionRecord = payload.subarray(off, off + 344); off += 344;
      const tail = payload.subarray(off, off + 48); off += 48;
      if (positionRecord.length < 344) break;
      const position = parsePositionRecord(positionRecord, leverage);
      events.push({
        kind, seq, flag,
        deal: dealRecord.length === 356 && dealRecord.readBigInt64LE(0) !== 0n ? parseDealRecord(dealRecord) : null,
        position,
        position_removed: Boolean(position && position.volume === 0),
        balance: tail.length >= 8 && tail.readDoubleLE(0) ? tail.readDoubleLE(0) : null,
      });
    } else break;
  }
  return events;
}
