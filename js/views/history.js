// View: History. How the account grew over time, what was really earned between snapshots, and how well the income
// model matches it. Rendering only: records, thinning, intervals, calibration and the findings' wording come from
// engine/history.js; storage from core/historyStore.js. The arithmetic here is presentation (chart scales, shares of a
// total, durations and dates as text).
// Settings in ctx.state: metric ('sp' | 'coins' | 'income': what the chart shows), selected (start time of the table
// row whose details are open), open { key: bool } (expanded sections), intervals (table memory), message (the result
// of the last import, shown once), confirmClear (bool: the clear button was pressed once).
import { h, page, card, note, badge, dataTable, kv, fmt } from './ui.js';
import * as H from '../engine/history.js';
import { historyStore } from '../core/historyStore.js';
import { decodeSave } from '../core/api.js';
import { indexSave } from '../core/game.js';

const TITLE = 'History';
const LEAD = 'How your account grew, what you really earned between saves, and how well the app\'s income model matches it.';

// Chart colours: two categorical slots checked against this app's panel colour (#1a1d26) for contrast and for
// colour-blind separation. Text never takes these colours; it stays in the app's text colours.
const SERIES = ['#338ced', '#e76624'];
const CHART = { width: 900, height: 300, left: 58, right: 168, top: 16, bottom: 34 };
const KIND_BADGE = { offline: 'info', active: 'good', rage: 'bad', minigames: 'accent', mixed: '', idle: '', ultraAscension: 'warn', break: 'warn' };
const QUALITY_BADGE = { good: ['good sample', 'good'], fair: ['fair sample', 'info'], weak: ['first hint', 'warn'], none: ['no data', ''] };
const SOUL_PARTS = { kills: 'Normal kills', giants: 'Giants', rage: 'Rage Mode', offline: 'Offline kills', chestHunt: 'Chest Hunt', ascendingHeights: 'Ascending Heights', grappleRun: 'Grapple Run' };
const COIN_PARTS = { passive: 'CpS while playing', kills: 'Pick-ups and kill coins', rage: 'Rage Mode', lucky: 'Lucky Coins', extreme: 'Extreme Coins', chestHunt: 'Chest Hunt', ascendingHeights: 'Ascending Heights',
  grappleRun: 'Grapple Run', offline: 'Offline' };

/** A note whose title takes the tone's colour (with the coloured edge); the sentence below stays in the normal text colour. */
const say = (tone, title, text, after = null) => note([h('strong', null, title), after, h('div', { style: { color: 'var(--text)' } }, text)], tone);
const small = (...c) => h('div', { class: 'muted', style: { fontSize: '12px' } }, c);
const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;
const clock = unix => new Date(unix * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const hour = unix => new Date(unix * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const sameDay = (a, b) => new Date(a * 1000).toDateString() === new Date(b * 1000).toDateString();
const range = (from, to) => (sameDay(from, to) ? `${clock(from)} – ${hour(to)}` : `${clock(from)} – ${clock(to)}`);
function duration(s) {
  if (!(s >= 0)) return '-';
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 2 * 86400) return `${(s / 3600).toFixed(1).replace(/\.0$/, '')} h`;
  return `${(s / 86400).toFixed(1).replace(/\.0$/, '')} days`;
}
/** A ratio as text: ×1.04, ×36, ×2,754, ×9.4e6, ×0.003. */
const times = f => (f == null ? '-' : f >= 1e5 ? `×${f.toExponential(1).replace('e+', 'e')}` : f >= 10 ? `×${fmt(Math.round(f))}` : f >= 0.1 ? `×${f.toFixed(2)}` : `×${Number(f.toPrecision(1))}`);
/** Axis label of a round number: 20,000 or 2e16. */
const tickLabel = v => (Math.abs(v) >= 1e6 ? `${Number((v / 10 ** Math.floor(Math.log10(Math.abs(v)))).toPrecision(3))}e${Math.floor(Math.log10(Math.abs(v)))}` : fmt(v));

/** An expander remembered in ctx.state.open; a function in `body` is only called while it is open. */
function fold(ctx, key, summary, ...body) {
  const mem = (ctx.state.open ??= {}), isOpen = !!mem[key];
  return h('details', { open: isOpen, ontoggle: e => { if (e.target.open !== isOpen) { mem[key] = e.target.open; ctx.rerender(); } } },
    h('summary', null, summary), isOpen ? h('div', { style: { marginTop: '10px' } }, body.map(b => (typeof b === 'function' ? b() : b))) : null);
}

// ---------------------------------------------------------------------------------------------------------------
// Chart: lines over time, one y axis, labels at the line ends, crosshair read-out, table twin
// ---------------------------------------------------------------------------------------------------------------

const NS = 'http://www.w3.org/2000/svg';
function s(tag, attrs, ...children) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs ?? {})) if (v != null && v !== false) el.setAttribute(k, v);
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

