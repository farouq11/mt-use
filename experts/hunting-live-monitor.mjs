// HUNTING live monitor detector for the Exness demo trial.
// Detection only: this module never places orders. A ten-second hook polls
// mt-use, updates internal/external liquidity state, and wakes the agent only
// for a material event (session start, sweep+CHoCH+fresh pullback candidate,
// position/order change, stop condition, or daemon failure). The agent then
// re-verifies H4/session context and executes under the trial risk guards.

export const monitorExpert = {
  id: 'hunting_live_monitor_10s',
  symbol: 'XAUUSDm',
  pollSeconds: 10,
  sessionsTehran: [
    // Pre-session watch starts with the pre-session map, not at the open:
    // on 2026-12-17 the Asia BSL sweep (11:10 Tehran), displacement CHoCH
    // (11:16) and first pullback (11:21) all completed before London
    // 11:30, so a watcher starting at the open only saw the displacement
    // leg to the Asia midline. Pre-session wakes may arm a complete
    // three-POI/precise-sweep limit in advance; market entries remain
    // restricted to the main session windows.
    { name: 'pre_london', start: '10:45', end: '11:30', phase: 'pre_session', executionWindow: false },
    { name: 'london', start: '11:30', end: '16:00', phase: 'session', executionWindow: true },
    { name: 'pre_new_york', start: '17:25', end: '17:55', phase: 'pre_session', executionWindow: false },
    { name: 'new_york', start: '17:55', end: '21:40', phase: 'session', executionWindow: true },
  ],
};

const TF_SECONDS = { M1: 60, M5: 300, M15: 900, H1: 3600, H4: 14400 };
const round = (n, d = 3) => Number(Number(n).toFixed(d));

// User rule (2026-12-15, generalized): every complete HUNTING setup is
// taken when the midline/EQ or next liquidity gives at least 1R after
// spread. The initial TP is that first valid target; the woken agent then
// follows the trade and may extend TP to the next liquidity/about 2R only
// while structure and momentum continue without clear reversal signs.
// Structural SL and the $5 risk cap at 0.01 lot are unchanged.
export const COMPLETE_SETUP_MIN_RR_AFTER_SPREAD = 1;
export const TP_EXTENSION_TARGET_RR = 2;
export const COMPLETE_SETUP_MAX_RISK_USD = 5;
// Backwards-compatible aliases for older imports/tests.
export const PRECISE_SWEEP_MIN_RR_AFTER_SPREAD = COMPLETE_SETUP_MIN_RR_AFTER_SPREAD;
export const PRECISE_SWEEP_MAX_RISK_USD = COMPLETE_SETUP_MAX_RISK_USD;

// Symbol-scaled detector parameters. The original detector hard-coded gold
// distances and only ever polled XAUUSDm, so a Nasdaq reversal could never
// become a candidate. Values are price units for that symbol; volume sizing
// uses the broker contract value (gold: $100 per $1 at 1.0 lot; USTECm:
// $1 per point at 1.0 lot, i.e. $0.05/point at the 0.05 minimum).
export const SYMBOL_MONITOR_CONFIGS = {
  XAUUSDm: {
    displacementBody: 0.55, signalBody: 0.18, sweepTolerance: 0.03,
    pullbackNear: 0.15, pullbackBeyond: 0.85, staleTravel: 4.5,
    slBuffer: 0.5, preciseSweepMaxDepth: 4.5, preciseEntryDistance: 1.25,
    minRiskDistance: 0.8, shallowPullbackTolerance: 0.9, minPullbackDepth: 0.8, materialHysteresis: 0.12,
    valuePerUnitPerLot: 100, volumeMin: 0.01, volumeStep: 0.01, maxSuggestedVolume: 0.01,
  },
  USTECm: {
    displacementBody: 8, signalBody: 3, sweepTolerance: 0.5,
    pullbackNear: 3, pullbackBeyond: 14, staleTravel: 70,
    slBuffer: 4, preciseSweepMaxDepth: 70, preciseEntryDistance: 20,
    minRiskDistance: 10, shallowPullbackTolerance: 16, minPullbackDepth: 10, materialHysteresis: 2,
    valuePerUnitPerLot: 1, volumeMin: 0.05, volumeStep: 0.01, maxSuggestedVolume: 0.25,
  },
};

export function monitorConfig(symbol = 'XAUUSDm', overrides = {}) {
  return { ...(SYMBOL_MONITOR_CONFIGS[symbol] || SYMBOL_MONITOR_CONFIGS.XAUUSDm), ...overrides };
}

function sizedVolume(cfg, riskDistance) {
  if (!(riskDistance > 0)) return null;
  const perLotRisk = riskDistance * cfg.valuePerUnitPerLot;
  const raw = COMPLETE_SETUP_MAX_RISK_USD / perLotRisk;
  const stepped = Math.floor(raw / cfg.volumeStep + 1e-9) * cfg.volumeStep;
  const volume = Number(Math.min(cfg.maxSuggestedVolume || cfg.volumeMin, Math.max(cfg.volumeMin, stepped)).toFixed(2));
  const riskUsd = volume * perLotRisk;
  return riskUsd <= COMPLETE_SETUP_MAX_RISK_USD + 1e-9 ? { volume, riskUsd } : null;
}

export function rrAfterSpread({ side, entry, sl, tp, spread = 0.2 }) {
  const s = Math.max(0, Number(spread) || 0);
  // Entry is executable (bid for Sell, ask for Buy); exits cross the spread.
  const reward = side === 'sell' ? entry - tp - s : tp - entry;
  const risk = side === 'sell' ? sl - entry + s : entry - sl;
  return risk > 0 ? reward / risk : -Infinity;
}

function rangeMidline(m15 = []) {
  if (!m15.length) return null;
  const recent = m15.slice(-16);
  return (Math.max(...recent.map((c) => c.high)) +
    Math.min(...recent.map((c) => c.low))) / 2;
}

// Target ladder guard (2026-12-15 OTE/BSL defect): the first TP must be
// the nearest midline/next liquidity ahead of entry, including M5/M15
// internal liquidity, not a farther level chosen merely because it makes
// 1R. If that nearest level gives <1R after spread, the setup is not
// complete yet; do not skip over intervening BSL/SSL (for example gold
// Buy 3703.562 into BSL 3704.828/3704.984 at the deep-OTE edge of the
// 3713.065 -> 3672.207 leg). Farther levels are extension objectives only
// after the nearest target itself qualifies.
export function selectTargetLadder({ side, entry, sl, spread = 0.2, targetPool = [], aheadLimit = entry, requireNearest = false } = {}) {
  const buy = side === 'buy';
  const ahead = targetPool
    .filter((t) => Number.isFinite(Number(t.price)) &&
      (buy ? Number(t.price) > aheadLimit : Number(t.price) < aheadLimit))
    .map((t) => ({ ...t, price: Number(t.price) }))
    .sort((a, b) => buy ? a.price - b.price : b.price - a.price);
  const deduped = [];
  for (const target of ahead) {
    const prior = deduped[deduped.length - 1];
    if (prior && Math.abs(prior.price - target.price) < 0.001) {
      if (prior.type !== 'midline' && target.type === 'midline') deduped[deduped.length - 1] = target;
      continue;
    }
    deduped.push(target);
  }
  if (!deduped.length) return [];
  if (requireNearest) {
    const nearestRr = rrAfterSpread({ side, entry, sl, tp: deduped[0].price, spread });
    return nearestRr >= COMPLETE_SETUP_MIN_RR_AFTER_SPREAD ? deduped : [];
  }
  return deduped.filter((t) =>
    rrAfterSpread({ side, entry, sl, tp: t.price, spread }) >= COMPLETE_SETUP_MIN_RR_AFTER_SPREAD);
}

