/* Token Radar dashboard — renders window.RADAR with no network.
   State lives in the location hash so a view can be linked:
   #detail=<slug> opens a protocol, #tab=live|method switches views,
   #q=&category=&chain=&min=&watchlist=1&sort= filter the board. */
(function () {
  'use strict';

  var D = window.RADAR;
  if (!D || !Array.isArray(D.rows)) {
    document.getElementById('rows').innerHTML =
      '<tr><td colspan="8" class="empty">No radar data loaded.</td></tr>';
    return;
  }

  var $ = function (id) { return document.getElementById(id); };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtUsd(v) {
    if (v == null || !isFinite(v)) return '—';
    var a = Math.abs(v);
    if (a >= 1e12) return '$' + (v / 1e12).toFixed(2) + 'T';
    if (a >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
    if (a >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'K';
    return '$' + Math.round(v);
  }

  function fmtMoney(v) {
    if (v == null || !isFinite(v)) return '—';
    return '$' + Math.round(v).toLocaleString('en-US');
  }

  function fmtPct(v) {
    if (v == null || !isFinite(v)) return '—';
    var s = (v > 0 ? '+' : '') + v.toFixed(1) + '%';
    return s;
  }

  function pctClass(v) {
    if (v == null || !isFinite(v)) return 'flat';
    if (v > 0.05) return 'up';
    if (v < -0.05) return 'down';
    return 'flat';
  }

  function chainList(chains) {
    if (!chains || chains.length === 0) return '—';
    if (chains.length <= 3) return esc(chains.join(', '));
    return esc(chains.slice(0, 3).join(', ')) + ' +' + (chains.length - 3);
  }

  /* ---- hash state ---- */
  function readHash() {
    var h = window.location.hash.replace(/^#/, '');
    var out = { q: '', category: '', chain: '', min: 0, watchlist: false, sort: 'value', tab: 'board', detail: '' };
    if (!h) return out;
    h.split('&').forEach(function (pair) {
      var kv = pair.split('=');
      var k = decodeURIComponent(kv[0] || '');
      var v = decodeURIComponent(kv[1] || '');
      if (k === 'q') out.q = v;
      else if (k === 'category') out.category = v;
      else if (k === 'chain') out.chain = v;
      else if (k === 'min') out.min = parseInt(v, 10) || 0;
      else if (k === 'watchlist') out.watchlist = v === '1';
      else if (k === 'sort') out.sort = v;
      else if (k === 'tab') out.tab = v;
      else if (k === 'detail') out.detail = v;
    });
    return out;
  }

  function writeHash(state) {
    var parts = [];
    if (state.tab !== 'board') parts.push('tab=' + encodeURIComponent(state.tab));
    if (state.detail) parts.push('detail=' + encodeURIComponent(state.detail));
    if (state.q) parts.push('q=' + encodeURIComponent(state.q));
    if (state.category) parts.push('category=' + encodeURIComponent(state.category));
    if (state.chain) parts.push('chain=' + encodeURIComponent(state.chain));
    if (state.min) parts.push('min=' + state.min);
    if (state.watchlist) parts.push('watchlist=1');
    if (state.sort !== 'value') parts.push('sort=' + encodeURIComponent(state.sort));
    var next = parts.length ? '#' + parts.join('&') : '#';
    if (window.location.hash !== next) history.replaceState(null, '', next);
  }

  var state = readHash();

  /* ---- header meta ---- */
  function renderMeta() {
    var top = D.rows[0];
    var med = D.rows.length ? D.rows[Math.floor(D.rows.length / 2)].implied_value_usd : 0;
    $('meta').innerHTML =
      '<dt>Snapshot</dt><dd>' + esc(D.as_of) + '</dd>' +
      '<dt>Source</dt><dd>' + esc(D.source) + '</dd>' +
      '<dt>Rows</dt><dd>' + D.board_size + '</dd>' +
      '<dt>Watchlist</dt><dd>' + D.watchlist_size + ' covered</dd>' +
      '<dt>Top value</dt><dd>' + fmtUsd(top ? top.implied_value_usd : 0) + '</dd>' +
      '<dt>Median value</dt><dd>' + fmtUsd(med) + '</dd>';
  }

  /* ---- controls ---- */
  function fillSelect(el, values) {
    values.forEach(function (v) {
      var o = document.createElement('option');
      o.value = v;
      o.textContent = v;
      el.appendChild(o);
    });
  }

  function renderControls() {
    var cats = {}, chains = {};
    D.rows.forEach(function (r) {
      if (r.category) cats[r.category] = true;
      (r.chains || []).forEach(function (c) { chains[c] = true; });
    });
    fillSelect($('category'), Object.keys(cats).sort());
    fillSelect($('chain'), Object.keys(chains).sort());
    $('q').value = state.q;
    $('category').value = state.category;
    $('chain').value = state.chain;
    $('min').value = String(state.min);
    $('sort').value = state.sort;
    $('watchlist').checked = state.watchlist;
  }

  /* ---- filtering + board ---- */
  function filteredRows() {
    var q = state.q.trim().toLowerCase();
    var rows = D.rows.filter(function (r) {
      if (state.watchlist && !r.watchlist) return false;
      if (state.category && r.category !== state.category) return false;
      if (state.chain && !(r.chains || []).indexOf(state.chain) >= 0) return false;
      if (state.min && r.implied_value_usd < state.min) return false;
      if (q && (r.name.toLowerCase().indexOf(q) < 0 && r.slug.toLowerCase().indexOf(q) < 0)) return false;
      return true;
    });
    var by = {
      value: function (a, b) { return b.implied_value_usd - a.implied_value_usd || a.rank - b.rank; },
      tvl: function (a, b) { return b.tvl_usd - a.tvl_usd || a.rank - b.rank; },
      growth: function (a, b) { return (b.change_7d || 0) - (a.change_7d || 0) || a.rank - b.rank; },
      confidence: function (a, b) { return b.confidence - a.confidence || a.rank - b.rank; },
    };
    rows.sort(by[state.sort] || by.value);
    return rows;
  }

  function renderBoard() {
    var rows = filteredRows();
    $('count').textContent = rows.length + ' of ' + D.board_size + ' protocols';
    if (!rows.length) {
      $('rows').innerHTML = '<tr><td colspan="8" class="empty">No protocol matches these filters.</td></tr>';
      return;
    }
    $('rows').innerHTML = rows.map(function (r) {
      return '<tr data-slug="' + esc(r.slug) + '"' + (state.detail === r.slug ? ' class="selected"' : '') + '>' +
        '<td class="rank">' + r.rank + '</td>' +
        '<td><span class="name">' + esc(r.name) + '</span>' +
          (r.watchlist ? '<span class="badge">WATCHLIST</span>' : '') +
          '<span class="slug">' + esc(r.slug) + '</span></td>' +
        '<td class="cat">' + esc(r.category || '—') + '</td>' +
        '<td class="chains">' + chainList(r.chains) + '</td>' +
        '<td class="num">' + fmtUsd(r.tvl_usd) + '</td>' +
        '<td class="num ' + pctClass(r.change_7d) + '">' + fmtPct(r.change_7d) + '</td>' +
        '<td class="num value">' + fmtUsd(r.implied_value_usd) + '</td>' +
        '<td class="num"><span class="conf"><span class="bar"><i style="width:' + r.confidence + '%"></i></span>' + r.confidence + '</span></td>' +
        '</tr>';
    }).join('');
  }

  /* ---- detail ---- */
  function findRow(slug) {
    for (var i = 0; i < D.rows.length; i++) if (D.rows[i].slug === slug) return D.rows[i];
    return null;
  }

  function renderDetail() {
    var box = $('detail');
    var r = state.detail ? findRow(state.detail) : null;
    if (!r) { box.hidden = true; box.innerHTML = ''; return; }
    var step1 = r.tvl_usd * r.category_base;
    var step2 = step1 * r.size_multiplier;
    var step3 = step2 * r.growth_multiplier;
    var step4 = step3 * r.maturity_multiplier;
    var step5 = step4 * r.breadth_multiplier;
    box.hidden = false;
    box.innerHTML =
      '<div class="detail-card">' +
      '<button type="button" class="close-btn" id="close-detail">Close ✕</button>' +
      '<h2>' + esc(r.name) + '<span class="slug">' + esc(r.slug) + '</span>' +
        (r.watchlist ? '<span class="badge">WATCHLIST</span>' : '') + '</h2>' +
      '<p class="detail-sub">Rank #' + r.rank + ' · ' + esc(r.category || 'Uncategorised') + ' · ' +
        esc((r.chains || []).join(', ') || 'no chain listed') +
        ' · Implied launch value <b>' + fmtMoney(r.implied_value_usd) + '</b></p>' +
      '<div class="detail-grid"><div>' +
      '<h3>How the value is built</h3>' +
      '<p class="formula">TVL × base × size × growth × maturity × breadth<br>' +
        fmtMoney(r.tvl_usd) + ' × ' + r.category_base.toFixed(2) + ' × ' + r.size_multiplier.toFixed(3) +
        ' × ' + r.growth_multiplier.toFixed(3) + ' × ' + r.maturity_multiplier.toFixed(3) +
        ' × ' + r.breadth_multiplier.toFixed(3) + ' = <b>' + fmtMoney(r.implied_value_usd) + '</b></p>' +
      '<table class="breakdown"><tbody>' +
      '<tr><td>TVL</td><td>' + fmtMoney(r.tvl_usd) + '</td></tr>' +
      '<tr><td>× category base (' + esc(r.category || 'default') + ')</td><td>' + r.category_base.toFixed(2) + ' → ' + fmtMoney(step1) + '</td></tr>' +
      '<tr><td>× size factor (log decay on TVL)</td><td>' + r.size_multiplier.toFixed(3) + ' → ' + fmtMoney(step2) + '</td></tr>' +
      '<tr><td>× growth (' + fmtPct(r.change_7d) + ' in 7d)</td><td>' + r.growth_multiplier.toFixed(3) + ' → ' + fmtMoney(step3) + '</td></tr>' +
      '<tr><td>× maturity (' + (r.age_days == null ? 'age unknown' : r.age_days + ' days listed') + ')</td><td>' + r.maturity_multiplier.toFixed(3) + ' → ' + fmtMoney(step4) + '</td></tr>' +
      '<tr><td>× breadth (' + (r.chains || []).length + ' chain' + ((r.chains || []).length === 1 ? '' : 's') + ')</td><td>' + r.breadth_multiplier.toFixed(3) + ' → ' + fmtMoney(step5) + '</td></tr>' +
      '<tr><td>Implied launch value</td><td>' + fmtMoney(r.implied_value_usd) + '</td></tr>' +
      '</tbody></table>' +
      '<h3>Confidence: ' + r.confidence + ' / 100</h3>' +
      '<p class="detail-sub" style="margin-bottom:6px">How much the snapshot supports this value — not a probability of launch.</p>' +
      '<ul class="reasons">' + r.confidence_reasons.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' +
      '</div><div>' +
      '<h3>Snapshot facts</h3>' +
      '<dl class="facts">' +
      '<dt>TVL</dt><dd>' + fmtMoney(r.tvl_usd) + '</dd>' +
      '<dt>7-day TVL change</dt><dd>' + fmtPct(r.change_7d) + '</dd>' +
      '<dt>Listed</dt><dd>' + esc(r.listed_at || 'unknown') + '</dd>' +
      '<dt>Age</dt><dd>' + (r.age_days == null ? 'unknown' : r.age_days + ' days') + '</dd>' +
      '<dt>Chains</dt><dd>' + esc((r.chains || []).join(', ') || '—') + '</dd>' +
      '<dt>Token record</dt><dd>none — no market cap, no CoinGecko id, no symbol</dd>' +
      '</dl>' +
      '<h3>Farm plan — concrete steps</h3>' +
      '<ol class="steps">' + r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol>' +
      '</div></div></div>';
    $('close-detail').addEventListener('click', function () {
      state.detail = '';
      sync();
    });
    box.addEventListener('click', function (e) {
      if (e.target === box) {
        state.detail = '';
        sync();
      }
    });
  }

  /* ---- live tab ---- */
  function renderLive() {
    var box = $('live');
    box.innerHTML =
      '<h2>Already trading</h2>' +
      '<p class="intro">The ' + D.live_size + ' largest protocols whose tokens already trade, at the market’s own values. ' +
      'They are not launch candidates and never appear in the ranks — a radar that ranked them would be restating the market, not finding launches.</p>' +
      '<div class="table-wrap"><table><thead><tr><th>Protocol</th><th>Category</th><th>Chains</th>' +
      '<th class="num">TVL</th><th class="num">Market cap</th><th class="num">7d</th></tr></thead><tbody>' +
      D.live.map(function (r) {
        return '<tr><td><span class="name">' + esc(r.name) + '</span><span class="slug">' + esc(r.slug) + '</span></td>' +
          '<td class="cat">' + esc(r.category || '—') + '</td>' +
          '<td class="chains">' + chainList(r.chains) + '</td>' +
          '<td class="num">' + fmtUsd(r.tvl_usd) + '</td>' +
          '<td class="num value">' + fmtUsd(r.mcap_usd) + '</td>' +
          '<td class="num ' + pctClass(r.change_7d) + '">' + fmtPct(r.change_7d) + '</td></tr>';
      }).join('') + '</tbody></table></div>';
  }

  /* ---- method tab ---- */
  function renderMethod() {
    var box = $('method');
    var cats = Object.keys(D.category_bases).sort(function (a, b) { return D.category_bases[b] - D.category_bases[a]; });
    box.innerHTML =
      '<h2>How a row earns its rank</h2>' +
      '<p class="intro">Model <code>' + esc(D.model_version) + '</code>, run on the DefiLlama snapshot of ' + esc(D.as_of) +
      ' (' + D.rows.length + ' ranked rows: ' + D.watchlist_size + ' watchlist protocols plus ' + D.early_size +
      ' early finds below the $50M floor). Every figure comes from the snapshot itself; no protocol is ever scored by name.</p>' +
      '<h3>The formula</h3>' +
      '<p class="intro"><code>implied = TVL × category base × size × growth × maturity × breadth</code></p>' +
      '<p class="intro">The category base is what a launched token of that kind is worth per dollar of TVL. ' +
      'The size factor decays with the log of TVL (' + D.model.size_base + ' − ' + D.model.size_slope + ' × log10(TVL / $1M), floored at ' + D.model.size_floor +
      '), so a giant’s token is worth proportionally less of its TVL than a small protocol’s. Growth is the 7-day TVL change clamped to ' +
      D.model.growth_floor + '%…+' + D.model.growth_cap + '% and weighted at ' + D.model.growth_weight +
      '. Maturity rewards a long record with no token yet (base ' + D.model.maturity_base + ' + up to ' + D.model.maturity_range +
      ' over ' + D.model.maturity_days + ' days; an unknown listing date counts as ' + D.model.unknown_age_days +
      ' days). Breadth adds ' + D.model.breadth_per_chain + ' per extra chain, up to ' + D.model.breadth_max_extra + '.</p>' +
      '<h3>Category bases</h3>' +
      '<div class="table-wrap"><table><thead><tr><th>Category</th><th class="num">Base per $1 of TVL</th></tr></thead><tbody>' +
      cats.map(function (c) {
        return '<tr><td>' + esc(c) + '</td><td class="num">' + D.category_bases[c].toFixed(2) + '</td></tr>';
      }).join('') +
      '<tr><td>Any other category (default)</td><td class="num">' + D.model.default_base.toFixed(2) + '</td></tr>' +
      '</tbody></table></div>' +
      '<h3>Who is excluded, and why</h3>' +
      '<p class="intro">A row must record no token at all: no market cap, no CoinGecko id, no symbol. ' +
      'Wrapped, staked and bridged products of tokens that already trade are out — a bridge’s asset is its parent token in transit, ' +
      'a liquid staking balance is the staking asset’s own claim — as are centralised exchanges, versioned pools (a name ending in V2, v3 or 2.0), ' +
      'and the Bridge, Canonical Bridge, Liquid Staking, Liquid Restaking, Restaked BTC, Anchor BTC and Decentralized BTC categories. ' +
      'The watchlist is the floor, never a ceiling: every watchlist slug is ranked, and every other rankable pre-token protocol joins it.</p>' +
      '<h3>What confidence means</h3>' +
      '<p class="intro">Each row carries a 0–100 confidence score for how much the snapshot supports its value: data completeness ' +
      '(a known listing date, a known 7-day change), scale (TVL at watchlist grade) and breadth (chains). ' +
      'It is not a probability that the protocol launches a token, and a high rank is not a recommendation to deposit money.</p>';
  }

  /* ---- tabs + sync ---- */
  function renderTabs() {
    document.querySelectorAll('.tab').forEach(function (b) {
      var on = b.getAttribute('data-tab') === state.tab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    $('controls').style.display = state.tab === 'board' ? '' : 'none';
    $('board').hidden = state.tab !== 'board';
    $('live').hidden = state.tab !== 'live';
    $('method').hidden = state.tab !== 'method';
    if (state.tab === 'live') renderLive();
    if (state.tab === 'method') renderMethod();
  }

  function sync() {
    writeHash(state);
    renderTabs();
    if (state.tab === 'board') renderBoard();
    renderDetail();
  }

  document.querySelectorAll('.tab').forEach(function (b) {
    b.addEventListener('click', function () {
      state.tab = b.getAttribute('data-tab');
      state.detail = '';
      sync();
    });
  });

  $('q').addEventListener('input', function () { state.q = $('q').value; sync(); });
  $('category').addEventListener('change', function () { state.category = $('category').value; sync(); });
  $('chain').addEventListener('change', function () { state.chain = $('chain').value; sync(); });
  $('min').addEventListener('change', function () { state.min = parseInt($('min').value, 10) || 0; sync(); });
  $('sort').addEventListener('change', function () { state.sort = $('sort').value; sync(); });
  $('watchlist').addEventListener('change', function () { state.watchlist = $('watchlist').checked; sync(); });
  $('rows').addEventListener('click', function (e) {
    var tr = e.target.closest('tr[data-slug]');
    if (!tr) return;
    state.detail = state.detail === tr.getAttribute('data-slug') ? '' : tr.getAttribute('data-slug');
    sync();
    if (state.detail) $('detail').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  window.addEventListener('hashchange', function () {
    state = readHash();
    $('q').value = state.q;
    $('category').value = state.category;
    $('chain').value = state.chain;
    $('min').value = String(state.min);
    $('sort').value = state.sort;
    $('watchlist').checked = state.watchlist;
    sync();
  });

  renderMeta();
  renderControls();
  sync();
})();