/** Tick times: a step of whole minutes, hours or days that gives about five labels. */
function timeTicks(from, to) {
  const steps = [300, 900, 1800, 3600, 2 * 3600, 6 * 3600, 12 * 3600, 86400, 2 * 86400, 7 * 86400, 30 * 86400, 90 * 86400, 365 * 86400];
  const step = steps.find(x => (to - from) / x <= 6) ?? steps[steps.length - 1], out = [];
  const zone = new Date(from * 1000).getTimezoneOffset() * 60;                 // align to local midnight
  for (let t = Math.ceil((from - zone) / step) * step + zone; t <= to; t += step) out.push(t);
  const label = t => (step >= 86400 ? new Date(t * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
    : to - from > 86400 ? clock(t) : hour(t));
  return out.map(t => ({ t, label: label(t) }));
}

/** Value axis: logarithmic when the values span two orders of magnitude or more, otherwise linear from a round floor. */
function valueScale(values, top, bottom) {
  const positive = values.filter(v => v > 0), min = Math.min(...positive), max = Math.max(...positive);
  if (!positive.length) return null;
  if (max / min >= 100) {
    const lo = Math.floor(Math.log10(min)), hi = Math.max(lo + 1, Math.ceil(Math.log10(max))), every = Math.max(1, Math.ceil((hi - lo) / 6));
    const ticks = [];
    for (let e = lo; e <= hi; e += every) ticks.push({ v: 10 ** e, label: `1e${e}` });
    return { log: true, y: v => bottom - (Math.log10(Math.max(v, 10 ** lo)) - lo) / (hi - lo) * (bottom - top), ticks };
  }
  // linear: round steps of 1, 2 or 5 times a power of ten, about five of them
  const spread = max - min || max || 1, rough = spread / 4, power = 10 ** Math.floor(Math.log10(rough)), step = [1, 2, 5, 10].map(k => k * power).find(k => k >= rough);
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step || step, ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push({ v, label: tickLabel(v) });
  return { log: false, y: v => bottom - (v - lo) / (hi - lo) * (bottom - top), ticks };
}

/**
 * @param {{title: string, unit: string, series: {name: string, step?: boolean, points: {t: number, v: number, run?: number}[]}[],
 *          marks?: {time: number, kind: string, count: number}[]}} spec
 */
function lineChart(ctx, spec) {
  const series = spec.series.map((x, i) => ({ ...x, color: SERIES[i], points: x.points.filter(p => p.v > 0 && Number.isFinite(p.v)) })).filter(x => x.points.length);
  const all = series.flatMap(x => x.points);
  if (all.length < 2) return h('div', { class: 'empty' }, 'Not enough snapshots to draw this yet.');
  const C = CHART, plot = { left: C.left, right: C.width - C.right, top: C.top, bottom: C.height - C.bottom };
  const t0 = Math.min(...all.map(p => p.t)), t1 = Math.max(...all.map(p => p.t));
  const x = t => plot.left + (t1 > t0 ? (t - t0) / (t1 - t0) : 0.5) * (plot.right - plot.left);
  const scale = valueScale(all.map(p => p.v), plot.top + 6, plot.bottom), y = scale.y;
  const svg = s('svg', { viewBox: `0 0 ${C.width} ${C.height}`, role: 'img', tabindex: 0, style: 'width:100%;height:auto;display:block;outline-offset:2px',
    'aria-label': `${spec.title}, ${clock(t0)} to ${clock(t1)}. ${series.map(x => `${x.name}: from ${fmt(x.points[0].v)} to ${fmt(x.points[x.points.length - 1].v)} ${spec.unit}`).join('. ')}. ${scale.log ? 'Logarithmic scale.' : ''} The table below the chart lists every value.` });
  // grid and axes: solid hairlines one step off the panel
  for (const tick of scale.ticks) {
    svg.append(s('line', { x1: plot.left, x2: plot.right, y1: y(tick.v), y2: y(tick.v), stroke: 'var(--line)', 'stroke-width': 1 }),
      s('text', { x: plot.left - 8, y: y(tick.v) + 4, 'text-anchor': 'end', fill: 'var(--muted)', 'font-size': 12, style: 'font-variant-numeric:tabular-nums' }, tick.label));
  }
  for (const tick of timeTicks(t0, t1)) {
    svg.append(s('line', { x1: x(tick.t), x2: x(tick.t), y1: plot.bottom, y2: plot.bottom + 4, stroke: 'var(--line)', 'stroke-width': 1 }),
      s('text', { x: x(tick.t), y: plot.bottom + 19, 'text-anchor': 'middle', fill: 'var(--muted)', 'font-size': 12 }, tick.label));
  }
  // ascensions: short ticks standing on the time axis
  const marks = (spec.marks ?? []).filter(m => m.time >= t0 && m.time <= t1);
  for (const m of marks) {
    const ultra = m.kind === 'ultraAscension';
    svg.append(s('line', { x1: x(m.time), x2: x(m.time), y1: plot.bottom - (ultra ? 16 : 9), y2: plot.bottom, stroke: 'var(--muted)', 'stroke-width': ultra ? 2 : 1.5 },
      s('title', null, `${ultra ? 'Ultra Ascension' : m.count === 1 ? 'Ascension' : `${m.count} ascensions`} before ${clock(m.time)}`)));
  }
  // lines: one path per stretch without a break
  const ends = [];
  for (const line of series) {
    const runs = new Map();
    for (const p of line.points) { const k = p.run ?? 0; if (!runs.has(k)) runs.set(k, []); runs.get(k).push(p); }
    for (const pts of runs.values()) {
      let d = '';
      pts.forEach((p, i) => {
        if (i === 0) d += `M${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`;
        else if (line.step) d += `H${x(p.t).toFixed(1)}V${y(p.v).toFixed(1)}`;
        else d += `L${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`;
      });
      svg.append(s('path', { d, fill: 'none', stroke: line.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
      if (pts.length === 1) svg.append(s('circle', { cx: x(pts[0].t), cy: y(pts[0].v), r: 3, fill: line.color }));
    }
    const last = line.points[line.points.length - 1];
    ends.push({ line, last, y: y(last.v), labelY: y(last.v) });
  }
  // end labels, moved apart when the lines end close together (a thin leader keeps them attached)
  ends.sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) if (ends[i].labelY - ends[i - 1].labelY < 30) ends[i].labelY = ends[i - 1].labelY + 30;
  const overflow = Math.max(0, (ends[ends.length - 1]?.labelY ?? 0) + 16 - plot.bottom);
  for (const e of ends) {
    e.labelY = Math.max(plot.top + 6, e.labelY - overflow);
    const ex = x(e.last.t);
    if (Math.abs(e.labelY - e.y) > 3) svg.append(s('line', { x1: ex + 6, y1: e.y, x2: ex + 14, y2: e.labelY - 2, stroke: 'var(--muted)', 'stroke-width': 1 }));
    svg.append(s('circle', { cx: ex, cy: e.y, r: 5, fill: e.line.color, stroke: 'var(--panel)', 'stroke-width': 2 }),
      s('text', { x: ex + 16, y: e.labelY, fill: 'var(--text)', 'font-size': 13, 'font-weight': 600 }, fmt(e.last.v)),
      s('text', { x: ex + 16, y: e.labelY + 14, fill: 'var(--muted)', 'font-size': 12 }, e.line.name));
  }
  // crosshair and read-out: the pointer (or the arrow keys) picks the nearest snapshot in time; every series is listed
  const stops = [...new Set(all.map(p => p.t))].sort((a, b) => a - b);
  const hair = s('line', { y1: plot.top, y2: plot.bottom, stroke: 'var(--muted)', 'stroke-width': 1, visibility: 'hidden' });
  const dots = series.map(line => s('circle', { r: 5, fill: line.color, stroke: 'var(--panel)', 'stroke-width': 2, visibility: 'hidden' }));
  svg.append(hair, ...dots);
  const tip = h('div', { style: { position: 'absolute', display: 'none', pointerEvents: 'none', background: 'var(--panel2)', border: '1px solid var(--line)', borderRadius: '6px',
    padding: '6px 9px', fontSize: '12px', whiteSpace: 'nowrap', zIndex: 5, boxShadow: '0 4px 14px rgba(0,0,0,.35)' } });
  const valueAt = (line, t) => {
    let best = null;
    for (const p of line.points) { if (p.t > t) break; best = p; }
    return line.step ? best : line.points.reduce((a, p) => (a == null || Math.abs(p.t - t) < Math.abs(a.t - t) ? p : a), null);
  };
  let at = -1;
  const show = index => {
    at = Math.max(0, Math.min(stops.length - 1, index));
    const t = stops[at], px = x(t);
    hair.setAttribute('x1', px); hair.setAttribute('x2', px); hair.setAttribute('visibility', 'visible');
    const rows = [h('div', { class: 'muted' }, clock(t))];
    series.forEach((line, i) => {
      const p = valueAt(line, t);
      dots[i].setAttribute('visibility', p ? 'visible' : 'hidden');
      if (!p) return;
      dots[i].setAttribute('cx', line.step ? px : x(p.t)); dots[i].setAttribute('cy', y(p.v));
      rows.push(h('div', null, h('span', { style: { display: 'inline-block', width: '12px', height: '2px', background: line.color, verticalAlign: 'middle', marginRight: '6px' } }),
        h('strong', null, fmt(p.v)), h('span', { class: 'muted' }, ` ${line.name}`)));
    });
    tip.replaceChildren(...rows);
    tip.style.display = 'block';
    const box = svg.getBoundingClientRect(), k = box.width / C.width, left = px * k;
    tip.style.top = `${plot.top * k + 4}px`;
    if (left > box.width * 0.55) { tip.style.left = ''; tip.style.right = `${box.width - left + 12}px`; } else { tip.style.right = ''; tip.style.left = `${left + 12}px`; }
  };
  const hide = () => { at = -1; hair.setAttribute('visibility', 'hidden'); for (const d of dots) d.setAttribute('visibility', 'hidden'); tip.style.display = 'none'; };
  svg.addEventListener('pointermove', e => {
    const box = svg.getBoundingClientRect(), t = t0 + ((e.clientX - box.left) / box.width * C.width - plot.left) / (plot.right - plot.left) * (t1 - t0);
    let best = 0;
    stops.forEach((v, i) => { if (Math.abs(v - t) < Math.abs(stops[best] - t)) best = i; });
    show(best);
  });
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', e => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); show(at < 0 ? stops.length - 1 : at + (e.key === 'ArrowRight' ? 1 : -1)); }
    else if (e.key === 'Escape') hide();
  });
  // the same data as a table
  const table = () => h('div', { class: 'table-wrap', style: { maxHeight: '260px' } }, h('table', { class: 'data' },
    h('thead', null, h('tr', null, h('th', null, 'Time'), series.map(line => h('th', { class: 'num' }, `${line.name} (${spec.unit})`)))),
    h('tbody', null, [...stops].reverse().map(t => h('tr', null, h('td', null, clock(t)),
      series.map(line => { const p = line.step ? valueAt(line, t) : line.points.find(q => q.t === t); return h('td', { class: 'num' }, p ? fmt(p.v) : ''); }))))));
  return h('div', null,
    h('div', { style: { position: 'relative' } }, svg, tip),
    small(scale.log ? 'Logarithmic scale: each line of the grid is a power of ten. ' : null,
      marks.length ? 'Ticks standing on the time axis mark ascensions. ' : null, 'Point at the chart, or focus it and use the arrow keys, to read values.'),
    h('div', { style: { marginTop: '6px' } }, fold(ctx, `table:${spec.id}`, 'Show these values as a table', table)));
}

const METRICS = [
  { id: 'sp', label: 'Slayer Points' },
  { id: 'coins', label: 'Coins' },
  { id: 'income', label: 'Souls per second' },
];

function growthCard(ctx, A) {
  const st = ctx.state, metric = METRICS.some(m => m.id === st.metric) ? st.metric : 'sp', P = A.timeline.points;
  let spec;
  if (metric === 'sp') {
    spec = { id: 'sp', title: 'Slayer Points over time', unit: 'Slayer Points', marks: A.timeline.marks, series: [
      { name: 'Total (claimed + pending)', points: P.map(p => ({ t: p.time, v: p.sp, run: p.run })) },
      { name: 'Claimed', step: true, points: P.map(p => ({ t: p.time, v: p.totalSP, run: p.run })) }] };
  } else if (metric === 'coins') {
    spec = { id: 'coins', title: 'Lifetime Coins over time', unit: 'Coins', marks: A.timeline.marks, series: [
      { name: 'Lifetime Coins', points: P.map(p => ({ t: p.time, v: p.lifetimeCoins, run: p.run })) }] };
  } else {
    // measured: one flat step per row of the table (the mean of that stretch); model: what other screens assumed at each snapshot
    const measured = [];
    for (const e of A.episodes) if (e.measured?.soulsPerSecond > 0) measured.push({ t: e.from, v: e.measured.soulsPerSecond }, { t: e.to, v: e.measured.soulsPerSecond });
    spec = { id: 'income', title: 'Souls per second: measured against the model', unit: 'souls per second', marks: A.timeline.marks, series: [
      { name: 'Measured', points: measured },
      { name: 'Model, active play', points: P.filter(p => p.modelSouls > 0).map(p => ({ t: p.time, v: p.modelSouls, run: p.run })) }] };
  }
  const what = { sp: 'Total is what your souls have bought in this Ultra Ascension; Claimed steps up at each ascension.',
    coins: 'The game\'s Lifetime Coins counter: everything you ever earned, whatever you spent.',
    income: 'Measured is everything the game paid, averaged over each stretch of the table below. The model line is the active-play estimate other screens use.' }[metric];
  return card('Growth',
    h('div', { class: 'row', style: { marginBottom: '8px' } }, METRICS.map(m => h('button', { class: `small ${m.id === metric ? 'active' : ''}`, 'aria-pressed': String(m.id === metric),
      onclick: () => { st.metric = m.id; ctx.rerender(); } }, m.label))),
    lineChart(ctx, spec), small(what));
}

// ---------------------------------------------------------------------------------------------------------------
// Findings, intervals, calibration
// ---------------------------------------------------------------------------------------------------------------

function findingsBlock(A) {
  return A.findings.map(f => say(f.tone === 'info' ? '' : f.tone, f.title, f.text, f.from ? h('span', { class: 'muted' }, ` · ${range(f.from, f.to)}`) : null));
}

function happened(e) {
  const c = e.counters, parts = [];
  if (c.enemiesSlayed > 0) parts.push(plural(c.enemiesSlayed, 'kill', 'kills'));
  if (c.idleKills > 0) parts.push(plural(c.idleKills, 'offline kill', 'offline kills'));
  if (c.rageModes > 0) parts.push(`${fmt(c.rageModes)} Rage`);
  if (c.chestHunts > 0) parts.push(plural(c.chestHunts, 'Chest Hunt', 'Chest Hunts'));
  if (c.ascendingHeights > 0) parts.push(`${fmt(c.ascendingHeights)} Ascending Heights`);
  if (c.grappleRuns > 0) parts.push(plural(c.grappleRuns, 'Grapple Run', 'Grapple Runs'));
  if (c.bonusStages > 0) parts.push(plural(c.bonusStages, 'Bonus Stage', 'Bonus Stages'));
  if (c.ascensions > 0) parts.push(plural(c.ascensions, 'ascension', 'ascensions'));
  return parts.join(' · ') || (e.status === 'break' ? '' : 'nothing counted');
}

function ratioCell(e, key) {
  if (e.status !== 'ok' || !e.predicted) return h('span', { class: 'muted' }, '-');
  const r = e.ratio[key], P = e.predicted[key];
  if (r == null) return h('span', { class: 'muted' }, '-');
  const measured = e.measured[key], band = P.high > P.low * 1.05 && P.low > 0 ? `${times(measured / P.high)} to ${times(measured / P.low)}` : null;
  return [h('span', { class: e.calibrates ? '' : 'muted' }, band ?? times(r)), key === 'souls' && !e.calibrates ? small('not used') : null];
}

function intervalDetails(e) {
  const share = (parts, labels) => {
    const total = Object.values(parts).reduce((a, b) => a + b, 0);
    return kv(Object.entries(parts).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([k, v]) => [labels[k] ?? k, `${fmt(v)} (${(v / total * 100).toFixed(v / total < 0.1 ? 1 : 0)}%)`]));
  };
  const rows = [
    ['Length', `${duration(e.seconds)}${e.intervals > 1 ? `, ${e.intervals} snapshots apart` : ''}`],
    e.offlineSeconds != null ? ['Time split (estimate)', `${duration(e.offlineSeconds)} closed · ${duration(e.onlineSeconds)} open, of which about ${duration(e.rageSeconds)} in Rage`] : null,
    e.measured ? ['Measured', `${fmt(e.measured.souls)} souls (${fmt(e.measured.slayerPoints)} Slayer Points)${e.measured.coins != null ? ` · ${fmt(e.measured.coins)} Coins` : ''}`] : null,
    e.predicted ? ['Model for the same events', `${fmt(e.predicted.souls.total)} souls${e.predicted.souls.high > e.predicted.souls.low * 1.05 ? ` (${fmt(e.predicted.souls.low)} to ${fmt(e.predicted.souls.high)} with the values of the first and of the last snapshot)` : ''} · ${fmt(e.predicted.coins.total)} Coins`] : null,
    e.headline && e.measured ? ['Pace', `${fmt(e.measured.soulsPerSecond)} souls per second measured over the whole stretch; other screens assumed ${fmt(e.headline.soulsPerSecond)} for active play`] : null,
    e.unmodelled.includes('bonusStages') ? ['Not in the model', 'Bonus Stage rewards (and always: minions, quests, daily bonuses)'] : null,
  ];
  return card(`${H.KIND_LABEL[e.kind] ?? e.kind} · ${range(e.from, e.to)}`,
    kv(rows),
    e.status === 'ok' && !e.calibrates && e.why.length ? say('warn', 'Measured, but not used to check the model', e.why.join(' ')) : null,
    e.status === 'break' ? say('warn', 'Nothing is measured across this point', e.reason) : null,
    e.predicted?.souls.total > 0 ? h('div', { class: 'grid c2', style: { marginTop: '10px' } },
      h('div', null, h('h3', null, 'Where the model expects the souls'), share(e.predicted.souls.parts, SOUL_PARTS)),
      e.predicted.coins.total > 0 ? h('div', null, h('h3', null, 'Where the model expects the coins'), share(e.predicted.coins.parts, COIN_PARTS)) : null) : null);
}

