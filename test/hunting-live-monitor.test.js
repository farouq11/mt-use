import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionAt, quarterPhaseAt, detectCandidate, detectAuthorizedEarlyExit, detectClearInvalidation, liquidityMap, candidateDedupeKey, positionWatchNeeded, positionKeyOf, orderKeyOf, shouldDiscoverPosition, POSITION_DISCOVERY_INTERVAL_MS, rrAfterSpread, selectTargetLadder, materialTargetPoolFor, COMPLETE_SETUP_MIN_RR_AFTER_SPREAD, TP_EXTENSION_TARGET_RR } from '../experts/hunting-live-monitor.mjs';

function candle(time, open, high, low, close) {
  return { time, open, high, low, close, tick_volume: 100, spread: 0, real_volume: 0 };
}

test('live monitor session windows are Tehran trial windows', () => {
  // 2026-12-15T08:00Z = 11:30 Tehran.
  // 2026-12-17T07:45Z = 11:15 Tehran: pre-London watch must already be
  // awake for the Asia sweep/CHoCH/pullback sequence (11:10/11:16/11:21
  // that day), while market execution remains a main-window action.
  assert.equal(sessionAt(new Date('2026-12-17T07:45:00Z')).session, 'pre_london');
  assert.equal(sessionAt(new Date('2026-12-17T07:45:00Z')).execution_window, false);
  assert.equal(sessionAt(new Date('2026-12-15T08:00:00Z')).session, 'london');
  assert.equal(sessionAt(new Date('2026-12-15T08:00:00Z')).execution_window, true);
  // 2026-12-17T14:10Z = 17:40 Tehran.
  assert.equal(sessionAt(new Date('2026-12-17T14:10:00Z')).session, 'pre_new_york');
  // 2026-12-15T14:25Z = 17:55 Tehran.
  assert.equal(sessionAt(new Date('2026-12-15T14:25:00Z')).session, 'new_york');
  assert.equal(sessionAt(new Date('2026-12-19T08:00:00Z')).session, null);
  // 2026-12-15T16:59Z = 20:29 Tehran (Q3); 17:00Z = 20:30 Tehran (Q4/D).
  assert.equal(quarterPhaseAt(new Date('2026-12-15T16:59:00Z')).quarter, 'Q3');
  assert.equal(quarterPhaseAt(new Date('2026-12-15T17:00:00Z')).quarter, 'Q4');
  assert.equal(quarterPhaseAt(new Date('2026-12-15T17:00:00Z')).phase, 'new_york_pm_distribution');
});

test('position watch continues between sessions while a position/order is open', () => {
  assert.equal(positionWatchNeeded({ position_key: '1:XAUUSDm:0.01:3695.9:3691.9:3704.9', order_key: '' }), true);
  assert.equal(positionWatchNeeded({ position_key: '', order_key: '2:XAUUSDm:2:0.01:3695.9:3691.9:3704.9' }), true);
  assert.equal(positionWatchNeeded({ position_key: '', order_key: '' }), false);
  assert.equal(positionWatchNeeded({}), false);
});

test('position opened outside session windows is rediscovered at low cadence', () => {
  const pos = { ticket: 1000000001, symbol: 'XAUUSDm', volume: 0.01, price_open: 3705.666, sl: 3708.32, tp: 3702.72 };
  assert.equal(positionKeyOf([pos]), '1000000001:XAUUSDm:0.01:3705.666:3708.32:3702.72');
  assert.equal(orderKeyOf([{ ticket: 2, symbol: 'XAUUSDm', type: 2, volume: 0.01, price_open: 3695.9, sl: 3691.9, tp: 3704.9 }]), '2:XAUUSDm:2:0.01:3695.9:3691.9:3704.9');
  const now = 1797372000000;
  // Flat state with no discovery yet, or stale discovery: discover.
  assert.equal(shouldDiscoverPosition({ position_key: '', order_key: '' }, now), true);
  assert.equal(shouldDiscoverPosition({ position_key: '', order_key: '', last_position_discovery_at: now - POSITION_DISCOVERY_INTERVAL_MS }, now), true);
  // Recent discovery: stay silent until the cadence elapses.
  assert.equal(shouldDiscoverPosition({ position_key: '', order_key: '', last_position_discovery_at: now - 1000 }, now), false);
  // Already watching a known position/order: no discovery needed.
  assert.equal(shouldDiscoverPosition({ position_key: positionKeyOf([pos]), order_key: '' }, now), false);
});

