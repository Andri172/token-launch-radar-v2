// Token Radar dashboard — static, reads window.RADAR from ../data.js.
// State lives in the URL hash so any view is linkable and screenshot-able:
//   #cat=RWA&verdict=FARM   filtered board
//   #slug=veda              detail view
(function () {
  'use strict';
  var R = window.RADAR;
  var rows = R.rows, M = R.metrics, L = R.lanes;
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  function money(x) {
    if (x === null || x === undefined) return '—';
    var neg = x < 0; x = Math.abs(x);
    var trim = function (v) { return v.toFixed(1).replace(/\.0$/, ''); };
    var s = x >= 1e9 ? '$' + trim(x / 1e9) + 'B'
      : x >= 1e6 ? '$' + (x >= 1e7 ? Math.round(x / 1e6) : trim(x / 1e6)) + 'M'
      : x >= 1e3 ? '$' + (x >= 1e4 ? Math.round(x / 1e3) : trim(x / 1e3)) + 'k'
      : '$' + x.toFixed(x < 10 ? 2 : 0);
    return (neg ? '−' : '') + s;
  }
  function pct(x) { return x === null ? '—' : (x >= 0 ? '+' : '') + x.toFixed(1) + '%'; }

  // ---- header, evidence strip, accounting lanes, live strip
  $('asof').innerHTML = 'snapshot <b>' + esc(R.as_of) + '</b><br>' +
    L.total + ' protocols · watchlist floor ' + money(R.floor_usd);
  var ev = [
    ['Value model, held out', '×' + M.value_cv_median_x,
     'median miss in 5-fold CV vs <b>×' + M.value_naive_cv_median_x +
     '</b> naive baseline (' + L.value_training + ' training rows); ' +
     (M.value_terms_kept ? 'age/chain terms kept — they won both tests'
       : 'age/chain terms rejected — they did not win both tests')],
    ['Walk-forward check', '×' + M.value_walkforward_median_x,
     'older half → newer half; +terms variant ×' + M.value_walkforward_median_x_age_chains +
     ' vs base ×' + M.value_walkforward_median_x_base + ' (see method table)'],
    ['80% band honesty', Math.round(M.value_interval_coverage * 100) + '%',
     'of held-out launches landed inside the 10–90% band shown per row (target 80%)'],
    ['Token-odds model', 'AUC ' + M.odds_auc,
     'held-out Brier <b>' + M.odds_brier + '</b> vs ' + M.odds_base_brier +
     ' for guessing the base rate, on ' + L.peer_universe + ' peers'],
  ];
  $('evidence').innerHTML = ev.map(function (e) {
    return '<div class="ev"><div class="k">' + e[0] + '</div><div class="v">' + e[1] +
      '</div><div class="d">' + e[2] + '</div></div>';
  }).join('');
  $('lanes').innerHTML =
    '<span>All ' + L.total + ' accounted:</span>' +
    '<span class="lane hot"><b>' + L.ranked_pre_token + '</b> ranked, record no token</span>' +
    '<span class="lane"><b>' + L.live_token + '</b> record a token</span>' +
    '<span class="lane"><b>' + L.wrapped_staked_bridge_cex + '</b> wrapped/staked/bridge/CEX aside</span>' +
    '<span class="lane"><b>' + L.versioned + '</b> versioned aside</span>' +
    '<span class="lane"><b>' + L.watchlist + '</b> watchlist, all ranked</span>';
  $('live').innerHTML = '<b>Already live, never ranked:</b> ' +
    R.live_examples.map(function (p) {
      return esc(p.name) + ' (' + esc(p.category) + ', ' + money(p.tvl_usd) + ')';
    }).join(' · ');

  // ---- filters
  R.categories.forEach(function (c) {
    var o = document.createElement('option'); o.textContent = c; $('cat').appendChild(o);
  });
  R.chains.forEach(function (c) {
    var o = document.createElement('option'); o.textContent = c; $('chain').appendChild(o);
  });
  var state = { q: '', cat: '', chain: '', verdict: '', mintvl: 0, watch: false,
                sort: 'implied_value_usd', dir: -1, slug: '' };
  var compare = [];

  function readHash() {
    var h = new URLSearchParams(location.hash.replace(/^#/, ''));
    state.q = h.get('q') || ''; state.cat = h.get('cat') || '';
    state.chain = h.get('chain') || ''; state.verdict = h.get('verdict') || '';
    state.mintvl = Number(h.get('mintvl') || 0);
    state.watch = h.get('watch') === '1';
    state.sort = h.get('sort') || 'implied_value_usd';
    state.slug = h.get('slug') || '';
    $('q').value = state.q; $('cat').value = state.cat; $('chain').value = state.chain;
    $('verdict').value = state.verdict; $('mintvl').value = String(state.mintvl);
    $('watch').checked = state.watch;
  }
  function writeHash() {
    var h = new URLSearchParams();
    if (state.slug) h.set('slug', state.slug);
    else {
      if (state.q) h.set('q', state.q);
      if (state.cat) h.set('cat', state.cat);
      if (state.chain) h.set('chain', state.chain);
      if (state.verdict) h.set('verdict', state.verdict);
      if (state.mintvl) h.set('mintvl', String(state.mintvl));
      if (state.watch) h.set('watch', '1');
      if (state.sort !== 'implied_value_usd') h.set('sort', state.sort);
    }
    var s = h.toString();
    history.replaceState(null, '', s ? '#' + s : location.pathname);
  }

  function filtered() {
    var q = state.q.toLowerCase();
    var out = rows.filter(function (r) {
      if (q && (r.name + ' ' + r.slug).toLowerCase().indexOf(q) < 0) return false;
      if (state.cat && r.category !== state.cat) return false;
      if (state.chain && r.chains.indexOf(state.chain) < 0) return false;
      if (state.verdict && r.verdict !== state.verdict) return false;
      if (r.tvl_usd < state.mintvl) return false;
      if (state.watch && !r.watchlist) return false;
      return true;
    });
    var k = state.sort;
    out.sort(function (a, b) {
      var x = a[k], y = b[k];
      if (x === null) x = -Infinity;
      if (y === null) y = -Infinity;
      return (y - x) * (state.dir === -1 ? 1 : -1) || a.rank - b.rank;
    });
    return out;
  }

  function rowHtml(r) {
    var g = r.change_7d;
    var gcls = g === null ? 'flat' : g > 0.05 ? 'up' : g < -0.05 ? 'down' : 'flat';
    return '<tr data-slug="' + esc(r.slug) + '">' +
      '<td class="rank num">#' + r.rank + '<span class="rng">[' + r.rank_low + '–' + r.rank_high + ']</span></td>' +
      '<td class="name">' + esc(r.name) +
        (r.watchlist ? '<span class="badge watch">WATCHLIST</span>' : '') +
        '<span class="slug">' + esc(r.slug) + '</span></td>' +
      '<td class="cat">' + esc(r.category) + '</td>' +
      '<td class="num mono">' + money(r.tvl_usd) + '</td>' +
      '<td class="num mono ' + gcls + '">' + pct(g) + '</td>' +
      '<td class="num mono">' + money(r.value_if_launched_usd) + '</td>' +
      '<td class="num mono"><span class="oddsbar"><i style="width:' +
        Math.round(r.odds * 100) + '%"></i></span>' + Math.round(r.odds * 100) + '%</td>' +
      '<td class="num impl">' + money(r.implied_value_usd) + '</td>' +
      '<td class="num band">' + money(r.band_low_usd) + '–' + money(r.band_high_usd) + '</td>' +
      '<td><span class="chip ' + r.verdict + '">' + r.verdict + '</span></td>' +
      '<td class="num"><input type="checkbox" class="cmp" data-slug="' + esc(r.slug) + '"' +
        (compare.indexOf(r.slug) >= 0 ? ' checked' : '') + ' aria-label="compare ' + esc(r.name) + '"></td></tr>';
  }

  function renderBoard() {
    var list = filtered();
    $('count').textContent = 'showing ' + list.length + ' of ' + rows.length +
      ' ranked protocols · sorted by ' + state.sort.replace(/_/g, ' ') +
      ' · rank range = bootstrap 10–90%';
    $('rows').innerHTML = list.length ? list.map(rowHtml).join('')
      : '<tr><td colspan="11" class="empty">No protocol matches these filters. Loosen one.</td></tr>';
    document.querySelectorAll('th.sortable').forEach(function (th) {
      th.classList.toggle('sorted', th.dataset.sort === state.sort);
    });
    renderCompare();
  }

  function renderCompare() {
    var box = $('compare');
    if (compare.length < 2) { box.hidden = true; box.innerHTML = ''; return; }
    var sel = compare.map(function (s) {
      return rows.filter(function (r) { return r.slug === s; })[0];
    }).filter(Boolean);
    var fields = [
      ['Rank (bootstrap range)', function (r) { return '#' + r.rank + ' [' + r.rank_low + '–' + r.rank_high + ']'; }],
      ['Category', function (r) { return r.category; }],
      ['TVL', function (r) { return money(r.tvl_usd); }],
      ['7d change', function (r) { return pct(r.change_7d); }],
      ['Value if launched', function (r) { return money(r.value_if_launched_usd); }],
      ['Peer odds', function (r) { return Math.round(r.odds * 100) + '%'; }],
      ['Implied (risk-adjusted)', function (r) { return money(r.implied_value_usd); }],
      ['80% band', function (r) { return money(r.band_low_usd) + '–' + money(r.band_high_usd); }],
      ['Verdict', function (r) { return r.verdict; }],
      ['Net scenario per $1k', function (r) { return money(r.economics.net_per_1k_usd); }],
      ['Chains', function (r) { return r.chains.join(', '); }],
    ];
    box.hidden = false;
    box.innerHTML = '<h2>Side by side</h2><table><thead><tr><th></th>' +
      sel.map(function (r) { return '<th>' + esc(r.name) + '</th>'; }).join('') +
      '</tr></thead><tbody>' + fields.map(function (f) {
        return '<tr><td>' + f[0] + '</td>' + sel.map(function (r) {
          return '<td>' + esc(f[1](r)) + '</td>';
        }).join('') + '</tr>';
      }).join('') + '</tbody></table>';
  }

  // ---- detail view
  function renderDetail(slug) {
    var r = rows.filter(function (x) { return x.slug === slug; })[0];
    var view = $('detail-view');
    if (!r) { view.hidden = true; $('board-view').hidden = false; return; }
    $('board-view').hidden = true;
    view.hidden = false;
    var e = r.economics;
    var lo = Math.log(r.band_low_usd), hi = Math.log(r.band_high_usd);
    var mid = Math.log(r.implied_value_usd);
    var pos = hi > lo ? Math.round(((mid - lo) / (hi - lo)) * 100) : 50;
    view.innerHTML =
      '<button class="back" id="back">← Back to board</button>' +
      '<div class="detail"><div class="head"><div>' +
      '<h2>#' + r.rank + ' · ' + esc(r.name) +
        (r.watchlist ? '<span class="badge watch">WATCHLIST</span>' : '') +
        ' <span class="chip ' + r.verdict + '">' + r.verdict + '</span></h2>' +
      '<div class="sub">' + esc(r.category) + ' · ' + esc(r.slug) + ' · records no token in the ' +
        esc(R.as_of) + ' snapshot · tracked ' + r.age_years + ' years' +
        (r.listed_at ? ' (since ' + esc(r.listed_at) + ')' : '') + '</div></div>' +
      '<div class="sub">bootstrap rank range<br><b style="color:var(--amber);font-family:var(--mono);font-size:18px">#' +
        r.rank_low + '–#' + r.rank_high + '</b></div></div>' +

      '<div class="bigstats">' +
      '<div class="stat"><div class="k">Implied value (risk-adjusted)</div><div class="v amber">' + money(r.implied_value_usd) + '</div></div>' +
      '<div class="stat"><div class="k">Value if launched</div><div class="v">' + money(r.value_if_launched_usd) + '</div></div>' +
      '<div class="stat"><div class="k">Peer token odds (proxy)</div><div class="v teal">' + Math.round(r.odds * 100) + '%</div></div>' +
      '<div class="stat"><div class="k">TVL · 7d</div><div class="v">' + money(r.tvl_usd) +
        ' <small class="' + (r.change_7d >= 0 ? 'up' : 'down') + '">' + pct(r.change_7d) + '</small></div></div>' +
      '</div>' +

      '<h3>80% band on implied value (log scale)</h3>' +
      '<div class="bandbar"><div class="track"><div class="fill" style="left:0;right:0"></div>' +
      '<div class="dot" style="left:' + pos + '%"></div></div>' +
      '<div class="labels"><span>' + money(r.band_low_usd) + '</span><span>headline ' +
      money(r.implied_value_usd) + '</span><span>' + money(r.band_high_usd) + '</span></div></div>' +
      '<p style="color:var(--muted);font-size:12.5px">Band = value-model residual 10–90% quantiles × odds. ' +
      'Held-out coverage of this band was ' + Math.round(M.value_interval_coverage * 100) +
      '% (target 80%); the median held-out miss was ×' + M.value_cv_median_x + '. Treat the headline as the middle of a wide range, not a price.</p>' +

      '<div class="cols"><div><h3>Farm plan</h3><ol class="steps">' +
      r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') +
      '</ol></div><div>' +
      '<h3>Verdict economics</h3><table class="kv">' +
      '<tr><td>Test capital</td><td>' + money(e.capital_usd) + ' on ' + esc(e.chain) + '</td></tr>' +
      '<tr><td>Gas (' + e.est_txs + ' txs)</td><td>' + money(e.est_gas_usd) + '</td></tr>' +
      '<tr><td>Time (' + e.time_hours + ' h at $12/h)</td><td>' + money(e.time_cost_usd) + '</td></tr>' +
      '<tr><td>Gross pro-rata scenario</td><td>' + money(e.gross_scenario_usd) + '</td></tr>' +
      '<tr><td>Net scenario</td><td>' + money(e.net_scenario_usd) + '</td></tr>' +
      '<tr><td>Net per $1,000</td><td>' + money(e.net_per_1k_usd) + '</td></tr>' +
      '<tr><td>Verdict</td><td>' + r.verdict + '</td></tr></table>' +
      '<h3>Model inputs</h3><table class="kv">' +
      '<tr><td>TVL</td><td>' + money(r.tvl_usd) + '</td></tr>' +
      '<tr><td>7d TVL change</td><td>' + pct(r.change_7d) + '</td></tr>' +
      '<tr><td>Age tracked</td><td>' + r.age_years + ' y</td></tr>' +
      '<tr><td>Chains (' + r.chains.length + ')</td><td>' + esc(r.chains.join(', ')) + '</td></tr>' +
      '<tr><td>Category</td><td>' + esc(r.category) + '</td></tr></table>' +
      '<h3>Risks</h3><p class="risk">Records-no-token is a statement about the snapshot record, ' +
      'not proof no token exists and not a promise one will launch. Odds are a peer-record proxy: ' +
      'how often comparable protocols record a token, not this protocol’s intent. Farming can lose ' +
      'money to hacks, depegs, liquidation and gas; verify official channels and never sign blind approvals.</p>' +
      '</div></div></div>';
    $('back').addEventListener('click', function () {
      state.slug = ''; writeHash(); route();
    });
    window.scrollTo(0, 0);
  }

  // ---- methodology
  $('method').innerHTML =
    '<h2>Method, in plain text</h2><div class="grid"><div>' +
    '<p><b>Who is ranked.</b> Of ' + L.total + ' snapshot protocols, ' + L.live_token +
    ' already record a token and are never ranked; ' + L.wrapped_staked_bridge_cex +
    ' wrapped/staked/bridge/CEX products and ' + L.versioned +
    ' versioned relistings are set aside as copies of tokens that already trade. The remaining ' +
    L.ranked_pre_token + ' record no token and form the board — including all ' + L.watchlist +
    ' watchlist protocols, with no $50M floor.</p>' +
    '<p><b>Value if launched.</b> <code>log(mcap) = ' + M.value_a + ' + ' + M.value_b +
    ' × log(TVL)' +
    (M.value_variant === 'age_chains'
      ? ' + ' + M.value_extra_coef[0] + ' × age-term + ' + M.value_extra_coef[1] +
        ' × age-missing + ' + M.value_extra_coef[2] + ' × chain-term'
      : '') +
    ' + category offset</code>, fit by Huber-robust regression on the ' + L.value_training +
    ' peer protocols that record a token with positive market cap. Category offsets are shrunk by ' +
    '<code>n/(n+8)</code> and need at least 3 training rows. Residual spread σ = ' + M.value_sigma +
    ' in log terms — wide, and shown as the per-row band instead of hidden.</p>' +
    '<p><b>Should age/chain terms be added? Both tests must say yes.</b> The base model and a ' +
    'variant adding age, an age-missing flag and chain count were each run through two held-out ' +
    'tests — 5-fold CV on identical folds, and walk-forward (fit on the older half by listing ' +
    'date, judged on the newer half). Median multiplicative error, lower is better:</p>' +
    '<table class="sel"><thead><tr><th>Value variant</th><th>5-fold CV</th>' +
    '<th>Walk-forward</th><th>80% band coverage (CV)</th></tr></thead><tbody>' +
    '<tr' + (M.value_variant === 'base' ? ' class="chosen"' : '') + '><td>Base: TVL + category offsets' +
    (M.value_variant === 'base' ? ' <b>— used</b>' : '') + '</td><td>×' + M.value_cv_median_x_base +
    '</td><td>×' + M.value_walkforward_median_x_base + '</td><td>' +
    Math.round(M.value_interval_coverage_base * 100) + '%</td></tr>' +
    '<tr' + (M.value_variant === 'age_chains' ? ' class="chosen"' : '') +
    '><td>+ age / age-missing / chain terms' +
    (M.value_variant === 'age_chains' ? ' <b>— used</b>' : '') + '</td><td>×' +
    M.value_cv_median_x_age_chains + '</td><td>×' + M.value_walkforward_median_x_age_chains +
    '</td><td>' + Math.round(M.value_interval_coverage_age_chains * 100) + '%</td></tr>' +
    '</tbody></table>' +
    '<p><b>Selection rule:</b> added terms are kept only if they improve <b>both</b> held-out ' +
    'tests; winning one and losing the other is not enough. <b>Verdict:</b> ' +
    esc(M.value_selection_verdict) + '</p>' +
    '<p><b>Peer odds.</b> L2 logistic regression (damped Newton/IRLS, fit to convergence) on all ' +
    L.peer_universe + ' peers (' + L.peer_with_token + ' with a token) from size, age, clipped 7d ' +
    'growth, chain count, the smoothed category token rate <code>(tokens+2)/(protocols+4)</code>, ' +
    'and missing-value flags for age and growth. The L2 strength λ was chosen by the held-out ' +
    '5-fold CV Brier over a grid — ' +
    M.odds_lambda_grid.map(function (g) {
      return 'λ ' + g.lambda + ': Brier ' + g.brier + ' / AUC ' + g.auc;
    }).join(' · ') +
    ' — so λ = ' + M.odds_lambda + ' is used. The reported AUC ' + M.odds_auc + ' / Brier ' +
    M.odds_brier + ' is that same selection CV (not a nested one, so read it as a hair ' +
    'optimistic); within it, the category rate is recomputed from the training fold only, ' +
    'so the figures carry no leakage.</p>' +
    '</div><div>' +
    '<p><b>Headline.</b> <code>implied = value_if_launched × odds</code>, rounded to whole dollars. ' +
    'It is a risk-adjusted scenario value for ranking, not a forecast of a launch price and not a ' +
    'promise that a token or airdrop exists.</p>' +
    '<p><b>Validation.</b> Deterministic 5-fold CV (fold from a slug hash) for the model actually ' +
    'used (' + (M.value_variant === 'base' ? 'base' : '+ age/chain terms') + '): median ' +
    'multiplicative error ×' + M.value_cv_median_x + ' against ×' + M.value_naive_cv_median_x +
    ' for a naive median mcap/TVL rule; walk-forward (older half → newer half) ×' +
    M.value_walkforward_median_x + '; 80% band coverage ' +
    Math.round(M.value_interval_coverage * 100) + '%. The full base-vs-+terms 2×2 table and ' +
    'the both-tests verdict are in the value-model section. Rank ranges come from 200 seeded bootstrap ' +
    'refits of the value model with odds jittered at the CV Brier scale.</p>' +
    '<p><b>Farm verdicts.</b> A pro-rata scenario — implied value shared in proportion to TVL — ' +
    'minus roughly 6 transactions of gas on the protocol’s cheapest listed chain and 2.5 hours at ' +
    '$12/h. FARM needs ≥ $25 net per $1,000 in that scenario, MARGINAL ≥ −$15, else WAIT. Real ' +
    'distributions reward early, sticky, sybil-resistant users, so the scenario is a costing ' +
    'yardstick, not an expected payout.</p>' +
    '<p><b>Limits.</b> One frozen snapshot (' + esc(R.as_of) + '); TVL can be mercenary or double-counted ' +
    'across curators; market caps of launched peers are survivors, not a random sample; odds measure ' +
    'peer records, not intent. Numbers are reproducible: same snapshot in, byte-identical board out.</p>' +
    '</div></div>';

  // ---- wiring
  function route() {
    readHash();
    if (state.slug) renderDetail(state.slug);
    else { $('detail-view').hidden = true; $('board-view').hidden = false; renderBoard(); }
  }
  ['q', 'cat', 'chain', 'verdict', 'mintvl', 'watch'].forEach(function (id) {
    $(id).addEventListener('input', function () {
      state.q = $('q').value; state.cat = $('cat').value; state.chain = $('chain').value;
      state.verdict = $('verdict').value; state.mintvl = Number($('mintvl').value);
      state.watch = $('watch').checked; state.slug = '';
      writeHash(); renderBoard();
    });
  });
  document.querySelectorAll('th.sortable').forEach(function (th) {
    th.addEventListener('click', function () {
      state.sort = th.dataset.sort; writeHash(); renderBoard();
    });
  });
  $('rows').addEventListener('click', function (ev) {
    if (ev.target.classList.contains('cmp')) {
      var slug = ev.target.dataset.slug;
      var at = compare.indexOf(slug);
      if (at >= 0) compare.splice(at, 1);
      else { if (compare.length >= 3) compare.shift(); compare.push(slug); }
      renderBoard();
      return;
    }
    var tr = ev.target.closest('tr[data-slug]');
    if (tr) { state.slug = tr.dataset.slug; writeHash(); route(); }
  });
  function download(name, text, type) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: type }));
    a.download = name; a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 500);
  }
  $('csv').addEventListener('click', function () {
    var head = 'rank,rank_low,rank_high,slug,name,category,tvl_usd,change_7d,' +
      'value_if_launched_usd,odds,implied_value_usd,band_low_usd,band_high_usd,verdict,watchlist';
    var lines = filtered().map(function (r) {
      return [r.rank, r.rank_low, r.rank_high, r.slug,
        '"' + r.name.replace(/"/g, '""') + '"', '"' + r.category + '"', r.tvl_usd,
        r.change_7d === null ? '' : r.change_7d, r.value_if_launched_usd, r.odds,
        r.implied_value_usd, r.band_low_usd, r.band_high_usd, r.verdict, r.watchlist].join(',');
    });
    download('token-radar.csv', head + '\n' + lines.join('\n') + '\n', 'text/csv');
  });
  $('json').addEventListener('click', function () {
    download('token-radar.json', JSON.stringify(filtered(), null, 2), 'application/json');
  });
  window.addEventListener('hashchange', route);
  route();
})();