function intervalsCard(ctx, A) {
  const st = ctx.state, rows = A.episodes, selected = rows.find(e => e.from === st.selected) ?? null;
  const table = dataTable([
    { key: 'from', title: 'When', value: e => e.from, render: e => [h('div', { class: e === selected ? 'accent' : '' }, e === selected ? '▾ ' : '', range(e.from, e.to)), small(duration(e.seconds))] },
    { key: 'kind', title: 'What happened', value: e => H.KIND_LABEL[e.kind] ?? e.kind, render: e => [badge(H.KIND_LABEL[e.kind] ?? e.kind, KIND_BADGE[e.kind] ?? ''), small(happened(e))] },
    { key: 'souls', title: 'Souls / s', num: true, value: e => e.measured?.soulsPerSecond ?? null, render: e => (e.measured ? fmt(e.measured.soulsPerSecond) : h('span', { class: 'muted' }, 'not measured')) },
    { key: 'soulsRatio', title: 'Souls vs model', num: true, value: e => e.ratio.souls, render: e => ratioCell(e, 'souls') },
    { key: 'coins', title: 'Coins / s', num: true, value: e => e.measured?.coinsPerSecond ?? null, render: e => (e.measured?.coinsPerSecond != null ? fmt(e.measured.coinsPerSecond) : h('span', { class: 'muted' }, '-')) },
    { key: 'coinsRatio', title: 'Coins vs model', num: true, value: e => e.ratio.coins, render: e => ratioCell(e, 'coins') },
  ], rows, { ctx, stateKey: 'intervals', sort: { key: 'from', dir: 'desc' }, limit: 30, emptyText: 'No intervals yet.',
    onRow: e => { st.selected = st.selected === e.from ? null : e.from; ctx.rerender(); } });
  return h('div', null, h('h2', null, 'What happened between snapshots'),
    h('p', { class: 'muted', style: { margin: '0 0 8px', maxWidth: '100ch' } },
      'Each stretch is named after the part of the model that carries most of its expected souls. "vs model" is what you earned divided by what the model expects for the same kills, Rage uses, minigames and time away: ×2 means twice the model. A range means the model itself changed inside the stretch. Click a row for the breakdown.'),
    table, selected ? intervalDetails(selected) : null);
}

