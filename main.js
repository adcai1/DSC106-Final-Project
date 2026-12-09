// Uneven warming explorer + climate-twin lookup (D3 v7).
// Data: data/twins.json (CMIP6 GFDL-ESM4 monthly climatologies on 2-degree land cells; twins from scripts/match.py),
// data/places.json (Natural Earth). All data stays in °C / km / mm per day; conversion happens only for display.

const SCEN = ['ssp126', 'ssp245', 'ssp585'];
const SCEN_INFO = {
  ssp126: { word: 'low', code: 'SSP1-2.6', color: '#2b6f6b',
    desc: 'The world cuts emissions steeply, reaching net zero CO₂ after 2050. Close to the Paris Agreement goal.' },
  ssp245: { word: 'middle', code: 'SSP2-4.5', color: '#c98b2b',
    desc: 'Emissions stay near today’s level until mid-century, then fall slowly, without reaching net zero by 2100.' },
  ssp585: { word: 'high', code: 'SSP5-8.5', color: '#a8322d',
    desc: 'Fast, fossil-fuel-driven growth: CO₂ emissions roughly double by 2050. A high-end, worst-case path.' },
};
for (const v of Object.values(SCEN_INFO)) v.Word = v.word[0].toUpperCase() + v.word.slice(1); // for labels; sentences keep .word
const MONTH_SHORT = ['Year', 'J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
const MONTH_LONG = ['the year as a whole', 'January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];
const DRY = 0.25; // mm/day: below this much rain today, a percent change is meaningless (0.1 → 0.3 is +200%), so the cell is gray

const UNITS = {
  us: { T: '°F', t: c => c * 9 / 5 + 32, dt: c => c * 9 / 5, D: 'mi', d: km => km * 0.621371,
    R: 'in/month', r: mm => mm * 30.44 / 25.4, rf: '.1f', tTicks: [-5, 0, 5, 10, 15, 20] },
  si: { T: '°C', t: c => c, dt: c => c, D: 'km', d: km => km,
    R: 'mm/day', r: mm => mm, rf: '.2f', tTicks: [-3, 0, 3, 6, 9, 12] },
};
const U = () => UNITS[state.u];
const fT = c => d3.format('.1f')(U().t(c)) + U().T;     // a temperature
const fdT = c => d3.format('+.1f')(U().dt(c)) + U().T;  // a temperature change
const fD = km => Math.round(U().d(km)).toLocaleString() + ' ' + U().D;
const fR = mm => d3.format(U().rf)(U().r(mm)) + ' ' + U().R;

// Fixed color domains (in °C and %) so colors mean the same thing in every scenario, month and unit.
const VARS = {
  T: {
    name: 'temperature', fmt: fdT,
    color: d3.scaleDiverging([-3, 0, 12], t => d3.interpolateRdBu(1 - t)).clamp(true),
    legend: () => `Change in average temperature, 2081–2100 vs 1995–2014 (${U().T})`,
  },
  P: {
    name: 'rainfall', fmt: v => d3.format('+.0f')(v) + '%',
    color: d3.scaleDiverging([-75, 0, 75], d3.interpolateBrBG).clamp(true).unknown('#c9c5bb'), // gray: too dry to compare
    ticks: [-75, -50, -25, 0, 25, 50, 75],
    legend: () => 'Change in average precipitation, 2081–2100 vs 1995–2014 (%, clipped at ±75%)',
  },
};

const state = { v: 'T', s: 'ssp585', m: 0, playing: null, city: null, cs: 'ssp585', ns: 'ssp585', u: 'us' };
let D, PLACES, ALL_PLACES, cells, cellSel, ctx = {};
const cache = new Map();

// ---------- layout ----------
const MW = 860, MH = 430;
const projection = d3.geoEqualEarth().fitExtent([[6, 6], [MW - 6, MH - 6]], { type: 'Sphere' });
const geoPath = d3.geoPath(projection);
const tooltip = d3.select('#tooltip');
const REGIONS_URL = 'https://cdn.jsdelivr.net/gh/nvkelso/natural-earth-vector@v5.1.2/geojson/ne_50m_admin_1_states_provinces.geojson';
const SMOOTH_URL = 'https://cdn.jsdelivr.net/gh/nvkelso/natural-earth-vector@v5.1.2/geojson/ne_50m_admin_0_countries.geojson';
const COUNTRIES_URL = 'https://cdn.jsdelivr.net/gh/nvkelso/natural-earth-vector@v5.1.2/geojson/ne_110m_admin_0_countries.geojson';

Promise.all([d3.json('data/twins.json'), d3.json('data/places.json')]).then(([twins, places]) => {
  D = twins;
  ALL_PLACES = places.rows.map(([name, country, lat, lon, pop]) => ({ name, country, lat, lon, pop }));
  PLACES = ALL_PLACES.filter(p => p.pop >= 100000); // cities a reader is likely to know
  cells = D.cells.map(([lat, lon], i) => ({ i, lat, lon, w: Math.cos(lat * Math.PI / 180) }));
  d3.selectAll('button[data-s]').attr('title', function () { return SCEN_INFO[this.dataset.s].desc; });
  buildMap();
  buildControls();
  buildCity();
  buildNovel();
  refresh();
  loadGlobalTemp();
  setupHook();
}).catch(err => {
  d3.select('#summary').text('Could not load the data: ' + err.message);
  console.error(err);
});

// Redraw everything that shows units (called on load and on unit change).
function refresh() {
  d3.selectAll('#unit-seg button').attr('aria-pressed', function () { return this.dataset.u === state.u; });
  drawHook();
  drawTiles();
  render(false);
  drawCity();
  drawNovel();
  if (ctx.gt) drawGT();
}

// ---------- data ----------
const mean = a => a.reduce((s, x) => s + x, 0) / a.length;

function values(v, s, m) {
  const key = `${v}|${s}|${m}`;
  if (cache.has(key)) return cache.get(key);
  const now = D.present_clim[v], fut = D.scenarios[s][v];
  const out = new Float32Array(cells.length);
  for (let i = 0; i < cells.length; i++) {
    const a = m === 0 ? mean(now[i]) : now[i][m - 1];
    const b = m === 0 ? mean(fut[i]) : fut[i][m - 1];
    out[i] = v === 'T' ? b - a : a < DRY ? NaN : (b - a) / a * 100;
  }
  cache.set(key, out);
  return out;
}

function weightedMean(vals, subset) {
  let s = 0, w = 0;
  for (const c of subset) { s += vals[c.i] * c.w; w += c.w; }
  return s / w;
}

function placeName(c) {
  let best = null, bestD = Infinity;
  for (const p of PLACES) {
    if (Math.abs(p.lat - c.lat) > 4) continue;
    const d = d3.geoDistance([c.lon, c.lat], [p.lon, p.lat]) * 6371;
    const score = d - Math.log10(p.pop) * 25;     // prefer bigger places when they are close
    if (d < 300 && score < bestD) { bestD = score; best = p; }
  }
  const ll = `${Math.abs(c.lat)}°${c.lat >= 0 ? 'N' : 'S'}, ${Math.abs(c.lon)}°${c.lon >= 0 ? 'E' : 'W'}`;
  if (best) return { title: `near ${best.name}, ${best.country}`, ll };
  // No well-known city nearby: name the state/province (where Natural Earth has them) and country,
  // and give the nearest small town in the gray line.
  const country = ctx.country && ctx.country[c.i];
  let region = ctx.region && ctx.region[c.i];
  if (region && ctx.countryAdmin && region.admin !== ctx.countryAdmin[c.i]) region = null; // borrowed across a border
  const where = region ? `${region.name}, ${country || region.admin}` : country;
  const town = d3.least(ALL_PLACES.filter(p => Math.abs(p.lat - c.lat) < 4), p => d3.geoDistance([c.lon, c.lat], [p.lon, p.lat]));
  const townKm = town ? d3.geoDistance([c.lon, c.lat], [town.lon, town.lat]) * 6371 : Infinity;
  const sub = (townKm < 300 ? `near ${town.name} · ` : '') + ll;
  return where ? { title: `in ${where}`, ll: sub } : { title: ll, ll: townKm < 300 ? `near ${town.name}, ${town.country}` : '' };
}

// Pins with labels; t is the map's zoom transform. Labels that would overlap are pushed down a line.
function drawPins(sel, pins, t = d3.zoomIdentity) {
  // Label boxes (width estimated from text length); try the preferred side, then the other side, then move down.
  const boxes = [], box = (d, right, ly) => { const w = d.label.length * 7.2;
    return right ? [d.x + 10, d.x + 10 + w, ly - 11, ly + 3] : [d.x - 10 - w, d.x - 10, ly - 11, ly + 3]; };
  const free = b => !boxes.some(o => b[0] < o[1] && o[0] < b[1] && b[2] < o[3] && o[2] < b[3]);
  for (const d of pins) [d.x, d.y] = t.apply(projection(d.ll));
  for (const d of pins) boxes.push([d.x - 8, d.x + 8, d.y - 8, d.y + 8]); // dots count too: no label may cover another pin
  for (const d of pins) {
    const pref = d.x < MW * 0.7;
    let ly = d.y + 4, side = [pref, !pref].find(r => free(box(d, r, ly)));
    if (side === undefined) { side = pref; while (!free(box(d, side, ly))) ly += 15; }
    d.right = side; d.ly = ly; boxes.push(box(d, side, ly));
  }
  sel.selectAll('g').data(pins)
    .join(enter => { const g = enter.append('g'); g.append('circle').attr('r', 6); g.append('text').attr('class', 'max-label'); return g; })
    .each(function (d) {
      const g = d3.select(this);
      g.select('circle').attr('cx', d.x).attr('cy', d.y).attr('fill', d.fill).attr('stroke', '#fff').attr('stroke-width', 2);
      g.select('text').attr('x', d.x + (d.right ? 10 : -10)).attr('y', d.ly).attr('text-anchor', d.right ? 'start' : 'end').text(d.label);
    });
}

// ---------- hook + section 1 ----------
function drawHook() {
  const sd = PLACES.find(p => p.name === 'San Diego' && p.country === 'United States');
  const r = twinFor(sd, 'ssp585');
  const about = Math.round(U().d(r.km) / 100) * 100;
  d3.select('#hook-line').html(`Under high emissions, San Diego’s climate in 2100 already exists today: ` +
    `<strong>about ${about.toLocaleString()} ${U().D === 'mi' ? 'miles' : 'km'} away, ${r.twinName}.</strong>`);
}

function drawTiles() {
  const data = SCEN.map(s => ({ s, val: weightedMean(values('T', s, 0), cells) }));
  const t = d3.select('#tiles').selectAll('button.tile').data(data).join(enter => {
    const d = enter.append('button').attr('type', 'button').attr('class', 'tile').attr('aria-pressed', false);
    d.append('span').attr('class', 'num'); d.append('span').attr('class', 'lab'); d.append('span').attr('class', 'desc');
    return d;
  }).style('border-top-color', d => SCEN_INFO[d.s].color).style('--c', d => SCEN_INFO[d.s].color)
    .attr('aria-label', d => `Highlight ${SCEN_INFO[d.s].word} emissions on the chart`)
    .on('click', (e, d) => { setFocus(ctx.gtFocus === d.s ? null : d.s); if (ctx.gtFocus) scrollToChart(); });
  t.select('.num').text(d => fdT(d.val));
  t.select('.lab').html(d => `<b>${SCEN_INFO[d.s].Word} emissions</b> (${SCEN_INFO[d.s].code})`);
  t.select('.desc').text(d => SCEN_INFO[d.s].desc);
}

// The hook stays pinned mid-screen, then fades and lifts away over the last part of its stage.
function setupHook() {
  const stage = document.querySelector('.hook-stage'), hook = stage.querySelector('.hook');
  const update = () => {
    const travelled = hook.getBoundingClientRect().top - stage.getBoundingClientRect().top;
    const t = Math.min(1, Math.max(0, travelled / (stage.offsetHeight - hook.offsetHeight)));
    const fade = Math.min(1, Math.max(0, (t - 0.4) / 0.6));
    hook.style.opacity = 1 - fade;
    hook.style.transform = GT.REDUCE ? '' : `translateY(${-30 * fade}px)`;
  };
  let queued = false;
  addEventListener('scroll', () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; update(); }); } }, { passive: true });
  addEventListener('resize', update);
  update();
}