// Material target pool: M5/M15 swing liquidity formed before the sweep,
// plus midline/range extreme. Minor M1 swings inside the approach leg
// must not veto a valid POI, but the nearest material pool ahead of
// entry is the first TP (target-ladder guard above).
export function materialTargetPoolFor(side, { m5 = [], m15 = [], midline = null, beforeTime = null } = {}) {
  const buy = side === 'buy';
  const before = (l) => beforeTime == null || Number(l.time) < beforeTime;
  return (buy ? swings(m5, 1).highs : swings(m5, 1).lows).filter(before)
    .concat((buy ? swings(m15, 1).highs : swings(m15, 1).lows).filter(before))
    .map((l) => ({ price: l.price, type: 'next_liquidity' }))
    .concat(midline == null ? [] : [{ price: midline, type: 'midline' }])
    .concat(m15.length ? [{ price: buy ? Math.max(...m15.slice(-16).map((c) => c.high))
                                        : Math.min(...m15.slice(-16).map((c) => c.low)), type: 'next_liquidity' }] : []);
}

function targetPoolFor(side, { highs = [], lows = [], m5 = [], m15 = [], midline = null } = {}) {
  const buy = side === 'buy';
  const m5Swings = swings(m5, 1);
  const m15Swings = swings(m15, 1);
  const levels = buy
    ? [...highs, ...m5Swings.highs, ...m15Swings.highs]
    : [...lows, ...m5Swings.lows, ...m15Swings.lows];
  return levels.map((l) => ({ price: l.price, type: 'next_liquidity' }))
    .concat(midline == null ? [] : [{ price: midline, type: 'midline' }])
    .concat(m15.length ? [{ price: buy ? Math.max(...m15.slice(-16).map((c) => c.high))
                                        : Math.min(...m15.slice(-16).map((c) => c.low)), type: 'next_liquidity' }] : []);
}

export function tehranParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tehran', weekday: 'short', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    weekday: get('weekday'),
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
    time: `${get('hour')}:${get('minute')}`,
  };
}

export function sessionAt(date = new Date()) {
  const p = tehranParts(date);
  if (p.date < '2026-12-15' || p.date > '2026-12-18') return { ...p, session: null, reason: 'outside_trial_dates' };
  if (!['Tue', 'Wed', 'Thu', 'Fri'].includes(p.weekday)) return { ...p, session: null, reason: 'outside_trial_weekdays' };
  for (const s of monitorExpert.sessionsTehran) {
    const [sh, sm] = s.start.split(':').map(Number);
    const [eh, em] = s.end.split(':').map(Number);
    if (p.minutes >= sh * 60 + sm && p.minutes < eh * 60 + em) return { ...p, session: s.name, phase: s.phase || 'session', execution_window: s.executionWindow !== false, reason: s.phase === 'pre_session' ? 'in_pre_session_watch' : 'in_session' };
  }
  return { ...p, session: null, reason: 'outside_session_windows' };
}

// Quarterly Theory daily quarters in Tehran time for this trial. Q3 is
// New York AM manipulation in an XAMD reading; Q4/phase D starts at
// 20:30 Tehran and is the expected distribution window. The phase label
// never chooses direction by itself: the woken agent still needs a sweep,
// rejection/reclaim, Displacement, CHoCH and an agreeing candle sequence.
export function quarterPhaseAt(date = new Date()) {
  const p = tehranParts(date);
  if (p.minutes >= 14 * 60 + 30 && p.minutes < 20 * 60 + 30) {
    return { ...p, quarter: 'Q3', phase: 'new_york_am_manipulation', starts_tehran: '14:30', ends_tehran: '20:30' };
  }
  if (p.minutes >= 20 * 60 + 30 || p.minutes < 2 * 60 + 30) {
    return { ...p, quarter: 'Q4', phase: 'new_york_pm_distribution', starts_tehran: '20:30', ends_tehran: '02:30' };
  }
  if (p.minutes >= 2 * 60 + 30 && p.minutes < 8 * 60 + 30) {
    return { ...p, quarter: 'Q1', phase: 'asia', starts_tehran: '02:30', ends_tehran: '08:30' };
  }
  return { ...p, quarter: 'Q2', phase: 'london', starts_tehran: '08:30', ends_tehran: '14:30' };
}

// Between session windows the poll normally stays silent, but an open
// position/order must keep being watched every minute so a TP/SL close (or
// a limit fill) outside the windows still wakes the agent for journaling
// and reporting. Position-watch never produces setup candidates.
export function positionWatchNeeded(state = {}) {
  return Boolean(state.position_key || state.order_key);
}

export function positionKeyOf(positions = []) {
  return positions.map((p) => `${p.ticket}:${p.symbol}:${p.volume}:${p.price_open}:${p.sl}:${p.tp}`).sort().join('|');
}

export function orderKeyOf(orders = []) {
  return orders.map((o) => `${o.ticket}:${o.symbol}:${o.type}:${o.volume}:${o.price_open}:${o.sl}:${o.tp}`).sort().join('|');
}

// A position/order opened outside the session windows (e.g. a manual test
// trade after New York) is invisible to position_watch, which only trusts
// state written inside a window. Outside the windows, rediscover from a
// snapshot at a low cadence so such a position still gets watched to its
// TP/SL close instead of being found at the next session.
export const POSITION_DISCOVERY_INTERVAL_MS = 5 * 60 * 1000;
export function shouldDiscoverPosition(state = {}, nowMs = Date.now()) {
  if (positionWatchNeeded(state)) return false;
  const last = Number(state.last_position_discovery_at || 0);
  return nowMs - last >= POSITION_DISCOVERY_INTERVAL_MS;
}

export function closedCandles(candles, timeframe, nowMs = Date.now()) {
  const tf = TF_SECONDS[timeframe] || 60;
  const nowSec = Math.floor(nowMs / 1000);
  return (candles || []).filter((c) => Number(c.time) + tf <= nowSec + 2);
}

export function swings(candles, lookback = 2) {
  const highs = [], lows = [];
  for (let i = lookback; i < candles.length - lookback; i++) {
    const c = candles[i];
    let isHigh = true, isLow = true;
    for (let j = 1; j <= lookback; j++) {
      if (candles[i - j].high >= c.high || candles[i + j].high >= c.high) isHigh = false;
      if (candles[i - j].low <= c.low || candles[i + j].low <= c.low) isLow = false;
    }
    if (isHigh) highs.push({ index: i, price: c.high, time: c.time });
    if (isLow) lows.push({ index: i, price: c.low, time: c.time });
  }
  return { highs, lows };
}

function displacement(c, side, cfg = monitorConfig()) {
  const body = Math.abs(c.close - c.open);
  const range = Math.max(c.high - c.low, 0.001);
  if (body < cfg.displacementBody || body / range < 0.55) return false;
  return side === 'sell' ? c.close < c.open : c.close > c.open;
}

