#!/usr/bin/env node
/*
 * test-backtest.mjs — unit self-checks for js/backtest.js.
 *
 * Every expectation below was computed by hand from the rules stated in
 * js/backtest.js (signal at close, fill at close, long-only, all-in/out).
 * Run:  node scripts/test-backtest.mjs
 * Exits non-zero on the first failed assertion.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const B = require('../js/backtest.js');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${String(passed).padStart(2, ' ')} - ${name}`);
}
function approx(actual, expected, eps = 1e-6) {
  assert.ok(Math.abs(actual - expected) < eps, `expected ~${expected}, got ${actual}`);
}
const closes = (arr) => arr.map((p, i) => ({ t: `d${i}`, ts: i * 86400000, p }));

/* ---------- toDailyCloses ---------- */
check('toDailyCloses keeps the last point of each UTC day', () => {
  const pts = [
    [Date.UTC(2026, 0, 1, 10), 5],
    [Date.UTC(2026, 0, 1, 22), 7],
    [Date.UTC(2026, 0, 2, 1), 9]
  ];
  const out = B.toDailyCloses(pts);
  assert.equal(out.length, 2);
  assert.equal(out[0].t, '2026-01-01');
  assert.equal(out[0].p, 7);
  assert.equal(out[1].p, 9);
});

check('toDailyCloses drops non-positive prices', () => {
  const out = B.toDailyCloses([[Date.UTC(2026, 0, 1), 0], [Date.UTC(2026, 0, 2), 3]]);
  assert.equal(out.length, 1);
  assert.equal(out[0].p, 3);
});

/* ---------- sma ---------- */
check('sma([1,2,3,4], 2) = [null, 1.5, 2.5, 3.5]', () => {
  assert.deepEqual(B.sma([1, 2, 3, 4], 2), [null, 1.5, 2.5, 3.5]);
});

check('sma with window longer than the series is all null', () => {
  assert.deepEqual(B.sma([1, 2], 5), [null, null]);
});

/* ---------- maxDrawdown / volatility ---------- */
check('maxDrawdown of [10000,12000,6000,9000] is 50% (peak 1, trough 2)', () => {
  const dd = B.maxDrawdown([10000, 12000, 6000, 9000]);
  approx(dd.pct, 0.5);
  assert.equal(dd.peakIdx, 1);
  assert.equal(dd.troughIdx, 2);
});

check('maxDrawdown of a rising curve is 0', () => {
  approx(B.maxDrawdown([1, 2, 3]).pct, 0);
});

check('annualizedVolatility of a flat curve is 0', () => {
  approx(B.annualizedVolatility([100, 100, 100, 100]), 0);
});

/* ---------- buy & hold ---------- */
check('buy_hold on [100,110] returns +10%, 1 trade, 100% win rate', () => {
  const r = B.runBacktest(closes([100, 110]), { strategy: 'buy_hold' });
  approx(r.metrics.totalReturnPct, 10);
  approx(r.metrics.finalValue, 11000);
  assert.equal(r.metrics.tradeCount, 1);
  approx(r.metrics.winRatePct, 100);
  assert.equal(r.trades[0].exitReason, 'end');
});

check('buy_hold on [100,120,60,90] has 50% max drawdown', () => {
  const r = B.runBacktest(closes([100, 120, 60, 90]), { strategy: 'buy_hold' });
  approx(r.metrics.maxDrawdownPct, 50);
  approx(r.metrics.totalReturnPct, -10);
});

check('buy_hold with a 1% fee on [100,110] nets +7.811%', () => {
  // units = 10000*0.99/100 = 99; exit cash = 99*110*0.99 = 10781.10
  const r = B.runBacktest(closes([100, 110]), { strategy: 'buy_hold', feePct: 0.01 });
  approx(r.metrics.totalReturnPct, 7.811, 1e-3);
});

check('buy_hold doubling over exactly 365 intervals has CAGR = total return = 100%', () => {
  const series = Array.from({ length: 366 }, (_, i) => 100 * Math.pow(2, i / 365));
  const r = B.runBacktest(closes(series), { strategy: 'buy_hold' });
  approx(r.metrics.totalReturnPct, 100, 1e-6);
  approx(r.metrics.cagrPct, 100, 1e-6);
});

/* ---------- sma_cross ---------- */
check('sma_cross fast=2 slow=3 buys the cross up and sells the cross down', () => {
  // closes: flat 10s, jump to 20 (cross up at i=4), fall to 10 (cross down at i=7)
  const r = B.runBacktest(closes([10, 10, 10, 10, 20, 20, 20, 10, 10, 10]),
    { strategy: 'sma_cross', fast: 2, slow: 3 });
  assert.equal(r.metrics.tradeCount, 1);
  assert.equal(r.trades[0].entryPrice, 20);
  assert.equal(r.trades[0].exitPrice, 10);
  assert.equal(r.trades[0].exitReason, 'signal');
  approx(r.trades[0].returnPct, -50);
  approx(r.metrics.totalReturnPct, -50);
  approx(r.metrics.winRatePct, 0);
});

check('sma_cross never trades when the slow SMA never warms up', () => {
  const r = B.runBacktest(closes([100, 101, 102]), { strategy: 'sma_cross', fast: 20, slow: 50 });
  assert.equal(r.metrics.tradeCount, 0);
  approx(r.metrics.totalReturnPct, 0);
  assert.equal(r.metrics.winRatePct, null);
});

/* ---------- momentum ---------- */
check('momentum lookback=2 thr=5% buys strength and exits weakness', () => {
  // r at i=2: 110/100-1 = +10% -> buy @110; r at i=4: 100/110-1 = -9.09% -> sell @100
  const r = B.runBacktest(closes([100, 100, 110, 110, 100]),
    { strategy: 'momentum', lookback: 2, threshold: 0.05 });
  assert.equal(r.metrics.tradeCount, 1);
  assert.equal(r.trades[0].entryPrice, 110);
  assert.equal(r.trades[0].exitPrice, 100);
  approx(r.trades[0].returnPct, (100 / 110 - 1) * 100, 1e-3);
});

check('momentum hysteresis holds the position between the thresholds', () => {
  // buy @106 (r=+6%); next r=-2.83% is inside +/-5% -> hold; force-exit @103 at the end
  const r = B.runBacktest(closes([100, 106, 103]),
    { strategy: 'momentum', lookback: 1, threshold: 0.05 });
  assert.equal(r.metrics.tradeCount, 1);
  assert.equal(r.trades[0].exitReason, 'end');
  approx(r.trades[0].returnPct, (103 / 106 - 1) * 100, 1e-3);
});

check('momentum winner: [100,110,121] lookback=1 thr=0 wins 100%', () => {
  const r = B.runBacktest(closes([100, 110, 121]),
    { strategy: 'momentum', lookback: 1, threshold: 0 });
  assert.equal(r.metrics.tradeCount, 1);
  approx(r.metrics.winRatePct, 100);
  approx(r.metrics.totalReturnPct, 10);
});

console.log(`\nAll ${passed} backtest self-checks passed.`);