// ---------- section 1: global temperature, 1850-2100 (data/global_temp.json from scripts/global_temp.py) ----------
const GT = { W: 860, H: 470, M: { t: 16, r: 120, b: 26, l: 46 }, PARIS: [1.5, 2],
  NOW: Math.min(new Date().getFullYear(), 2100), REDUCE: window.matchMedia('(prefers-reduced-motion: reduce)').matches };

function loadGlobalTemp() {
  d3.json('data/global_temp.json').then(gt => {
    // Per year: median and range across models, in °C change from 1850–1900.
    const summarize = e => {
      const vals = Object.values(gt[e].values);
      return vals[0].map((_, k) => {
        const xs = vals.map(v => v[k]).filter(v => v != null);
        return { year: gt[e].start + k, mid: d3.median(xs), lo: d3.min(xs), hi: d3.max(xs) };
      }).filter(d => d.mid != null);
    };
    ctx.gt = { models: gt.models, hist: summarize('historical'), ...Object.fromEntries(SCEN.map(e => [e, summarize(e)])) };
    // Do the models agree? Each model's 2081–2100 average: above zero in every path, and low < middle < high.
    const late = (e, m) => d3.mean(gt[e].values[m].slice(-20));
    ctx.gt.agree = {
      warm: gt.models.every(m => SCEN.every(e => late(e, m) > 0)),
      ordered: gt.models.every(m => late('ssp126', m) < late('ssp245', m) && late('ssp245', m) < late('ssp585', m)),
    };
    // Join history to each future line so they connect at 2014/2015.
    for (const e of SCEN) ctx.gt[e].unshift(ctx.gt.hist[ctx.gt.hist.length - 1]);
    buildGT();
    drawGT();
  }).catch(err => {
    console.warn('Global temperature data not loaded:', err);
    d3.select('.scrolly').style('display', 'none');
    d3.select('#gt-caption').text('Global temperature chart unavailable: run scripts/global_temp.py to create data/global_temp.json.');
  });
}

function buildGT() {
  // Fill the screen below the pinned panel's top: pick the chart's height from the space available.
  // shortcut: sized once at load, so resizing the window keeps the old height until reload.
  const box = document.querySelector('.scrolly-graphic');
  if (innerWidth > 820) {
    // Whole pinned panel (heading + key + chart) fits in ~90% of the screen.
    const avail = innerHeight * 0.90 - document.querySelector('.scrolly-head').offsetHeight - document.getElementById('gt-key').offsetHeight - 40;
    GT.H = Math.round(Math.min(700, Math.max(300, GT.W * avail / box.clientWidth)));
  }
  const { W, H, M } = GT;
  const svg = d3.select('#gt-chart').attr('viewBox', [0, 0, W, H]);
  ctx.gtX = d3.scaleLinear([1850, 2100], [M.l, W - M.r]);
  ctx.gtY = d3.scaleLinear().range([H - M.b, M.t]);
  ctx.gtYAxis = svg.append('g').attr('class', 'axis').attr('transform', `translate(${M.l},0)`);
  svg.append('g').attr('class', 'axis').attr('transform', `translate(0,${H - M.b})`)
    .call(d3.axisBottom(ctx.gtX).tickValues(d3.range(1850, 2101, 25)).tickFormat(d3.format('d')).tickSize(3))
    .call(g => g.select('.domain').remove());
  ctx.gtRefs = svg.append('g');
  const now = GT.NOW;
  ctx.gtToday = svg.append('g');
  ctx.gtToday.append('line').attr('class', 'gt-today').attr('x1', ctx.gtX(now)).attr('x2', ctx.gtX(now)).attr('y1', M.t).attr('y2', H - M.b);
  ctx.gtToday.append('text').attr('class', 'gt-note').attr('x', ctx.gtX(now) + 4).attr('y', M.t + 10).text('Today');
  // The scroll steps reveal the data left to right by widening this clip.
  ctx.gtClip = svg.append('clipPath').attr('id', 'gt-clip').append('rect').attr('x', 0).attr('y', 0).attr('height', H).attr('width', W);
  const data = svg.append('g').attr('clip-path', 'url(#gt-clip)');
  const series = [{ k: 'hist', color: '#4d4b44' }, ...SCEN.map(e => ({ k: e, color: SCEN_INFO[e].color }))];
  ctx.gtBands = data.append('g').selectAll('path').data(series).join('path').attr('class', 'gt-band').attr('fill', d => d.color);
  ctx.gtLines = data.append('g').selectAll('path').data(series).join('path').attr('class', 'gt-line').attr('stroke', d => d.color);
  ctx.gtLabels = svg.append('g').selectAll('text').data(SCEN).join('text').attr('class', 'gt-label')
    .attr('fill', e => SCEN_INFO[e].color).attr('x', W - M.r + 6).attr('dy', '0.32em');
  ctx.gtRule = svg.append('line').attr('class', 'gt-rule').attr('y1', M.t).attr('y2', H - M.b).style('display', 'none');
  svg.append('rect').attr('x', M.l).attr('y', M.t).attr('width', W - M.l - M.r).attr('height', H - M.t - M.b).attr('fill', 'transparent')
    .on('mousemove', hoverGT).on('mouseleave', () => { tooltip.attr('hidden', true); ctx.gtRule.style('display', 'none'); })
    // Clicking a path isolates it, like its tile below; clicking it again shows all paths.
    .on('click', function (e) {
      const [px, py] = d3.pointer(e), s = nearestPath(Math.round(ctx.gtX.invert(px)), py);
      if (s) { setFocus(ctx.gtFocus === s ? null : s); hoverGT.call(this, e); }
    });
  ctx.gtLabels.style('cursor', 'pointer').on('click', (e, s) => { if (GT_STEPS[ctx.gtStepN || 0].labels) setFocus(ctx.gtFocus === s ? null : s); });

  d3.select('#gt-key').html(`<span><i style="border-top-color:#4d4b44"></i><em>History (1850–2014)</em></span>` +
    SCEN.map(e => `<span><i style="border-top-color:${SCEN_INFO[e].color}"></i><em>${SCEN_INFO[e].Word} emissions</em></span>`).join('') +
    `<span><i class="swatch" style="background:#4d4b44;opacity:.25"></i><em>Range across models</em></span>` +
    `<button type="button" class="show-all">Show all paths</button>`);
  d3.selectAll('.show-all').on('click', () => setFocus(null)).style('visibility', ctx.gtFocus ? null : 'hidden');
  setupScrolly();
}

