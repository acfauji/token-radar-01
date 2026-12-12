/* Token Radar page: one static page over window.RADAR. No imports, no fetch, no clock. */
(function () {
  'use strict';
  var D = window.RADAR;
  if (!D) { document.getElementById('view').innerHTML = '<p class="empty">data.js did not load.</p>'; return; }

  var $ = function (s) { return document.querySelector(s); };
  var T = D.thresholds;
  var COLORS = {
    watchlist: '#5fe3c0', early: '#74a9ff', 'off-list': '#ffb454',
    'set-aside': '#ff7a6b', priced: '#b79cff', 'token-nomcap': '#7c93a0'
  };
  var BUCKET_HUE = { watchlist: 'var(--mint)', early: 'var(--blue)', 'off-list': 'var(--amber)', 'set-aside': 'var(--coral)', priced: 'var(--violet)', 'token-nomcap': 'var(--slate)' };

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function usd(n) {
    var a = Math.abs(n), s = n < 0 ? '-' : '';
    if (a >= 1e12) return s + '$' + (a / 1e12).toFixed(2) + 'T';
    if (a >= 1e9) return s + '$' + (a / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return s + '$' + (a / 1e6).toFixed(a >= 1e8 ? 0 : 1) + 'M';
    if (a >= 1e3) return s + '$' + Math.round(a / 1e3) + 'K';
    return s + '$' + Math.round(a);
  }
  function usdFull(n) {
    var s = n < 0 ? '-' : '';
    return s + '$' + Math.round(Math.abs(n)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  function pct(v, d) { return (v * 100).toFixed(d == null ? 1 : d) + '%'; }
  function signed(v) { return (v > 0 ? '+' : '') + v.toFixed(1) + '%'; }
  function age(days) {
    if (days == null) return 'n/a';
    return days >= 365 ? (days / 365).toFixed(1) + 'y' : Math.round(days) + 'd';
  }
  function fnv(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  var CK = fnv(JSON.stringify(D.rows));
  var CK_OK = CK === D.checksum;

  function verdictCounts(rows) {
    var c = { FARM: 0, THIN: 0, SKIP: 0 };
    for (var i = 0; i < rows.length; i++) c[rows[i].farm.verdict]++;
    return c;
  }
  var VC = verdictCounts(D.rows);

  var state = {
    tab: 'board', q: '', category: '', chain: '', verdict: '', tier: '', quick: 'all',
    sort: 'rank', dir: 1, protocol: null
  };
  var INITIAL = true;

  function readLocation() {
    var q = INITIAL ? new URLSearchParams(location.search) : new URLSearchParams();
    var h = location.hash.replace(/^#/, '');
    state.protocol = null;
    if (q.get('protocol')) { state.protocol = q.get('protocol'); state.tab = 'board'; }
    else if (h.indexOf('p/') === 0) { state.protocol = h.slice(2); state.tab = 'board'; }
    else if (h === 'ledger' || h === 'model' || h === 'board') state.tab = h;
    if (q.get('tab') === 'ledger' || q.get('tab') === 'model') state.tab = q.get('tab');
    if (q.get('verdict')) { state.verdict = ''; state.quick = q.get('verdict').toUpperCase(); }
    if (q.get('tier')) { state.tier = ''; state.quick = q.get('tier'); }
    if (q.get('category')) state.category = q.get('category');
    if (q.get('chain')) state.chain = q.get('chain');
    if (q.get('q')) state.q = q.get('q');
    INITIAL = false;
  }

  function renderTop() {
    $('#brand-sub').textContent = D.board_size + ' ranked · ' + D.watchlist_size + ' watchlist · ' + D.protocol_size + ' accounted';
    $('#topmeta').innerHTML =
      '<span class="chip">AS OF <b>' + esc(D.as_of) + '</b></span>' +
      '<span class="chip mint">' + esc(D.model_version) + '</span>' +
      '<span class="chip">FNV <b>' + esc(D.checksum) + '</b> ' + (CK_OK ? '<span class="ok">✓</span>' : '<span class="bad">✗</span>') + '</span>';
    $('#export-csv').onclick = function () { download('radar-board.csv', csv(), 'text/csv'); };
    $('#export-json').onclick = function () { download('radar-board.json', JSON.stringify({ meta: { as_of: D.as_of, model: D.model_version, checksum: D.checksum }, rows: D.rows }, null, 2), 'application/json'); };
  }

  function download(name, text, type) {
    var blob = new Blob([text], { type: type + ';charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 0);
  }
  function csv() {
    var head = ['rank', 'slug', 'name', 'category', 'chains', 'watchlist', 'tier', 'tvl_usd', 'change_7d', 'age_days', 'token_odds', 'if_launch_value_usd', 'implied_value_usd', 'rank_low', 'rank_high', 'verdict', 'net_per_hour', 'farm_steps'];
    var out = [head.join(',')];
    D.rows.forEach(function (r) {
      var row = [r.rank, r.slug, r.name, r.category || '', (r.chains || []).join('/'), r.watchlist, r.tier, r.tvl_usd, r.change_7d == null ? '' : r.change_7d, r.age_days == null ? '' : r.age_days, r.token_odds, r.if_launch_value_usd, r.implied_value_usd, r.rank_low, r.rank_high, r.farm.verdict, r.farm.net_per_hour.toFixed(2), r.farm_steps.join(' | ')];
      out.push(row.map(function (v) { var s = String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(','));
    });
    return out.join('\n') + '\n';
  }

  function kpi(label, value, hint, accent) {
    return '<div class="kpi" style="--accent:' + (accent || 'var(--mint)') + '"><div class="lab">' + label + '</div><div class="val">' + value + '</div><div class="hint">' + hint + '</div></div>';
  }

  function boardHeader() {
    var ms = D.value.median_miss_multiple.toFixed(2);
    var kpis =
      kpi('Value miss', '×' + ms, 'held-out · n=' + D.value.n, 'var(--mint)') +
      kpi('Range holds', pct(D.value.coverage_25, 0), 'P25–75 · P10–90 ' + pct(D.value.coverage_10, 0), 'var(--amber)') +
      kpi('Odds Brier', D.odds.brier.toFixed(3), 'OOF · base ' + ((D.odds.n - D.odds.positives) * D.odds.positives / (D.odds.n * D.odds.n)).toFixed(3), 'var(--blue)') +
      kpi('Odds AUC', D.odds.auc.toFixed(3), D.odds.n + ' rows · ' + D.odds.positives + ' token', 'var(--violet)') +
      kpi('Terms kept', D.odds.blocks.length + ' / ' + D.odds.term_tests.length, 'odds blocks · value 1 + trim', 'var(--mint)') +
      kpi('Verdicts', VC.FARM + '/' + VC.THIN + '/' + VC.SKIP, 'FARM / THIN / SKIP', 'var(--coral)');

    var segs = D.buckets.map(function (b) {
      return '<span title="' + esc(b.label + ': ' + b.count) + '" style="width:' + (b.count / D.protocol_size * 100).toFixed(3) + '%;background:' + COLORS[b.key] + '"></span>';
    }).join('');
    var legend = D.buckets.map(function (b) {
      return '<div><i style="background:' + COLORS[b.key] + '"></i><span class="k">' + esc(b.label) + '</span><span class="n">' + b.count + '</span></div>';
    }).join('');

    var explain = D.set_aside.map(function (x) {
      return '<div class="ex"><span class="nm">' + esc(x.name) + '</span><span class="rs">' + esc(x.reason) + '</span><span class="tv">' + usd(x.tvl_usd) + ' TVL · records no token, so it cannot launch as itself</span></div>';
    }).join('');

    return '<div class="grid kpis">' + kpis + '</div>' +
      '<div class="grid two">' +
        '<div class="card"><h3>758 protocols, accounted once</h3><p class="note">Six buckets sum to the snapshot; the first three are ranked.</p>' +
          '<div class="bar">' + segs + '</div><div class="legend">' + legend + '</div>' +
          '<p class="note" style="margin:8px 0 0">Ranked <b>' + (D.buckets[0].count + D.buckets[1].count + D.buckets[2].count) + '</b> of <b>' + D.protocol_size + '</b>. Priced peers train the size curve; token records without a usable market cap stay out of both the curve and the board.</p></div>' +
        '<div class="card"><h3>Never ranked · set aside</h3><p class="note">Wrapped, staked, bridged, versioned or exchange products of a token that trades.</p>' +
          '<div class="explain">' + explain + '</div></div>' +
      '</div>' +
      '<div class="grid meth">' +
        '<div class="card"><h4>If-launch value</h4><p><b>log10 mcap = ' + D.value.intercept.toFixed(3) + ' + ' + D.value.coefficients[0].toFixed(3) + ' · log10 TVL</b>. Peers outside ' + D.value.trim_low + '×–' + D.value.trim_high + '× TVL are trimmed from the fit (n=' + D.value.n + '). Growth and category were tested and dropped; odds carry them. Cap <b>' + usd(D.value.cap_usd) + '</b>.</p></div>' +
        '<div class="card"><h4>Token odds</h4><p>Logistic blocks: age spline, chains, chain dummies, category prior. <b>' + D.odds.blocks.length + ' of ' + D.odds.term_tests.length + ' blocks</b> cleared the 1% gate. <b>AUC ' + D.odds.auc.toFixed(3) + '</b> · <b>Brier ' + D.odds.brier.toFixed(3) + '</b>, five held-out folds.</p></div>' +
        '<div class="card"><h4>Implied · range</h4><p><b>implied = if-launch × odds</b>, floored at $1. P25–P75: 200 seeded refits + residual. Seed <b>0x' + D.seed.toString(16) + '</b>.</p></div>' +
      '</div>';
  }

  function bestStrip() {
    var farm = D.rows.filter(function (r) { return r.farm.verdict === 'FARM'; }).slice().sort(function (a, b) {
      return b.farm.net_per_hour - a.farm.net_per_hour || a.rank - b.rank;
    }).slice(0, 3);
    if (!farm.length) return '';
    var picks = farm.map(function (r) {
      return '<a href="#p/' + esc(r.slug) + '" title="' + esc(r.name + ' · implied ' + usd(r.implied_value_usd)) + '">#' + r.rank + ' ' + esc(r.name) + ' <b>+' + '$' + r.farm.net_per_hour.toFixed(1) + '/h</b></a>';
    }).join('');
    return '<div class="beststrip"><span class="lab">Farm now</span>' + picks +
      '<span class="why">highest net/hour at ' + usdFull(D.position_usd) + ' · ranking is by implied value</span>' +
      '<button type="button" class="chipbtn" data-quick="FARM">all ' + VC.FARM + ' FARM →</button></div>';
  }

  function quickChip(key, label) {
    return '<button type="button" class="chipbtn' + (state.quick === key ? ' on' : '') + '" data-quick="' + key + '">' + label + '</button>';
  }

  function controls() {
    var cats = uniqueSorted(D.rows.map(function (r) { return r.category || '(none)'; }));
    var chains = uniqueSorted(D.rows.reduce(function (a, r) { return a.concat(r.chains || []); }, []));
    return '<div class="controls">' +
      '<input type="search" id="q" placeholder="Search name, slug, category, chain" value="' + esc(state.q) + '">' +
      '<select id="fcat"><option value="">Category: all</option>' + cats.map(function (c) { return '<option' + (state.category === c ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('') + '</select>' +
      '<select id="fchain"><option value="">Chain: all</option>' + chains.map(function (c) { return '<option' + (state.chain === c ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('') + '</select>' +
      '<select id="fverdict"><option value="">Verdict: all</option>' + ['FARM', 'THIN', 'SKIP'].map(function (v) { return '<option' + (state.verdict === v || state.quick === v ? ' selected' : '') + '>' + v + '</option>'; }).join('') + '</select>' +
      '<select id="ftier"><option value="">Tier: all</option>' + ['watchlist', 'early', 'off-list'].map(function (v) { return '<option value="' + v + '"' + (state.tier === v ? ' selected' : '') + '>' + v + '</option>'; }).join('') + '</select>' +
      '<div class="chips">' + quickChip('all', 'All') + quickChip('watchlist', 'Watchlist ' + D.watchlist_size) + quickChip('early', 'Early') + quickChip('off-list', 'Off-list') + quickChip('FARM', 'FARM') + quickChip('THIN', 'THIN') + quickChip('SKIP', 'SKIP') + '</div>' +
      '<span class="count" id="count"></span></div>';
  }

  function uniqueSorted(a) {
    var seen = {}, out = [];
    a.forEach(function (v) { if (v && !seen[v]) { seen[v] = 1; out.push(v); } });
    return out.sort(function (a, b) { return a < b ? -1 : a > b ? 1 : 0; });
  }

  function filtered() {
    var q = state.q.toLowerCase();
    var rows = D.rows.filter(function (r) {
      if (state.category && (r.category || '(none)') !== state.category) return false;
      if (state.chain && (r.chains || []).indexOf(state.chain) < 0) return false;
      if (state.verdict && r.farm.verdict !== state.verdict) return false;
      if (state.tier && r.tier !== state.tier) return false;
      if (state.quick === 'watchlist' && !r.watchlist) return false;
      if (state.quick === 'early' && r.tier !== 'early') return false;
      if (state.quick === 'off-list' && r.tier !== 'off-list') return false;
      if ((state.quick === 'FARM' || state.quick === 'THIN' || state.quick === 'SKIP') && r.farm.verdict !== state.quick) return false;
      if (q) {
        var hay = (r.name + ' ' + r.slug + ' ' + (r.category || '') + ' ' + (r.chains || []).join(' ')).toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
    var s = state.sort, dir = state.dir;
    rows.sort(function (a, b) {
      var x, y;
      if (s === 'name') { x = a.name.toLowerCase(); y = b.name.toLowerCase(); }
      else if (s === 'category') { x = (a.category || '').toLowerCase(); y = (b.category || '').toLowerCase(); }
      else if (s === 'tier') { x = a.tier; y = b.tier; }
      else if (s === 'odds') { x = a.token_odds; y = b.token_odds; }
      else if (s === 'if') { x = a.if_launch_value_usd; y = b.if_launch_value_usd; }
      else if (s === 'implied') { x = a.implied_value_usd; y = b.implied_value_usd; }
      else if (s === 'tvl') { x = a.tvl_usd; y = b.tvl_usd; }
      else if (s === 'growth') { x = a.change_7d == null ? -999 : a.change_7d; y = b.change_7d == null ? -999 : b.change_7d; }
      else if (s === 'age') { x = a.age_days == null ? 99999 : a.age_days; y = b.age_days == null ? 99999 : b.age_days; }
      else if (s === 'verdict') { x = a.farm.net_per_hour; y = b.farm.net_per_hour; }
      else { x = a.rank; y = b.rank; }
      if (x < y) return -dir; if (x > y) return dir;
      return a.rank - b.rank;
    });
    return rows;
  }

  function th(key, label) {
    return '<th data-sort="' + key + '">' + label + (state.sort === key ? '<span class="ar">' + (state.dir > 0 ? '↑' : '↓') + '</span>' : '') + '</th>';
  }

  function table(rows) {
    var body = rows.map(function (r) {
      var rp = rowRange(r);
      var tierTag = r.watchlist ? '<span class="tag wl">WATCHLIST</span>' : '<span class="tag ' + (r.tier === 'early' ? 'early' : 'off') + '">' + r.tier.toUpperCase() + '</span>';
      var g = r.change_7d == null ? 'n/a' : signed(r.change_7d);
      var gcol = r.change_7d == null ? ' style="color:var(--dim)"' : (r.change_7d >= 0 ? ' style="color:var(--mint)"' : ' style="color:var(--coral)"');
      return '<tr data-slug="' + esc(r.slug) + '">' +
        '<td class="rk"><span class="rkbox"><b>#' + r.rank + '</b>' + (r.rank_low === r.rank && r.rank_high === r.rank ? '' : '<small>' + r.rank_low + '–' + r.rank_high + '</small>') + '</span></td>' +
        '<td><div class="proto"><span class="pname">' + esc(r.name) + '</span><span class="tags">' + tierTag + '<span class="tag">' + esc(r.category || 'no category') + '</span><span class="tag">' + esc((r.chains || [])[0] || 'chain n/a') + '</span></span></div></td>' +
        '<td class="num">' + usd(r.tvl_usd) + '</td>' +
        '<td class="num"' + gcol + '>' + g + '</td>' +
        '<td class="num age">' + age(r.age_days) + '</td>' +
        '<td class="oddscell"><div class="odds"><div class="topline"><span>' + pct(r.token_odds, 0) + '</span></div><div class="bar-mini"><i style="width:' + Math.max(2, r.token_odds * 100).toFixed(1) + '%"></i></div></div></td>' +
        '<td class="num">' + usd(r.if_launch_value_usd) + '</td>' +
        '<td><div class="range"><div class="rl"><span class="rv">' + usd(r.implied_value_usd) + '</span><span>' + usd(r.range_p25_usd) + '–' + usd(r.range_p75_usd) + '</span></div><div class="rb"><i style="left:' + rp.a + '%;width:' + rp.w + '%"></i><b style="left:' + rp.b + '%;width:' + rp.c + '%"></b></div></div></td>' +
        '<td><span class="pill ' + r.farm.verdict + '">' + r.farm.verdict + '</span><div style="color:var(--dim);font-size:9px;margin-top:2px">' + (r.farm.net_per_hour >= 0 ? '+' : '') + '$' + r.farm.net_per_hour.toFixed(1) + '/h</div></td>' +
        '</tr>';
    }).join('');
    if (!rows.length) body = '<tr><td colspan="9"><div class="empty">No protocol matches. Clear the search or pick another filter.</div></td></tr>';
    return '<div class="tablewrap"><table><colgroup><col style="width:60px"><col><col style="width:78px"><col style="width:58px"><col style="width:52px"><col style="width:88px"><col style="width:84px"><col style="width:120px"><col style="width:82px"></colgroup><thead><tr>' +
      th('rank', 'Rank') + th('name', 'Protocol') + th('tvl', 'TVL') + th('growth', '7D') + th('age', 'Age') + th('odds', 'Odds') + th('if', 'If launch') + th('implied', 'Implied P25–P75') + th('verdict', 'Verdict / net') +
      '</tr></thead><tbody id="rows">' + body + '</tbody></table></div>';
  }

  function rowRange(r) {
    var lo = Math.log10(Math.max(1, r.range_p10_usd)), hi = Math.log10(Math.max(2, r.range_p90_usd));
    var span = Math.max(0.001, hi - lo);
    var a = (Math.log10(Math.max(1, r.range_p25_usd)) - lo) / span * 100;
    var b = (Math.log10(Math.max(1.01, r.range_p75_usd)) - lo) / span * 100;
    return { a: Math.max(0, a).toFixed(1), w: Math.max(1, b - a).toFixed(1), b: Math.max(0, a).toFixed(1), c: Math.max(1, b - a).toFixed(1) };
  }

  function renderBoard(keepScroll) {
    $('#view').innerHTML = boardHeader() + bestStrip() + controls() + table(filtered());
    $('#count').innerHTML = 'Showing <b>' + filtered().length + '</b> of <b>' + D.board_size + '</b>';
    bindBoard();
    if (keepScroll) window.scrollTo(0, 0);
  }

  function bindBoard() {
    $('#q').addEventListener('input', function (e) {
      state.q = e.target.value;
      var rows = filtered();
      document.querySelector('.tablewrap').outerHTML = table(rows);
      $('#count').innerHTML = 'Showing <b>' + rows.length + '</b> of <b>' + D.board_size + '</b>';
      bindRows();
    });
    $('#fcat').addEventListener('change', function (e) { state.category = e.target.value; state.quick = 'all'; renderBoard(); });
    $('#fchain').addEventListener('change', function (e) { state.chain = e.target.value; state.quick = 'all'; renderBoard(); });
    $('#fverdict').addEventListener('change', function (e) { state.verdict = e.target.value; state.quick = 'all'; renderBoard(); });
    $('#ftier').addEventListener('change', function (e) { state.tier = e.target.value; state.quick = 'all'; renderBoard(); });
    Array.prototype.forEach.call(document.querySelectorAll('[data-quick]'), function (b) {
      b.addEventListener('click', function () {
        state.quick = b.getAttribute('data-quick'); state.verdict = ''; state.tier = '';
        renderBoard();
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('th[data-sort]'), function (h) {
      h.addEventListener('click', function () {
        var k = h.getAttribute('data-sort');
        if (state.sort === k) state.dir = -state.dir; else { state.sort = k; state.dir = k === 'rank' || k === 'name' || k === 'category' || k === 'tier' ? 1 : -1; }
        renderBoard();
      });
    });
    bindRows();
  }
  function bindRows() {
    Array.prototype.forEach.call(document.querySelectorAll('#rows tr[data-slug]'), function (tr) {
      tr.addEventListener('click', function () { location.hash = '#p/' + tr.getAttribute('data-slug'); });
    });
  }

  function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }

  function oddsAt(row, ageY) {
    var lt = Math.log10(Math.max(1, row.tvl_usd));
    var g = clamp((row.change_7d == null ? 0 : row.change_7d) / 100, -0.6, 1.2);
    var f = {
      log10_tvl: lt, log10_tvl_sq: lt * lt, growth_frac: g, age_years: ageY,
      chains_log: Math.log1p((row.chains || []).length),
      age_unknown: row.listed_at == null ? 1 : 0
    };
    var z = D.odds.intercept;
    D.odds.feature_names.forEach(function (n, i) {
      var v = f[n];
      if (v === undefined) {
        if (n.indexOf('age_hinge_') === 0) v = Math.max(0, ageY - parseFloat(n.slice(10)));
        else if (n.indexOf('chain:') === 0) v = (row.chains || []).indexOf(n.slice(6)) >= 0 ? 1 : 0;
        else v = 0;
      }
      z += D.odds.coefficients[i] * v;
    });
    var eff = D.odds.category_effects.filter(function (x) { return x.category === (row.category || '(none)'); })[0];
    if (eff) z += eff.effect_log10;
    return 1 / (1 + Math.exp(-clamp(z, -30, 30)));
  }

  function econ(row, pos, factor) {
    var capture = factor * (pos / Math.max(1, row.tvl_usd)) * row.implied_value_usd;
    var gas = row.farm.gas_usd;
    var carry = pos * D.carry_rate * (D.horizon_weeks / 52);
    var net = capture - gas - carry;
    var nph = net / row.farm.hours;
    var verdict = nph >= T.farm_per_hour ? 'FARM' : nph >= T.thin_per_hour ? 'THIN' : 'SKIP';
    return { capture: capture, gas: gas, carry: carry, net: net, nph: nph, verdict: verdict, hours: row.farm.hours };
  }

  function farmWhy(row, e) {
    if (e.verdict === 'FARM') {
      return 'Rank #' + row.rank + ' is by implied value; this row also clears the farm hurdle: net <b>' + (e.net >= 0 ? '+' : '') + usdFull(e.net) + '</b> over <b>' + e.hours.toFixed(1) + ' h</b>.';
    }
    var best = D.rows.filter(function (r) { return r.farm.verdict === 'FARM'; }).slice().sort(function (a, b) {
      return b.farm.net_per_hour - a.farm.net_per_hour || a.rank - b.rank;
    })[0];
    return 'Rank #' + row.rank + ' is by implied value, and the verdict answers a different question: at this position, capture <b>' + usd(e.capture) + '</b> − gas <b>' + usd(e.gas) + '</b> − carry <b>' + usd(e.carry) + '</b> = <b>' + (e.net >= 0 ? '+' : '') + usdFull(e.net) + '</b> over <b>' + e.hours.toFixed(1) + ' h</b>, so it screens <b>' + e.verdict + '</b>.' +
      (best ? ' The best farm on the board is <b>#' + best.rank + ' ' + esc(best.name) + '</b> at <b>+$' + best.farm.net_per_hour.toFixed(1) + '/h</b>; the FARM filter lists the rest.' : '');
  }

  function renderDetail(slug) {
    var row = D.rows.filter(function (r) { return r.slug === slug; })[0];
    if (!row) {
      $('#view').innerHTML = '<div class="detailbar"><button class="back" id="back">← Board</button><span class="crumb">protocol not on this board</span></div><div class="empty">No row for that slug.</div>';
      $('#back').onclick = function () { location.hash = '#board'; };
      return;
    }
    var pos = state.position || D.position_usd;
    var e = econ(row, pos, D.capture_factor);
    var rp = rowRange(row);
    var kept = row.model.category_kept;
    var catTxt = kept
      ? 'add <b>' + (row.model.category_effect_log10 >= 0 ? '+' : '') + row.model.category_effect_log10.toFixed(3) + '</b> for ' + esc(row.category || 'no category')
      : 'no category term: <b>failed the five-fold 1% cut</b> (' + D.value.category_tests.map(function (t) { return 'fold ' + t.fold + ' ' + (t.improvement >= 0 ? '+' : '') + (t.improvement * 100).toFixed(1) + '%'; }).join(', ') + ')';
    var blkNames = {};
    D.odds.term_tests.forEach(function (t) { blkNames[t.block] = t.label; });
    var keptTxt = D.odds.blocks.map(function (b) { return blkNames[b] || b; }).join(', ');
    var steps =
      '<div class="step"><div class="t">Take the snapshot TVL <b>' + usdFull(row.tvl_usd) + '</b>; in log10 dollars that is <b>' + row.model.log10_tvl.toFixed(3) + '</b>.</div></div>' +
      '<div class="step"><div class="t">Apply the fitted size curve: <b>' + D.value.intercept.toFixed(3) + ' + ' + D.value.coefficients[0].toFixed(3) + ' × ' + row.model.log10_tvl.toFixed(3) + ' = ' + (D.value.intercept + D.value.coefficients[0] * row.model.log10_tvl).toFixed(3) + '</b> log10 dollars.</div></div>' +
      '<div class="step"><div class="t">Category effect: ' + catTxt + '. If-launch value <b>' + usdFull(row.if_launch_value_usd) + '</b>' + (row.model.capped ? ' after the ' + usd(D.value.cap_usd) + ' cap' : '') + '.</div></div>' +
      '<div class="step"><div class="t">Token odds: the blocks that cleared the 1% gate — <b>' + keptTxt + '</b> — score this row at <b>' + pct(row.token_odds, 1) + '</b>.</div></div>' +
      '<div class="step"><div class="t">Multiply: <b>' + usdFull(row.if_launch_value_usd) + ' × ' + pct(row.token_odds, 1) + ' = ' + usdFull(row.implied_value_usd) + '</b>, rank <b>#' + row.rank + '</b> of ' + D.board_size + '.</div></div>' +
      '<div class="step"><div class="t">Range: 200 seeded refits put the middle half at <b>' + usd(row.range_p25_usd) + '–' + usd(row.range_p75_usd) + '</b>; rank range <b>' + row.rank_low + '–' + row.rank_high + '</b>. P10–P90 is ' + usd(row.range_p10_usd) + '–' + usd(row.range_p90_usd) + '.</div></div>';

    var kv = '<table class="kv"><tbody>' +
      '<tr><td>Reference position</td><td>' + usdFull(pos) + '</td></tr>' +
      '<tr><td>Capture factor</td><td>' + pct(D.capture_factor, 0) + ' of pro-rata value</td></tr>' +
      '<tr><td>Expected capture</td><td>' + usdFull(e.capture) + '</td></tr>' +
      '<tr><td>Gas · ' + row.farm.gas_tx_count + ' tx · ' + esc(row.farm.gas_class) + '</td><td>−' + usdFull(e.gas) + '</td></tr>' +
      '<tr><td>Carry · ' + pct(D.carry_rate, 1) + '/yr · ' + D.horizon_weeks + ' wk</td><td>−' + usdFull(e.carry) + '</td></tr>' +
      '<tr class="net"><td>Net</td><td>' + (e.net >= 0 ? '+' : '') + usdFull(e.net) + '</td></tr>' +
      '<tr><td>Hours · ' + esc(row.farm.profile.label) + '</td><td>' + e.hours.toFixed(2) + ' h</td></tr>' +
      '<tr><td>Net per hour</td><td>' + (e.nph >= 0 ? '+' : '') + '$' + e.nph.toFixed(2) + '/h</td></tr>' +
      '<tr><td>Verdict</td><td><span class="pill ' + e.verdict + '">' + e.verdict + '</span></td></tr>' +
      '</tbody></table>';

    var sens = '<table class="sens"><thead><tr><th>position</th><th>5%</th><th>10%</th><th>20%</th></tr></thead><tbody>' +
      [2500, 5000, 7500, 10000, 15000].map(function (p) {
        return '<tr><td>$' + p.toLocaleString('en-US') + '</td>' + [0.05, 0.10, 0.20].map(function (f) {
          var x = econ(row, p, f).nph;
          return '<td class="' + (x >= T.farm_per_hour ? 'pos' : x >= 0 ? '' : 'neg') + '">' + (x >= 0 ? '+' : '') + '$' + x.toFixed(1) + '</td>';
        }).join('') + '</tr>';
      }).join('') + '</tbody></table>';

    var plan = '<ol class="plan">' + row.farm_steps.map(function (s, i) { return '<li><span>' + (i + 1) + '</span><div>' + esc(s) + '</div></li>'; }).join('') + '</ol>';

    $('#view').innerHTML =
      '<div class="detailbar"><button class="back" id="back">← Board</button><span class="crumb">Board / #' + row.rank + ' / ' + esc(row.slug) + '</span><span class="chip">checksum <b>' + esc(D.checksum) + '</b> ' + (CK_OK ? '<span class="ok">✓</span>' : '<span class="bad">✗</span>') + '</span></div>' +
      '<div class="hero"><div class="heromain">' +
        '<div class="hrank">#' + row.rank + ' · ' + (row.watchlist ? 'WATCHLIST' : row.tier.toUpperCase()) + ' · ' + esc(row.category || 'no category') + '</div>' +
        '<div class="hname">' + esc(row.name) + '</div>' +
        '<div class="hsub"><span class="tag">' + esc((row.chains || []).join(' · ') || 'chain not recorded') + '</span><span class="tag">records no token</span><span class="tag">' + esc(row.slug) + '</span></div>' +
        '<div class="hval"><div><div class="big">' + usd(row.implied_value_usd) + '</div><div class="lab">implied value · rank <b>#' + row.rank + '</b> · range <b>' + row.rank_low + '–' + row.rank_high + '</b></div></div>' +
          '<div class="lab">if launch <b>' + usd(row.if_launch_value_usd) + '</b></div><div class="lab">token odds <b>' + pct(row.token_odds, 1) + '</b></div><div class="lab">7D <b>' + (row.change_7d == null ? '—' : signed(row.change_7d)) + '</b></div></div>' +
        '<div class="hstats"><div class="hstat"><div class="l">TVL</div><div class="v">' + usd(row.tvl_usd) + '</div></div><div class="hstat"><div class="l">No-token age</div><div class="v">' + age(row.age_days) + '</div></div><div class="hstat"><div class="l">Chains</div><div class="v">' + (row.chains || []).length + '</div></div><div class="hstat"><div class="l">Verdict</div><div class="v"><span class="pill ' + e.verdict + '">' + e.verdict + '</span></div></div></div>' +
        '<div class="rangebig"><div class="track"><i style="left:' + rp.a + '%;width:' + rp.w + '%"></i><b style="left:' + rp.b + '%;width:' + rp.c + '%"></b></div><div class="ends"><span>P10 ' + usd(row.range_p10_usd) + '</span><span>P25 ' + usd(row.range_p25_usd) + '</span><span>P75 ' + usd(row.range_p75_usd) + '</span><span>P90 ' + usd(row.range_p90_usd) + '</span></div></div>' +
      '</div>' +
      '<div class="card"><h3>Reference position</h3><p class="note">Change the deposit; the verdict recomputes. Thresholds: FARM ≥ $' + T.farm_per_hour + '/h, THIN ≥ $' + T.thin_per_hour + '/h.</p>' +
        '<div style="display:flex;gap:6px;align-items:center;margin-bottom:9px"><span style="color:var(--dim);font:10px var(--mono)">$</span><input id="pos" type="number" min="100" step="500" value="' + pos + '" style="width:110px;background:#081722;border:1px solid var(--line);border-radius:7px;color:var(--fg);padding:7px;font:12px var(--mono)"><button class="ghost" id="posgo" type="button">recompute</button></div>' +
        '<div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:10px">' + [2500, 7500, 15000].map(function (p) { return '<button class="chipbtn" data-pos="' + p + '" type="button">$' + p.toLocaleString('en-US') + '</button>'; }).join('') + '</div>' +
        '<div style="font:800 34px/1 var(--mono);color:' + (e.nph >= T.farm_per_hour ? 'var(--mint)' : e.nph >= 0 ? 'var(--amber)' : 'var(--coral)') + '">' + (e.nph >= 0 ? '+' : '') + '$' + e.nph.toFixed(1) + '<span style="font-size:13px;color:var(--muted)">/h</span></div>' +
        '<div style="color:var(--muted);font:10px/1.5 var(--mono);margin-top:6px">net <b style="color:var(--fg)">' + (e.net >= 0 ? '+' : '') + usdFull(e.net) + '</b> over <b style="color:var(--fg)">' + e.hours.toFixed(1) + ' h</b> · capture ' + usd(e.capture) + ' − gas ' + usd(e.gas) + ' − carry ' + usd(e.carry) + '</div>' +
        '<p class="note whyfarm" style="margin:10px 0 0">' + farmWhy(row, e) + '</p>' +
        '<p class="note" style="margin:6px 0 0">The verdict is an economic screen, not a promise of an airdrop: it counts only what this position could capture if rewards were pro-rata on TVL.</p></div></div>' +
      '<div class="detailgrid"><div class="stack">' +
        '<div class="card"><h3>How the implied value is built</h3><p class="note">Every number is this row\'s; the formula is in the header.</p><div class="steps">' + steps + '</div></div>' +
        '<div class="card"><h3>Farm plan · ' + row.farm_steps.length + ' steps</h3><p class="note">Each step carries a cost and a time. Read the protocol\'s app before acting.</p>' + plan + '</div>' +
      '</div><div class="stack">' +
        '<div class="card"><h3>Farm economics</h3><p class="note">Position <b>' + usdFull(pos) + '</b> · horizon <b>' + D.horizon_weeks + ' weeks</b> · carry hurdle <b>' + pct(D.carry_rate, 1) + '/yr</b>.</p>' + kv + '</div>' +
        '<div class="card"><h3>Sensitivity · net $/hour</h3><p class="note">Position size × capture factor, same gas and carry. Green clears $' + T.farm_per_hour + '/h.</p>' + sens + '</div>' +
        '<div class="card"><h3>Token odds vs age</h3><p class="note">The odds model at this row\'s TVL, growth, chains and category; the amber point is its recorded age.</p>' + oddsChart(row) + '</div>' +
      '</div></div>';

    $('#back').onclick = function () { location.hash = '#board'; };
    $('#posgo').onclick = function () {
      var v = parseFloat($('#pos').value);
      if (v > 0) { state.position = v; renderDetail(slug); }
    };
    Array.prototype.forEach.call(document.querySelectorAll('[data-pos]'), function (b) {
      b.onclick = function () { state.position = parseFloat(b.getAttribute('data-pos')); renderDetail(slug); };
    });
  }

  function oddsChart(row) {
    var w = 440, h = 170, l = 34, r = 8, t = 10, b = 22;
    var ageNow = row.model.age_years == null ? 0 : row.model.age_years;
    var pts = [];
    for (var a = 0; a <= 10; a += 0.5) {
      var v = oddsAt(row, a);
      var x = l + (a / 10) * (w - l - r);
      var y = t + (1 - v) * (h - t - b);
      pts.push([x, y]);
    }
    var path = pts.map(function (p, i) { return (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1); }).join(' ');
    var mx = l + clamp(ageNow / 10, 0, 1) * (w - l - r);
    var mv = oddsAt(row, ageNow), my = t + (1 - mv) * (h - t - b);
    var grid = [0, 0.25, 0.5, 0.75, 1].map(function (q) {
      var y = t + q * (h - t - b);
      return '<line class="axis" x1="' + l + '" y1="' + y.toFixed(1) + '" x2="' + (w - r) + '" y2="' + y.toFixed(1) + '"/><text x="2" y="' + (y + 3).toFixed(1) + '">' + Math.round((1 - q) * 100) + '%</text>';
    }).join('');
    var ages = [0, 2, 4, 6, 8, 10].map(function (a) {
      var x = l + (a / 10) * (w - l - r);
      return '<text x="' + (x - 5).toFixed(1) + '" y="' + (h - 6) + '">' + a + 'y</text>';
    }).join('');
    return '<svg viewBox="0 0 ' + w + ' ' + h + '" class="chart" role="img" aria-label="token odds by age">' + grid + '<path class="curve" d="' + path + '"/><circle class="mark" cx="' + mx.toFixed(1) + '" cy="' + my.toFixed(1) + '" r="4"/><text x="' + (mx + 7).toFixed(1) + '" y="' + (my - 5).toFixed(1) + '" style="fill:var(--amber)">' + pct(mv, 1) + ' at ' + age(row.age_days) + '</text>' + ages + '</svg>';
  }

  function calibrationTable() {
    return '<table class="cal"><thead><tr><th>decile</th><th>n</th><th>predicted</th><th>realised</th></tr></thead><tbody>' +
      D.odds.calibration.map(function (b, i) {
        return '<tr><td>' + (i + 1) + '</td><td>' + b.n + '</td><td>' + pct(b.predicted, 0) + '</td><td><div style="display:flex;align-items:center;gap:5px;justify-content:flex-end"><span>' + pct(b.actual, 0) + '</span><span class="calbar act" style="width:54px"><i style="width:' + (b.actual * 100).toFixed(1) + '%"></i></span></div></td></tr>';
      }).join('') + '</tbody></table>';
  }

  function renderLedger() {
    var rows = D.buckets.map(function (b) {
      return '<div class="bucketrow"><span class="nm">' + esc(b.label) + '</span><span class="n">' + b.count + '</span><span class="nt">' + esc(b.note) + '</span></div>';
    }).join('');
    var aside = D.set_aside.map(function (x) {
      return '<div class="ex"><span class="nm">' + esc(x.name) + '</span><span class="rs">' + esc(x.reason) + '</span><span class="tv">' + usd(x.tvl_usd) + ' TVL · ' + esc(x.slug) + '</span></div>';
    }).join('');
    var off = D.off_list.map(function (x) {
      return '<div class="ex"><span class="nm">' + esc(x.name) + '</span><span class="rs">off-list</span><span class="tv">' + usd(x.tvl_usd) + ' TVL · ' + esc(x.reason) + '</span></div>';
    }).join('');
    var live = D.live.map(function (p) {
      return '<tr><td><div class="proto"><span class="pname">' + esc(p.name) + '</span><span class="tags"><span class="tag">' + esc(p.symbol || 'token') + '</span><span class="tag">' + esc(p.category || 'no category') + '</span></span></div></td><td class="num">' + usd(p.tvl_usd) + '</td><td class="num">' + usd(p.mcap_usd) + '</td><td class="num">' + (p.change_7d == null ? '—' : signed(p.change_7d)) + '</td><td class="num">' + (p.tvl_usd > 0 ? (p.mcap_usd / p.tvl_usd).toFixed(2) + '×' : '—') + '</td></tr>';
    }).join('');
    $('#view').innerHTML =
      '<h3 style="margin:6px 0 9px;font:600 14px var(--sans)">Ledger · the snapshot accounted once</h3>' +
      '<div class="ledger"><div class="card"><h3>Six buckets · sum ' + D.protocol_size + '</h3><p class="note">Watchlist, early and off-list rows are ranked; the rest are named and kept out of it. The sum is an assertion: ' + D.protocol_size + '.</p>' + rows + '</div>' +
      '<div class="stack"><div class="card"><h3>Set aside · examples</h3><p class="note">Wrapped, staked, bridged or versioned products; the full bucket is ' + D.buckets.filter(function (b) { return b.key === 'set-aside'; })[0].count + ' rows.</p><div class="explain">' + aside + '</div></div>' +
      '<div class="card"><h3>Off-list · above the floor, not on the watchlist</h3><p class="note">' + D.buckets.filter(function (b) { return b.key === 'off-list'; })[0].count + ' pre-token records the house list omits, ranked as early subjects.</p><div class="explain">' + off + '</div></div></div></div>' +
      '<div class="card" style="margin-top:10px"><h3>Token already trades · kept apart from the board</h3><p class="note">The market\'s own market cap, not a model output; the value curve learns from these peers.</p><div class="tablewrap"><table class="livetbl"><colgroup><col><col style="width:96px"><col style="width:96px"><col style="width:70px"><col style="width:66px"></colgroup><thead><tr><th>Protocol</th><th style="text-align:right">TVL</th><th style="text-align:right">Market cap</th><th style="text-align:right">7D</th><th style="text-align:right">mcap / TVL</th></tr></thead><tbody>' + live + '</tbody></table></div></div>' +
      '<div class="card" style="margin-top:10px"><h3>Checksum · reproducibility</h3><p class="note">FNV-1a over <b>JSON.stringify(rows)</b>, recomputed in this page. Stored <b>' + esc(D.checksum) + '</b>; recomputed <b>' + CK + '</b> ' + (CK_OK ? '<span class="ok">✓ match</span>' : '<span class="bad">✗ mismatch</span>') + '. Seed <b>0x' + D.seed.toString(16) + '</b>; two runs write identical bytes.</p></div>';
  }

  function coefTable(names, coefs, intercept) {
    return '<table class="coef"><thead><tr><th>term</th><th>coefficient</th></tr></thead><tbody><tr><td>intercept</td><td class="v">' + intercept.toFixed(4) + '</td></tr>' +
      names.map(function (n, i) { return '<tr><td>' + esc(n) + '</td><td class="v">' + coefs[i].toFixed(4) + '</td></tr>'; }).join('') + '</tbody></table>';
  }

  function renderModel() {
    var vt = D.value.category_tests.map(function (t) {
      return '<div class="ft">fold <b>' + t.fold + '</b> no-cat <b>' + t.noCategory.toFixed(3) + '</b> · cat <b>' + t.withCategory.toFixed(3) + '</b> · <span class="' + (t.improvement >= 0 ? 'ok' : 'bad') + '">' + (t.improvement * 100).toFixed(1) + '%</span></div>';
    }).join('');
    var oddsTests = '<div class="foldtest"><div class="ft">5-fold OOF</div><div class="ft">Brier <b>' + D.odds.brier.toFixed(4) + '</b> (target 0.18)</div><div class="ft">AUC <b>' + D.odds.auc.toFixed(4) + '</b> (target 0.82)</div><div class="ft">positives <b>' + D.odds.positives + ' / ' + D.odds.n + '</b></div></div>';
    var gate = '<table class="coef gate"><thead><tr><th>block</th><th>AUC with</th><th>without</th><th>Brier with</th><th>without</th><th>verdict</th></tr></thead><tbody>' +
      D.odds.term_tests.map(function (t) {
        return '<tr><td>' + esc(t.label) + '</td><td class="v">' + t.with_auc.toFixed(4) + '</td><td>' + t.without_auc.toFixed(4) + '</td><td class="v">' + t.with_brier.toFixed(4) + '</td><td>' + t.without_brier.toFixed(4) + '</td><td class="' + (t.kept ? 'ok' : 'bad') + '">' + (t.kept ? 'kept' : 'dropped') + ' · ' + (t.brier_improvement * 100).toFixed(1) + '% Brier</td></tr>';
      }).join('') + '</tbody></table>';
    $('#view').innerHTML =
      '<h3 style="margin:6px 0 9px;font:600 14px var(--sans)">Model evidence · all numbers held out</h3>' +
      '<div class="grid meth">' +
        '<div class="card"><h4>Size curve</h4><p><b>log10 mcap = ' + D.value.intercept.toFixed(4) + ' + ' + D.value.coefficients[0].toFixed(4) + ' · log10 TVL</b>. Fit on <b>' + D.value.n + '</b> priced peers inside ' + D.value.trim_low + '×–' + D.value.trim_high + '× TVL (others trimmed) with a Huber loss; <b>' + D.value.median_miss_multiple.toFixed(2) + '×</b> median held-out miss. Rank correlation <b>' + D.value.rank_correlation.toFixed(3) + '</b>.</p></div>' +
        '<div class="card"><h4>Terms tested, not assumed</h4><p>Growth, age and category were each fitted and scored on five held-out folds. The category effect cleared the 1% cut on <b>' + D.value.category_tests.filter(function (t) { return t.improvement >= 0.01; }).length + ' of ' + D.value.category_tests.length + '</b> folds, so it is <b>' + (D.value.category_kept ? 'kept' : 'dropped') + '</b>; growth and age did not clear it. A term stays only if it cuts both held-out errors by 1% relative.</p></div>' +
        '<div class="card"><h4>Uncertainty</h4><p><b>' + 200 + '</b> seeded bootstrap refits. P25–P75 holds <b>' + pct(D.value.coverage_25, 0) + '</b> of priced peers (nominal 50%); P10–P90 <b>' + pct(D.value.coverage_10, 0) + '</b> (nominal 80%). Cap <b>' + usd(D.value.cap_usd) + '</b> = 2× the largest peer.</p></div>' +
      '</div>' +
      '<div class="modelgrid" style="margin-top:10px"><div class="card"><h3>Value model · coefficients</h3><p class="note">Response log10(market cap). Features in order; the intercept is log10 dollars at TVL = 1.</p>' + coefTable(D.value.feature_names, D.value.coefficients, D.value.intercept) +
        '<div class="foldtest">' + vt + '</div><p class="note" style="margin:8px 0 0">Residual quantiles (log10): P10 ' + D.value.quantiles.p10.toFixed(3) + ' · P25 ' + D.value.quantiles.p25.toFixed(3) + ' · P50 ' + D.value.quantiles.p50.toFixed(3) + ' · P75 ' + D.value.quantiles.p75.toFixed(3) + ' · P90 ' + D.value.quantiles.p90.toFixed(3) + '.</p></div>' +
        '<div class="card"><h3>Odds model · coefficients</h3><p class="note">Response “the snapshot records a token”. Each block is dropped and re-scored; it stays only if that hurts both AUC and Brier by 1%. Category effects are shrunken.</p>' + coefTable(D.odds.feature_names, D.odds.coefficients, D.odds.intercept) + oddsTests + gate + '</div></div>' +
      '<div class="card" style="margin-top:10px"><h3>Priced peers · the curve the model learned</h3><p class="note">Each dot is a protocol that already trades: TVL horizontally, market cap vertically, both log10. The mint line is the fitted curve; the amber dot is #1 projected at its TVL.</p>' + scatter() + '</div>' +
      '<div class="modelgrid" style="margin-top:10px"><div class="card"><h3>Odds calibration</h3><p class="note">Deciles of held-out predicted odds; realised should track predicted.</p>' + calibrationTable() + '</div>' +
        '<div class="card"><h3>What the model refuses to claim</h3><p class="note">It never says a protocol will launch a token, only whether the snapshot records one. It never ranks a token that already trades, and never hides a protocol: all ' + D.protocol_size + ' sit in a named bucket. Every term and range is held out; the clock is never read, so the run is a pure function of the sealed snapshot and seed 0x' + D.seed.toString(16) + '.</p><p class="note" style="margin:8px 0 0">Category effects (log10): ' + (D.value.category_effects.length ? D.value.category_effects.map(function (x) { return esc(x.category) + ' ' + x.effect_log10.toFixed(2); }).join(' · ') : 'none kept in the value curve') + '.</p></div></div>';
  }

  function scatter() {
    var w = 900, h = 240, l = 42, r = 14, t = 12, b = 26;
    var lts = D.peers.map(function (p) { return Math.log10(Math.max(1, p.tvl_usd)); });
    var lms = D.peers.map(function (p) { return Math.log10(Math.max(1, p.mcap_usd)); });
    var x0 = Math.floor(Math.min.apply(null, lts)) - 0.3, x1 = Math.ceil(Math.max.apply(null, lts)) + 0.3;
    var y0 = Math.floor(Math.min.apply(null, lms)) - 0.3, y1 = Math.ceil(Math.max.apply(null, lms)) + 0.3;
    function X(v) { return l + (v - x0) / (x1 - x0) * (w - l - r); }
    function Y(v) { return t + (1 - (v - y0) / (y1 - y0)) * (h - t - b); }
    var pts = D.peers.map(function (p) {
      return '<circle class="pt" cx="' + X(Math.log10(Math.max(1, p.tvl_usd))).toFixed(1) + '" cy="' + Y(Math.log10(Math.max(1, p.mcap_usd))).toFixed(1) + '" r="2.6"><title>' + esc(p.name) + '</title></circle>';
    }).join('');
    var top = D.rows[0];
    var lt = Math.log10(Math.max(1, top.tvl_usd));
    var est = D.value.intercept + D.value.coefficients[0] * lt + (top.model.category_effect_log10 || 0);
    var lx0 = x0, lx1 = x1;
    var line = '<line class="curve" x1="' + X(lx0).toFixed(1) + '" y1="' + Y(D.value.intercept + D.value.coefficients[0] * lx0).toFixed(1) + '" x2="' + X(lx1).toFixed(1) + '" y2="' + Y(D.value.intercept + D.value.coefficients[0] * lx1).toFixed(1) + '"/>';
    var mark = '<circle class="mark" cx="' + X(lt).toFixed(1) + '" cy="' + Y(est).toFixed(1) + '" r="4"><title>' + esc(top.name) + '</title></circle>';
    var ticks = [];
    for (var a = Math.ceil(x0); a <= x1; a += 2) ticks.push('<line class="axis" x1="' + X(a).toFixed(1) + '" y1="' + (h - b) + '" x2="' + X(a).toFixed(1) + '" y2="' + t + '"/><text x="' + (X(a) - 5).toFixed(1) + '" y="' + (h - 8) + '">1e' + a + '</text>');
    for (var bq = Math.ceil(y0); bq <= y1; bq += 2) ticks.push('<line class="axis" x1="' + l + '" y1="' + Y(bq).toFixed(1) + '" x2="' + (w - r) + '" y2="' + Y(bq).toFixed(1) + '"/><text x="2" y="' + (Y(bq) + 3).toFixed(1) + '">1e' + bq + '</text>');
    return '<svg viewBox="0 0 ' + w + ' ' + h + '" class="scatter" style="width:100%;height:240px" role="img" aria-label="priced peers scatter">' + ticks.join('') + line + pts + mark + '</svg>';
  }

  function renderFoot() {
    $('#foot').innerHTML = '<span>FNV-1a board checksum <b>' + esc(D.checksum) + '</b> · page recompute <b class="' + (CK_OK ? 'ok' : 'bad') + '">' + CK + (CK_OK ? ' ✓' : ' ✗') + '</b> · snapshot <b>' + esc(D.as_of) + '</b> · model <b>' + esc(D.model_version) + '</b> · seed <b>0x' + D.seed.toString(16) + '</b></span>' +
      '<span>No network, no clock, no cookies; figures are this entry\'s claims.</span>';
  }

  function render() {
    $('#view').className = state.protocol ? 'detail' : '';
    Array.prototype.forEach.call(document.querySelectorAll('#tabs a'), function (a) {
      a.className = state.tab === a.getAttribute('data-tab') && !state.protocol ? 'on' : '';
    });
    if (state.protocol) renderDetail(state.protocol);
    else if (state.tab === 'ledger') renderLedger();
    else if (state.tab === 'model') renderModel();
    else renderBoard();
  }

  state.position = D.position_usd;
  readLocation();
  renderTop();
  renderFoot();
  render();

  window.addEventListener('hashchange', function () {
    readLocation();
    render();
    window.scrollTo(0, 0);
  });
  Array.prototype.forEach.call(document.querySelectorAll('#tabs a'), function (a) {
    a.addEventListener('click', function () { setTimeout(function () { readLocation(); render(); }, 0); });
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && state.protocol) location.hash = '#board';
  });
})();