function calibrationFold(ctx, A) {
  const K = A.calibration.byKind;
  const cell = F => (F.factor == null ? h('span', { class: 'muted' }, 'no clean interval yet')
    : [h('strong', null, times(F.factor)), ' ', badge(...QUALITY_BADGE[F.quality]), small(`${plural(F.n, 'interval', 'intervals')}, ${duration(F.seconds)}${F.n > 1 ? `, from ${times(F.low)} to ${times(F.high)}` : ''}`)]);
  const table = () => h('div', null,
    h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
      h('thead', null, h('tr', null, h('th', null, 'Kind of play'), h('th', null, 'Souls: measured ÷ model'), h('th', null, 'Coins: measured ÷ model'))),
      h('tbody', null, H.KINDS.map(kind => h('tr', null, h('td', null, H.KIND_LABEL[kind]), h('td', null, cell(K[kind].souls)), h('td', null, cell(K[kind].coins))))))),
    kv([
      ['Intervals used', `${fmt(A.calibration.used)} of ${fmt(A.calibration.used + A.calibration.skipped)} measured (the rest contain an ascension, are too short, or the model changed inside them)`],
      ['Souls-per-kill correction', `${times(A.calibration.soulsPerKill.value)}: ${A.calibration.soulsPerKill.basis}`],
      A.observed ? ['Measured income right now', `${fmt(A.observed.soulsPerSecond)} souls per second${A.observed.coinsPerSecond ? ` · ${fmt(A.observed.coinsPerSecond)} Coins per second` : ''}, over the last ${duration(A.observed.seconds)}`] : null,
    ]),
    small('Above ×1 you earn more than the model shows, below ×1 less. Souls use the middle value of the intervals, so one lucky Random Event does not move it; coins come in rare large payouts, so they use the total.'));
  return fold(ctx, 'calibration', 'How well the model matches, by kind of play', table);
}