// Chart state for each scroll step: how far the data is revealed, and which extras are shown.
const GT_STEPS = [
  { to: 1950 },
  { to: 'now', refs: true },
  { to: 2100, refs: true, labels: true },
  { to: 2100, refs: true, labels: true, bands: true },
];

function gtStep(n) {
  const st = GT_STEPS[n], dur = GT.REDUCE ? 0 : 900;
  ctx.gtStepN = n;
  d3.selectAll('.scrolly-card').classed('is-active', (d, i) => i === n).attr('aria-hidden', (d, i) => i !== n);
  ctx.gtClip.transition().duration(dur).ease(d3.easeCubicInOut).attr('width', ctx.gtX(st.to === 'now' ? GT.NOW : st.to) + 1);
  gtApply(dur);
  ctx.gtRefs.transition().duration(dur).style('opacity', st.refs ? 1 : 0);
  ctx.gtToday.transition().duration(dur).style('opacity', st.refs ? 1 : 0);
}

// Line, band and label opacity from the scroll step plus any path the reader picked with a tile.
function gtApply(dur) {
  const st = GT_STEPS[ctx.gtStepN || 0], f = ctx.gtFocus, on = k => !f || k === f || k === 'hist';
  ctx.gtLines.transition().duration(dur).style('opacity', d => (on(d.k) ? 1 : 0.15));
  ctx.gtBands.transition().duration(dur).style('opacity', d => (!st.bands ? 0 : !f ? 0.18 : d.k === f ? 0.3 : d.k === 'hist' ? 0.18 : 0));
  ctx.gtLabels.transition().duration(dur).style('opacity', e => (!st.labels ? 0 : on(e) ? 1 : 0.25));
}

// Highlight one emissions path (or null for all) on the global chart.
function setFocus(s) {
  ctx.gtFocus = s;
  d3.selectAll('#tiles .tile').attr('aria-pressed', d => d.s === s);
  d3.select('#tiles').classed('has-focus', !!s);
  d3.selectAll('.show-all').style('visibility', s ? null : 'hidden'); // keeps its space so the chart doesn't jump
  if (ctx.gt) gtApply(GT.REDUCE ? 0 : 400);
}

// The tiles sit below the chart, so bring the finished chart (last scroll step, still pinned) back into view.
function scrollToChart() {
  if (!ctx.gt) return;
  const sc = document.querySelector('.scrolly'), sticky = sc.querySelector('.scrolly-sticky');
  const top = sc.getBoundingClientRect().top + scrollY + sc.offsetHeight - sticky.offsetHeight - parseFloat(getComputedStyle(sticky).top) - 2;
  if (Math.abs(scrollY - top) > 40) scrollTo({ top, behavior: GT.REDUCE ? 'auto' : 'smooth' });
}

function setupScrolly() {
  const steps = document.querySelectorAll('.scrolly-step');
  if (!('IntersectionObserver' in window)) return gtStep(GT_STEPS.length - 1);
  gtStep(0);
  // A step becomes active when it crosses the middle of the screen.
  const io = new IntersectionObserver(entries => {
    for (const e of entries) if (e.isIntersecting) gtStep([...steps].indexOf(e.target));
  }, { rootMargin: '-50% 0px -50% 0px' });
  steps.forEach(el => io.observe(el));
  setupCardProgress();
}

// Rounded outline starting at the bottom-left corner and running clockwise; drawn inside the card.
function ringPath(w, h, r = 8, s = 1.5) {
  const x0 = s, y0 = s, x1 = w - s, y1 = h - s;
  return `M${x0},${y1 - r}V${y0 + r}A${r},${r} 0 0 1 ${x0 + r},${y0}H${x1 - r}A${r},${r} 0 0 1 ${x1},${y0 + r}` +
    `V${y1 - r}A${r},${r} 0 0 1 ${x1 - r},${y1}H${x0 + r}A${r},${r} 0 0 1 ${x0},${y1 - r}`;
}

// How far the reader is through the pinned chart section (0 → 1) sets how much of the outline is red.
function setupCardProgress() {
  const scrolly = document.querySelector('.scrolly'), sticky = scrolly.querySelector('.scrolly-sticky');
  const rings = d3.selectAll('.scrolly-card').append('svg').attr('class', 'card-ring').attr('aria-hidden', true);
  rings.append('path').attr('class', 'track');
  rings.append('path').attr('class', 'prog').attr('pathLength', 1);
  const update = () => {
    const top = parseFloat(getComputedStyle(sticky).top) || 0, r = scrolly.getBoundingClientRect();
    const p = Math.min(1, Math.max(0, (top - r.top) / (scrolly.offsetHeight - sticky.offsetHeight)));
    rings.each(function () {
      const card = this.parentNode, d = ringPath(card.offsetWidth, card.offsetHeight);
      d3.select(this).selectAll('path').attr('d', d);
      d3.select(this).select('.prog').attr('stroke-dasharray', `${p} 1`);
    });
  };
  let queued = false;
  addEventListener('scroll', () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; update(); }); } }, { passive: true });
  addEventListener('resize', update);
  ctx.cardProgress = update;
  update();
}

function drawGT() {
  const { W, M, PARIS } = GT, gt = ctx.gt, y = ctx.gtY;
  const all = ['hist', ...SCEN].flatMap(k => gt[k]);
  y.domain([U().dt(Math.min(0, d3.min(all, d => d.lo))), U().dt(d3.max(all, d => d.hi))]).nice();
  ctx.gtYAxis.call(d3.axisLeft(y).ticks(6).tickFormat(v => (v > 0 ? '+' : '') + v + U().T).tickSize(3))
    .call(g => g.select('.domain').remove());
  ctx.gtRefs.selectAll('g').data(PARIS).join(enter => {
    const g = enter.append('g'); g.append('line').attr('class', 'gt-ref'); g.append('text').attr('class', 'gt-note'); return g;
  }).call(g => {
    g.select('line').attr('x1', M.l).attr('x2', W - M.r).attr('y1', c => y(U().dt(c))).attr('y2', c => y(U().dt(c)));
    g.select('text').attr('x', M.l + 6).attr('y', c => y(U().dt(c)) - 4).text(c => `${fdT(c)} Paris Agreement ${c === 1.5 ? 'goal' : 'limit'}`);
  });
  const x = d => ctx.gtX(d.year);
  ctx.gtBands.attr('d', s => d3.area().x(x).y0(d => y(U().dt(d.lo))).y1(d => y(U().dt(d.hi)))(gt[s.k]));
  ctx.gtLines.attr('d', s => d3.line().x(x).y(d => y(U().dt(d.mid)))(gt[s.k]));
  // End labels, nudged apart so they never overlap.
  const ends = SCEN.map(e => ({ e, y: y(U().dt(gt[e][gt[e].length - 1].mid)) })).sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) ends[i].y = Math.max(ends[i].y, ends[i - 1].y + 15);
  const endY = new Map(ends.map(d => [d.e, d.y]));
  ctx.gtLabels.attr('y', e => endY.get(e)).text(e => `${SCEN_INFO[e].Word} ${fdT(gt[e][gt[e].length - 1].mid)}`);
  const end = e => gt[e][gt[e].length - 1].mid, nowRow = gt.ssp245.find(d => d.year === GT.NOW);
  const colored = (e, v) => `<span style="color:${SCEN_INFO[e].color}">${fdT(v)}</span>`;
  d3.select('[data-gt=now]').text(nowRow ? fdT(nowRow.mid) : '');
  d3.select('[data-gt=p15]').text(fdT(1.5));
  d3.select('[data-gt=p2]').text(fdT(2));
  d3.select('[data-gt=low]').html(colored('ssp126', end('ssp126')));
  d3.select('[data-gt=high]').html(colored('ssp585', end('ssp585')));
  d3.select('[data-gt=n]').text(gt.models.length);
  d3.select('[data-gt=agree]').text(gt.agree.warm && gt.agree.ordered
    ? `But all ${gt.models.length} agree on the direction, and on the order: the more we emit, the warmer it gets.`
    : gt.agree.warm ? `But all ${gt.models.length} agree that every path ends warmer than the late 1800s.` : '');
  if (ctx.cardProgress) ctx.cardProgress();
  d3.select('#gt-caption').text(`Change in global average surface air temperature (land and ocean) from the 1850–1900 average. ` +
    `Lines are the median of ${gt.models.length} CMIP6 models (${gt.models.join(', ')}); bands show the lowest to highest model. ` +
    `The maps below use GFDL-ESM4, which warms less than most of these models.`);
}