// Candidate identity for wake dedupe. Suggested entry is clamped to the
// POI and moves with every tick inside the zone; including it in the key
// flooded the agent queue on 2026-12-16 London (same Sell fingerprint
// re-woke every $0.5 bucket and reviews arrived 13-17 minutes stale).
// A signal flip is a real state change; entry drift inside the same POI
// is not.
export function candidateDedupeKey(candidate) {
  return `${candidate.fingerprint}:${candidate.signal ? 'signal' : 'nosignal'}`;
}

function signalCandle(c, side, cfg = monitorConfig()) {
  if (!c) return false;
  const body = Math.abs(c.close - c.open);
  if (side === 'sell') return c.close < c.open && body >= cfg.signalBody;
  return c.close > c.open && body >= cfg.signalBody;
}

// Find a recent internal/external liquidity sweep followed by rejection,
// displacement, CHoCH and a fresh pullback that is still near the POI.
// This intentionally wakes the agent for verification; it is not an order.
export function detectCandidate({ m1 = [], m5 = [], m15 = [], quote = {}, symbol = 'XAUUSDm', config = {}, nowMs = Date.now(), session = null } = {}) {
  const cfg = monitorConfig(symbol, config);
  // A stale snapshot quote must never manufacture or suppress a candidate:
  // on 2026-12-15 the poll snapshot quote stayed at 3684.867 from 19:03
  // while candles traded to 3692. The poll now fetches quote.get fresh;
  // this guard is the second line of defence.
  if (quote.received_at && nowMs - Number(quote.received_at) > 90_000) return null;
  const candles = m1;
  if (candles.length < 45) return null;
  const confirmed = swings(candles, 2);
  const internal = swings(candles, 1);
  const merge = (a, b) => [...a, ...b].filter((x, i, arr) =>
    arr.findIndex((y) => y.index === x.index && Math.abs(y.price - x.price) < 0.001) === i)
    .sort((x, y) => x.index - y.index);
  const highs = merge(confirmed.highs, internal.highs);
  const lows = merge(confirmed.lows, internal.lows);
  const last = candles[candles.length - 1];
  const price = Number(quote.bid || last.close);
  const ask = Number(quote.ask || price + 0.2);
  const spread = Math.max(0, ask - price);
  const midline = rangeMidline(m15);
  const candidates = [];

  // Bearish: sweep a prior internal/external high, close back below it,
  // displace through an intervening low (CHoCH), then pull back fresh.
  for (const level of highs.slice(-14)) {
    const sweepIdx = candles.findIndex((c, i) => i > level.index + 2 && i >= candles.length - 40 &&
      c.high > level.price + cfg.sweepTolerance && c.close < level.price);
    if (sweepIdx < 0) continue;
    const sweep = candles[sweepIdx];
    const interveningLows = lows.filter((l) => l.index > level.index && l.index < sweepIdx);
    const chochLevel = interveningLows.length ? interveningLows[interveningLows.length - 1].price :
      Math.min(...candles.slice(level.index, sweepIdx).map((c) => c.low));
    const chochIdx = candles.findIndex((c, i) => i > sweepIdx && c.close < chochLevel && displacement(c, 'sell', cfg));
    if (chochIdx < 0 || chochIdx < candles.length - 14 || chochIdx - sweepIdx > 8) continue;
    const extreme = Math.max(...candles.slice(sweepIdx, chochIdx + 1).map((c) => c.high));
    if (candles.slice(chochIdx + 1).some((c) => c.close > extreme)) continue;
    const postLow = Math.min(...candles.slice(chochIdx).map((c) => c.low));
    const pullbackHigh = Math.max(...candles.slice(chochIdx).map((c) => c.high));
    const poiLow = Math.min(chochLevel, level.price);
    const poiHigh = Math.max(level.price, Math.min(extreme, chochLevel + (extreme - chochLevel) * 0.79));
    const freshPullback = pullbackHigh >= poiLow - cfg.pullbackNear && price >= poiLow - cfg.pullbackBeyond && price <= poiHigh + cfg.pullbackBeyond * 0.45;
    const notStale = postLow > chochLevel - Math.max(cfg.staleTravel, (extreme - chochLevel) * 1.8);
    if (!freshPullback || !notStale) continue;
    const entry = round(Math.min(Math.max(price, poiLow), poiHigh));
    const sl = round(extreme + cfg.slBuffer);
    const risk = sl - entry;
    const sized = sizedVolume(cfg, risk);
    if (risk <= cfg.minRiskDistance || !sized) continue;
    // Nearest material target must itself give 1R (2026-12-17 London
    // defect: precise Buy 3679.853/SL 3675.573 was paired with TP
    // 3684.476 at 1.08R, skipping material M5 BSL 3683.041 at <1R,
    // after price had already traded 3684.769 through that TP).
    const targets = selectTargetLadder({
      side: 'sell', entry, sl, spread, requireNearest: true,
      targetPool: materialTargetPoolFor('sell', { m5, m15, midline, beforeTime: sweep.time }),
    });
    if (!targets.length) continue;
    const tp = round(targets[0].price);
    const targetType = targets[0].type;
    const extension = targets.find((t) => t.price < tp &&
      rrAfterSpread({ side: 'sell', entry, sl, tp: t.price, spread }) >= TP_EXTENSION_TARGET_RR);
    const sweepDepth = extreme - level.price;
    candidates.push({
      side: 'sell', model: 'precise_sweep_reclaim_choch_fresh_pullback',
      entry_type: 'sell-limit', execution_mode: 'place_limit_at_poi_immediately',
      signal_required_for_limit: false,
      liquidity_level: round(level.price), sweep_extreme: round(extreme),
      sweep_depth: round(sweepDepth), reclaim_close: round(sweep.close),
      entry_distance_from_liquidity: round(Math.abs(entry - level.price)),
      precise_sweep: sweepDepth >= cfg.sweepTolerance && sweepDepth <= cfg.preciseSweepMaxDepth &&
        Math.abs(entry - level.price) <= cfg.preciseEntryDistance,
      choch_level: round(chochLevel), poi_zone: [round(poiLow), round(poiHigh)],
      entry_zone: [round(poiLow), round(poiHigh)], suggested_entry: entry,
      suggested_sl: sl, suggested_tp: tp, target_type: targetType,
      risk_usd_at_001: round(sized.riskUsd, 2), risk_usd: round(sized.riskUsd, 2), suggested_volume: sized.volume, symbol,
      rr: round((entry - tp) / risk, 2),
      rr_after_spread: round(rrAfterSpread({ side: 'sell', entry, sl, tp, spread }), 2),
      min_rr_after_spread: COMPLETE_SETUP_MIN_RR_AFTER_SPREAD,
      extension_tp: extension ? round(extension.price) : null,
      extension_target_type: extension?.type || null,
      extension_rr_after_spread: extension ? round(rrAfterSpread({ side: 'sell', entry, sl, tp: extension.price, spread }), 2) : null,
      tp_extension_rule: 'extend_only_if_structure_momentum_continue_without_clear_reversal',
      signal: signalCandle(last, 'sell', cfg),
      sweep_time: sweep.time, choch_time: candles[chochIdx].time,
      fingerprint: `${symbol}:sell:${round(level.price, 2)}:${candles[chochIdx].time}`,
    });
  }

  // Bullish mirror.
  for (const level of lows.slice(-14)) {
    const sweepIdx = candles.findIndex((c, i) => i > level.index + 2 && i >= candles.length - 40 &&
      c.low < level.price - cfg.sweepTolerance && c.close > level.price);
    if (sweepIdx < 0) continue;
    const sweep = candles[sweepIdx];
    const interveningHighs = highs.filter((h) => h.index > level.index && h.index < sweepIdx);
    const chochLevel = interveningHighs.length ? interveningHighs[interveningHighs.length - 1].price :
      Math.max(...candles.slice(level.index, sweepIdx).map((c) => c.high));
    const chochIdx = candles.findIndex((c, i) => i > sweepIdx && c.close > chochLevel && displacement(c, 'buy', cfg));
    if (chochIdx < 0 || chochIdx < candles.length - 14 || chochIdx - sweepIdx > 8) continue;
    const extreme = Math.min(...candles.slice(sweepIdx, chochIdx + 1).map((c) => c.low));
    if (candles.slice(chochIdx + 1).some((c) => c.close < extreme)) continue;
    const postHigh = Math.max(...candles.slice(chochIdx).map((c) => c.high));
    const pullbackLow = Math.min(...candles.slice(chochIdx).map((c) => c.low));
    const poiHigh = Math.max(chochLevel, level.price);
    const poiLow = Math.min(level.price, Math.max(extreme, chochLevel - (chochLevel - extreme) * 0.79));
    const freshPullback = pullbackLow <= poiHigh + cfg.pullbackNear && ask <= poiHigh + cfg.pullbackBeyond && ask >= poiLow - cfg.pullbackBeyond * 0.45;
    const notStale = postHigh < chochLevel + Math.max(cfg.staleTravel, (chochLevel - extreme) * 1.8);
    if (!freshPullback || !notStale) continue;
    const entry = round(Math.max(Math.min(ask, poiHigh), poiLow));
    const sl = round(extreme - cfg.slBuffer);
    const risk = entry - sl;
    const sized = sizedVolume(cfg, risk);
    if (risk <= cfg.minRiskDistance || !sized) continue;
    const targets = selectTargetLadder({
      side: 'buy', entry, sl, spread, requireNearest: true,
      targetPool: materialTargetPoolFor('buy', { m5, m15, midline, beforeTime: sweep.time }),
    });
    if (!targets.length) continue;
    const tp = round(targets[0].price);
    const targetType = targets[0].type;
    const extension = targets.find((t) => t.price > tp &&
      rrAfterSpread({ side: 'buy', entry, sl, tp: t.price, spread }) >= TP_EXTENSION_TARGET_RR);
    const sweepDepth = level.price - extreme;
    candidates.push({
      side: 'buy', model: 'precise_sweep_reclaim_choch_fresh_pullback',
      entry_type: 'buy-limit', execution_mode: 'place_limit_at_poi_immediately',
      signal_required_for_limit: false,
      liquidity_level: round(level.price), sweep_extreme: round(extreme),
      sweep_depth: round(sweepDepth), reclaim_close: round(sweep.close),
      entry_distance_from_liquidity: round(Math.abs(entry - level.price)),
      precise_sweep: sweepDepth >= cfg.sweepTolerance && sweepDepth <= cfg.preciseSweepMaxDepth &&
        Math.abs(entry - level.price) <= cfg.preciseEntryDistance,
      choch_level: round(chochLevel), poi_zone: [round(poiLow), round(poiHigh)],
      entry_zone: [round(poiLow), round(poiHigh)], suggested_entry: entry,
      suggested_sl: sl, suggested_tp: tp, target_type: targetType,
      risk_usd_at_001: round(sized.riskUsd, 2), risk_usd: round(sized.riskUsd, 2), suggested_volume: sized.volume, symbol,
      rr: round((tp - entry) / risk, 2),
      rr_after_spread: round(rrAfterSpread({ side: 'buy', entry, sl, tp, spread }), 2),
      min_rr_after_spread: COMPLETE_SETUP_MIN_RR_AFTER_SPREAD,
      extension_tp: extension ? round(extension.price) : null,
      extension_target_type: extension?.type || null,
      extension_rr_after_spread: extension ? round(rrAfterSpread({ side: 'buy', entry, sl, tp: extension.price, spread }), 2) : null,
      tp_extension_rule: 'extend_only_if_structure_momentum_continue_without_clear_reversal',
      signal: signalCandle(last, 'buy', cfg),
      sweep_time: sweep.time, choch_time: candles[chochIdx].time,
      fingerprint: `${symbol}:buy:${round(level.price, 2)}:${candles[chochIdx].time}`,
    });
  }


  // New York candle-by-candle primary execution (user rule 2026-12-15
  // evening): after a pre-marked liquidity sweep + failure to accept /
  // reclaim or rejection + Displacement + confirmed CHoCH, do not wait for
  // a deep POI limit that price may never revisit. Wake the agent for an
  // immediate market entry near the trigger, or on the first shallow
  // pullback / valid continuation candle, while at least 1R remains to the
  // midline/next liquidity. This is not unrestricted chasing: the CHoCH
  // must be recent, the candle sequence must agree, current price must not
  // have travelled beyond the symbol-scaled stale distance from the CHoCH
  // level, the target must still be ahead, SL stays behind the protected
  // pullback/opposite-candle structure, and risk stays within the cap.
  // Management is candle-by-candle: free/trail only after an opposite
  // candle closes; extend TP toward next liquidity/about 2R only while
  // structure and momentum continue without clear reversal signs.
  if (session === 'new_york') {
    for (const side of ['buy', 'sell']) {
      const buy = side === 'buy';
      for (let chochIdx = Math.max(10, candles.length - 10); chochIdx < candles.length; chochIdx++) {
        const choch = candles[chochIdx];
        if (!displacement(choch, side, cfg)) continue;
        const prior = candles.slice(chochIdx - 6, chochIdx);
        const chochLevel = buy ? Math.max(...prior.map((c) => c.high)) : Math.min(...prior.map((c) => c.low));
        if (buy ? choch.close <= chochLevel : choch.close >= chochLevel) continue;
        const window = candles.slice(Math.max(0, chochIdx - 24), chochIdx + 1);
        const extreme = buy ? Math.min(...window.map((c) => c.low)) : Math.max(...window.map((c) => c.high));
        const levelPool = (buy ? lows : highs).filter((l) => l.index < chochIdx - 2 && l.index >= chochIdx - 45 &&
          (buy ? extreme < l.price - cfg.sweepTolerance && choch.close > l.price
               : extreme > l.price + cfg.sweepTolerance && choch.close < l.price));
        if (!levelPool.length) continue;
        const level = levelPool[levelPool.length - 1];
        const after = candles.slice(chochIdx + 1);
        if (after.some((c) => buy ? c.close < extreme : c.close > extreme)) continue;
        const entry = round(buy ? ask : price);
        const travelFromChoch = buy ? entry - chochLevel : chochLevel - entry;
        if (travelFromChoch < -cfg.pullbackBeyond || travelFromChoch > cfg.staleTravel) continue;
        const sequence = [choch, ...after];
        const sameDirectionCloses = sequence.filter((c) => buy ? c.close > c.open : c.close < c.open).length;
        const continuation = after.some((c) => signalCandle(c, side, cfg) &&
          (buy ? c.high > choch.high || c.close > chochLevel : c.low < choch.low || c.close < chochLevel));
        const pullbackExtreme = after.length
          ? (buy ? Math.min(...after.map((c) => c.low)) : Math.max(...after.map((c) => c.high)))
          : (buy ? choch.low : choch.high);
        const pullbackDepth = buy ? choch.close - pullbackExtreme : pullbackExtreme - choch.close;
        const shallowPullback = after.length > 0 && pullbackDepth >= cfg.minPullbackDepth &&
          (buy ? pullbackExtreme >= chochLevel - cfg.shallowPullbackTolerance
               : pullbackExtreme <= chochLevel + cfg.shallowPullbackTolerance);
        // Valid trigger states: CHoCH candle just closed near price, a
        // shallow pullback followed by continuation, or a valid
        // continuation candle sequence. A lone old CHoCH is not enough.
        const triggerFresh = after.length === 0 || continuation || shallowPullback;
        if (!triggerFresh || sameDirectionCloses < 1) continue;
        if (after.length > 0 && !continuation && !(shallowPullback && signalCandle(last, side, cfg))) continue;
        const protectedExtreme = shallowPullback ? pullbackExtreme : (buy ? choch.low : choch.high);
        const sl = round(buy ? protectedExtreme - cfg.slBuffer : protectedExtreme + cfg.slBuffer);
        const risk = buy ? entry - sl : sl - entry;
        const sized = sizedVolume(cfg, risk);
        if (risk <= cfg.minRiskDistance || !sized) continue;
        const postExtreme = buy ? Math.max(...candles.slice(chochIdx).map((c) => c.high))
                                : Math.min(...candles.slice(chochIdx).map((c) => c.low));
        const targets = selectTargetLadder({
          side, entry, sl, spread, requireNearest: true,
          targetPool: targetPoolFor(side, { highs, lows, m5, m15, midline }),
          aheadLimit: buy ? Math.max(entry, postExtreme + cfg.sweepTolerance)
                          : Math.min(entry, postExtreme - cfg.sweepTolerance),
        });
        if (!targets.length) continue;
        const tp = round(targets[0].price);
        // Target already taken before the limit can fill = stale POI
        // (2026-12-16 London gold: armed Sell 3655.557 / TP 3653.166
        // while price already traded 3651.208).
        if (buy ? ask >= tp : price <= tp) continue;
        const extension = targets.find((t) => (buy ? t.price > tp : t.price < tp) &&
          rrAfterSpread({ side, entry, sl, tp: t.price, spread }) >= TP_EXTENSION_TARGET_RR);
        candidates.push({
          side, symbol, model: 'ny_candle_by_candle_continuation',
          entry_type: buy ? 'market-buy' : 'market-sell',
          execution_mode: 'candle_by_candle_market_or_shallow_pullback',
          do_not_wait_deep_limit: true,
          liquidity_level: round(level.price), sweep_extreme: round(extreme),
          sweep_depth: round(Math.abs(level.price - extreme)),
          reclaim_close: round(choch.close),
          entry_distance_from_liquidity: round(Math.abs(entry - level.price)),
          precise_sweep: Math.abs(level.price - extreme) <= cfg.preciseSweepMaxDepth,
          choch_level: round(chochLevel), pullback_extreme: round(pullbackExtreme),
          protected_extreme: round(protectedExtreme),
          candle_sequence_same_direction: sameDirectionCloses,
          poi_zone: [round(Math.min(entry, chochLevel)), round(Math.max(entry, chochLevel))],
          entry_zone: [round(Math.min(entry, chochLevel)), round(Math.max(entry, chochLevel))],
          suggested_entry: entry, suggested_sl: sl, suggested_tp: tp,
          target_type: targets[0].type,
          risk_usd_at_001: round(sized.riskUsd, 2), risk_usd: round(sized.riskUsd, 2),
          suggested_volume: sized.volume,
          rr: round(Math.abs(tp - entry) / risk, 2),
          rr_after_spread: round(rrAfterSpread({ side, entry, sl, tp, spread }), 2),
          min_rr_after_spread: COMPLETE_SETUP_MIN_RR_AFTER_SPREAD,
          extension_tp: extension ? round(extension.price) : null,
          extension_target_type: extension?.type || null,
          extension_rr_after_spread: extension ? round(rrAfterSpread({ side, entry, sl, tp: extension.price, spread }), 2) : null,
          tp_extension_rule: 'extend_only_if_structure_momentum_continue_without_clear_reversal',
          management_rule: 'free_or_trail_only_after_opposite_candle_closes_never_move_sl_farther',
          signal: true, sweep_time: level.time, choch_time: choch.time,
          fingerprint: `${symbol}:${side}:ny-candle:${round(level.price, 2)}:${choch.time}`,
        });
      }
    }
  }

  // Shallow-pullback continuation (2026-12-15 defect): the core detector
  // required a single-candle sweep+reclaim and price still inside the POI,
  // so gold's multi-candle sweep of 3687.72 to 3683.864, displacement
  // CHoCH close above 3688.588 at 19:09, shallow pullback to only
  // 3688.27 and continuation to 3692.23 produced candidate=null. This
  // sequence wakes the agent for a retest limit at the unmitigated
  // FVG/broken level instead of demanding a deep pullback or chasing.
  for (const side of ['buy', 'sell']) {
    const buy = side === 'buy';
    for (let chochIdx = Math.max(10, candles.length - 14); chochIdx < candles.length; chochIdx++) {
      const choch = candles[chochIdx];
      if (!displacement(choch, side, cfg)) continue;
      const prior = candles.slice(chochIdx - 6, chochIdx);
      const chochLevel = buy ? Math.max(...prior.map((c) => c.high)) : Math.min(...prior.map((c) => c.low));
      if (buy ? choch.close <= chochLevel : choch.close >= chochLevel) continue;
      // Prior liquidity sweep + reclaim before/at the CHoCH candle.
      const window = candles.slice(Math.max(0, chochIdx - 24), chochIdx + 1);
      const extreme = buy ? Math.min(...window.map((c) => c.low)) : Math.max(...window.map((c) => c.high));
      const levelPool = (buy ? lows : highs).filter((l) => l.index < chochIdx - 2 && l.index >= chochIdx - 45 &&
        (buy ? extreme < l.price - cfg.sweepTolerance && choch.close > l.price
             : extreme > l.price + cfg.sweepTolerance && choch.close < l.price));
      if (!levelPool.length) continue;
      const level = levelPool[levelPool.length - 1];
      const after = candles.slice(chochIdx + 1);
      if (!after.length) continue;
      if (after.some((c) => buy ? c.close < extreme : c.close > extreme)) continue;
      const pullbackExtreme = buy ? Math.min(...after.map((c) => c.low)) : Math.max(...after.map((c) => c.high));
      const shallow = buy
        ? pullbackExtreme >= chochLevel - cfg.shallowPullbackTolerance && pullbackExtreme > extreme
        : pullbackExtreme <= chochLevel + cfg.shallowPullbackTolerance && pullbackExtreme < extreme;
      if (!shallow) continue;
      const pullbackDepth = buy ? choch.close - pullbackExtreme : pullbackExtreme - choch.close;
      if (pullbackDepth < cfg.minPullbackDepth) continue;
      const postExtreme = buy ? Math.max(...candles.slice(chochIdx).map((c) => c.high))
                              : Math.min(...candles.slice(chochIdx).map((c) => c.low));
      // A shallow continuation is dead once price reaches opposing
      // liquidity and displaces back through the latest intervening
      // higher-low/lower-high. On 2026-12-16 gold reclaimed to 3667.04,
      // rejected the 3666.69-3667.36 BSL cluster and closed 3660.918
      // through the 3664.106 higher low; the detector still emitted a
      // Buy retest at 3659.525 into that bearish displacement.
      const extremeOffset = after.findIndex((c) => buy ? c.high === postExtreme : c.low === postExtreme);
      if (extremeOffset > 0) {
        const intervening = after.slice(0, extremeOffset);
        const protectedSwing = buy ? Math.max(...intervening.map((c) => c.low))
                                   : Math.min(...intervening.map((c) => c.high));
        const opposingDisplacement = after.slice(extremeOffset).some((c) =>
          displacement(c, buy ? 'sell' : 'buy', cfg) &&
          (buy ? c.close < protectedSwing : c.close > protectedSwing));
        if (opposingDisplacement) continue;
      }
      const continuation = after.some((c) => signalCandle(c, side, cfg) &&
        (buy ? c.high > choch.high || c.close > chochLevel : c.low < choch.low || c.close < chochLevel));
      if (!continuation) continue;
      // Retest POI: bullish FVG top / broken CHoCH level (mirror for sell).
      const fvgEdge = buy
        ? (candles[chochIdx + 1] && candles[chochIdx + 1].low > candles[chochIdx - 1].high
            ? candles[chochIdx + 1].low : chochLevel)
        : (candles[chochIdx + 1] && candles[chochIdx + 1].high < candles[chochIdx - 1].low
            ? candles[chochIdx + 1].high : chochLevel);
      const entry = round(buy ? Math.max(chochLevel, Math.min(fvgEdge, choch.close))
                              : Math.min(chochLevel, Math.max(fvgEdge, choch.close)));
      const sl = round(buy ? pullbackExtreme - cfg.slBuffer : pullbackExtreme + cfg.slBuffer);
      const risk = buy ? entry - sl : sl - entry;
      const sized = sizedVolume(cfg, risk);
      if (risk <= cfg.minRiskDistance || !sized) continue;
      const targets = selectTargetLadder({
        side, entry, sl, spread,
        targetPool: targetPoolFor(side, { highs, lows, m5, m15, midline }),
        aheadLimit: buy ? Math.max(entry, postExtreme + cfg.sweepTolerance)
                        : Math.min(entry, postExtreme - cfg.sweepTolerance),
      });
      if (!targets.length) continue;
      const tp = round(targets[0].price);
      const currentDistance = buy ? ask - entry : entry - price;
      if (currentDistance > cfg.staleTravel) continue;
      // TP already traded before the retest limit can fill = stale POI
      // (2026-12-17 pre-New York USTECm: Buy 26709.2/SL 26689.2/
      // TP 26730.14 woke after the 17:38 M1 high 26730.45 had taken the
      // TP and the first pullback to 26693.2 was already done). Same
      // guard as the precise/armed models; the shallow model lacked it.
      if (buy ? ask >= tp : price <= tp) continue;
      const extension = targets.find((t) => (buy ? t.price > tp : t.price < tp) &&
        rrAfterSpread({ side, entry, sl, tp: t.price, spread }) >= TP_EXTENSION_TARGET_RR);
      candidates.push({
        side, symbol, model: 'shallow_pullback_continuation_retest',
        entry_type: buy ? 'buy-limit' : 'sell-limit',
        liquidity_level: round(level.price), sweep_extreme: round(extreme),
        sweep_depth: round(Math.abs(level.price - extreme)),
        reclaim_close: round(choch.close),
        entry_distance_from_liquidity: round(Math.abs(entry - level.price)),
        precise_sweep: Math.abs(level.price - extreme) <= cfg.preciseSweepMaxDepth,
        choch_level: round(chochLevel), pullback_extreme: round(pullbackExtreme),
        poi_zone: [round(Math.min(entry, chochLevel)), round(Math.max(entry, chochLevel))],
        entry_zone: [round(Math.min(entry, chochLevel)), round(Math.max(entry, chochLevel))],
        suggested_entry: entry, suggested_sl: sl, suggested_tp: tp,
        target_type: targets[0].type,
        risk_usd_at_001: round(sized.riskUsd, 2), risk_usd: round(sized.riskUsd, 2),
        suggested_volume: sized.volume,
        rr: round(Math.abs(tp - entry) / risk, 2),
        rr_after_spread: round(rrAfterSpread({ side, entry, sl, tp, spread }), 2),
        min_rr_after_spread: COMPLETE_SETUP_MIN_RR_AFTER_SPREAD,
        extension_tp: extension ? round(extension.price) : null,
        extension_target_type: extension?.type || null,
        extension_rr_after_spread: extension ? round(rrAfterSpread({ side, entry, sl, tp: extension.price, spread }), 2) : null,
        tp_extension_rule: 'extend_only_if_structure_momentum_continue_without_clear_reversal',
        signal: true, sweep_time: level.time, choch_time: choch.time,
        fingerprint: `${symbol}:${side}:shallow:${round(level.price, 2)}:${choch.time}`,
      });
    }
  }

  // Armed liquidity-POI limit (2026-12-16 London defect): after the
  // 3647.739 spike, gold rebounded into the repeated internal BSL
  // cluster 3666.692/3666.913/3667.144/3667.357, swept it to 3667.04,
  // rejected to 3664.416 and displaced to 3658.776 without a fresh
  // pullback. The precise detector only wakes after CHoCH + pullback,
  // so no Sell limit was ever armed at the cluster. When price is
  // approaching a repeated internal liquidity cluster against the M15
  // displacement direction, wake early to place the limit at the POI
  // edge with SL beyond the whole cluster; the agent still verifies
  // cycle/session context and cancels on acceptance through the cluster.
  if (['pre_london', 'london', 'pre_new_york', 'new_york'].includes(session)) {
    const lastM15 = m15[m15.length - 1];
    const m15Bearish = lastM15 && (lastM15.close < lastM15.open || (midline != null && price < midline));
    const m15Bullish = lastM15 && (lastM15.close > lastM15.open || (midline != null && ask > midline));
    for (const side of ['sell', 'buy']) {
      const buy = side === 'buy';
      if (buy ? !m15Bullish : !m15Bearish) continue;
      const pool = (buy ? lows : highs).filter((l) => l.index >= candles.length - 90);
      const clusters = [];
      for (const level of pool) {
        const members = pool.filter((x) => Math.abs(x.price - level.price) <= cfg.preciseEntryDistance);
        if (members.length >= 2) clusters.push(members);
      }
      const materialPool = buy ? swings(m5, 1).lows : swings(m5, 1).highs;
      for (const members of clusters) {
        // At least one cluster member must be material M5 liquidity, not
        // only minor M1 noise.
        if (!members.some((x) => materialPool.some((y) => Math.abs(y.price - x.price) <= cfg.preciseEntryDistance))) continue;
        const prices = members.map((x) => x.price);
        const entry = round(buy ? Math.max(...prices) : Math.min(...prices));
        const farEdge = buy ? Math.min(...prices) : Math.max(...prices);
        const distance = buy ? ask - entry : entry - price;
        if (distance <= 0 || distance > cfg.staleTravel) continue;
        if (candles.slice(-12).some((c) => buy ? c.close < farEdge : c.close > farEdge)) continue;
        const sl = round(buy ? farEdge - cfg.slBuffer : farEdge + cfg.slBuffer);
        const risk = buy ? entry - sl : sl - entry;
        const sized = sizedVolume(cfg, risk);
        if (risk <= cfg.minRiskDistance || !sized) continue;
        // Nearest material target only: every minor M1 swing low/high
        // inside the approach leg would otherwise veto a valid POI
        // (3665.832 sat $0.86 below the 3666.692 Sell entry).
        const materialTargets = (buy ? swings(m5, 1).highs : swings(m5, 1).lows)
          .concat(buy ? swings(m15, 1).highs : swings(m15, 1).lows)
          .map((l) => ({ price: l.price, type: 'next_liquidity' }))
          .concat(midline == null ? [] : [{ price: midline, type: 'midline' }]);
        const targets = selectTargetLadder({
          side, entry, sl, spread, requireNearest: true,
          targetPool: materialTargets,
          aheadLimit: entry,
        });
        if (!targets.length) continue;
        const tp = round(targets[0].price);
        // TP already traded before the limit can fill = stale/mitigated POI,
        // not a fresh approach (2026-12-17 London USTECm: armed Buy
        // 26721.07/SL 26703.75/TP 26747.90 woke while Ask was 26789.80,
        // after the origin cluster had already displaced to 26798.39).
        // The same guard existed only in the New York model; the armed
        // model must not re-arm an origin whose first target is gone.
        if (buy ? ask >= tp : price <= tp) continue;
        const extension = targets.find((t) => (buy ? t.price > tp : t.price < tp) &&
          rrAfterSpread({ side, entry, sl, tp: t.price, spread }) >= TP_EXTENSION_TARGET_RR);
        candidates.push({
          side, symbol, model: 'armed_liquidity_poi_limit',
          entry_type: buy ? 'buy-limit' : 'sell-limit',
          execution_mode: 'place_limit_at_poi_immediately',
          signal_required_for_limit: false,
          liquidity_level: entry, liquidity_cluster: prices.map((x) => round(x)),
          sweep_extreme: round(farEdge), sweep_depth: 0,
          reclaim_close: round(last.close),
          entry_distance_from_liquidity: 0, precise_sweep: true,
          choch_level: entry, poi_zone: [round(Math.min(entry, farEdge)), round(Math.max(entry, farEdge))],
          entry_zone: [round(Math.min(entry, farEdge)), round(Math.max(entry, farEdge))],
          suggested_entry: entry, suggested_sl: sl, suggested_tp: tp,
          target_type: targets[0].type,
          risk_usd_at_001: round(sized.riskUsd, 2), risk_usd: round(sized.riskUsd, 2),
          suggested_volume: sized.volume,
          rr: round(Math.abs(tp - entry) / risk, 2),
          rr_after_spread: round(rrAfterSpread({ side, entry, sl, tp, spread }), 2),
          min_rr_after_spread: COMPLETE_SETUP_MIN_RR_AFTER_SPREAD,
          extension_tp: extension ? round(extension.price) : null,
          extension_target_type: extension?.type || null,
          extension_rr_after_spread: extension ? round(rrAfterSpread({ side, entry, sl, tp: extension.price, spread }), 2) : null,
          tp_extension_rule: 'extend_only_if_structure_momentum_continue_without_clear_reversal',
          cancel_rule: 'cancel_on_m1_acceptance_through_liquidity_cluster_far_edge',
          signal: false, sweep_time: last.time, choch_time: last.time,
          fingerprint: `${symbol}:${side}:armed-poi:${entry}:${round(farEdge, 2)}`,
        });
      }
    }
  }

  candidates.sort((a, b) =>
    Number(b.model === 'ny_candle_by_candle_continuation') -
      Number(a.model === 'ny_candle_by_candle_continuation') ||
    Number(b.model === 'precise_sweep_reclaim_choch_fresh_pullback') -
      Number(a.model === 'precise_sweep_reclaim_choch_fresh_pullback') ||
    Number(b.model === 'armed_liquidity_poi_limit') -
      Number(a.model === 'armed_liquidity_poi_limit') ||
    Number(b.signal) - Number(a.signal) ||
    Number(b.precise_sweep) - Number(a.precise_sweep) ||
    a.entry_distance_from_liquidity - b.entry_distance_from_liquidity ||
    b.choch_time - a.choch_time || b.rr - a.rr);
  return candidates[0] || null;
}