test('authorized early exit ignores noise but wakes on clear invalidation', () => {
  const position = { ticket: 1000000002, symbol: 'XAUUSDm', price_open: 3695.9, time: 1797335520 };
  const healthyM15 = [
    candle(1797335100, 3696.469, 3698.98, 3695.634, 3697.084),
    candle(1797336000, 3697.1, 3698.4, 3696.1, 3697.8),
  ];
  const healthyM5 = [candle(1797336300, 3697.057, 3698.698, 3696.246, 3698.41)];
  assert.equal(detectAuthorizedEarlyExit({ position, m15: healthyM15, m5: healthyM5 }), null);

  const acceptedBelow = [
    candle(1797336000, 3696.4, 3696.8, 3694.9, 3695.2),
    candle(1797336900, 3695.2, 3695.8, 3693.9, 3694.4),
  ];
  assert.equal(
    detectAuthorizedEarlyExit({ position, m15: acceptedBelow, m5: healthyM5 })?.reason,
    'm15_acceptance_below_range_low',
  );

  const displacementM5 = [candle(1797336600, 3697.2, 3697.4, 3694.8, 3695.0)];
  assert.equal(
    detectAuthorizedEarlyExit({ position, m15: healthyM15, m5: displacementM5 })?.reason,
    'm5_displacement_close_through_reclaim_structure',
  );
});

function preciseSweepCandles({ farLow = 97.9 } = {}) {
  const m1 = [];
  let t = 1797330000;
  const push = (o, h, l, c) => m1.push(candle(t += 60, o, h, l, c));
  for (let i = 0; i < 29; i++) push(100 + i * 0.02, 100.25 + i * 0.02, i === 4 ? farLow : 99.8 + i * 0.02, 100.1 + i * 0.02);
  push(100.6, 101.2, 100.4, 101.0);       // prior internal high area
  push(101.0, 101.05, 100.2, 100.35);     // intervening low / CHoCH level area
  push(100.35, 100.9, 100.3, 100.8);
  push(100.8, 101.45, 100.7, 100.95);     // sweep above 101.2, close back below
  push(100.95, 101.0, 99.9, 100.0);       // bearish displacement through low
  push(100.0, 100.15, 99.55, 99.7);
  push(99.7, 100.55, 99.65, 100.45);      // fresh pullback into POI
  push(100.45, 100.6, 100.1, 100.2);      // bearish signal
  for (let i = 0; i < 8; i++) push(100.2, 100.35, 99.9, 100.15);
  return m1;
}

test('detects internal high sweep, CHoCH and fresh pullback candidate', () => {
  const m1 = preciseSweepCandles();
  // Material M5/M15 target pool: swing low 97.9, no material pool between
  // entry and that target (minor M1 lows inside the leg do not veto).
  const m5 = [candle(1, 100.5, 101, 100.5, 100.8), candle(2, 100.8, 101, 97.9, 98.5), candle(3, 98.5, 100.8, 100.5, 100.6)];
  const m15 = [candle(1, 101, 104, 97.9, 101)];
  const candidate = detectCandidate({ m1, m5, m15, quote: { bid: 100.85, ask: 101.05 } });
  assert.ok(candidate);
  assert.equal(candidate.side, 'sell');
  assert.ok(candidate.risk_usd_at_001 <= 5);
  assert.ok(candidate.rr_after_spread >= COMPLETE_SETUP_MIN_RR_AFTER_SPREAD);
  assert.equal(candidate.min_rr_after_spread, 1);
  assert.equal(candidate.model, 'precise_sweep_reclaim_choch_fresh_pullback');
  assert.ok(candidate.sweep_depth > 0);
  assert.ok(candidate.entry_distance_from_liquidity <= 1.25);
  assert.equal(candidate.precise_sweep, true);
  assert.equal(candidate.entry_type, 'sell-limit');
  assert.equal(candidate.execution_mode, 'place_limit_at_poi_immediately');
  assert.equal(candidate.signal_required_for_limit, false);
  assert.ok(liquidityMap({ m1, m5, m15 }).range_m15);
});