// Hover shows only what the scroll has drawn so far (and only the isolated path, if one is picked).
function hoverGT(e) {
  const gt = ctx.gt, [px, py] = d3.pointer(e), year = Math.round(ctx.gtX.invert(px));
  const st = GT_STEPS[ctx.gtStepN || 0], drawn = st.to === 'now' ? GT.NOW : st.to;
  const hide = () => { tooltip.attr('hidden', true); ctx.gtRule.style('display', 'none'); d3.select(this).style('cursor', null); };
  if (year > drawn) return hide();
  const at = k => gt[k].find(d => d.year === year);
  const row = (label, d, color) => d ? `<br><span style="color:${color}">●</span> ${label}: <b>${fdT(d.mid)}</b> (${fdT(d.lo)} to ${fdT(d.hi)})` : '';
  const near = nearestPath(year, py);
  d3.select(this).style('cursor', near ? 'pointer' : null);
  ctx.gtRule.style('display', null).attr('x1', ctx.gtX(year)).attr('x2', ctx.gtX(year));
  showTip(e, `<b>${year}</b>` + (year <= 2014 ? row('History (model runs)', at('hist'), '#4d4b44')
    : SCEN.filter(s => !ctx.gtFocus || s === ctx.gtFocus || s === near).map(s => row(`${SCEN_INFO[s].Word} emissions`, at(s), SCEN_INFO[s].color)).join('')) +
    (near ? `<br><span style="color:#7d7a70">Click to ${ctx.gtFocus === near ? 'show all paths' : `show only ${SCEN_INFO[near].word} emissions`}</span>` : ''));
}

// The emissions path whose line passes within ~12px of the pointer at this year, if any (after 2014, once drawn).
function nearestPath(year, py) {
  const st = GT_STEPS[ctx.gtStepN || 0], drawn = st.to === 'now' ? GT.NOW : st.to;
  if (year <= 2014 || year > drawn) return null;
  // Same y as the drawn median line, which is in display units (°F or °C).
  const hit = SCEN.map(s => ({ s, d: Math.abs(ctx.gtY(U().dt(ctx.gt[s].find(d => d.year === year)?.mid ?? Infinity)) - py) }))
    .filter(h => h.d <= 12);
  return hit.length ? d3.least(hit, h => h.d).s : null;
}

// ---------- section 2: map ----------
function cellPath(c) {
  const h = D.grid_deg / 2;
  const pts = [[c.lon - h, c.lat - h], [c.lon - h, c.lat + h], [c.lon + h, c.lat + h], [c.lon + h, c.lat - h]]
    .map(p => projection(p));
  return 'M' + pts.map(p => p.map(n => n.toFixed(1)).join(',')).join('L') + 'Z';
}

// Gray land + sphere background for the static maps.
function baseMap(sel, cls = 'city-cell') {
  const svg = d3.select(sel).attr('viewBox', [0, 0, MW, MH]);
  const g = svg.append('g');
  g.append('path').attr('class', 'sphere').attr('d', geoPath({ type: 'Sphere' }));
  const cs = g.append('g').selectAll('path').data(cells).join('path').attr('class', cls).attr('d', cellPath);
  // On the pin maps the cells are only a backdrop (pins sit at real coordinates), so swap in real
  // coastlines and borders once they load; the grid stays if the request fails.
  if (cls === 'city-cell') {
    ctx.smoothLand ||= d3.json(SMOOTH_URL);
    ctx.smoothLand.then(geo => {
      const fs = geo.features.map(f => (d3.geoArea(f) > 2 * Math.PI ? { ...f, geometry: rewind(f.geometry) } : f));
      const grid = cs.node().parentNode;
      g.insert('path', () => grid).attr('class', 'land').attr('d', geoPath({ type: 'FeatureCollection', features: fs }));
      grid.remove();
    }).catch(err => console.warn('Coastlines not loaded:', err));
  }
  return { svg, g, cs };
}

function buildMap() {
  const svg = d3.select('#map').attr('viewBox', [0, 0, MW, MH]);
  const g = svg.append('g');
  g.append('path').attr('class', 'sphere').attr('d', geoPath({ type: 'Sphere' }));
  g.append('path').attr('class', 'graticule').attr('d', geoPath(d3.geoGraticule10()));
  cellSel = g.append('g').selectAll('path').data(cells).join('path')
    .attr('class', 'cell').attr('d', cellPath)
    .on('mousemove', (e, c) => hoverCell(e, c))
    .on('mouseleave', () => { tooltip.attr('hidden', true); ctx.hoverRing.attr('d', null); });
  const borders = g.append('path').attr('class', 'borders');
  // Borders are decoration: load them on their own so the map still works if this request fails.
  d3.json(COUNTRIES_URL).then(geo => {
    const { d, owner } = cellBorders(geo);
    borders.attr('d', d);
    const short = { 'United States of America': 'United States' }; // match the city list's spelling
    ctx.country = owner.map(k => (k >= 0 ? short[geo.features[k].properties.NAME] || geo.features[k].properties.NAME : null)); // names for cells with no nearby city
    ctx.countryAdmin = owner.map(k => (k >= 0 ? geo.features[k].properties.ADMIN : null)); // matches the regions' "admin" 
    refresh();
  }).catch(err => console.warn('Country borders not loaded:', err));
  // States/provinces for the large countries Natural Earth covers at this scale (US, Canada, Russia, Australia, ...).
  d3.json(REGIONS_URL).then(geo => {
    const owner = cellOwners(geo.features, 250);
    ctx.region = owner.map(k => (k >= 0 ? { name: geo.features[k].properties.name, admin: geo.features[k].properties.admin } : null));
    refresh();
  }).catch(err => console.warn('States/provinces not loaded:', err));
  ctx.hoverRing = g.append('path').attr('class', 'hover-ring');
  ctx.maxG = svg.append('g'); // outside the zoom group so the label keeps its size

  ctx.zt = d3.zoomIdentity;
  const zoom = d3.zoom().scaleExtent([1, 8]).translateExtent([[0, 0], [MW, MH]])
    // Wheel only zooms with Ctrl/Cmd held (trackpad pinch sends ctrlKey), so the page still scrolls normally.
    .filter(e => (e.type === 'wheel' ? e.ctrlKey || e.metaKey : !e.button))
    .on('zoom', e => { ctx.zt = e.transform; g.attr('transform', e.transform); positionMaxMark(); });
  svg.call(zoom);
  const go = f => svg.transition().duration(350).call(f);
  d3.select('#zoom-in').on('click', () => go(s => zoom.scaleBy(s, 2)));
  d3.select('#zoom-out').on('click', () => go(s => zoom.scaleBy(s, 0.5)));
  d3.select('#zoom-reset').on('click', () => go(s => zoom.transform(s, d3.zoomIdentity)));
}

// Country borders drawn along cell edges, so they line up with the 2° grid:
// each cell takes the country containing its center, and an edge is drawn between
// cells of different countries and between land and sea (the outer borders).
// For each cell, the index of the feature containing its center. Cells whose center is in the sea take
// the feature of the nearest assigned cell, if it is within maxKm.
function cellOwners(features, maxKm = Infinity) {
  const shapes = features.map(f => {
    if (d3.geoArea(f) > 2 * Math.PI) f = { ...f, geometry: rewind(f.geometry) }; // rings wound the wrong way cover the whole globe
    return { f, b: d3.geoBounds(f) };
  });
  const inBox = ([[x0, y0], [x1, y1]], lon, lat) => lat >= y0 && lat <= y1 && (x0 <= x1 ? lon >= x0 && lon <= x1 : lon >= x0 || lon <= x1);
  const owner = cells.map(c => shapes.findIndex(k => inBox(k.b, c.lon, c.lat) && d3.geoContains(k.f, [c.lon, c.lat])));
  const assigned = cells.filter(c => owner[c.i] >= 0);
  for (const c of cells) if (owner[c.i] < 0 && assigned.length) {
    const a = d3.least(assigned, a => d3.geoDistance([a.lon, a.lat], [c.lon, c.lat]));
    if (d3.geoDistance([a.lon, a.lat], [c.lon, c.lat]) * 6371 <= maxKm) owner[c.i] = owner[a.i];
  }
  return owner;
}

function cellBorders(geo) {
  const owner = cellOwners(geo.features);

  const g = D.grid_deg, h = g / 2, key = (lat, lon) => `${lat},${((lon + 540) % 360) - 180}`;
  const at = new Map(cells.map(c => [key(c.lat, c.lon), c]));
  const pt = (lon, lat) => projection([lon, lat]).map(n => n.toFixed(1)).join(',');
  let d = '';
  for (const c of cells) {
    for (const [dlat, dlon, a, b] of [[g, 0, [-h, h], [h, h]], [0, g, [h, h], [h, -h]], [-g, 0, [h, -h], [-h, -h]], [0, -g, [-h, -h], [-h, h]]]) {
      const n = at.get(key(c.lat + dlat, c.lon + dlon));
      // Sea edges always; country edges only from the north/east side so each is drawn once.
      if (n ? owner[n.i] !== owner[c.i] && (dlat > 0 || dlon > 0) : true) {
        d += `M${pt(c.lon + a[0], c.lat + a[1])}L${pt(c.lon + b[0], c.lat + b[1])}`;
      }
    }
  }
  return { d, owner };
}
const rewind = geom => ({ ...geom, coordinates: geom.type === 'Polygon'
  ? geom.coordinates.map(r => [...r].reverse()) : geom.coordinates.map(p => p.map(r => [...r].reverse())) });