// User-authorized early exit for the specific 2026-12-15 London range Buy.
// Detection only: wake the agent to verify and close; never close from here.
// Noise/wicks are not enough. A wake requires one clear invalidation:
// (1) two consecutive closed M15 bodies below the reclaimed range low, or
// (2) a fresh bearish sweep/CHoCH candidate after entry, or
// (3) a bearish displacement M5 body close through the reclaim structure.
export const authorizedEarlyExit = {
  ticket: 1000000002,
  symbol: 'XAUUSDm',
  side: 'buy',
  entry: 3695.9,
  rangeLow: 3695.973,
  reclaimStructureLow: 3695.41,
};

export function detectAuthorizedEarlyExit({ position = null, m1 = [], m5 = [], m15 = [], quote = {} } = {}) {
  if (!position || Number(position.ticket) !== authorizedEarlyExit.ticket) return null;
  if (position.symbol !== authorizedEarlyExit.symbol) return null;
  if (Math.abs(Number(position.price_open) - authorizedEarlyExit.entry) > 0.001) return null;

  const entryTime = Number(position.time || 0);
  const recentM15 = m15.filter((c) => c.time + 900 > entryTime).slice(-2);
  if (recentM15.length === 2 && recentM15.every((c) => c.close < authorizedEarlyExit.rangeLow)) {
    return {
      type: 'authorized_early_exit',
      reason: 'm15_acceptance_below_range_low',
      ticket: authorizedEarlyExit.ticket,
      range_low: authorizedEarlyExit.rangeLow,
      m15_closes: recentM15.map((c) => round(c.close)),
      fingerprint: `early-exit:${authorizedEarlyExit.ticket}:m15:${recentM15[1].time}`,
    };
  }

  const candidate = detectCandidate({ m1, m5, m15, quote });
  if (candidate?.side === 'sell' && Number(candidate.choch_time) >= entryTime) {
    return {
      type: 'authorized_early_exit',
      reason: 'bearish_sweep_choch_displacement_after_entry',
      ticket: authorizedEarlyExit.ticket,
      candidate,
      fingerprint: `early-exit:${authorizedEarlyExit.ticket}:choch:${candidate.choch_time}`,
    };
  }

  const lastM5 = m5[m5.length - 1];
  if (lastM5 && lastM5.time + 300 > entryTime &&
      lastM5.close < authorizedEarlyExit.reclaimStructureLow &&
      displacement(lastM5, 'sell')) {
    return {
      type: 'authorized_early_exit',
      reason: 'm5_displacement_close_through_reclaim_structure',
      ticket: authorizedEarlyExit.ticket,
      reclaim_structure_low: authorizedEarlyExit.reclaimStructureLow,
      m5_close: round(lastM5.close),
      fingerprint: `early-exit:${authorizedEarlyExit.ticket}:m5:${lastM5.time}`,
    };
  }
  return null;
}