test('complete setup accepts 1R after spread to midline and reports 2R extension target', () => {
  const m1 = preciseSweepCandles({ farLow: 99.8 });
  const m15 = [candle(1797330000, 99.8, 100.2, 99.4, 99.8)]; // midline 99.8
  const m5 = [candle(1, 100.5, 101, 100.5, 100.8), candle(2, 100.8, 101, 97.9, 98.5), candle(3, 98.5, 100.8, 100.5, 100.6)];
  const candidate = detectCandidate({ m1, m5, m15, quote: { bid: 101.1, ask: 101.3 } });
  assert.ok(candidate);
  assert.equal(candidate.target_type, 'midline');
  assert.ok(candidate.rr < 2);
  assert.ok(candidate.rr_after_spread >= 1);
  assert.ok(candidate.risk_usd_at_001 <= 5);
  // Spread is charged on exit: a gross 1R Sell is below 1R after spread.
  assert.ok(rrAfterSpread({ side: 'sell', entry: 100, sl: 104, tp: 96, spread: 0.2 }) < 1);
  assert.equal(candidate.min_rr_after_spread, COMPLETE_SETUP_MIN_RR_AFTER_SPREAD);
  assert.equal(TP_EXTENSION_TARGET_RR, 2);
  assert.ok('extension_tp' in candidate);
});


test('clear invalidation wakes only on opposing candidate after entry', () => {
  const m1 = [];
  let t = 1797330000;
  const push = (o, h, l, c) => m1.push(candle(t += 60, o, h, l, c));
  for (let i = 0; i < 29; i++) push(100 + i * 0.02, 100.25 + i * 0.02, i === 4 ? 97.9 : 99.8 + i * 0.02, 100.1 + i * 0.02);
  push(100.6, 101.2, 100.4, 101.0);
  push(101.0, 101.05, 100.2, 100.35);
  push(100.35, 100.9, 100.3, 100.8);
  push(100.8, 101.45, 100.7, 100.95);
  push(100.95, 101.0, 99.9, 100.0);
  push(100.0, 100.15, 99.55, 99.7);
  push(99.7, 100.55, 99.65, 100.45);
  push(100.45, 100.6, 100.1, 100.2);
  for (let i = 0; i < 8; i++) push(100.2, 100.35, 99.9, 100.15);
  const quote = { bid: 100.85, ask: 101.05 };
  const buy = { ticket: 99, symbol: 'XAUUSDm', type: 0, price_open: 100.4, time: 1797330000 };
  const sell = { ...buy, type: 1 };
  const m5 = [candle(1, 100.5, 101, 100.5, 100.8), candle(2, 100.8, 101, 97.9, 98.5), candle(3, 98.5, 100.8, 100.5, 100.6)];
  const m15 = [candle(1, 101, 104, 97.9, 101)];
  assert.equal(detectClearInvalidation({ position: buy, m1, m5, m15, quote })?.type, 'clear_invalidation_early_exit');
  assert.equal(detectClearInvalidation({ position: sell, m1, m5, m15, quote }), null);
});

test('shallow pullback after multi-candle sweep/reclaim wakes a retest limit', () => {
  // Regression for 2026-12-15 gold: SSL 3687.72 swept to 3683.864 over
  // several M1 candles, displacement CHoCH close 3690.565, shallow
  // pullback only to 3688.27 (planned deep POI 3686.4-3687.7 never came),
  // continuation to 3692.462. Old detector returned null.
  const m1 = [];
  let t = 1797348000;
  const push = (o, h, l, c) => m1.push(candle(t += 60, o, h, l, c));
  for (let i = 0; i < 34; i++) push(3694, 3695, 3690.5, 3693.5);
  push(3691, 3692, 3687.72, 3690);      // internal SSL level
  push(3690, 3691, 3689.3, 3689.9);
  push(3689.9, 3689.905, 3684.864, 3686.771); // sweep begins
  push(3686.7, 3688.588, 3685.506, 3685.707); // lower high 3688.588
  push(3685.6, 3686.41, 3684.646, 3685.425);
  push(3685.3, 3686.791, 3683.864, 3684.842); // sweep extreme
  push(3685.1, 3685.541, 3684.202, 3684.623); // higher low
  push(3684.671, 3686.812, 3684.279, 3686.659);
  push(3686.874, 3687.921, 3686.121, 3686.744);
  push(3686.641, 3688.309, 3686.287, 3687.659); // reclaim area
  push(3687.71, 3690.565, 3687.459, 3690.565);  // displacement CHoCH
  push(3690.497, 3691.251, 3689.981, 3690.466);
  push(3690.418, 3692.23, 3688.27, 3688.855);   // shallow pullback
  push(3689.009, 3690.927, 3688.431, 3690.53);  // continuation signal
  push(3690.798, 3692.975, 3690.798, 3692.462); // BOS continuation
  const m15 = [candle(t - 900, 3691.831, 3713.065, 3672.207, 3692.462)];
  const candidate = detectCandidate({ m1, m5: m1, m15, quote: { bid: 3692.462, ask: 3692.662 } });
  assert.ok(candidate);
  assert.equal(candidate.side, 'buy');
  assert.equal(candidate.model, 'shallow_pullback_continuation_retest');
  assert.equal(candidate.entry_type, 'buy-limit');
  assert.ok(candidate.suggested_entry < 3692.462);
  assert.ok(candidate.suggested_sl < 3688.27);
  assert.ok(candidate.rr_after_spread >= 1);
  assert.ok(candidate.risk_usd <= 5);
});