// ---------- rendering ----------
function render(animate) {
  const V = VARS[state.v], vals = values(state.v, state.s, state.m);
  cellSel.transition().duration(animate ? 450 : 0).attr('fill', c => V.color(vals[c.i])).attr('stroke', c => V.color(vals[c.i]));
  drawLegend();
  drawMaxMark(vals);
  drawSummary(vals);
  d3.select('#caption').text(
    `Each cell is a 2° patch of land (${cells.length.toLocaleString()} in all; Antarctica excluded), ` +
    `colored by its change between the 1995–2014 and 2081–2100 averages` +
    (state.v === 'P' ? `. Gray cells get under ${fR(DRY)} of rain today, too little for a percent change to mean anything, ` +
      `and the "largest change" marker only considers places with at least ${fR(1)} today. ` : '. ') +
    `Model: ${D.model} (${D.member}).`);
  d3.selectAll('#var-seg button').attr('aria-pressed', function () { return this.dataset.v === state.v; });
  d3.selectAll('#scen-seg button').attr('aria-pressed', function () { return this.dataset.s === state.s; });
  d3.selectAll('#month-seg button').attr('aria-pressed', function () { return +this.dataset.m === state.m; });
}

function drawMaxMark(vals) {
  // For rainfall, ignore places with under 1 mm/day today: a tiny baseline makes any change look huge.
  const base = D.present_clim.P;
  const ok = i => state.v === 'T' || (state.m === 0 ? mean(base[i]) : base[i][state.m - 1]) >= 1;
  let k = -1;
  for (let i = 0; i < vals.length; i++) if (ok(i) && (k < 0 || Math.abs(vals[i]) > Math.abs(vals[k]))) k = i;
  ctx.maxXY = projection([cells[k].lon, cells[k].lat]);
  const g = ctx.maxG.selectAll('g').data([0]).join(enter => {
    const g = enter.append('g'); g.append('circle').attr('class', 'max-mark').attr('r', 9);
    g.append('text').attr('class', 'max-label'); return g;
  });
  g.select('text').text(`Largest change: ${VARS[state.v].fmt(vals[k])}`);
  g.select('circle').style('filter', `drop-shadow(0 0 4px ${VARS[state.v].color(vals[k])}) drop-shadow(0 0 8px ${VARS[state.v].color(vals[k])})`);
  positionMaxMark();
}

function positionMaxMark() {
  if (!ctx.maxXY) return;
  const [x, y] = ctx.zt.apply(ctx.maxXY), right = x < MW * 0.7;
  const g = ctx.maxG.select('g');
  g.select('circle').attr('cx', x).attr('cy', y);
  g.select('text').attr('x', x + (right ? 13 : -13)).attr('y', y + 4).attr('text-anchor', right ? 'start' : 'end');
}

function drawSummary(vals) {
  const when = state.m === 0 ? 'Over the year as a whole' : `In ${MONTH_LONG[state.m]}`;
  const path = `<b>${SCEN_INFO[state.s].word}</b> emissions`;
  let html;
  if (state.v === 'T') {
    const north = weightedMean(vals, cells.filter(c => c.lat >= 60));
    const trop = weightedMean(vals, cells.filter(c => Math.abs(c.lat) < 20));
    const all = weightedMean(vals, cells);
    html = `${when} under ${path}, land warms <b>${fdT(all)}</b> on average. North of 60°N it warms ` +
      `<b>${fdT(north)}</b>, ${d3.format('.1f')(north / trop)}× the tropics (${fdT(trop)}).`;
  } else {
    let wet = 0, dry = 0, w = 0;
    for (const c of cells) { w += c.w; if (vals[c.i] > 10) wet += c.w; else if (vals[c.i] < -10) dry += c.w; }
    html = `${when} under ${path}, <b>${d3.format('.0%')(wet / w)}</b> of land gets more than 10% wetter ` +
      `and <b>${d3.format('.0%')(dry / w)}</b> gets more than 10% drier.`;
  }
  d3.select('#summary').html(html);
}

function drawLegend() {
  const V = VARS[state.v], w = 320, h = 10;
  const [lo, , hi] = V.color.domain();
  const conv = state.v === 'T' ? U().dt : v => v; // color domain is °C; axis shows display units
  const x = d3.scaleLinear().domain([conv(lo), conv(hi)]).range([0, w]);
  const svg = d3.select('#legend').selectAll('svg').data([0]).join('svg').attr('viewBox', [-14, 0, w + 34, 46])
    .attr('width', w + 34).attr('height', 46).style('max-width', '100%');
  svg.selectAll('text.lt').data([0]).join('text').attr('class', 'lt').attr('x', 0).attr('y', 11).text(V.legend());
  const grad = svg.selectAll('defs').data([0]).join('defs').selectAll('linearGradient').data([0]).join('linearGradient')
    .attr('id', 'lg');
  grad.selectAll('stop').data(d3.range(0, 1.001, 0.05)).join('stop')
    .attr('offset', t => t).attr('stop-color', t => V.color(lo + t * (hi - lo)));
  svg.selectAll('rect').data([0]).join('rect').attr('x', 0).attr('y', 17).attr('width', w).attr('height', h)
    .attr('fill', 'url(#lg)');
  svg.selectAll('g.ax').data([0]).join('g').attr('class', 'ax axis').attr('transform', `translate(0,${17 + h})`)
    .call(d3.axisBottom(x).tickValues(state.v === 'T' ? U().tTicks : V.ticks)
      .tickFormat(v => (v > 0 ? '+' : '') + v + (state.v === 'P' ? '%' : '')).tickSize(3))
    .call(g => g.select('.domain').remove());
  d3.select('#legend').selectAll('.dry-key').data(state.v === 'P' ? [0] : []).join('span').attr('class', 'dry-key')
    .html(`<i></i>Too dry to compare (under ${fR(DRY)} today)`);
}

function hoverCell(e, c) {
  const V = VARS[state.v], vals = values(state.v, state.s, state.m);
  const now = D.present_clim[state.v][c.i], fut = D.scenarios[state.s][state.v][c.i];
  const a = state.m === 0 ? mean(now) : now[state.m - 1], b = state.m === 0 ? mean(fut) : fut[state.m - 1];
  const nm = placeName(c);
  const f = state.v === 'T' ? fT : fR;
  showTip(e, `<b>${nm.title}</b>${nm.ll ? `<br><span style="color:#7d7a70">${nm.ll}</span>` : ''}` +
    (isNaN(vals[c.i]) ? `<br><span class="big">Too dry to compare</span>` // percent change of almost no rain says nothing
      : `<br><span class="big">${V.fmt(vals[c.i])}</span> ${V.name}, ${state.m === 0 ? 'annual' : MONTH_LONG[state.m]}`) +
    `<br>${f(a)} today → ${f(b)} in 2081–2100 (${SCEN_INFO[state.s].word})`, V.color(vals[c.i]));
  ctx.hoverRing.attr('d', cellPath(c));
}

// centered: put the tip level with the cursor (for tall cards) instead of below it.
// avoid: screen rects (DOMRects) the tip should not cover; it goes right of the cursor, or left if that keeps them clear.
function showTip(e, html, tint, centered = false, avoid = []) {
  tooltip.attr('hidden', null).html(html).style('border-color', tint || null).style('border-width', tint ? '2px' : null);
  const { offsetWidth: w, offsetHeight: h } = tooltip.node(), units = document.querySelector('.units-float');
  const bottom = window.innerHeight - (units ? units.offsetHeight + 24 : 8); // stay clear of the floating units switch
  const top = Math.max(8, Math.min(centered ? e.clientY - h / 2 : e.clientY + 14, bottom - h));
  const ok = l => l >= 8 && l + w <= window.innerWidth - 8 &&
    !avoid.some(r => r.left < l + w && l < r.right && r.top < top + h && top < r.bottom);
  const left = [e.clientX + 14, e.clientX - 14 - w].find(ok) ?? Math.min(e.clientX + 14, window.innerWidth - w - 8);
  tooltip.style('left', left + 'px').style('top', top + 'px');
}

// ---------- controls ----------
function buildControls() {
  d3.selectAll('#unit-seg button').on('click', function () { state.u = this.dataset.u; refresh(); });
  // Once the header scrolls away, pin the same units switch to the bottom-right corner so it is always at hand.
  const hero = document.querySelector('.hero'), units = d3.select('.hero > .controls');
  if ('IntersectionObserver' in window) new IntersectionObserver(([e]) => {
    hero.style.minHeight = e.isIntersecting ? '' : hero.offsetHeight + 'px'; // on phones the switch is in the header's flow: keep its space
    units.classed('units-float', !e.isIntersecting);
  }).observe(hero);
  d3.selectAll('#var-seg button').on('click', function () { state.v = this.dataset.v; render(true); });
  d3.selectAll('#scen-seg button').on('click', function () { state.s = this.dataset.s; render(true); });
  d3.select('#month-seg').selectAll('button').data(d3.range(13)).join('button')
    .attr('data-m', d => d).attr('aria-label', d => MONTH_LONG[d]).text(d => MONTH_SHORT[d])
    .on('click', (e, d) => { stop(); state.m = d; render(true); });
  d3.select('#play').on('click', () => (state.playing ? stop() : play()));
}

function play() {
  if (state.m === 0 || state.m === 12) state.m = 0;
  d3.select('#play').attr('aria-pressed', true).html('&#10074;&#10074; Pause');
  const tick = () => { state.m = state.m % 12 + 1; render(true); };
  tick();
  state.playing = d3.interval(tick, 1100);
}

