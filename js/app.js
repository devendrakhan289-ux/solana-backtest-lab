/*
 * app.js — Solana Backtest Lab UI.
 *
 * Data flow: bundled data/snapshot.json renders instantly -> localStorage
 * cache (30 min) -> CoinGecko public API (live). The active source is
 * always labelled in the header. All price data is CoinGecko's; every
 * number on the page is computed locally by js/backtest.js.
 */
(function () {
  'use strict';

  var API = 'https://api.coingecko.com/api/v3';
  var CACHE_PREFIX = 'btlab-hist-v1:';
  var CACHE_TTL_MS = 30 * 60 * 1000;
  var INITIAL = 10000;

  var els = {};
  ['dataStatus', 'statusDot', 'statusText', 'coinSelect', 'customId', 'loadCustom',
   'strategySelect', 'periodSelect', 'fastInput', 'slowInput', 'lookbackInput',
   'thresholdInput', 'feeInput', 'runBtn', 'coinMeta', 'resultStats', 'chartWrap',
   'chartCaption', 'formulaBody', 'tradesBody', 'tradesNote'].forEach(function (id) {
    els[id] = document.getElementById(id);
  });

  var snapshot = null;          // parsed data/snapshot.json
  var snapshotById = {};        // id -> coin record from the snapshot
  var current = null;           // { id, symbol, name, rank, closes: [{t, p}] }

  /* ---------- formatting ---------- */

  function fmtUsd(n) {
    if (typeof n !== 'number' || Number.isNaN(n)) return '—';
    return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 });
  }
  function fmtPrice(n) {
    if (typeof n !== 'number' || Number.isNaN(n)) return '—';
    if (n > 0 && n < 0.0001) return '$' + n.toExponential(2);
    if (n < 1) return '$' + n.toPrecision(4);
    return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }
  function fmtPct(n, digits) {
    if (typeof n !== 'number' || n === null || Number.isNaN(n)) return '—';
    return (n >= 0 ? '+' : '') + n.toFixed(digits === undefined ? 1 : digits) + '%';
  }
  function cls(n) { return n === null || n === undefined ? '' : (n >= 0 ? 'pos' : 'neg'); }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function setStatus(kind, text) {
    els.statusDot.className = 'dot dot-' + kind;
    els.statusText.textContent = text;
  }

  /* ---------- data loading ---------- */

  function cacheGet(id) {
    try {
      var raw = localStorage.getItem(CACHE_PREFIX + id);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (Date.now() - parsed.savedAt > CACHE_TTL_MS) return null;
      return parsed.closes;
    } catch (e) { return null; }
  }

  function cacheSet(id, closes) {
    try {
      localStorage.setItem(CACHE_PREFIX + id, JSON.stringify({ savedAt: Date.now(), closes: closes }));
    } catch (e) { /* storage full/blocked: live data still works */ }
  }

  function fetchLiveCloses(id) {
    return fetch(API + '/coins/' + encodeURIComponent(id) + '/market_chart?vs_currency=usd&days=365')
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        var closes = window.BacktestLab.toDailyCloses(data.prices || []);
        if (closes.length < 10) throw new Error('only ' + closes.length + ' daily closes');
        return closes;
      });
  }

  function coinLabel(c) {
    return c.symbol + ' — ' + c.name + (c.market_cap_rank ? ' (#' + c.market_cap_rank + ')' : '');
  }

  function buildSelect() {
    els.coinSelect.innerHTML = '';
    (snapshot ? snapshot.coins : []).forEach(function (c) {
      var opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = coinLabel(c);
      els.coinSelect.appendChild(opt);
    });
  }

  function ensureOption(id, symbol, name) {
    var exists = Array.prototype.some.call(els.coinSelect.options, function (o) { return o.value === id; });
    if (!exists) {
      var opt = document.createElement('option');
      opt.value = id;
      opt.textContent = (symbol || id.toUpperCase()) + ' — ' + (name || id);
      els.coinSelect.appendChild(opt);
    }
    els.coinSelect.value = id;
  }

  // Load a coin: cache -> live API -> snapshot fallback. Renders when done.
  function loadCoin(id, meta) {
    meta = meta || snapshotById[id] || { id: id, symbol: id.toUpperCase(), name: id, market_cap_rank: null };
    setStatus('wait', 'Loading ' + meta.symbol + ' history…');

    var cached = cacheGet(id);
    if (cached) {
      current = { id: id, symbol: meta.symbol, name: meta.name, rank: meta.market_cap_rank, closes: cached };
      setStatus('cache', 'Cached CoinGecko data for ' + meta.symbol + ' (≤30 min old) — refreshing in background');
      run();
      refreshLive(id, meta);
      return;
    }
    refreshLive(id, meta, true);
  }

  function refreshLive(id, meta, renderOnFail) {
    fetchLiveCloses(id).then(function (closes) {
      cacheSet(id, closes);
      if (current && current.id === id) {
        current.closes = closes;
        setStatus('live', 'Live CoinGecko data · ' + meta.symbol + ' · ' + closes.length + ' daily closes');
        run();
      }
    }).catch(function (err) {
      var snap = snapshotById[id];
      if (snap && renderOnFail) {
        current = { id: id, symbol: snap.symbol, name: snap.name, rank: snap.market_cap_rank, closes: snap.closes };
        setStatus('snapshot', 'CoinGecko API unreachable (' + err.message + ') — running on the bundled snapshot (' + snapshot.generated_at.slice(0, 10) + ')');
        run();
      } else if (renderOnFail) {
        setStatus('snapshot', 'Could not load "' + id + '" from CoinGecko (' + err.message + '). Check the coin id and try again.');
        els.coinMeta.textContent = 'No data loaded for "' + id + '". Preset tokens work from the bundled snapshot even offline.';
      }
    });
  }

  /* ---------- controls ---------- */

  function readParams() {
    var fast = parseInt(els.fastInput.value, 10) || 20;
    var slow = parseInt(els.slowInput.value, 10) || 50;
    return {
      strategy: els.strategySelect.value,
      days: parseInt(els.periodSelect.value, 10) || 365,
      fast: fast,
      slow: slow,
      lookback: parseInt(els.lookbackInput.value, 10) || 30,
      threshold: (parseFloat(els.thresholdInput.value) || 0) / 100,
      feePct: (parseFloat(els.feeInput.value) || 0) / 100,
      fastSlowFixed: fast >= slow
    };
  }

  function syncParamVisibility() {
    var s = els.strategySelect.value;
    Array.prototype.forEach.call(document.querySelectorAll('.param-sma'), function (el) {
      el.hidden = s !== 'sma_cross';
    });
    Array.prototype.forEach.call(document.querySelectorAll('.param-momentum'), function (el) {
      el.hidden = s !== 'momentum';
    });
  }

  /* ---------- rendering ---------- */

  function statCard(k, v, sub, valueForCls) {
    return '<div class="stat"><div class="k">' + esc(k) + '</div>' +
      '<div class="v ' + cls(valueForCls) + '">' + esc(v) + '</div>' +
      (sub ? '<div class="s">' + esc(sub) + '</div>' : '') + '</div>';
  }

  function renderStats(res, bench, p) {
    var m = res.metrics;
    var b = bench.metrics;
    els.resultStats.innerHTML =
      statCard('Total return', fmtPct(m.totalReturnPct), 'buy & hold ' + fmtPct(b.totalReturnPct), m.totalReturnPct) +
      statCard('Final value', fmtUsd(m.finalValue), 'of $10,000 · ' + m.days + ' days', null) +
      statCard('CAGR', fmtPct(m.cagrPct), 'annualised', m.cagrPct) +
      statCard('Max drawdown', '−' + Math.abs(m.maxDrawdownPct).toFixed(1) + '%', 'worst peak-to-trough', -1) +
      statCard('Volatility', m.volatilityPct === null ? '—' : m.volatilityPct.toFixed(1) + '%', 'annualised, daily returns', null) +
      statCard('Win rate', m.winRatePct === null ? '—' : m.winRatePct.toFixed(0) + '%', m.tradeCount + ' closed trade' + (m.tradeCount === 1 ? '' : 's'), null) +
      statCard('vs buy & hold', fmtPct(m.totalReturnPct - b.totalReturnPct), 'percentage points', m.totalReturnPct - b.totalReturnPct);
    void p;
  }

  function renderChart(res, bench) {
    var W = 920, H = 300, PL = 66, PR = 14, PT = 14, PB = 28;
    var iw = W - PL - PR, ih = H - PT - PB;
    var a = res.equity, b = bench.equity;
    var n = a.length;
    if (!n) { els.chartWrap.innerHTML = ''; return; }
    var min = Infinity, max = -Infinity;
    [a, b].forEach(function (series) {
      series.forEach(function (pt) { if (pt.v < min) min = pt.v; if (pt.v > max) max = pt.v; });
    });
    if (min === max) { min *= 0.99; max *= 1.01; }
    var pad = (max - min) * 0.06; min -= pad; max += pad;
    function X(i) { return PL + (n === 1 ? iw / 2 : (i / (n - 1)) * iw); }
    function Y(v) { return PT + (1 - (v - min) / (max - min)) * ih; }
    function path(series) {
      return series.map(function (pt, i) { return (i ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(pt.v).toFixed(1); }).join(' ');
    }
    var out = ['<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Equity curve chart">'];
    for (var g = 0; g <= 4; g++) {
      var gv = min + (max - min) * g / 4;
      var gy = Y(gv);
      out.push('<line x1="' + PL + '" y1="' + gy + '" x2="' + (W - PR) + '" y2="' + gy + '" stroke="#243040" stroke-width="1"/>');
      out.push('<text x="' + (PL - 8) + '" y="' + (gy + 4) + '" fill="#93a3b1" font-size="11" text-anchor="end">' + fmtUsd(gv) + '</text>');
    }
    [0, Math.floor((n - 1) / 2), n - 1].forEach(function (i) {
      out.push('<text x="' + X(i) + '" y="' + (H - 8) + '" fill="#93a3b1" font-size="11" text-anchor="middle">' + esc(a[i].t) + '</text>');
    });
    out.push('<path d="' + path(b) + '" fill="none" stroke="#93a3b1" stroke-width="1.5" stroke-dasharray="5 4"/>');
    out.push('<path d="' + path(a) + '" fill="none" stroke="#9945ff" stroke-width="2.2"/>');
    var idxByDate = {};
    a.forEach(function (pt, i) { idxByDate[pt.t] = i; });
    res.trades.forEach(function (t) {
      var ei = idxByDate[t.entryT], xi = idxByDate[t.exitT];
      if (ei !== undefined) out.push('<circle cx="' + X(ei) + '" cy="' + Y(a[ei].v) + '" r="4" fill="#3fb96f"><title>Buy ' + esc(t.entryT) + ' @ ' + fmtPrice(t.entryPrice) + '</title></circle>');
      if (xi !== undefined) out.push('<circle cx="' + X(xi) + '" cy="' + Y(a[xi].v) + '" r="4" fill="#e05d5d"><title>Sell ' + esc(t.exitT) + ' @ ' + fmtPrice(t.exitPrice) + '</title></circle>');
    });
    out.push('</svg>');
    els.chartWrap.innerHTML = out.join('');
    els.chartCaption.textContent = current.symbol + ' · ' + a[0].t + ' → ' + a[n - 1].t +
      ' · price ' + fmtPrice(current.closes[current.closes.length - n].p) + ' → ' +
      fmtPrice(current.closes[current.closes.length - 1].p) + ' over the window. Data: CoinGecko.';
  }

  function renderFormula(res, p) {
    var feeNote = p.feePct > 0
      ? ' A fee of ' + (p.feePct * 100).toFixed(2) + '% of notional is charged on every buy and sell.'
      : ' Fees are 0% — set a fee above to see realistic friction.';
    var common = 'Signals are computed from a day\'s close and fill at that same close. Long-only, all-in / all-out, starting capital $10,000.';
    if (res.strategy === 'buy_hold') {
      els.formulaBody.innerHTML = '<p><strong>Buy &amp; hold.</strong> Buy at the first close of the window and hold. ' + common + feeNote + '</p>';
    } else if (res.strategy === 'sma_cross') {
      els.formulaBody.innerHTML = '<p><strong>SMA crossover.</strong> Let <code>SMA(k)</code> be the mean of the last <code>k</code> daily closes. ' +
        'Buy when <code>SMA(' + p.fast + ')</code> crosses <em>above</em> <code>SMA(' + p.slow + ')</code>; sell when it crosses <em>below</em>. ' +
        'The first possible signal is day ' + (p.slow + 1) + ' of the window (both averages need a previous day to cross from). ' + common + feeNote + '</p>';
    } else {
      els.formulaBody.innerHTML = '<p><strong>Momentum threshold.</strong> Let <code>r = close ÷ close ' + p.lookback + ' days earlier − 1</code>. ' +
        'Target position: <em>long</em> when <code>r ≥ +' + (p.threshold * 100).toFixed(1) + '%</code>, <em>flat</em> when <code>r ≤ −' + (p.threshold * 100).toFixed(1) + '%</code>, ' +
        'and <em>unchanged</em> in between (hysteresis, so the strategy does not churn around the line). ' + common + feeNote + '</p>';
    }
  }

  function renderTrades(res) {
    els.tradesNote.textContent = res.trades.length
      ? res.trades.length + ' closed trade' + (res.trades.length === 1 ? '' : 's') + ' · returns are net of the fee setting'
      : 'no trades in this window';
    els.tradesBody.innerHTML = res.trades.map(function (t, i) {
      return '<tr><td>' + (i + 1) + '</td><td>' + esc(t.entryT) + '</td><td>' + fmtPrice(t.entryPrice) + '</td>' +
        '<td>' + esc(t.exitT) + '</td><td>' + fmtPrice(t.exitPrice) + '</td>' +
        '<td class="' + cls(t.returnPct) + '">' + fmtPct(t.returnPct, 2) + '</td>' +
        '<td>' + (t.exitReason === 'end' ? 'end of window' : 'signal') + '</td></tr>';
    }).join('');
  }

  /* ---------- run ---------- */

  function run() {
    if (!current || !current.closes.length) return;
    var p = readParams();
    if (p.fastSlowFixed && p.strategy === 'sma_cross') {
      p.slow = p.fast + 1;
      els.coinMeta.textContent = 'Note: fast SMA must be shorter than slow SMA — ran with ' + p.fast + '/' + p.slow + '.';
    } else {
      els.coinMeta.textContent = current.name + ' (' + current.symbol + ')' +
        (current.rank ? ' · CoinGecko market-cap rank #' + current.rank : '') +
        ' · CoinGecko id "' + current.id + '" · ' + current.closes.length + ' daily closes loaded';
    }
    var closes = current.closes.slice(-p.days);
    if (closes.length < 10) {
      els.resultStats.innerHTML = '';
      els.chartWrap.innerHTML = '<p class="muted">Only ' + closes.length + ' days of history for this token — too short to backtest honestly.</p>';
      els.tradesBody.innerHTML = '';
      els.formulaBody.innerHTML = '';
      return;
    }
    var opts = {
      fast: p.fast, slow: p.slow, lookback: p.lookback,
      threshold: p.threshold, feePct: p.feePct, initialCapital: INITIAL
    };
    var res = window.BacktestLab.runBacktest(closes, Object.assign({ strategy: p.strategy }, opts));
    var bench = window.BacktestLab.runBacktest(closes, Object.assign({ strategy: 'buy_hold' }, opts));
    renderStats(res, bench, p);
    renderChart(res, bench);
    renderFormula(res, p);
    renderTrades(res);
  }

  /* ---------- wiring ---------- */

  els.coinSelect.addEventListener('change', function () { loadCoin(els.coinSelect.value); });
  els.loadCustom.addEventListener('click', function () {
    var id = els.customId.value.trim().toLowerCase();
    if (!id) return;
    ensureOption(id, null, null);
    loadCoin(id, snapshotById[id] || null);
  });
  els.customId.addEventListener('keydown', function (e) { if (e.key === 'Enter') els.loadCustom.click(); });
  els.strategySelect.addEventListener('change', function () { syncParamVisibility(); run(); });
  els.periodSelect.addEventListener('change', run);
  els.runBtn.addEventListener('click', run);
  ['fastInput', 'slowInput', 'lookbackInput', 'thresholdInput', 'feeInput'].forEach(function (id) {
    els[id].addEventListener('change', run);
  });

  /* ---------- boot ---------- */

  syncParamVisibility();
  fetch('data/snapshot.json')
    .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
    .then(function (data) {
      snapshot = data;
      snapshot.coins.forEach(function (c) { snapshotById[c.id] = c; });
      buildSelect();
      var first = snapshot.coins[0];
      els.coinSelect.value = first.id;
      current = { id: first.id, symbol: first.symbol, name: first.name, rank: first.market_cap_rank, closes: first.closes };
      setStatus('snapshot', 'Bundled snapshot (' + data.generated_at.slice(0, 10) + ') — fetching live CoinGecko data…');
      run();
      refreshLive(first.id, first);
    })
    .catch(function (err) {
      setStatus('snapshot', 'Snapshot failed to load (' + err.message + ') — trying the live API directly.');
      loadCoin('solana', { id: 'solana', symbol: 'SOL', name: 'Solana', market_cap_rank: 6 });
    });
})();