test('stale snapshot quote never produces a candidate', () => {
  const m1 = preciseSweepCandles();
  const nowMs = 1797349700000;
  const candidate = detectCandidate({
    m1, m5: m1, m15: m1, nowMs,
    quote: { bid: 100.85, ask: 101.05, received_at: nowMs - 10 * 60 * 1000 },
  });
  assert.equal(candidate, null);
});

test('Nasdaq reversal is detected with symbol-scaled distances and volume', () => {
  const m1 = [];
  let t = 1797348000;
  const push = (o, h, l, c) => m1.push(candle(t += 60, o, h, l, c));
  for (let i = 0; i < 34; i++) push(26060, 26080, 26040, 26055);
  push(26030, 26038.86, 26008.26, 26031.5);
  push(26032, 26037.99, 26001.5, 26004);
  push(26004.5, 26031.24, 25992.75, 26005);
  push(26006, 26006.75, 25979.75, 25984.25); // SSL level
  push(25984.75, 26011.49, 25984, 26008);
  push(26008.5, 26017.49, 25989.01, 25998);
  push(25998.5, 25999.5, 25967.25, 25981.75); // sweep + reclaim
  push(25981.25, 25994.49, 25967.25, 25977.25);
  push(25977.75, 25988.74, 25966.5, 25980);   // sweep extreme
  push(25979.5, 26007.25, 25970.26, 25987);
  push(25986.5, 26027.5, 25979.51, 26026.5);  // displacement CHoCH
  push(26027, 26037.49, 26009.5, 26028.74);
  push(26028.24, 26029.99, 25998.75, 26007.25); // fresh pullback
  const m5 = [candle(1, 26050, 26050, 26000, 26040), candle(2, 26040, 26100, 26030, 26080), candle(3, 26080, 26050, 26020, 26040)];
  const m15 = [candle(1, 26000, 26100, 25900, 26050)];
  const candidate = detectCandidate({
    m1, m5, m15, symbol: 'USTECm',
    quote: { bid: 26007.25, ask: 26008.15 },
  });
  assert.ok(candidate);
  assert.equal(candidate.symbol, 'USTECm');
  assert.equal(candidate.side, 'buy');
  assert.ok(candidate.suggested_volume >= 0.05);
  assert.ok(candidate.risk_usd <= 5);
  assert.ok(candidate.rr_after_spread >= 1);
});

function nyCandleGoldCandles() {
  const m1 = [];
  let t = 1797348000;
  const push = (o, h, l, c) => m1.push(candle(t += 60, o, h, l, c));
  for (let i = 0; i < 34; i++) push(3694, 3695, 3690.5, 3693.5);
  push(3691, 3692, 3687.72, 3690);
  push(3690, 3691, 3689.3, 3689.9);
  push(3689.9, 3689.905, 3684.864, 3686.771);
  push(3686.7, 3688.588, 3685.506, 3685.707);
  push(3685.6, 3686.41, 3684.646, 3685.425);
  push(3685.3, 3686.791, 3683.864, 3684.842);
  push(3685.1, 3685.541, 3684.202, 3684.623);
  push(3684.671, 3686.812, 3684.279, 3686.659);
  push(3686.874, 3687.921, 3686.121, 3686.744);
  push(3686.641, 3688.309, 3686.287, 3687.659);
  push(3687.71, 3690.565, 3687.459, 3690.565);  // displacement CHoCH
  push(3690.497, 3691.251, 3689.981, 3690.466);
  push(3690.418, 3692.23, 3688.27, 3688.855);   // shallow pullback
  push(3689.009, 3690.927, 3688.431, 3690.53);  // continuation
  push(3690.798, 3692.975, 3690.798, 3692.462); // BOS continuation
  return m1;
}