function stop() {
  if (state.playing) state.playing.stop();
  state.playing = null;
  d3.select('#play').attr('aria-pressed', false).html('&#9654; Play');
}

// Pan/zoom for a static map: the group g moves, onZoom repositions anything drawn outside it (pins).
// Buttons #<id>-zoom-in/out/fit/world; fit() returns the view the ↺ button goes back to.
function zoomable(svg, g, id, onZoom, fit) {
  const zoom = d3.zoom().scaleExtent([1, 12]).translateExtent([[0, 0], [MW, MH]])
    .filter(e => (e.type === 'wheel' ? e.ctrlKey || e.metaKey : !e.button)) // plain scrolling still scrolls the page
    .on('zoom', e => { g.attr('transform', e.transform); onZoom(e.transform); });
  svg.call(zoom);
  const go = f => svg.interrupt().transition().duration(400).call(f);
  d3.select(`#${id}-zoom-in`).on('click', () => go(sel => zoom.scaleBy(sel, 2)));
  d3.select(`#${id}-zoom-out`).on('click', () => go(sel => zoom.scaleBy(sel, 0.5)));
  d3.select(`#${id}-zoom-fit`).on('click', () => go(sel => zoom.transform(sel, fit())));
  d3.select(`#${id}-zoom-world`).on('click', () => go(sel => zoom.transform(sel, d3.zoomIdentity)));
  return zoom;
}

// ---------- section 3: your city's climate twin ----------
function buildCity() {
  const byLabel = new Map();
  for (const p of PLACES) { const k = `${p.name}, ${p.country}`; if (!byLabel.has(k)) byLabel.set(k, p); } // rows are largest-first
  d3.select('#city-list').selectAll('option').data([...byLabel.keys()]).join('option').attr('value', d => d);

  const city = baseMap('#city-map');
  ctx.citySvg = city.svg;
  // Every city in the list that is on our land grid, as a small dot: click one to pick it.
  // Cells bucketed by 2° so the on-grid check (same 300 km rule as twinFor) only looks nearby.
  const near = d3.group(cells, c => `${Math.round(c.lat / 2)},${Math.round(c.lon / 2)}`);
  const onGrid = p => d3.range(-2, 3).some(i => d3.range(-2, 3).some(j =>
    (near.get(`${Math.round(p.lat / 2) + i},${Math.round(p.lon / 2) + j}`) || [])
      .some(c => d3.geoDistance([c.lon, c.lat], [p.lon, p.lat]) * 6371 <= 300)));
  const dotData = [...byLabel.values()].filter(onGrid), at = d => `translate(${projection([d.lon, d.lat])})`;
  const dots = city.g.append('g').selectAll('circle').data(dotData).join('circle')
    .attr('class', 'city-dot').attr('r', 2).attr('transform', at);
  // Bigger invisible circles on top take the clicks, so the visible dots can keep a thin outline.
  const hits = city.g.append('g').selectAll('circle').data(dotData).join('circle')
    .attr('class', 'city-hit').attr('r', 4.5).attr('transform', at)
    .on('mousemove', (e, d) => showTip(e, `<b>${label(d)}</b><br>Click to see its climate twin`))
    .on('mouseenter', (e, d) => dots.filter(x => x === d).classed('hot', true).raise())
    .on('mouseleave', () => { tooltip.attr('hidden', true); dots.classed('hot', false); })
    .on('click', (e, d) => { tooltip.attr('hidden', true); pick(d); });
  ctx.arc = city.g.append('path').attr('class', 'twin-arc');
  ctx.pins = city.svg.append('g'); // outside the zoom group so pins and labels keep their size
  ctx.cityT = d3.zoomIdentity;
  ctx.cityZoom = zoomable(city.svg, city.g, 'city', t => {
    ctx.cityT = t;
    dots.attr('r', 2 / t.k); hits.attr('r', 4.5 / t.k); // same size on screen at any zoom
    styleCityArc();
    if (ctx.cityPinData) drawPins(ctx.pins, ctx.cityPinData, t);
  }, () => ctx.cityFit);
  const cmp = baseMap('#cmp-map');
  ctx.cmpSvg = cmp.svg;
  ctx.cmpArcs = cmp.g.append('g');   // zooms with the map
  ctx.cmpPins = cmp.svg.append('g'); // placed with the zoom, so pins and labels keep their size
  ctx.cmpT = d3.zoomIdentity;
  ctx.cmpZoom = zoomable(cmp.svg, cmp.g, 'cmp', t => { ctx.cmpT = t; if (ctx.cmpPinData) drawPins(ctx.cmpPins, ctx.cmpPinData, t); },
    () => ctx.cmpFit);

  const label = p => p.label || `${p.name}, ${p.country}`;
  // Places looked up by name (see searchPlaces), keyed by the label shown in the list.
  const found = new Map(), lookup = v => byLabel.get(v) || found.get(v);
  // Section 3 and section 5 each have a city box (.city-input); picking in either updates both.
  const pick = p => { if (p && p !== state.city) { state.city = p; d3.selectAll('.city-input').property('value', label(p)); drawCity(true); } };
  let timer = 0, seq = 0;
  d3.selectAll('.city-input')
    .on('input change', function () {
      const v = this.value.trim(), p = lookup(v);
      if (p) return pick(p);
      clearTimeout(timer);
      if (v.length < 3) return;
      // Not in our list: ask a geocoder after a short pause in typing; only the newest answer is used.
      const mine = ++seq;
      timer = setTimeout(() => searchPlaces(v).then(hits => {
        if (mine !== seq) return;
        for (const h of hits) found.set(h.label, h);
        const opts = d3.select('#city-list').selectAll('option.geo').data(hits.map(h => h.label), d => d)
          .join('option').attr('class', 'geo').attr('value', d => d);
        d3.select('#city-list').node().prepend(...opts.nodes()); // looked-up places first
      }), 300);
    })
    .on('keydown', function (e) {
      // Enter on a typed name: take the first looked-up match for it.
      if (e.key !== 'Enter') return;
      const v = this.value.trim().toLowerCase();
      const first = lookup(this.value.trim()) || [...found.values()].find(h => h.label.toLowerCase().startsWith(v));
      if (first) { this.value = first.label; pick(first); this.blur(); }
    })
    // A filled box makes the browser list only the matching city, so empty it while the reader picks.
    .on('focus', function () {
      this.placeholder = this.value || this.placeholder; this.value = '';
      clearTimeout(timer); seq++; // drop an unfinished lookup too
      d3.select('#city-list').selectAll('option.geo').remove(); // old search results stay pickable by name, just not listed
    })
    .on('blur', function () { if (!lookup(this.value.trim())) this.value = label(state.city); this.placeholder = 'Type any city…'; });
  d3.selectAll('#city-scen-seg button').on('click', function () { state.cs = this.dataset.s; drawCity(true); });
  d3.selectAll('.random-btn').on('click', () => {
    let d;
    do d = dotData[Math.floor(Math.random() * dotData.length)]; while (d === state.city); // always a new place, on our grid
    pick(d);
  });

  state.city = byLabel.get('San Diego, United States') || PLACES[0];
  d3.selectAll('.city-input').property('value', label(state.city));
}

// The section 3 arc scales with the zoom, so keep its on-screen width (and dashes for a poor match) constant.
function styleCityArc() {
  const k = ctx.cityT.k;
  ctx.arc.style('stroke-width', 2.5 / k); // style, not attr: the CSS width would win over an attribute
  if (!ctx.arcDrawing) ctx.arc.attr('stroke-dasharray', ctx.arcNovel ? `${5 / k} ${4 / k}` : null);
}

// Look up any town by name (Open-Meteo's free geocoder). Only the coordinates are used: the climate
// still comes from our data, at the 2° cell nearest the town. Offline or failed lookups just return nothing.
const GEOCODER = 'https://geocoding-api.open-meteo.com/v1/search';
function searchPlaces(q) {
  return d3.json(`${GEOCODER}?name=${encodeURIComponent(q)}&count=8&language=en&format=json`)
    .then(r => (r.results || []).filter(h => h.latitude != null).map(h => ({
      name: h.name, country: h.country || '', lat: h.latitude, lon: h.longitude, pop: h.population || 0,
      label: [h.name, h.admin1, h.country].filter((x, i, a) => x && a.indexOf(x) === i).join(', '),
    })))
    .catch(() => []);
}

