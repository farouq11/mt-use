#!/usr/bin/env node
// Ten-second HUNTING poll for the Exness demo trial. Prints one JSON object:
// {decision:"silent"|"wake", reason, payload}. Never places orders.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDaemonClient } from '../src/daemon-client.js';
import { sessionAt, quarterPhaseAt, closedCandles, detectCandidate, detectAuthorizedEarlyExit, detectClearInvalidation, detectMaterialLiquidityEvents, liquidityMap, candidateDedupeKey, positionWatchNeeded, positionKeyOf, orderKeyOf, shouldDiscoverPosition } from '../experts/hunting-live-monitor.mjs';

const HOME = process.env.HOME;
const SOCKET = path.join(HOME, 'workspace/mt-use/run/mtused-exness-demo.sock');
const STATE_DIR = path.join(HOME, 'hooks/state');
const STATE_FILE = path.join(STATE_DIR, 'exness-hunting-1m.json');
const SUPERVISOR = path.join(HOME, 'workspace/mt-use/scripts/supervise-exness-demo.sh');
const dry = process.env.HATCH_HOOK_DRY_RUN === '1';
const force = process.argv.includes('--force-session');

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function saveState(state) {
  if (dry) return;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}
function out(decision, reason, payload = {}) {
  console.log(JSON.stringify({ decision, reason, payload }));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchAll({ tolerant = false } = {}) {
  const client = createDaemonClient({ socketPath: SOCKET });
  try {
    const snapshot = await client.request('snapshot', { refresh: true });
    // Fresh quote.get for every monitored symbol: snapshot quotes are a
    // tick cache and went stale for 10+ minutes on 2026-12-15 (3684.867
    // from 19:03 while gold traded to 3692), suppressing candidates.
    // quote.get re-subscribes and waits for a tick under 1s old.
    const requests = [
      client.request('quote.get', { symbol: 'XAUUSDm' }),
      client.request('quote.get', { symbol: 'USTECm' }),
      client.candles('XAUUSDm', 'M1', 140),
      client.candles('XAUUSDm', 'M5', 72),
      client.candles('XAUUSDm', 'M15', 48),
      client.candles('USTECm', 'M1', 140),
      client.candles('USTECm', 'M5', 72),
      client.candles('USTECm', 'M15', 48),
    ];
    if (!tolerant) {
      const [goldQuote, nasdaqQuote, m1r, m5r, m15r, nM1r, nM5r, nM15r] = await Promise.all(requests);
      return { snapshot, goldQuote, nasdaqQuote, m1r, m5r, m15r, nM1r, nM5r, nM15r };
    }
    // Position-watch outside the windows only needs the snapshot to see a
    // TP/SL close or limit fill. During the daily market break quote.get
    // times out with no tick; that must not read as daemon_unavailable and
    // wake the agent all night. Fall back to the snapshot quote cache and
    // empty candles; no candidates are emitted in position-watch anyway.
    const settled = await Promise.allSettled(requests);
    const value = (i, fallback) => (settled[i].status === 'fulfilled' ? settled[i].value : fallback);
    const empty = { candles: [] };
    return {
      snapshot,
      goldQuote: value(0, snapshot.quotes?.XAUUSDm || {}),
      nasdaqQuote: value(1, snapshot.quotes?.USTECm || {}),
      m1r: value(2, empty), m5r: value(3, empty), m15r: value(4, empty),
      nM1r: value(5, empty), nM5r: value(6, empty), nM15r: value(7, empty),
    };
  } finally { client.close(); }
}

async function fetchWithRecovery(options) {
  try { return await fetchAll(options); } catch (first) {
    // Supervisor is single-instance (flock); starting it when already alive is a no-op.
    try { execFileSync('bash', ['-c', `nohup ${JSON.stringify(SUPERVISOR)} >/dev/null 2>&1 &`], { timeout: 5000 }); } catch {}
    await sleep(6000);
    return await fetchAll(options);
  }
}

const now = new Date();
const sess = sessionAt(now);
const quarter = quarterPhaseAt(now);
const state = loadState();
state.last_poll_at = now.toISOString();
state.last_session = sess.session;
state.last_phase = sess.phase || null;
state.last_execution_window = sess.execution_window ?? null;
state.last_tehran = `${sess.date} ${sess.time}`;

// Outside the session windows, stay silent unless a position/order is open:
// then keep polling as position_watch so a between-session TP/SL close or
// limit fill still wakes the agent. No setup candidates outside windows.
let positionWatch = !sess.session && !force && positionWatchNeeded(state);
let discoveredOutsideSession = false;
// A position/order opened outside the windows never reaches state, so
// position_watch alone stays blind to it (2026-12-16 test Sell after New
// York). Rediscover from a snapshot every few minutes outside the windows;
// a discovered position/order switches this poll to position_watch.
if (!sess.session && !force && !positionWatch && shouldDiscoverPosition(state)) {
  state.last_position_discovery_at = Date.now();
  try {
    const client = createDaemonClient({ socketPath: SOCKET });
    try {
      const snapshot = await client.request('snapshot', { refresh: true });
      state.position_key = positionKeyOf(snapshot.positions || []);
      state.order_key = orderKeyOf(snapshot.orders || []);
    } finally { client.close(); }
  } catch { /* daemon down outside windows: stay silent, retry next cadence */ }
  positionWatch = positionWatchNeeded(state);
  discoveredOutsideSession = positionWatch;
}
if (!sess.session && !force && !positionWatch) {
  const reviewSession = state.pending_session_review || (state.in_session ? state.session_key : null);
  state.in_session = false;
  state.pending_session_review = null;
  saveState(state);
  if (reviewSession) {
    out('wake', 'session_end', {
      session: 'session_end', reviewed_session: reviewSession, tehran: state.last_tehran,
      experience_file: '~/workspace/goals/exness/hidden_files/session-experience-fa.md',
      events: [{ type: 'session_end', reviewed_session: reviewSession }],
    });
  } else {
    out('silent', sess.reason, { tehran: state.last_tehran });
  }
  process.exit(0);
}
if (positionWatch && !state.pending_session_review) {
  state.pending_session_review = state.session_key || `${sess.date}:position_watch`;
}
const sessionName = sess.session || (positionWatch ? 'position_watch' : 'forced_test');

let data;
try {
  data = await fetchWithRecovery({ tolerant: positionWatch });
  state.daemon_failures = 0;
} catch (error) {
  state.daemon_failures = Number(state.daemon_failures || 0) + 1;
  const lastWake = Number(state.last_daemon_wake_ms || 0);
  const shouldWake = state.daemon_failures >= 2 && Date.now() - lastWake > 15 * 60 * 1000;
  if (shouldWake) state.last_daemon_wake_ms = Date.now();
  saveState(state);
  out(shouldWake ? 'wake' : 'silent', 'daemon_unavailable', {
    session: sessionName, phase: sess.phase || null, execution_window: sess.execution_window ?? null, tehran: state.last_tehran, quarter_phase: quarter, failures: state.daemon_failures,
    error: String(error?.message || error).slice(0, 300),
  });
  process.exit(0);
}

const { snapshot } = data;
const account = snapshot.account || {};
const quote = data.goldQuote || snapshot.quotes?.XAUUSDm || {};
const positions = snapshot.positions || [];
const orders = snapshot.orders || [];
const nowMs = Date.now();
const m1 = closedCandles(data.m1r.candles, 'M1', nowMs);
const m5 = closedCandles(data.m5r.candles, 'M5', nowMs);
const m15 = closedCandles(data.m15r.candles, 'M15', nowMs);
const map = liquidityMap({ m1, m5, m15 });
const nM1 = closedCandles(data.nM1r.candles, 'M1', nowMs);
const nM5 = closedCandles(data.nM5r.candles, 'M5', nowMs);
const nM15 = closedCandles(data.nM15r.candles, 'M15', nowMs);
const nasdaqMap = liquidityMap({ m1: nM1, m5: nM5, m15: nM15 });
const goldCandidate = detectCandidate({ m1, m5, m15, quote, symbol: 'XAUUSDm', nowMs, session: sessionName });
const nasdaqCandidate = detectCandidate({
  m1: nM1, m5: nM5, m15: nM15, quote: data.nasdaqQuote || {}, symbol: 'USTECm', nowMs, session: sessionName,
});
const candidates = [goldCandidate, nasdaqCandidate].filter(Boolean)
  .sort((a, b) => Number(b.model === 'ny_candle_by_candle_continuation') -
      Number(a.model === 'ny_candle_by_candle_continuation') ||
    Number(b.signal) - Number(a.signal) || b.rr_after_spread - a.rr_after_spread);
const candidate = candidates[0] || null;

const positionKey = positionKeyOf(positions);
const orderKey = orderKeyOf(orders);
const balance = Number(account.balance);
const sessionKey = `${sess.date}:${sessionName}`;
const events = [];

const expectedLogin = Number(process.env.MT_USE_EXPECTED_LOGIN || 0);
if ((expectedLogin && account.login !== expectedLogin) || account.server !== 'Exness-MT5Trial16' || account.trade_mode !== 0) {
  events.push({ type: 'account_guard_failed', account: { login: account.login, server: account.server, trade_mode: account.trade_mode } });
}
if (!positionWatch && state.session_key !== sessionKey) events.push({ type: 'session_start', session: sessionName });
if (!positionWatch && sessionName === 'new_york' && quarter.quarter === 'Q4' && state.q4_start_date !== sess.date) {
  events.push({ type: 'q4_start', quarter: 'Q4', phase: quarter.phase, starts_tehran: quarter.starts_tehran });
  state.q4_start_date = sess.date;
}
if (discoveredOutsideSession) events.push({ type: 'position_discovered_outside_session', positions, orders });
if (state.position_key !== undefined && state.position_key !== positionKey) events.push({ type: 'position_changed', positions });
if (state.order_key !== undefined && state.order_key !== orderKey) events.push({ type: 'order_changed', orders });
if (Number.isFinite(balance) && balance <= 40 && state.stop_wake_date !== sess.date) {
  events.push({ type: 'stop_condition_balance', balance });
  state.stop_wake_date = sess.date;
}
const earlyExit = detectAuthorizedEarlyExit({ position: positions[0], m1, m5, m15, quote }) ||
  detectClearInvalidation({ position: positions[0], m1, m5, m15, quote });
if (earlyExit && state.early_exit_fingerprint !== earlyExit.fingerprint) {
  events.push(earlyExit);
  state.early_exit_fingerprint = earlyExit.fingerprint;
}
if (!positionWatch) {
  const materialWatch = state.material_watch || {};
  const materialSeen = state.material_events || {};
  for (const [symbol, args] of [
    ['XAUUSDm', { m1, m5, m15, quote }],
    ['USTECm', { m1: nM1, m5: nM5, m15: nM15, quote: data.nasdaqQuote || {} }],
  ]) {
    const material = detectMaterialLiquidityEvents({
      symbol, ...args, previous: materialWatch[symbol] || {}, nowMs,
    });
    materialWatch[symbol] = material.state;
    for (const event of material.events) {
      const lastSeen = Number(materialSeen[event.fingerprint] || 0);
      if (Date.now() - lastSeen > 5 * 60 * 1000) {
        events.push(event);
        materialSeen[event.fingerprint] = Date.now();
      }
    }
  }
  state.material_watch = materialWatch;
  state.material_events = materialSeen;
}
if (!positionWatch && candidates.length && !positions.length && !orders.length) {
  const seen = state.candidates || {};
  for (const cand of candidates) {
    // A signal flip is a setup state change; suggested-entry drift inside
    // the same POI is not. Including entry buckets flooded the wake queue
    // on 2026-12-16 London and candidate reviews arrived stale.
    const dedupeKey = candidateDedupeKey(cand);
    const lastSeen = Number(seen[dedupeKey] || 0);
    if (Date.now() - lastSeen > 5 * 60 * 1000) {
      events.push({ type: 'setup_candidate', candidate: cand });
      seen[dedupeKey] = Date.now();
    }
  }
  state.candidates = seen;
}

if (positionWatch && !positions.length && !orders.length && state.pending_session_review) {
  events.push({ type: 'session_end', reviewed_session: state.pending_session_review });
  state.pending_session_review = null;
}

state.in_session = !positionWatch;
if (!positionWatch) state.session_key = sessionKey;
state.position_key = positionKey;
state.order_key = orderKey;
state.balance = balance;
state.quote = { bid: quote.bid, ask: quote.ask, spread_price: quote.spread_price, received_at: quote.received_at };
state.quotes = {
  XAUUSDm: state.quote,
  USTECm: { bid: data.nasdaqQuote?.bid, ask: data.nasdaqQuote?.ask, spread_price: data.nasdaqQuote?.spread_price, received_at: data.nasdaqQuote?.received_at },
};
state.liquidity = map;
state.liquidity_ustecm = nasdaqMap;
state.last_candidate = candidate;
state.last_candidates = candidates;
state.last_early_exit = earlyExit;
state.candle_counts = { m1: m1.length, m5: m5.length, m15: m15.length, nasdaq_m1: nM1.length, nasdaq_m5: nM5.length, nasdaq_m15: nM15.length };
saveState(state);

const payload = {
  session: sessionName, phase: sess.phase || null, execution_window: sess.execution_window ?? null, tehran: state.last_tehran, quarter_phase: quarter,
  account: { login: account.login, server: account.server, trade_mode: account.trade_mode, balance },
  quote: state.quote, quotes: state.quotes, positions, orders, liquidity: map, liquidity_ustecm: nasdaqMap,
  candidate: positionWatch ? null : candidate, candidates: positionWatch ? [] : candidates, early_exit: earlyExit,
  candle_counts: state.candle_counts, events,
};
if (events.length) out('wake', events.map((e) => e.type).join(','), payload);
else out('silent', 'monitoring_no_material_event', payload);