test('New York candle-by-candle execution wakes market entry instead of deep limit', () => {
  const m1 = nyCandleGoldCandles();
  const m15 = [candle(1797348000, 3691.831, 3713.065, 3672.207, 3692.462)];
  const candidate = detectCandidate({
    m1, m5: m1, m15, session: 'new_york',
    quote: { bid: 3692.462, ask: 3692.662 },
  });
  assert.ok(candidate);
  assert.equal(candidate.model, 'ny_candle_by_candle_continuation');
  assert.equal(candidate.entry_type, 'market-buy');
  assert.equal(candidate.do_not_wait_deep_limit, true);
  assert.equal(candidate.suggested_entry, 3692.662);
  assert.ok(candidate.suggested_sl < candidate.protected_extreme);
  assert.ok(candidate.risk_usd <= 5);
  assert.ok(candidate.rr_after_spread >= 1);
  assert.match(candidate.management_rule, /opposite_candle_closes/);

  const london = detectCandidate({
    m1, m5: m1, m15, session: 'london',
    quote: { bid: 3692.462, ask: 3692.662 },
  });
  assert.notEqual(london?.model, 'ny_candle_by_candle_continuation');
});

test('New York candle-by-candle does not chase after target path travelled', () => {
  const m1 = nyCandleGoldCandles();
  const m15 = [candle(1797348000, 3691.831, 3713.065, 3672.207, 3701.028)];
  const candidate = detectCandidate({
    m1, m5: m1, m15, session: 'new_york',
    quote: { bid: 3701.028, ask: 3701.228 },
  });
  assert.notEqual(candidate?.model, 'ny_candle_by_candle_continuation');
  assert.notEqual(candidate?.model, 'shallow_pullback_continuation_retest');
});


test('NY candle target ladder cannot skip intervening BSL at deep OTE', () => {
  // 2026-12-15 19:50 Tehran regression: gold Buy candidate entry
  // 3703.562 / SL 3700.06 was paired with TP 3708.831 even though BSL
  // 3704.828/3704.984 sat immediately ahead at the 79% OTE edge of the
  // 3713.065 -> 3672.207 manipulation/displacement leg. Nearest BSL gave
  // only about 0.36R, so the candle-by-candle setup was not complete.
  const blocked = selectTargetLadder({
    side: 'buy', entry: 3703.562, sl: 3700.06, spread: 0.2,
    aheadLimit: 3704.182, requireNearest: true,
    targetPool: [
      { price: 3704.828, type: 'next_liquidity' },
      { price: 3704.984, type: 'next_liquidity' },
      { price: 3708.831, type: 'next_liquidity' },
    ],
  });
  assert.deepEqual(blocked, []);

  const qualified = selectTargetLadder({
    side: 'sell', entry: 3701.5, sl: 3705.3, spread: 0.2,
    requireNearest: true,
    targetPool: [
      { price: 3692.636, type: 'midline' },
      { price: 3683.864, type: 'next_liquidity' },
      { price: 3678.524, type: 'next_liquidity' },
      { price: 3672.207, type: 'next_liquidity' },
    ],
  });
  assert.equal(qualified[0].price, 3692.636);
  assert.equal(qualified[0].type, 'midline');
});