// Nearest land cell to a place, and its present-day twin under scenario s. offGrid: city too far from any land cell.
function twinFor(p, s) {
  const S = D.scenarios[s];
  const home = d3.least(cells, c => d3.geoDistance([c.lon, c.lat], [p.lon, p.lat]));
  const offGrid = d3.geoDistance([home.lon, home.lat], [p.lon, p.lat]) * 6371 > 300; // small islands are not on the 2° grid
  const twin = cells[S.twin[home.i]];
  return { s, home, offGrid, twin, km: S.km[home.i], novel: S.dist[home.i] > D.novel_threshold, twinName: placeName(twin).title };
}
// What the projected change means day to day, from the city's own cell: today vs 2081–2100.
// The effects are the general ones IPCC AR6 ties to each kind of change, not a forecast for this town.
function changeCard(p, home, s, twinName, novel, km) {
  const S = D.scenarios[s], Tn = D.present_clim.T[home.i], Tf = S.T[home.i], Pn = D.present_clim.P[home.i], Pf = S.P[home.i];
  const freezing = T => T.filter(t => t < 0).length;
  const hot = [d3.max(Tn), d3.max(Tf)], fz = [freezing(Tn), freezing(Tf)];
  const dry = [d3.min(Pn), d3.min(Pf)], wet = [d3.max(Pn), d3.max(Pf)];
  // Rain counts as changed only if it moves 10% and at least 0.1 mm/day, so near-zero months don't trigger it.
  const moved = ([a, b]) => (Math.abs(b - a) >= 0.1 && Math.abs(b - a) >= 0.1 * a ? Math.sign(b - a) : 0);
  const rows = [
    [`Hottest month: ${fT(hot[0])} → <b>${fT(hot[1])}</b>`, hot[1] - hot[0] < 1 ? null : hot[1] >= 25
      ? 'More dangerous heat waves: more heat illness, especially for outdoor workers and older people, and higher cooling bills.'
      : 'Warmer summers and a longer growing season.'],
    fz[0] > 0 && [`Months below freezing: ${fz[0]} → <b>${fz[1]}</b>`, fz[1] < fz[0] ? 'Shorter winters: less snow and ice, and pests that cold used to kill off can survive.' : null],
    dry[0] + dry[1] >= 0.1 && [`Driest month: ${fR(dry[0])} → <b>${fR(dry[1])}</b>`, moved(dry) < 0 ? 'Drier dry season: more strain on water supplies and crops, and higher wildfire risk.' : null],
    [`Wettest month: ${fR(wet[0])} → <b>${fR(wet[1])}</b>`, moved(wet) > 0 ? 'Wetter rainy season, which usually comes with heavier downpours and more flooding.' : null],
  ].filter(Boolean);
  const end = novel ? 'No place on Earth has this climate today, so there is no town to learn from.'
    : km < 250 ? `The best match is still close to home: ${twinName}.`
    : `People ${twinName} live with this climate today.`;
  return `<b class="big">What changes in ${p.name}</b><div class="card-sub">2081–2100, ${SCEN_INFO[s].word} emissions</div>` +
    rows.map(([fact, so]) => `<div class="card-row">${fact}${so ? `<div class="card-so">${so}</div>` : ''}</div>`).join('') +
    `<div class="card-end">${end}</div><div class="card-note">Effects are the general ones IPCC AR6 links to each change, not a local forecast.</div>`;
}
const offGridMsg = p => `<b>${p.name}</b> is too far from our 2° land grid to match (small islands are not covered). Try a nearby mainland city.`;

function drawCity(animate = false) {
  const p = state.city, S = D.scenarios[state.cs], col = SCEN_INFO[state.cs].color;
  d3.selectAll('#city-scen-seg button').attr('aria-pressed', function () { return this.dataset.s === state.cs; });
  drawCompare(animate);
  const { home, offGrid, twin, km, novel, twinName } = twinFor(p, state.cs);
  if (offGrid) {
    d3.select('#city-summary').html(offGridMsg(p));
    ctx.arc.attr('d', null); ctx.pins.selectAll('g').remove(); ctx.cityPinData = null; ctx.cityKey = null;
    d3.selectAll('#city-T, #city-P').selectAll('path.city-line').attr('d', null);
    return;
  }

  const tNow = mean(D.present_clim.T[home.i]), tFut = mean(S.T[home.i]);
  const pNow = mean(D.present_clim.P[home.i]), pFut = mean(S.P[home.i]);
  const path = `<b>${SCEN_INFO[state.cs].word}</b> emissions`;
  const change = ` Its average temperature goes from ${fT(tNow)} to <b>${fT(tFut)}</b>, ` +
    `and yearly rainfall changes by <b>${d3.format('+.0%')(pFut / pNow - 1)}</b>.`;
  d3.select('#city-summary').html((novel
    ? `Under ${path}, no place on Earth today has a climate like <b>${p.name}</b>'s in 2081–2100. ` +
      `The closest is ${twinName}, ${fD(km)} away, and it is still a poor match.`
    : km < 250 // the twin is the home cell or its neighbor
      ? `Under ${path}, the best match for <b>${p.name}</b>’s 2081–2100 climate is still close to home: no other place on Earth today fits better.`
      : `Under ${path}, <b>${p.name}</b> in 2081–2100 would feel most like the area <b>${twinName}</b> does today, ` +
        `<b>${fD(km)}</b> away.`) + change +
    `<span class="cue">Hover or tap the colored pin to see what that means day to day.</span>`);
  ctx.cityCard = changeCard(p, home, state.cs, twinName, novel, km);

  const a = [home.lon, home.lat], b = [twin.lon, twin.lat];
  ctx.arcNovel = novel;
  ctx.arcDrawing = false;
  ctx.arc.interrupt().attr('d', geoPath({ type: 'LineString', coordinates: [a, b] })).attr('stroke', col).attr('stroke-dashoffset', null);
  ctx.cityPinData = [{ ll: a, label: p.name, fill: '#16150f' }, { ll: b, label: twinName.replace(/^(near|in) /, ''), fill: col }];
  ctx.cityFit = fitView([projection(a), projection(b)]);
  // New city or emissions path: reframe. Same pair (e.g. a unit switch): keep wherever the reader has panned.
  const key = `${p.name}|${p.country}|${state.cs}`, changed = key !== ctx.cityKey;
  ctx.cityKey = key;
  const svg = ctx.citySvg.interrupt();
  drawPins(ctx.pins, ctx.cityPinData, ctx.cityT);
  const twinPin = ctx.pins.selectAll('g').filter((d, i) => i === 1).interrupt().style('opacity', 1)
    .style('cursor', 'help').on('mousemove click', e => showTip(e, ctx.cityCard, col, true,
      // keep the home city's pin and label visible
      ctx.pins.selectAll('g').filter((d, i) => i === 0).selectAll('circle, text').nodes().map(n => n.getBoundingClientRect())))
    .on('mouseleave', () => tooltip.attr('hidden', true));
  if (changed && animate && !GT.REDUCE) {
    // Start close on the city, then pull back to fit the twin while the line draws out to it.
    svg.call(ctx.cityZoom.transform, fitView([projection(a)], 55, 28, 10));
    ctx.arcDrawing = true;
    const len = ctx.arc.node().getTotalLength();
    ctx.arc.attr('stroke-dasharray', `${len} ${len}`).attr('stroke-dashoffset', len)
      .transition().delay(250).duration(1500).ease(d3.easeCubicInOut).attr('stroke-dashoffset', 0)
      .on('end', () => { ctx.arcDrawing = false; ctx.arc.attr('stroke-dashoffset', null); styleCityArc(); });
    svg.transition().delay(250).duration(1500).call(ctx.cityZoom.transform, ctx.cityFit);
    twinPin.style('opacity', 0).transition().delay(1550).duration(250).style('opacity', 1);
  } else if (changed) {
    svg.call(ctx.cityZoom.transform, ctx.cityFit);
  } else {
    styleCityArc();
  }

  const series = v => {
    const cv = v === 'T' ? U().t : U().r;
    return [
      { key: `${p.name} today`, vals: D.present_clim[v][home.i].map(cv), stroke: '#7d7a70' },
      { key: `${p.name} 2081–2100`, vals: S[v][home.i].map(cv), stroke: col, width: 3 },
      { key: `${twinName.replace(/^(near|in) /, '')} today`, vals: D.present_clim[v][twin.i].map(cv), stroke: col, dash: '5 4' },
    ];
  };
  d3.select('#city-key').selectAll('span').data(series('T')).join(enter => {
    const k = enter.append('span'); k.append('i'); k.append('em'); return k;
  }).call(k => {
    k.select('i').style('border-top-color', d => d.stroke).style('border-top-style', d => d.dash ? 'dashed' : 'solid')
      .style('border-top-width', d => (d.width || 2) + 'px');
    k.select('em').text(d => d.key);
  });
  drawCityChart('#city-T', `Temperature (${U().T})`, series('T'), false);
  drawCityChart('#city-P', `Rainfall (${U().R})`, series('P'), true);
}

function drawCityChart(sel, title, series, fromZero) {
  const W = 420, H = 210, M = { t: 26, r: 12, b: 22, l: 36 };
  const svg = d3.select(sel).attr('viewBox', [0, 0, W, H]);
  const x = d3.scalePoint(d3.range(12), [M.l, W - M.r]);
  const ext = d3.extent(series.flatMap(s => s.vals));
  const y = d3.scaleLinear([fromZero ? 0 : ext[0], ext[1]], [H - M.b, M.t]).nice();
  svg.selectAll('text.ct').data([0]).join('text').attr('class', 'ct chart-title').attr('x', M.l).attr('y', 14).text(title);
  svg.selectAll('g.xa').data([0]).join('g').attr('class', 'xa axis').attr('transform', `translate(0,${H - M.b})`)
    .call(d3.axisBottom(x).tickFormat(i => MONTH_SHORT[i + 1]).tickSize(3)).call(g => g.select('.domain').remove());
  svg.selectAll('g.ya').data([0]).join('g').attr('class', 'ya axis').attr('transform', `translate(${M.l},0)`)
    .call(d3.axisLeft(y).ticks(4).tickSize(3)).call(g => g.select('.domain').remove());
  const line = d3.line().x((d, i) => x(i)).y(d => y(d)).curve(d3.curveMonotoneX);
  svg.selectAll('path.city-line').data(series, (d, i) => i).join('path').attr('class', 'city-line')
    .attr('stroke', d => d.stroke).attr('stroke-width', d => d.width || 2).attr('stroke-dasharray', d => d.dash || null)
    .transition().duration(450).attr('d', d => line(d.vals));
}

