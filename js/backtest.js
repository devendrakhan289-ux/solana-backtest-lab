/*
 * backtest.js — Solana Backtest Lab engine.
 *
 * Pure functions, no DOM, no network. Used by the browser app (js/app.js)
 * and by the Node self-checks (scripts/test-backtest.mjs). Every rule the
 * lab applies is written down here and on the page — transparency is the
 * product.
 *
 * Trading model (exactly what the page states):
 *   - Daily closes only. A signal computed from day i's close fills at
 *     day i's close. No intraday data, no look-ahead past the close.
 *   - Long-only, all-in / all-out, fractional units allowed.
 *   - Optional flat fee: `feePct` of traded notional on each buy and sell
 *     (default 0). Trade return is cash-out / cash-in − 1, i.e. net of fees.
 *   - A position still open at the end of the series is force-closed at
 *     the last close with exitReason "end" so win-rate stats are complete.
 *
 * Strategies:
 *   - buy_hold: buy at the first close, hold to the end.
 *   - sma_cross: buy when SMA(fast) crosses above SMA(slow), sell when it
 *     crosses below. Defaults fast=20, slow=50.
 *   - momentum: trailing `lookback`-day return r. Target position is long
 *     when r >= +threshold, flat when r <= −threshold, and unchanged in
 *     between (hysteresis). Defaults lookback=30, threshold=5%.
 */