test('precise-sweep target ladder cannot skip nearest material BSL', () => {
  // 2026-12-17 15:46 Tehran regression: precise Buy Limit 3679.853 /
  // SL 3675.573 (risk 4.28) was emitted with TP 3684.476 at 1.08R even
  // though material M5 BSL 3683.041 sat ahead at <1R after spread and
  // price had already traded 3684.769 through that TP at 15:39, before
  // any fill. The precise model now requires the nearest material
  // M5/M15/midline target formed before the sweep to give 1R itself.
  const blocked = selectTargetLadder({
    side: 'buy', entry: 3679.853, sl: 3675.573, spread: 0.2,
    requireNearest: true,
    targetPool: [
      { price: 3683.041, type: 'next_liquidity' },
      { price: 3684.476, type: 'next_liquidity' },
      { price: 3687.175, type: 'next_liquidity' },
    ],
  });
  assert.deepEqual(blocked, []);
  const m5 = [candle(100, 3680, 3681, 3679, 3680.5), candle(400, 3680.5, 3683.041, 3680, 3680.065), candle(700, 3680, 3681.02, 3677.459, 3677.806)];
  const pool = materialTargetPoolFor('buy', { m5, m15: [], midline: 3679.005, beforeTime: 1000 });
  assert.ok(pool.some((t) => t.price === 3683.041));
  assert.ok(pool.some((t) => t.type === 'midline' && t.price === 3679.005));
});

import { detectMaterialLiquidityEvents, monitorExpert } from '../experts/hunting-live-monitor.mjs';

test('ten-second material watcher wakes on liquidity cross, rejection and M1 CHoCH only', () => {
  assert.equal(monitorExpert.pollSeconds, 10);
  const m5 = [];
  let t = 1797350000;
  const push5 = (o, h, l, c) => m5.push(candle(t += 300, o, h, l, c));
  push5(100, 101, 99, 100);
  push5(100, 102, 99.5, 101);
  push5(101, 105, 100, 102); // material swing high
  push5(102, 103, 100.5, 101);
  push5(101, 102, 100, 100.5);
  const m1 = [];
  let mt = 1797353000;
  const push1 = (o, h, l, c) => m1.push(candle(mt += 60, o, h, l, c));
  for (let i = 0; i < 6; i++) push1(103, 103.4, 102.6, 103.1);
  push1(103.1, 103.3, 102.2, 102.3); // bearish displacement through prior lows

  const initial = detectMaterialLiquidityEvents({
    m1: m1.slice(0, -1), m5, m15: m5,
    quote: { bid: 104.5, ask: 104.7 }, previous: {},
  });
  assert.deepEqual(initial.events, []);

  const crossed = detectMaterialLiquidityEvents({
    m1: m1.slice(0, -1), m5, m15: m5,
    quote: { bid: 105.4, ask: 105.6 }, previous: initial.state,
  });
  assert.ok(crossed.events.some((e) => e.type === 'liquidity_cross_above' && e.level === 105));

  const rejected = detectMaterialLiquidityEvents({
    m1, m5, m15: m5,
    quote: { bid: 104.5, ask: 104.7 }, previous: crossed.state,
  });
  assert.ok(rejected.events.some((e) => e.type === 'liquidity_rejection_below' && e.level === 105));
  assert.ok(rejected.events.some((e) => e.type === 'm1_displacement_choch_sell'));

  const unchanged = detectMaterialLiquidityEvents({
    m1, m5, m15: m5,
    quote: { bid: 104.45, ask: 104.65 }, previous: rejected.state,
  });
  assert.deepEqual(unchanged.events, []);
});


test('candidate dedupe ignores entry drift inside same POI but keeps signal flip', () => {
  // Regression 2026-12-16 London: same gold Sell fingerprint re-woke on
  // every $0.5 suggested-entry bucket; reviews arrived 13-17 min stale
  // after TP had already been reached.
  const base = { fingerprint: 'XAUUSDm:sell:3677.85:1797410000', signal: false, suggested_entry: 3676.137 };
  assert.equal(candidateDedupeKey(base), candidateDedupeKey({ ...base, suggested_entry: 3677.274 }));
  assert.notEqual(candidateDedupeKey(base), candidateDedupeKey({ ...base, signal: true }));
});