// ---------------------------------------------------------------------------------------------------------------
// Data: where the history lives, export / import / clear, snapshots from other save files
// ---------------------------------------------------------------------------------------------------------------

function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = h('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function pickFiles(accept, multiple) {
  return new Promise(resolve => {
    const input = h('input', { type: 'file', accept, multiple });
    input.addEventListener('change', () => resolve([...(input.files ?? [])]), { once: true });
    input.addEventListener('cancel', () => resolve([]), { once: true });
    input.click();
  });
}

function dataCard(ctx, store, acct, count) {
  const st = ctx.state, info = store.info();
  const tell = (text, kind = '') => { st.message = { text, kind }; st.confirmClear = false; ctx.rerender(); };
  const importFile = async () => {
    const [file] = await pickFiles('.json,application/json', false);
    if (!file) return;
    try {
      const r = store.importText(await file.text());
      tell(`${plural(r.added, 'snapshot', 'snapshots')} added from ${file.name}${r.rejected ? `, ${fmt(r.rejected)} unreadable entries skipped` : ''}.`, 'good');
    } catch (e) { tell(e.message, 'bad'); }
  };
  // Other save files (the game leaves backups next to savedata.sav) become snapshots without replacing the save on screen.
  const addSaves = async () => {
    const files = await pickFiles('.sav', true);
    if (!files.length) return;
    let added = 0, failed = 0, foreign = 0;
    for (const file of files) {
      try {
        if (file.size > 20_000_000) throw new Error('too large');
        const record = H.capture(ctx.game, indexSave(decodeSave(await file.arrayBuffer())));
        if (!record) throw new Error('no date');
        if (record.acct !== acct) foreign += 1;
        added += store.add([record]).added;
      } catch { failed += 1; }
    }
    tell(`${plural(added, 'snapshot', 'snapshots')} added from ${plural(files.length, 'save file', 'save files')}${failed ? `; ${fmt(failed)} could not be read` : ''}${foreign ? `; ${fmt(foreign)} belong to another account and are kept apart` : ''}.`, failed && !added ? 'bad' : 'good');
  };
  const where = !info.persistent ? 'This browser refuses to store data, so the history lasts only until the page is closed.'
    : info.server === 'on' ? 'Kept in this browser and in history/history.json next to the app, so it survives clearing the browser.'
      : 'Kept in this browser only. Export a file now and then if you want a backup.';
  const message = st.message;
  st.message = null;
  return card('Your history data',
    h('p', { style: { margin: '0 0 10px' } }, `${plural(count, 'snapshot', 'snapshots')} of this account. `, where,
      ' A snapshot holds totals and counters (Slayer Points, coins, kills, minigames) and the model\'s figures at that moment; never the save itself and nothing that identifies your account.'),
    info.server === 'error' ? note(`The copy on disk could not be updated (${info.serverError}). The history in the browser is unaffected.`, 'warn') : null,
    message ? note(message.text, message.kind) : null,
    h('div', { class: 'row' },
      h('button', { onclick: () => download(`idle-slayer-history-${new Date().toISOString().slice(0, 10)}.json`, store.exportText()), disabled: !info.count }, 'Export to a file'),
      h('button', { onclick: importFile }, 'Import a file…'),
      h('button', { onclick: addSaves, title: 'Each file becomes one snapshot; the save on screen stays as it is' }, 'Add snapshots from other save files…'),
      h('span', { class: 'spacer' }),
      st.confirmClear
        ? [h('span', { class: 'warn' }, 'Delete every snapshot of this account? This cannot be undone.'),
          h('button', { onclick: async () => { st.confirmClear = false; await store.clear(acct); tell('The history of this account was deleted.'); } }, 'Yes, delete'),
          h('button', { onclick: () => { st.confirmClear = false; ctx.rerender(); } }, 'Keep it')]
        : h('button', { onclick: () => { st.confirmClear = true; ctx.rerender(); }, disabled: !count }, 'Clear history')),
    small('The game keeps older saves next to savedata.sav (backup.sav, before-cloud-sync.sav): adding them fills in the past.'));
}