(function (global) {
  'use strict';

  /* ---------- data shaping ---------- */

  // CoinGecko /coins/{id}/market_chart returns [[tsMs, price], ...] at
  // mixed granularity. Collapse to one close per UTC day (last point wins).
  function toDailyCloses(prices) {
    var byDay = new Map();
    (prices || []).forEach(function (pt) {
      if (!Array.isArray(pt) || pt.length < 2) return;
      var ts = pt[0];
      var p = pt[1];
      if (typeof p !== 'number' || !(p > 0)) return;
      var d = new Date(ts);
      var key = d.getUTCFullYear() + '-' +
        String(d.getUTCMonth() + 1).padStart(2, '0') + '-' +
        String(d.getUTCDate()).padStart(2, '0');
      byDay.set(key, { t: key, ts: ts, p: p });
    });
    return Array.from(byDay.values()).sort(function (a, b) { return a.ts - b.ts; });
  }

  /* ---------- indicators ---------- */

  function sma(values, window) {
    var out = new Array(values.length).fill(null);
    var sum = 0;
    for (var i = 0; i < values.length; i++) {
      sum += values[i];
      if (i >= window) sum -= values[i - window];
      if (i >= window - 1) out[i] = sum / window;
    }
    return out;
  }

  /* ---------- metrics on an equity curve ---------- */

  function maxDrawdown(equity) {
    var peak = -Infinity;
    var peakIdx = 0;
    var best = { pct: 0, peakIdx: 0, troughIdx: 0 };
    for (var i = 0; i < equity.length; i++) {
      if (equity[i] > peak) { peak = equity[i]; peakIdx = i; }
      if (peak > 0) {
        var dd = (peak - equity[i]) / peak;
        if (dd > best.pct) best = { pct: dd, peakIdx: peakIdx, troughIdx: i };
      }
    }
    return best;
  }

  function dailyReturns(equity) {
    var out = [];
    for (var i = 1; i < equity.length; i++) {
      out.push(equity[i - 1] > 0 ? equity[i] / equity[i - 1] - 1 : 0);
    }
    return out;
  }

  // Sample stdev of daily returns, annualised with sqrt(365) (crypto trades
  // every day). Returns null when there are fewer than 2 returns.
  function annualizedVolatility(equity) {
    var rets = dailyReturns(equity);
    if (rets.length < 2) return null;
    var mean = rets.reduce(function (a, b) { return a + b; }, 0) / rets.length;
    var variance = rets.reduce(function (a, r) { return a + (r - mean) * (r - mean); }, 0) / (rets.length - 1);
    return Math.sqrt(variance) * Math.sqrt(365);
  }

  /* ---------- the backtest ---------- */

  var DEFAULTS = {
    strategy: 'sma_cross',
    fast: 20,
    slow: 50,
    lookback: 30,
    threshold: 0.05,
    feePct: 0,
    initialCapital: 10000
  };

  function runBacktest(closes, opts) {
    var o = Object.assign({}, DEFAULTS, opts || {});
    var n = closes.length;
    var prices = closes.map(function (c) { return c.p; });

    var cash = o.initialCapital;
    var units = 0;
    var openTrade = null; // {entryIdx, entryT, entryPrice, cashIn}
    var trades = [];
    var equity = new Array(n);

    function buy(i) {
      var price = prices[i];
      var cashIn = cash;
      units = (cash * (1 - o.feePct)) / price;
      cash = 0;
      openTrade = { entryIdx: i, entryT: closes[i].t, entryPrice: price, cashIn: cashIn };
    }

    function sell(i, reason) {
      var price = prices[i];
      cash = units * price * (1 - o.feePct);
      units = 0;
      trades.push({
        entryT: openTrade.entryT,
        entryPrice: openTrade.entryPrice,
        exitT: closes[i].t,
        exitPrice: price,
        returnPct: openTrade.cashIn > 0 ? (cash / openTrade.cashIn - 1) * 100 : 0,
        exitReason: reason
      });
      openTrade = null;
    }

    var fastSma = o.strategy === 'sma_cross' ? sma(prices, o.fast) : null;
    var slowSma = o.strategy === 'sma_cross' ? sma(prices, o.slow) : null;
    var momentumLong = false; // current target position for the momentum rule

    for (var i = 0; i < n; i++) {
      if (o.strategy === 'buy_hold') {
        if (i === 0) buy(0);
      } else if (o.strategy === 'sma_cross') {
        // A cross needs both SMAs today and yesterday.
        if (i >= 1 && fastSma[i] !== null && slowSma[i] !== null &&
            fastSma[i - 1] !== null && slowSma[i - 1] !== null) {
          var crossedUp = fastSma[i - 1] <= slowSma[i - 1] && fastSma[i] > slowSma[i];
          var crossedDown = fastSma[i - 1] >= slowSma[i - 1] && fastSma[i] < slowSma[i];
          if (crossedUp && !openTrade) buy(i);
          else if (crossedDown && openTrade) sell(i, 'signal');
        }
      } else if (o.strategy === 'momentum') {
        if (i >= o.lookback) {
          var r = prices[i] / prices[i - o.lookback] - 1;
          if (r >= o.threshold) momentumLong = true;
          else if (r <= -o.threshold) momentumLong = false;
          // between the thresholds: keep the previous target (hysteresis)
          if (momentumLong && !openTrade) buy(i);
          else if (!momentumLong && openTrade) sell(i, 'signal');
        }
      }
      equity[i] = cash + units * prices[i];
    }

    if (openTrade && n > 0) sell(n - 1, 'end');
    if (n > 0) equity[n - 1] = cash; // force-close settles the final point

    var finalValue = n > 0 ? equity[n - 1] : o.initialCapital;
    var totalReturnPct = (finalValue / o.initialCapital - 1) * 100;
    var intervals = Math.max(0, n - 1);
    var cagrPct = intervals > 0 && finalValue > 0
      ? (Math.pow(finalValue / o.initialCapital, 365 / intervals) - 1) * 100
      : null;
    var dd = maxDrawdown(equity);
    var vol = annualizedVolatility(equity);
    var wins = trades.filter(function (t) { return t.returnPct > 0; }).length;

    return {
      strategy: o.strategy,
      params: {
        fast: o.fast, slow: o.slow, lookback: o.lookback,
        threshold: o.threshold, feePct: o.feePct, initialCapital: o.initialCapital
      },
      equity: closes.map(function (c, i) { return { t: c.t, v: equity[i] }; }),
      trades: trades,
      metrics: {
        days: n,
        finalValue: finalValue,
        totalReturnPct: totalReturnPct,
        cagrPct: cagrPct,
        maxDrawdownPct: dd.pct * 100,
        volatilityPct: vol === null ? null : vol * 100,
        winRatePct: trades.length ? (wins / trades.length) * 100 : null,
        tradeCount: trades.length
      }
    };
  }

  var api = {
    toDailyCloses: toDailyCloses,
    sma: sma,
    maxDrawdown: maxDrawdown,
    dailyReturns: dailyReturns,
    annualizedVolatility: annualizedVolatility,
    runBacktest: runBacktest,
    DEFAULTS: DEFAULTS
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.BacktestLab = api;
})(typeof window !== 'undefined' ? window : globalThis);