test('armed liquidity POI limit wakes before sweep displacement leaves no pullback', () => {
  // Regression 2026-12-16 London: gold rebounded into repeated BSL
  // 3666.692/3667.144/3667.357, swept to 3667.04, rejected and displaced
  // to 3658.776 without a fresh pullback. The old detector only woke
  // after CHoCH + pullback, so no Sell limit was armed at the cluster.
  const m1 = [];
  let t = 1797410000;
  const push = (o, h, l, c) => m1.push(candle(t += 60, o, h, l, c));
  for (let i = 0; i < 35; i++) push(3660, 3661, 3659, 3660.5);
  push(3664, 3666.692, 3663.5, 3665);
  push(3665, 3666.1, 3664.2, 3664.8);
  push(3664.8, 3667.144, 3664.5, 3666);
  push(3666, 3666.5, 3665.2, 3665.6);
  push(3665.6, 3667.357, 3665.4, 3666.2);
  push(3666.2, 3666.6, 3663.198, 3664);
  push(3664, 3664.5, 3655, 3656);
  push(3656, 3659, 3655.2, 3658);
  push(3658, 3661, 3657.5, 3660.5);
  push(3660.5, 3663.631, 3660.259, 3663.422); // approaching cluster
  const m5 = [
    candle(t - 1500, 3664, 3665, 3663.5, 3664.5),
    candle(t - 1200, 3665, 3667.357, 3664.2, 3666),
    candle(t - 900, 3666, 3666.6, 3663.198, 3664),
    candle(t - 600, 3664, 3664.5, 3655, 3656),
    candle(t - 300, 3656, 3663.631, 3655.2, 3663.422),
  ];
  const m15 = [candle(t - 900, 3662.767, 3662.767, 3647.739, 3656.33)];
  const candidate = detectCandidate({
    m1, m5, m15, session: 'london',
    quote: { bid: 3663.422, ask: 3663.622 },
  });
  assert.ok(candidate);
  assert.equal(candidate.side, 'sell');
  assert.equal(candidate.model, 'armed_liquidity_poi_limit');
  assert.equal(candidate.entry_type, 'sell-limit');
  assert.equal(candidate.execution_mode, 'place_limit_at_poi_immediately');
  assert.ok(candidate.suggested_entry >= 3666.5 && candidate.suggested_entry <= 3666.8);
  assert.ok(candidate.suggested_sl > 3667.357);
  assert.ok(candidate.rr_after_spread >= 1);
  assert.ok(candidate.risk_usd <= 5);
});

test('shallow buy is invalidated by opposing displacement through higher low', () => {
  // Regression 2026-12-16: after reclaim to 3667.04 and BSL rejection,
  // bearish displacement closed through the latest higher low, yet a
  // shallow Buy retest candidate was still emitted into the Sell move.
  const m1 = nyCandleGoldCandles();
  let t = m1[m1.length - 1].time;
  const push = (o, h, l, c) => m1.push(candle(t += 60, o, h, l, c));
  push(3692.4, 3694.2, 3691.8, 3693.8); // opposing liquidity reached
  push(3693.8, 3694.0, 3687.0, 3687.4); // displacement through higher lows
  const m15 = [candle(1797348000, 3691.831, 3713.065, 3672.207, 3687.4)];
  const candidate = detectCandidate({
    m1, m5: m1, m15, session: null,
    quote: { bid: 3687.4, ask: 3687.6 },
  });
  assert.notEqual(candidate?.model, 'shallow_pullback_continuation_retest');
  assert.notEqual(candidate?.side, 'buy');
});

test('shallow retest is suppressed when TP already taken before fill', () => {
  // Regression 2026-12-17 pre-New York USTECm: shallow Buy Limit
  // 26709.2 / SL 26689.2 / TP 26730.14 woke after the 17:38 M1 high
  // 26730.45 had taken the TP and the first pullback to 26693.2 was
  // already done. The TP-taken guard existed in the precise/armed
  // models but not in the shallow model.
  const m1 = nyCandleGoldCandles();
  const m15 = [candle(1797348000, 3691.831, 3694, 3672.207, 3692.462)];
  const approaching = detectCandidate({
    m1, m5: m1, m15, session: 'london',
    quote: { bid: 3692.462, ask: 3692.662 },
  });
  assert.equal(approaching?.model, 'shallow_pullback_continuation_retest');
  assert.equal(approaching?.suggested_tp, 3694);
  // Ask beyond the TP but still inside staleTravel of the entry: only
  // the TP-taken guard can suppress this.
  const stale = detectCandidate({
    m1, m5: m1, m15, session: 'london',
    quote: { bid: 3694.1, ask: 3694.3 },
  });
  assert.notEqual(stale?.model, 'shallow_pullback_continuation_retest');
});