// ---------- section 4: climates with no match today ----------
function buildNovel() {
  ctx.novelCells = baseMap('#novel-map', 'novel-cell').cs
    .on('mousemove', (e, c) => {
      const S = D.scenarios[state.ns], tw = cells[S.twin[c.i]], novel = S.dist[c.i] > D.novel_threshold;
      showTip(e, `<b>${placeName(c).title}</b><br>` +
        (novel ? '<span class="big">No good match today</span><br>Closest: ' : 'Best match today: ') +
        `${placeName(tw).title}, ${fD(S.km[c.i])} away` +
        `<br>Typical monthly mismatch: ${d3.format('.1f')(U().dt(S.dist[c.i]))}${U().T}-equivalent`);
    })
    .on('mouseleave', () => tooltip.attr('hidden', true));
  d3.selectAll('#novel-scen-seg button').on('click', function () { state.ns = this.dataset.s; drawNovel(); });
  // Hottest value of each calendar month anywhere on land today, to say why novel climates are novel.
  ctx.tMax = d3.range(12).map(m => d3.max(D.present_clim.T, r => r[m]));
}

function drawNovel() {
  const S = D.scenarios[state.ns], thr = D.novel_threshold, col = SCEN_INFO[state.ns].color;
  d3.selectAll('#novel-scen-seg button').attr('aria-pressed', function () { return this.dataset.s === state.ns; });
  const isNovel = c => S.dist[c.i] > thr;
  ctx.novelCells.transition().duration(450).attr('fill', c => (isNovel(c) ? col : '#dcd9d0'));

  const nov = cells.filter(isNovel);
  const area = d3.sum(nov, c => c.w) / d3.sum(cells, c => c.w);
  const path = `<b>${SCEN_INFO[state.ns].word}</b> emissions`;
  let html;
  if (area < 0.005) {
    html = `Under ${path}, almost no land (<b>under 1%</b>) ends up with a climate that has no match somewhere on Earth today.`;
  } else {
    const trop = d3.sum(nov.filter(c => Math.abs(c.lat) < 23.5), c => c.w) / d3.sum(nov, c => c.w);
    const hot = nov.filter(c => S.T[c.i].some((t, m) => t > ctx.tMax[m])).length / nov.length;
    html = `Under ${path}, <b>${d3.format('.0%')(area)}</b> of land ends up with a climate unlike anywhere on Earth today. ` +
      `<b>${d3.format('.0%')(trop)}</b> of that is in the tropics` +
      (hot >= 0.5 ? `, and in <b>${d3.format('.0%')(hot)}</b> of it at least one month gets hotter than that month is anywhere on land today.` : '.');
  }
  d3.select('#novel-summary').html(html);
  d3.select('#novel-key').html(`<span><i class="swatch" style="background:${col}"></i><em>No good match today</em></span>` +
    `<span><i class="swatch" style="background:#dcd9d0"></i><em>Has a present-day match</em></span>`);
  d3.select('#novel-caption').text(`A place counts as having no good match when even its closest present-day match is off by more than ` +
    `${d3.format('.1f')(U().dt(thr))}${U().T}-equivalent in a typical month (a 10% rainfall difference counts like a ` +
    `${d3.format('.1f')(U().dt(1))}${U().T} temperature difference). Today, 95% of places can find a match at least that close, ` +
    `even ignoring everything within 500 km of them. Hover a cell for its closest match.`);
}

// Zoom transform that fits projected points with some margin; at least minW × minH map units stay in view.
function fitView(pts, minW = 170, minH = 85, kMax = 8) {
  const [x0, x1] = d3.extent(pts, p => p[0]), [y0, y1] = d3.extent(pts, p => p[1]);
  const k = Math.max(1, Math.min(kMax, MW / (Math.max(x1 - x0, minW) * 1.5), MH / (Math.max(y1 - y0, minH) * 1.5)));
  const tx = Math.min(0, Math.max(MW - k * MW, MW / 2 - k * (x0 + x1) / 2));
  const ty = Math.min(0, Math.max(MH - k * MH, MH / 2 - k * (y0 + y1) / 2));
  return d3.zoomIdentity.translate(tx, ty).scale(k);
}

// ---------- section 5: the same city under all three emissions paths ----------
function drawCompare(animate = false) {
  const p = state.city, rows = SCEN.map(s => twinFor(p, s));
  d3.select('#cmp-city').text(p.name);
  if (rows[0].offGrid) {
    d3.select('#cmp-summary').html(offGridMsg(p));
    d3.select('#takeaway').html('');
    ctx.cmpArcs.selectAll('path').remove(); ctx.cmpPins.selectAll('g').remove(); d3.select('#cmp-tiles').selectAll('div').remove();
    ctx.cmpPinData = null; ctx.cmpKey = null;
    return;
  }
  const [lo, , hi] = rows, homeLL = [rows[0].home.lon, rows[0].home.lat];
  const near = r => r.km < 250; // about one 2° cell: the twin is effectively home
  const far = r => r.novel ? 'no good match anywhere on Earth today'
    : near(r) ? 'a climate that stays close to home' : `a climate twin <b>${fD(r.km)}</b> away`;
  d3.select('#cmp-summary').html(`For <b>${p.name}</b>, the emissions path is the difference between ${far(lo)} ` +
    `under low emissions and ${far(hi)} under high emissions.`);
  // Closing takeaway, in the reader's own city: warming and distance under the two ends of the range.
  const warm = r => fdT(mean(D.scenarios[r.s].T[r.home.i]) - mean(D.present_clim.T[r.home.i]));
  d3.select('#takeaway').html(`For <b>${p.name}</b>, low emissions mean <b>${warm(lo)}</b> and ${far(lo)}. ` +
    `High emissions mean <b>${warm(hi)}</b> and ${far(hi)}.`);

  // Draw high first so the low-emissions arc sits on top.
  ctx.cmpArcs.selectAll('path').data([...rows].reverse(), r => r.s).join('path').attr('class', 'twin-arc')
    .attr('stroke', r => SCEN_INFO[r.s].color).attr('stroke-dasharray', r => r.novel ? '5 4' : null)
    .attr('d', r => geoPath({ type: 'LineString', coordinates: [homeLL, [r.twin.lon, r.twin.lat]] }));
  // Zoom to fit the city and its twins, so nearby twins don't pile up (at least ~1/5 of the map stays in view).
  // One pin per distinct twin cell, labeled with its scenarios and place; twins at home are named on the home pin.
  const words = rs => rs.map(r => SCEN_INFO[r.s].Word).join(', ');
  const atHome = rows.filter(r => r.twin.i === r.home.i);
  ctx.cmpPinData = [{ ll: homeLL, label: p.name + (atHome.length ? ` (${words(atHome)})` : ''), fill: '#16150f' },
    ...d3.groups(rows.filter(r => r.twin.i !== r.home.i), r => r.twin.i).map(([, rs]) =>
      ({ ll: [rs[0].twin.lon, rs[0].twin.lat], label: `${words(rs)}: ${rs[0].twinName.replace(/^(near|in) /, '')}`,
         fill: SCEN_INFO[rs[rs.length - 1].s].color }))];
  ctx.cmpFit = fitView([homeLL, ...rows.map(r => [r.twin.lon, r.twin.lat])].map(pt => projection(pt)));
  // New city: glide to fit it and its twins. Same city (scenario or unit switch): keep the reader's view.
  const key = `${p.name}|${p.country}`;
  if (key !== ctx.cmpKey) {
    ctx.cmpKey = key;
    const svg = ctx.cmpSvg.interrupt();
    (animate && !GT.REDUCE ? svg.transition().duration(800).ease(d3.easeCubicInOut) : svg).call(ctx.cmpZoom.transform, ctx.cmpFit);
  }
  drawPins(ctx.cmpPins, ctx.cmpPinData, ctx.cmpT);

  const tNow = mean(D.present_clim.T[rows[0].home.i]);
  const t = d3.select('#cmp-tiles').selectAll('div.tile').data(rows, r => r.s).join(enter => {
    const d = enter.append('div').attr('class', 'tile'); d.append('div').attr('class', 'num'); d.append('div').attr('class', 'lab'); return d;
  }).style('border-top-color', r => SCEN_INFO[r.s].color);
  t.select('.num').text(r => fD(r.km));
  t.select('.lab').html(r => `<b>${SCEN_INFO[r.s].Word} emissions</b> (${SCEN_INFO[r.s].code}): ` +
    `${fdT(mean(D.scenarios[r.s].T[r.home.i]) - tNow)}, ` +
    (r.novel ? `no good match today (closest ${r.twinName})` : near(r) ? 'stays close to home' : `feels like ${r.twinName} today`));
}