// Generalized user-authorized early exit: wake only on a clear opposing
// sweep + displacement + CHoCH candidate formed after entry. The woken
// agent verifies fresh data and closes only if invalidation is clear;
// noise/wicks/ordinary pullbacks never wake it. Detection never closes.
export function detectClearInvalidation({ position = null, m1 = [], m5 = [], m15 = [], quote = {} } = {}) {
  if (!position || position.symbol !== 'XAUUSDm') return null;
  const side = Number(position.type) === 0 ? 'buy' : Number(position.type) === 1 ? 'sell' : null;
  if (!side) return null;
  const entryTime = Number(position.time || 0);
  const candidate = detectCandidate({ m1, m5, m15, quote });
  if (!candidate || candidate.side === side) return null;
  if (Number(candidate.choch_time) < entryTime) return null;
  return {
    type: 'clear_invalidation_early_exit',
    reason: side === 'buy' ? 'bearish_sweep_choch_displacement_after_entry' : 'bullish_sweep_choch_displacement_after_entry',
    ticket: Number(position.ticket),
    position_side: side,
    candidate,
    fingerprint: `clear-invalidation:${position.ticket}:${candidate.fingerprint}`,
  };
}


// Material-event watcher for the faster (10-second) phase-D poll. The
// one-minute poll only woke on a complete candidate, so a BSL sweep,
// rejection back below it, reclaim, or a fresh M1 displacement CHoCH could
// pass without an immediate update. This detector is stateful and
// hysteresis-guarded: it wakes once when executable price crosses a
// material M5/M15 swing-liquidity level, once when it rejects/reclaims
// back through that level, and once for a newly closed M1 displacement
// close through the prior six-candle structure. It never places orders and
// a cross alone is not called acceptance or a complete setup.
export function detectMaterialLiquidityEvents({ symbol = 'XAUUSDm', m1 = [], m5 = [], m15 = [], quote = {}, previous = {}, nowMs = Date.now() } = {}) {
  const cfg = monitorConfig(symbol);
  const bid = Number(quote.bid);
  const ask = Number(quote.ask || bid);
  if (!Number.isFinite(bid) || !Number.isFinite(ask)) return { events: [], state: previous || {} };
  if (quote.received_at && nowMs - Number(quote.received_at) > 90_000) return { events: [], state: previous || {} };
  const mid = (bid + ask) / 2;
  const window = cfg.staleTravel * 2.5;
  const levels = [];
  for (const [timeframe, candles] of [['M5', m5], ['M15', m15]]) {
    const found = swings(candles, 2);
    for (const x of found.highs.slice(-10)) levels.push({ side: 'high', price: x.price, time: x.time, timeframe });
    for (const x of found.lows.slice(-10)) levels.push({ side: 'low', price: x.price, time: x.time, timeframe });
  }
  const deduped = [];
  for (const level of levels.sort((a, b) => Math.abs(a.price - mid) - Math.abs(b.price - mid))) {
    if (Math.abs(level.price - mid) > window) continue;
    if (deduped.some((x) => x.side === level.side && Math.abs(x.price - level.price) <= cfg.materialHysteresis)) continue;
    deduped.push(level);
  }
  const previousStates = previous?.level_states || {};
  const nextStates = { ...previousStates };
  const events = [];
  const hysteresis = cfg.materialHysteresis || cfg.sweepTolerance;
  for (const level of deduped) {
    const key = `${level.side}:${round(level.price, 2)}`;
    const prior = previousStates[key];
    let current = prior;
    if (level.side === 'high') {
      if (bid > level.price + hysteresis) current = 'above';
      else if (bid < level.price - hysteresis) current = 'below';
      else current = prior || 'below';
    } else {
      if (ask < level.price - hysteresis) current = 'below';
      else if (ask > level.price + hysteresis) current = 'above';
      else current = prior || 'above';
    }
    if (prior && prior !== current) {
      const type = level.side === 'high'
        ? (current === 'above' ? 'liquidity_cross_above' : 'liquidity_rejection_below')
        : (current === 'below' ? 'liquidity_cross_below' : 'liquidity_reclaim_above');
      events.push({
        type, symbol, level_side: level.side, level: round(level.price),
        level_timeframe: level.timeframe, bid: round(bid), ask: round(ask),
        distance_to_level: round(level.side === 'high' ? level.price - bid : ask - level.price),
        fingerprint: `material:${symbol}:${type}:${key}:${Math.floor(nowMs / 60000)}`,
      });
    }
    nextStates[key] = current;
  }
  // Bound persisted state while retaining the nearest material levels.
  const stateEntries = Object.entries(nextStates).slice(-160);
  const last = m1[m1.length - 1];
  if (last && previous?.last_m1_time && Number(last.time) > Number(previous.last_m1_time) && m1.length >= 7) {
    const prior = m1.slice(-7, -1);
    const priorHigh = Math.max(...prior.map((c) => c.high));
    const priorLow = Math.min(...prior.map((c) => c.low));
    if (displacement(last, 'buy', cfg) && last.close > priorHigh) {
      events.push({
        type: 'm1_displacement_choch_buy', symbol, choch_level: round(priorHigh),
        close: round(last.close), candle_time: last.time, bid: round(bid), ask: round(ask),
        fingerprint: `material:${symbol}:m1-choch-buy:${last.time}`,
      });
    } else if (displacement(last, 'sell', cfg) && last.close < priorLow) {
      events.push({
        type: 'm1_displacement_choch_sell', symbol, choch_level: round(priorLow),
        close: round(last.close), candle_time: last.time, bid: round(bid), ask: round(ask),
        fingerprint: `material:${symbol}:m1-choch-sell:${last.time}`,
      });
    }
  }
  return {
    events,
    state: {
      level_states: Object.fromEntries(stateEntries),
      last_m1_time: last?.time || previous?.last_m1_time || null,
      last_bid: round(bid), last_ask: round(ask),
    },
  };
}

export function liquidityMap({ m1 = [], m5 = [], m15 = [] } = {}) {
  const map = {};
  for (const [name, candles] of [['m1', m1], ['m5', m5], ['m15', m15]]) {
    const s = swings(candles, 2);
    map[name] = {
      highs: s.highs.slice(-6).map((x) => round(x.price)),
      lows: s.lows.slice(-6).map((x) => round(x.price)),
    };
  }
  if (m15.length) {
    const recent = m15.slice(-16);
    const high = Math.max(...recent.map((c) => c.high));
    const low = Math.min(...recent.map((c) => c.low));
    map.range_m15 = { high: round(high), low: round(low), eq: round((high + low) / 2) };
  }
  return map;
}