test('armed POI limit is suppressed when TP already taken before fill', () => {
  // Regression 2026-12-16 London gold: armed Sell 3655.557 / TP 3653.166
  // emitted while price already traded 3651.208, below TP.
  const m1 = [];
  let t = 1797410000;
  const push = (o, h, l, c) => m1.push(candle(t += 60, o, h, l, c));
  for (let i = 0; i < 35; i++) push(3660, 3661, 3659, 3660.5);
  push(3664, 3666.692, 3663.5, 3665);
  push(3665, 3666.1, 3664.2, 3664.8);
  push(3664.8, 3667.144, 3664.5, 3666);
  push(3666, 3666.5, 3665.2, 3665.6);
  push(3665.6, 3667.357, 3665.4, 3666.2);
  push(3666.2, 3666.6, 3663.198, 3664);
  push(3664, 3664.5, 3655, 3656);
  push(3656, 3659, 3655.2, 3658);
  push(3658, 3661, 3657.5, 3660.5);
  push(3660.5, 3663.631, 3660.259, 3663.422);
  const m5 = [
    candle(t - 1500, 3664, 3665, 3663.5, 3664.5),
    candle(t - 1200, 3665, 3667.357, 3664.2, 3666),
    candle(t - 900, 3666, 3666.6, 3663.198, 3664),
    candle(t - 600, 3664, 3664.5, 3655, 3656),
    candle(t - 300, 3656, 3663.631, 3655.2, 3663.422),
  ];
  const m15 = [candle(t - 900, 3662.767, 3662.767, 3647.739, 3656.33)];
  const candidate = detectCandidate({
    m1, m5, m15, session: 'london',
    quote: { bid: 3663.0, ask: 3663.2 }, // already below TP 3663.198
  });
  // Another cluster may still arm, but never with a TP price already passed.
  assert.ok(!(candidate?.model === 'armed_liquidity_poi_limit' && candidate.suggested_tp >= 3663.0));
});

test('armed Nasdaq POI is suppressed after displacement already took its TP', () => {
  // Regression 2026-12-17 London: armed USTECm Buy Limit 26721.07 /
  // SL 26703.75 / TP 26747.90 woke at Ask 26789.80, after the
  // 26721.07/26709.76/26707.75 origin cluster had already displaced to
  // 26798.39. The TP-taken guard existed only in the New York model, so
  // the armed model re-armed a mitigated origin as a fresh approach.
  const m1 = [];
  let t = 1797507000;
  const push = (o, h, l, c) => m1.push(candle(t += 60, o, h, l, c));
  for (let i = 0; i < 35; i++) push(26760, 26765, 26755, 26762);
  push(26755, 26758, 26735, 26740);
  push(26740, 26747.9, 26721.07, 26736);
  push(26736, 26740, 26728, 26732);
  push(26732, 26738, 26709.76, 26730);
  push(26730, 26735, 26725, 26728);
  push(26728, 26733, 26707.75, 26715);
  push(26715, 26760, 26712, 26755);
  push(26755, 26785, 26750, 26780);
  for (let i = 0; i < 20; i++) push(26785, 26792, 26780, 26788);
  const m5 = [
    candle(t - 1800, 26735, 26740, 26730, 26738),
    candle(t - 1500, 26738, 26747.9, 26721.07, 26736),
    candle(t - 1200, 26736, 26742, 26709.76, 26730),
    candle(t - 900, 26730, 26735, 26707.75, 26715),
    candle(t - 600, 26715, 26782.75, 26720, 26774),
    candle(t - 300, 26774, 26786.65, 26746.16, 26774.5),
    candle(t, 26774.9, 26780, 26773.65, 26778),
  ];
  const m15 = [candle(t - 900, 26711.4, 26798.39, 26707.75, 26790.5)];
  // Same POI still arms while price approaches below the untaken TP.
  const approaching = detectCandidate({
    m1, m5, m15, session: 'london', symbol: 'USTECm',
    quote: { bid: 26739.1, ask: 26740 },
  });
  assert.equal(approaching?.model, 'armed_liquidity_poi_limit');
  assert.equal(approaching?.suggested_entry, 26721.07);
  assert.equal(approaching?.suggested_tp, 26747.9);
  // Once Ask is beyond that TP, the origin is stale: no armed candidate.
  const stale = detectCandidate({
    m1, m5, m15, session: 'london', symbol: 'USTECm',
    quote: { bid: 26788.9, ask: 26789.8 },
  });
  assert.notEqual(stale?.model, 'armed_liquidity_poi_limit');
});