// ---------------------------------------------------------------------------------------------------------------

let redraw = null, subscribed = false, recording = false;

export default {
  id: 'history', title: TITLE,
  render(ctx) {
    const store = historyStore();
    // one subscription for the life of the page: a change made elsewhere (the copy on disk arriving, another tab) redraws this screen
    redraw = ctx.rerender;
    if (!subscribed) { subscribed = true; store.subscribe(() => { if (!recording) setTimeout(() => { if (location.hash === '#history') redraw?.(); }, 0); }); }
    recording = true;
    let now = null;
    try { now = store.record(ctx.game, ctx.save, ctx.source).record; } finally { recording = false; }
    const acct = now?.acct ?? H.accountKey(ctx.save);
    const A = H.analyze(store.list(acct), { acct, now: now ?? undefined });
    const count = A.counts.records;
    if (count < 2) {
      return page(TITLE, LEAD,
        note([h('strong', null, count ? 'One snapshot so far. ' : 'No snapshot yet. '),
          'While the app is open it keeps a small snapshot each time the game writes its save, at most one every five minutes. Play for a while, let the game save, and open this screen again: ',
          'your growth, what you really earned, and how well the model matches it will appear here.']),
        dataCard(ctx, store, acct, count));
    }
    const span = A.span;
    return page(TITLE, LEAD,
      findingsBlock(A),
      small(`${plural(count, 'snapshot', 'snapshots')} from ${clock(span.from)} to ${clock(span.to)} (${duration(span.seconds)}); ${plural(A.counts.calibrating, 'interval', 'intervals')} clean enough to check the model.`),
      h('div', { style: { marginTop: '14px' } }, growthCard(ctx, A)),
      intervalsCard(ctx, A),
      h('div', { style: { margin: '14px 0' } }, calibrationFold(ctx, A)),
      dataCard(ctx, store, acct, count));
  },
};
