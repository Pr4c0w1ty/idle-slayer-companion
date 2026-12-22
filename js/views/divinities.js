// View: Divinities. Rendering only: every valuation, verdict and search comes from engine/divinities.js (which
// re-evaluates the income model of engine/income.js for each set); the state of the player's Divinities and
// Divinity Points comes from state/progress.js. The only arithmetic here is presentation: sums of costs, and
// "this set against that set" from the engine's log-scores.
// The screen answers: which Divinities to activate with the Divinity Points you have, whether each Dark Divinity
// should be on or off, and whether "Reset Divinities" pays off. Where the answer rests on how you play (Grapple Run
// finish time and the like), the inputs are editable and the screen shows where the answer flips.
// Settings in ctx.state:
//   goal ('souls' | 'coins' | 'offline' | 'balanced'); inputs { 'group.field': value } (the player's own values for
//   the play profile, the activity and the habit assumptions; fractions for shares); pins { divinityId: 'on' | 'off' }
//   (forced on / off in the search); reserve (Divinity Points to leave unallocated); darkFilter, fState, fKind
//   (filters); open { key: bool } (expanded sections); allTable (table memory).
import { h, page, card, grid, stat, badge, note, dataTable, select, kv, fmt, pct } from './ui.js';
import * as D from '../engine/divinities.js';
import { resolveActivity, grappleRunMultiplier, GRAPPLE_RUN_TOKENS } from '../engine/income.js';
import { divinities as divinityState } from '../state/progress.js';

const TITLE = 'Divinities';
const LEAD = 'Which Divinities to activate with the Divinity Points you have, whether each Dark Divinity is better on or off, '
  + 'and whether Reset Divinities would pay. Every number is a change of your modelled income against the set you have active now.';

const GOALS = [
  { id: 'souls', label: 'Souls per day', gain: 'souls per day', what: 'souls from active play and from the closed game, weighted by the hours in the play profile' },
  { id: 'coins', label: 'Coins per day', gain: 'coins per day', what: 'coins from active play and from the closed game, weighted by the hours in the play profile' },
  { id: 'offline', label: 'Offline (game closed)', gain: 'offline souls', what: 'souls per second while the game is closed; active play is ignored' },
  { id: 'balanced', label: 'Balanced', gain: 'the balanced score', what: 'souls per day first, coins per day at a quarter of the weight' },
];
// The lines of an income comparison: totals under the play profile, then the engine's buckets.
const LINES = [
  { from: 'totals', key: 'soulsPerDay', label: 'Souls per day', strong: true },
  { from: 'totals', key: 'coinsPerDay', label: 'Coins per day', strong: true },
  { from: 'totals', key: 'activeSoulsPerSecond', label: 'Active play: souls per second' },
  { from: 'buckets', key: 'activeKills', label: 'Kills (sword, bow, Wind Dash, Giants)', short: 'Kills', part: true },
  { from: 'buckets', key: 'rage', label: 'Rage Mode', part: true },
  { from: 'buckets', key: 'chestHunt', label: 'Chest Hunt', part: true },
  { from: 'buckets', key: 'ascendingHeights', label: 'Ascending Heights', part: true },
  { from: 'buckets', key: 'grappleRun', label: 'Grapple Run', part: true },
  { from: 'buckets', key: 'coins', label: 'Active play: coins per second' },
  { from: 'buckets', key: 'offlineSouls', label: 'Game closed: souls per second' },
  { from: 'buckets', key: 'offlineCoins', label: 'Game closed: coins per second' },
];
const PART_LINES = LINES.filter(l => l.part);
// Editable inputs. Keys are 'group.field': profile = engine play profile, activity = income.js activity fields,
// assume = D.ASSUME. pct: a fraction shown in percent. optional: empty means "use the engine's rule".
/** The engine's own label of an input (the same words as in its reasons), or ours when it has none. */
function inputLabel(id, fallback) { const info = D.INPUT_LABELS ? D.INPUT_LABELS[id] : null; return info && info.label ? info.label : fallback; }
const FIELDS = {
  'profile.activeHoursPerDay': { label: 'Active play', unit: 'hours per day', min: 0.05, max: 24, step: 0.25 },
  'profile.offlineHoursPerDay': { label: 'Game closed', unit: 'hours per day', min: 0, max: 24, step: 0.5 },
  'activity.grappleRunFinishSeconds': { label: inputLabel('grappleRunFinishSeconds', 'Grapple Run finish time'), unit: 's', min: 30, max: GRAPPLE_RUN_TOKENS.timeLimit, step: 1 },
  'activity.grappleRunTokenShare': { label: inputLabel('grappleRunTokenShare', 'Share of the Grapple Run tokens collected'), pct: true, min: 0, max: 100, step: 5 },
  'activity.ragePickupFraction': { label: 'Share of the coins spawned in Rage Mode that you collect', pct: true, min: 0, max: 100, step: 5 },
  'assume.goldenAccuracyPickupKeep': { label: `Golden Accuracy: ${inputLabel('goldenAccuracyPickupKeep', 'Coins still collected without the magnet')}`, pct: true, min: 1, max: 100, step: 5 },
  'assume.darkProjectilesBowKeep': { label: `Dark Projectiles: ${inputLabel('darkProjectilesBowKeep', 'Bow kills kept without arrow speed')}`, pct: true, min: 1, max: 100, step: 5, optional: true, placeholder: 'worst' },
};
const PLAY_FIELDS = ['activity.grappleRunFinishSeconds', 'activity.grappleRunTokenShare', 'activity.ragePickupFraction', 'assume.goldenAccuracyPickupKeep', 'assume.darkProjectilesBowKeep'];
/** Engine input id (reasonParts[].input) -> the field of this screen that sets it. */
const INPUT_FIELD = Object.fromEntries(Object.keys(FIELDS).filter(k => !k.startsWith('profile.')).map(k => [k.split('.')[1], k]));
const SWEEP_SHARES = [0.1, 0.25, 0.5, 0.75, 1];   // values tried for a habit share to show how much the answer moves
const NO_CHANGE = 5e-5;                           // relative changes below this are shown as 0%
const OTHER_GOAL = { souls: 'souls per day', coins: 'coins per day', offline: 'offline souls', active: 'souls in active play' };   // forOtherGoal.goal in words
const LOSS_SHOWN = 5e-4;                          // a loss is listed under "what you give up" from this size
const MAX_MEMO = 10;                              // results kept per save

// Grapple Run multipliers and the finish times that reach them (engine rule), slowest first.
const GR_STEPS = (() => {
  const range = new Map();
  for (let s = 1; s <= GRAPPLE_RUN_TOKENS.timeLimit; s++) {
    const m = grappleRunMultiplier(s), r = range.get(m);
    if (r) { r.lo = Math.min(r.lo, s); r.hi = Math.max(r.hi, s); } else range.set(m, { lo: s, hi: s });
  }
  return GRAPPLE_RUN_TOKENS.targets.filter(m => range.has(m)).map(m => ({ multiplier: m, ...range.get(m) }));
})();

const MEMO = new WeakMap();                  // save -> Map(options key -> { done, data, error })
const last = { main: null, scen: null };     // the results drawn last: shown dimmed while new ones are calculated
let runToken = 0;
let focusKey = null;                         // field that should get focus back after a redraw

// ---------------------------------------------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------------------------------------------

const small = (...c) => h('div', { class: 'muted', style: { fontSize: '12px' } }, c);
const gap = () => h('div', { style: { height: '14px' } });
const sum = (list, f) => list.reduce((t, x) => t + f(x), 0);
const names = list => list.map(x => x.name).join(', ');
/** Signed percentage of a fraction; the larger the number, the fewer decimals. */
const pctAuto = x => pct(x, Math.abs(x) >= 1 ? 0 : Math.abs(x) >= 0.1 ? 1 : 2);
const share = x => `${Number((x * 100).toFixed(1))}%`;
const calculating = () => note('Calculating…');
const failure = e => note(`This part could not be calculated: ${e && e.message ? e.message : e}`, 'bad');

/** A relative change in colour: "new" when the source was zero before, "gone" at -100%. */
function rel(x, style) {
  const [cls, text] = x == null ? ['muted', '–'] : x === Infinity ? ['good', 'new'] : x <= -1 + 1e-9 ? ['bad', 'gone']
    : Math.abs(x) < NO_CHANGE ? ['muted', '0%'] : [x > 0 ? 'good' : 'bad', pctAuto(x)];
  return h('span', { class: cls, style: style || null }, text);
}
const relBig = x => rel(x, { fontSize: '18px', fontWeight: '650' });

/** Static table (cells may wrap). minWidth keeps the columns readable in a narrow window: the frame scrolls. */
function plainTable(cols, rows, { minWidth = null, framed = false } = {}) {
  const table = h('table', { class: 'data', style: minWidth ? { minWidth } : null },
    h('thead', null, h('tr', null, cols.map(c => h('th', { class: c.num ? 'num' : '', style: { whiteSpace: 'normal', width: c.width || null } }, c.title)))),
    h('tbody', null, rows.map(r => h('tr', null, cols.map(c => h('td', { class: c.num ? 'num' : '', style: { whiteSpace: 'normal' } }, c.render(r)))))));
  return framed ? h('div', { class: 'table-wrap' }, table) : h('div', { style: { overflowX: 'auto' } }, table);
}

/** Collapsible section remembered in ctx.state.open[key]. */
function fold(ctx, key, summary, defaultOpen, ...body) {
  const mem = (ctx.state.open && typeof ctx.state.open === 'object') ? ctx.state.open : (ctx.state.open = {});
  const isOpen = typeof mem[key] === 'boolean' ? mem[key] : defaultOpen;
  return h('details', { open: isOpen, ontoggle: e => { if (e.target.open !== isOpen) { mem[key] = e.target.open; ctx.rerender(); } } },
    h('summary', null, summary), h('div', { style: { marginTop: '10px' } }, body));
}

const kindOf = e => (e.group === 'boss' ? 'boss' : e.group === 'elementalLock' ? 'lock' : e.dark ? 'dark' : 'normal');
const KIND_LABEL = { normal: 'normal', dark: 'Dark', boss: 'Dark · boss', lock: 'Dark · Elemental Lock' };
const kindBadge = e => { const k = kindOf(e); return k === 'normal' ? badge('normal') : badge(KIND_LABEL[k], k === 'dark' ? 'info' : 'accent'); };

// ---------------------------------------------------------------------------------------------------------------
// Inputs: play profile, activity and habit assumptions, with the player's changes on top
// ---------------------------------------------------------------------------------------------------------------

/** A stored value coerced to the field's range, or undefined when it cannot be used. */
function clean(def, x) {
  if (!def || typeof x !== 'number' || !Number.isFinite(x)) return undefined;
  const scale = def.pct ? 100 : 1;
  return Math.max(def.min / scale, Math.min(def.max / scale, x));
}

function readInputs(ctx) {
  const { game, save } = ctx;
  const stored = ctx.state.inputs && typeof ctx.state.inputs === 'object' && !Array.isArray(ctx.state.inputs) ? ctx.state.inputs : (ctx.state.inputs = {});
  const fromSave = resolveActivity(game, save, {});
  const base = {}, origin = {};
  for (const key of Object.keys(FIELDS)) {
    const [group, field] = key.split('.');
    if (group === 'activity') { base[key] = fromSave.activity[field] ?? null; origin[key] = fromSave.origin[field] === 'save' ? 'save' : 'default'; }
    if (group === 'assume') { base[key] = D.ASSUME[field] ?? null; origin[key] = 'default'; }
  }
  for (const key of Object.keys(stored)) {
    const x = clean(FIELDS[key], stored[key]);
    if (x === undefined || x === base[key]) delete stored[key]; else stored[key] = x;
  }
  const pick = group => {
    const o = {};
    for (const [k, x] of Object.entries(stored)) if (k.startsWith(`${group}.`)) o[k.slice(group.length + 1)] = x;
    return Object.keys(o).length ? o : undefined;
  };
  const activity = pick('activity'), assume = pick('assume'), profileOverrides = pick('profile');
  const resolved = activity ? resolveActivity(game, save, activity) : fromSave;
  const natural = D.playProfile(game, save, resolved.activity, {});
  const profile = profileOverrides ? D.playProfile(game, save, resolved.activity, profileOverrides) : natural;
  base['profile.activeHoursPerDay'] = natural.activeHoursPerDay; origin['profile.activeHoursPerDay'] = natural.origin.activeHoursPerDay === 'save' ? 'save' : 'default';
  base['profile.offlineHoursPerDay'] = D.playProfile(game, save, resolved.activity, { activeHoursPerDay: profile.activeHoursPerDay }).offlineHoursPerDay;
  origin['profile.offlineHoursPerDay'] = 'default';
  return {
    stored, base, origin, profile, activity: resolved.activity,
    options: { profile: profileOverrides, activity, assume },          // what goes to the engine: only the player's changes
    valueOf: key => (key in stored ? stored[key] : base[key]),
    changed: Object.keys(stored).length,
  };
}

function control(v, key) {
  const def = FIELDS[key], scale = def.pct ? 100 : 1, value = v.inputs.valueOf(key);
  const input = h('input', { type: 'number', value: value == null ? '' : Number((value * scale).toFixed(2)), min: def.min, max: def.max, step: def.step, placeholder: def.placeholder,
    style: { width: '84px' }, 'data-fk': `in:${key}`, 'aria-label': def.label,
    onchange: e => { const text = e.target.value, n = Number(text); v.commit(() => { if (text === '' || !Number.isFinite(n)) delete v.inputs.stored[key]; else v.inputs.stored[key] = n / scale; }); } });
  return h('span', { style: { whiteSpace: 'nowrap' } }, input, ' ', def.pct ? '%' : def.unit);
}

function originBadge(v, key) {
  if (key in v.inputs.stored) {
    return h('span', { class: 'row', style: { justifyContent: 'flex-end', gap: '6px', flexWrap: 'nowrap' } }, badge('changed', 'accent'),
      h('button', { title: 'Restore the original value', 'aria-label': `Restore ${FIELDS[key].label}`, style: { padding: '0 7px' }, onclick: () => v.commit(() => { delete v.inputs.stored[key]; }) }, '↺'));
  }
  return v.inputs.origin[key] === 'save' ? badge('from save', 'info') : badge('default');
}

const fieldTable = (v, keys, hints = {}) => h('div', { style: { overflowX: 'auto' } }, h('table', { class: 'data' }, h('tbody', null, keys.map(key => h('tr', null,
  h('td', { style: { whiteSpace: 'normal' } }, FIELDS[key].label, hints[key] ? small(hints[key]) : null),
  h('td', { class: 'num' }, control(v, key)),
  h('td', { class: 'num' }, originBadge(v, key)))))));

// ---------------------------------------------------------------------------------------------------------------
// Engine calls (after the first paint, memoised per save and options)
// ---------------------------------------------------------------------------------------------------------------

/**
 * The advice for the player's inputs, and for every Divinity what having it on is worth with the rest of the current
 * set (the engine's divinityValue; for the ones without an income number it still tells availability and "void").
 */
function computeMain(v) {
  const { game, save } = v.ctx;
  const advice = D.divinityAdvice(game, save, v.opts);
  const values = {};
  for (const e of v.effects) values[e.id] = D.divinityValue(game, save, e.id, { ...v.base, goal: v.goal });
  return { advice, values };
}

/**
 * How the answer moves with the inputs the player may get wrong: the best set at every Grapple Run multiplier
 * (grouped into ranges that give the same set) and the two habit shares tried over their range.
 */
function computeScenarios(v, main) {
  const { game, save } = v.ctx, rec = main.advice.best.mix;
  const rows = GR_STEPS.map(step => {
    const opts = { ...v.opts, activity: { ...(v.base.activity || {}), grappleRunFinishSeconds: step.hi } };
    const result = D.optimizeDivinities(game, save, { ...opts, freeDark: true });
    const recommendedThere = D.evaluateDivinitySet(game, save, rec.set, opts);
    return { step, key: result.set.join(','), result, recommendedGain: Math.expm1(recommendedThere.score - result.current.score) };
  });
  const yours = grappleRunMultiplier(v.inputs.valueOf('activity.grappleRunFinishSeconds'));
  const regimes = [];
  for (const row of rows) {
    const prev = regimes[regimes.length - 1];
    if (prev && prev.key === row.key) { prev.fastest = row.step; prev.rows.push(row); } else regimes.push({ key: row.key, slowest: row.step, fastest: row.step, rows: [row] });
  }
  for (const g of regimes) {
    g.yours = g.rows.some(r => r.step.multiplier === yours);
    g.isRecommended = g.key === rec.set.join(',');
    // shown at the multiplier nearest to the player's own
    g.shown = g.rows.reduce((a, b) => (Math.abs(b.step.multiplier - yours) < Math.abs(a.step.multiplier - yours) ? b : a));
    const here = D.evaluateDivinitySet(game, save, g.shown.result.set, v.opts);
    g.gainHere = Math.expm1(here.score - rec.current.score);
  }
  const sweep = (habit, field, values, total) => {
    const e = v.effects.find(x => x.habit === habit);
    if (!e) return null;
    return { name: e.name, total, points: values.map(x => {
      const val = D.divinityValue(game, save, e.id, { ...v.base, assume: { ...(v.base.assume || {}), [field]: x }, goal: v.goal });
      return { value: x, change: val && val.totals ? val.totals[total] : null };      // having it on against having it off
    }) };
  };
  return { yours, regimes,
    goldenAccuracy: sweep('goldenAccuracy', 'goldenAccuracyPickupKeep', SWEEP_SHARES, 'coinsPerDay'),
    darkProjectiles: sweep('darkProjectiles', 'darkProjectilesBowKeep', [null, ...SWEEP_SHARES.slice(1)], 'soulsPerDay') };
}

function startJob(v) {
  const key = JSON.stringify(v.opts);
  let bySave = MEMO.get(v.ctx.save);
  if (!bySave) MEMO.set(v.ctx.save, bySave = new Map());
  let entry = bySave.get(key);
  if (!entry) {
    entry = { done: {}, data: {}, error: {} };
    bySave.set(key, entry);
    if (bySave.size > MAX_MEMO) bySave.delete(bySave.keys().next().value);
  }
  const listeners = [], token = ++runToken;
  const job = {
    ready: !!(entry.done.main && entry.done.scen),                      // everything was memoised: nothing will be redrawn later
    /** { data, error, pending }: while pending, data is the result drawn last (possibly for other inputs) or null. */
    state: part => (entry.done[part] ? { data: entry.data[part] || null, error: entry.error[part] || null, pending: false } : { data: last[part], error: null, pending: true }),
    listen: fn => listeners.push(fn),
  };
  const run = (part, fn, next) => {
    if (entry.done[part]) { if (entry.data[part]) last[part] = entry.data[part]; if (next) next(); return; }
    setTimeout(() => {
      if (token !== runToken) return;                                   // a newer render took over
      if (!entry.done[part]) {
        try { entry.data[part] = fn(); last[part] = entry.data[part]; } catch (e) { console.error(e); entry.error[part] = e; }
        entry.done[part] = true;
      }
      for (const l of listeners) l(part);
      if (next) next();
    }, 30);
  };
  run('main', () => computeMain(v), () => run('scen', () => {
    if (!entry.data.main) throw entry.error.main || new Error('the advice is missing');
    return computeScenarios(v, entry.data.main);
  }, () => { if (!job.ready) focusKey = null; }));                      // the last redraw is done: stop steering the focus
  return job;
}

/**
 * A part of the page drawn from job results; redrawn when one of its parts arrives. draw({main, scen}, states).
 * The first part decides: its error replaces the part, and while it is recalculated the previous result stays, dimmed.
 * ownErrors: draw shows the errors itself.
 */
function section(v, parts, draw, { ownErrors = false } = {}) {
  const holder = h('div');
  const paint = () => {
    const states = Object.fromEntries(parts.map(p => [p, v.job.state(p)])), first = states[parts[0]];
    let node;
    try { node = first.error && !ownErrors ? failure(first.error) : draw(Object.fromEntries(parts.map(p => [p, states[p].data])), states); }
    catch (e) { console.error(e); node = failure(e); }
    holder.replaceChildren(node);
    holder.style.opacity = first.pending && first.data ? '0.55' : '';
    v.refocus();
  };
  paint();
  v.job.listen(part => { if (parts.includes(part)) paint(); });
  return holder;
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Header
// ---------------------------------------------------------------------------------------------------------------

function header(v) {
  const p = v.st.points, t = v.st.totals, P = v.inputs.profile;
  const over = P.activeHoursPerDay + P.offlineHoursPerDay > 24 + 1e-9;
  return [
    grid('c4',
      stat('Divinity Points', fmt(p.total), 'your whole pool: allocated, not spent'),
      stat('Allocated', fmt(p.allocated), `${fmt(p.investedInActiveRegular)} in normal Divinities · ${fmt(p.investedInActiveDark)} in Dark ones`),
      stat('Free', fmt(p.left), p.left > 0 ? 'can be allocated right now' : p.investedInActiveDark > 0 ? 'a new Divinity needs points freed by deactivating a Dark one' : 'nothing to allocate right now'),
      stat('Active Divinities', `${fmt(t.active)} of ${fmt(t.total)}`, `${fmt(t.regular.active)} of ${fmt(t.regular.total)} normal · ${fmt(t.dark.active)} of ${fmt(t.dark.total)} Dark`)),
    gap(),
    card('Play profile used for “per day”',
      fieldTable(v, ['profile.activeHoursPerDay', 'profile.offlineHoursPerDay'], {
        'profile.activeHoursPerDay': v.inputs.origin['profile.activeHoursPerDay'] === 'save' ? 'from your lifetime kills at today’s kill rate over the days played' : 'no kill counters in the save: the engine’s default',
        'profile.offlineHoursPerDay': '24 hours minus active play unless you set it',
      }),
      h('div', { style: { marginTop: '8px' } },
        small(`In use: ${fmt(P.activeHoursPerDay)} h of active play and ${fmt(P.offlineHoursPerDay)} h with the game closed per day. Per-day figures weigh active and offline income by these hours; the per-second figures do not depend on them.`),
        (P.notes || []).map(t2 => small(t2)),
        over ? h('div', { class: 'warn', style: { fontSize: '12px' } }, 'Active plus closed is more than 24 hours a day.') : null),
      v.inputs.changed ? h('div', { class: 'row', style: { marginTop: '10px' } },
        h('button', { class: 'small', onclick: () => v.commit(() => { for (const k of Object.keys(v.inputs.stored)) delete v.inputs.stored[k]; }) }, `Reset all ${fmt(v.inputs.changed)} changed inputs`)) : null),
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// 2. What to change
// ---------------------------------------------------------------------------------------------------------------

const noChange = r => !r.switchOn.length && !r.switchOff.length;
const sameSet = (a, b) => a.set.join(',') === b.set.join(',');

/** The switches of a plan, one per line. A switch-off is marked when it is only for points or because the Divinity does nothing in the set. */
function switchLines(r) {
  const freed = new Set((r.freed || []).map(x => x.id)), dropped = new Map((r.voidDropped || []).map(x => [x.id, x.reason]));
  return [
    ...r.switchOn.map(x => h('div', null, 'Activate ', h('strong', null, x.name), h('span', { class: 'muted' }, ` (${fmt(x.cost)})`))),
    ...r.switchOff.map(x => h('div', null, 'Deactivate ', h('strong', null, x.name), h('span', { class: 'muted' }, ` (frees ${fmt(x.cost)})`),
      dropped.has(x.id) ? [' ', h('span', { title: dropped.get(x.id) }, badge('has no effect in this set', 'warn'))] : null,
      freed.has(x.id) ? [' ', h('span', { title: 'It has no income number; it is switched off only because its points pay for the set. Any other Dark Divinities worth the same points would do.' }, badge('only for its points'))] : null)),
  ];
}

function todoCell(v, r) {
  if (!r.feasible) {
    return h('div', { class: 'bad' }, `Not possible: what has to stay active costs ${fmt(r.pointsUsed)} Divinity Points, and only ${fmt(r.pool - r.reserve)} are available`
      + `${r.reserve ? ` (pool ${fmt(r.pool)} minus your reserve of ${fmt(r.reserve)})` : ''}. Lower the reserve or unpin a Divinity.`);
  }
  if (noChange(r)) {
    return [h('span', { class: 'muted' }, 'Nothing to change.'),
      r.nextBest.length ? small(`Next best: ${r.nextBest.slice(0, 2).map(x => `${x.name} (${pctAuto(x.gain)}, ${x.pointsMissing > 0 ? `${fmt(x.pointsMissing)} points short` : 'affordable'})`).join('; ')}.`)
        : small('No Divinity you can still switch raises this goal.')];
  }
  return switchLines(r);
}

function gainCell(v, r) {
  if (!r.feasible) return '–';
  if (noChange(r)) return h('span', { class: 'muted' }, '0%');
  const t = r.gain.totals;
  return [relBig(r.gain.score), v.goal === 'souls' ? null : small('souls per day ', rel(t.soulsPerDay)), v.goal === 'coins' ? null : small('coins per day ', rel(t.coinsPerDay))];
}

function pointsCell(r) {
  if (!r.feasible || noChange(r)) return '–';
  const needs = sum(r.switchOn, x => x.cost), frees = sum(r.switchOff, x => x.cost);
  return [h('div', null, `needs ${fmt(needs)}`), h('div', null, `frees ${fmt(frees)}`),
    small(`${fmt(r.pointsLeft)} free afterwards${r.reserve ? ` (reserve ${fmt(r.reserve)})` : ''}`)];
}

/** What a plan costs in income (lines that fall) and which Dark Divinities without an income number it switches off. */
function lossCell(v, r) {
  if (!r.feasible || noChange(r)) return '–';
  const out = [], dropped = new Set((r.voidDropped || []).map(x => x.id));
  for (const l of LINES) {
    const x = r.gain[l.from][l.key];
    if (x != null && x < -LOSS_SHOWN) out.push(h('div', { style: l.part ? { fontSize: '12px' } : null }, `${l.short || l.label} `, rel(x)));
  }
  for (const x of r.switchOff) {
    const e = v.byId.get(x.id);
    if (e && !e.incomeRelevant && !dropped.has(x.id)) out.push(small(`${e.name}: ${e.upside}`));      // one that does nothing in the set is no loss
  }
  return out.length ? out : 'Nothing';
}

function regimeLabel(g) {
  const a = g.slowest, b = g.fastest, lowest = a === GR_STEPS[0], highest = b === GR_STEPS[GR_STEPS.length - 1];
  if (lowest && highest) return 'any multiplier';
  if (highest) return `x${a.multiplier} or more (finished within ${a.hi} s)`;
  if (lowest) return `x${b.multiplier} or less (${b.lo} s or slower)`;
  return a === b ? `x${a.multiplier} (${a.lo} to ${a.hi} s)` : `x${a.multiplier} to x${b.multiplier} (${b.lo} to ${a.hi} s)`;
}

function bucketTable(v, options) {
  const cur = options[0].r.current;
  const cell = (r, l) => [h('div', null, fmt(r.best[l.from][l.key])), h('div', { style: { fontSize: '12px' } }, rel(r.gain[l.from][l.key]))];
  return plainTable([
    { title: 'Income', width: '30%', render: l => h('span', { style: { paddingLeft: l.part ? '16px' : null, fontWeight: l.strong ? '600' : null }, class: l.part ? 'muted' : '' }, l.label) },
    { title: 'Now', num: true, render: l => fmt(cur[l.from][l.key]) },
    ...options.map(o => ({ title: `Option ${o.letter}`, num: true, render: l => cell(o.r, l) })),
  ], LINES, { minWidth: '520px' });
}

function changeCard(v, { main, scen: scenAny }, states) {
  if (!main) return card('Your options', calculating());
  const scen = states.scen.pending || states.main.pending ? null : scenAny;      // never a condition computed for other inputs
  const { ctx } = v, { best, reset } = main.advice, A = best.mix, B = best.mixKeepingAll, C = best.mixWithReset;
  const goal = GOALS.find(g => g.id === v.goal);
  const title = (letter, text, sub, extra) => [h('strong', null, `${letter}. ${text}`), extra ? [' ', extra] : null, small(sub)];
  const showB = !sameSet(A, B);
  const freeable = A.couldFree.length + A.freed.length;

  // the condition under which option A holds, in words, once the scenarios are in
  let condition = null;
  if (scen && A.feasible && !noChange(A)) {
    const mine = scen.regimes.find(g => g.yours);
    if (scen.regimes.length > 1 && mine) {
      condition = small(h('span', { class: 'warn' }, 'Depends on how you play: '), `this is the best set while a Grapple Run pays ${regimeLabel(mine)}; you entered ${fmt(v.inputs.valueOf('activity.grappleRunFinishSeconds'))} s = x${fmt(scen.yours)}. See “It depends on how you play” below.`);
    } else if (scen.regimes.length === 1) condition = small('The same set comes out at every Grapple Run multiplier.');
  }

  const options = [{ letter: 'A', r: A, title: title('A', `Best set for ${goal.gain}`,
    freeable ? 'may deactivate Dark Divinities that have no income number, only to free their points' : 'with the points you have',
    !noChange(A) && A.feasible && A.gain.score > 1e-9 ? badge('highest gain', 'good') : null), extra: condition }];
  if (showB) options.push({ letter: 'B', r: B, title: title('B', 'Keep the Dark Divinities you chose',
    'none is deactivated just to free its points; one that would do nothing in the new set still is, and is marked') });
  const rowC = {
    letter: 'C', r: C, reset: true,
    title: title('C', 'Reset Divinities, then pick again', `costs ${fmt(reset.cost)} Divinity Points for good`, badge(reset.worthIt ? 'worth it' : 'not worth it', reset.worthIt ? 'good' : '')),
  };

  const table = plainTable([
    { title: 'Option', width: '21%', render: o => [o.title, o.extra || null] },
    { title: 'What you flip', width: '29%', render: o => (o.reset && !reset.worthIt ? [h('span', { class: 'muted' }, 'Not needed.'), small(reset.reason)]
      : o.reset ? [h('div', null, 'Reset Divinities, activate your set again, and this time:'), todoCell(v, o.r)] : todoCell(v, o.r)) },
    { title: `Gain in ${goal.gain}`, num: true, width: '15%', render: o => (o.reset && !reset.worthIt ? [rel(reset.gainWith), small('no better than A')] : gainCell(v, o.r)) },
    { title: 'Divinity Points', width: '14%', render: o => (o.reset ? (reset.worthIt ? [h('div', null, `${fmt(reset.cost)} gone for good`), pointsCell(o.r)] : '–') : pointsCell(o.r)) },
    { title: 'What you give up', width: '21%', render: o => (o.reset && !reset.worthIt ? '–' : lossCell(v, o.r)) },
  ], [...options, rowC], { minWidth: '700px' });

  // a set whose only switches are Dark Divinities that do nothing in it changes no income
  const onlyVoid = r => !r.switchOn.length && r.switchOff.every(x => r.voidDropped.some(d => d.id === x.id));
  const alone = (label, r) => `${label}: ${!r.feasible ? 'not possible with these pins and reserve' : noChange(r) ? 'nothing to change' : sameSet(r, A) ? 'the same set as option A'
    : onlyVoid(r) ? `nothing to change for income (${names(r.switchOff)} ${r.switchOff.length > 1 ? 'do' : 'does'} nothing in your current set and could be deactivated for the points)`
      : `${[r.switchOn.length ? `activate ${names(r.switchOn)}` : '', r.switchOff.length ? `deactivate ${names(r.switchOff)}` : ''].filter(Boolean).join('; ')}`}.`;
  const shown = reset.worthIt ? [...options, rowC] : options;
  const pinned = Object.keys(v.pins).length;
  return card('Your options',
    table,
    h('div', { style: { marginTop: '8px' } },
      small(`Goal: ${goal.label}: ${goal.what}. All gains are against the set you have active now.`),
      showB ? null : small('Not deactivating any Dark Divinity for its points gives the same set as option A.'),
      [...new Set(A.notes)].map(t => small(t)),
      v.goal === 'offline' ? null : small(alone('For the game closed alone (offline souls)', best.offline)),
      small(alone('For active play alone (souls per second while playing)', best.active)),
      A.carried.length ? small(`${fmt(A.carried.length)} active Divinities without an income number stay on in option A as your own choice (${fmt(A.couldFree.length)} of them are Dark and could free ${fmt(sum(A.couldFree, x => x.cost))} points).`) : null,
      small(A.method === 'exact' ? 'Search: every combination of the candidates was evaluated with the full income model.'
        : A.method === 'dp+local' ? 'Search: more than 10 candidates, so a heuristic (dynamic programming plus swaps) picked the set; it is not a proof of the optimum.' : ''),
      v.reserve || pinned ? small(`In force: ${v.reserve ? `${fmt(v.reserve)} points kept in reserve` : ''}${v.reserve && pinned ? ' · ' : ''}${pinned ? `${fmt(pinned)} pinned Divinities` : ''} (change them under “All Divinities”).`) : null),
    h('div', { style: { marginTop: '10px' } }, fold(ctx, 'buckets', 'Gain per income source (each option against now)', true,
      bucketTable(v, shown),
      small('Values are per second in that mode with the change next to them; the two per-day lines use the play profile. “new” = that source pays nothing now, “gone” = it stops paying.'))));
}

/** The inputs are drawn at once (they keep the focus while typing); the scenarios below them arrive from the job. */
function dependsCard(v) {
  const seconds = v.inputs.valueOf('activity.grappleRunFinishSeconds');
  const inputs = fieldTable(v, PLAY_FIELDS, {
    'activity.grappleRunFinishSeconds': `= x${fmt(grappleRunMultiplier(seconds))} on the tokens of a run (the time limit is ${fmt(GRAPPLE_RUN_TOKENS.timeLimit)} s)`,
    'activity.grappleRunTokenShare': 'every Grapple Run reward scales with it; the default is the engine’s guess',
    'activity.ragePickupFraction': 'as you play now; the default assumes the magnet reaches them all',
    'assume.goldenAccuracyPickupKeep': 'Golden Accuracy switches the Collectables Magnet off everywhere, in Rage Mode too: this share of your pick-ups remains. The default is its break-even.',
    'assume.darkProjectilesBowKeep': 'empty = worst case: your bow kills fall as much as the fire rate does',
  });
  return card('It depends on how you play', small('The save cannot tell these habits. Set them to what you really do; the recommendation above follows.'),
    h('div', { style: { marginTop: '8px' } }, inputs), section(v, ['scen', 'main'], (d, s) => h('div', null, scenarioBody(v, d, s)), { ownErrors: true }));
}

function scenarioBody(v, { main, scen }, states) {
  const body = [];
  if (states.scen.error || states.main.error) body.push(failure(states.scen.error || states.main.error));
  else if (!main || !scen) body.push(calculating());
  else {
    const goal = GOALS.find(g => g.id === v.goal), rec = main.advice.best.mix;
    /** The engine's break-even of an input, from the reason parts of the Dark Divinities that rest on it. */
    const threshold = input => { for (const d of main.advice.dark) for (const p of d.reasonParts || []) if (p.input === input && p.threshold) return p.threshold; return null; };
    const perRun = threshold('grappleRunFinishSeconds');
    if (scen.regimes.length <= 1) body.push(note(`Grapple Run finish time: the same set is best at every multiplier (x${fmt(GR_STEPS[0].multiplier)} to x${fmt(GR_STEPS[GR_STEPS.length - 1].multiplier)}), so this input does not change the recommendation for this goal.`));
    else {
      body.push(h('div', { style: { margin: '12px 0 6px' } }, h('strong', null, 'The best set changes with your Grapple Run multiplier'),
        small(`Each row is the best set for ${goal.gain} when your runs pay that multiplier, with ${share(v.inputs.valueOf('activity.grappleRunTokenShare'))} of the track tokens collected. A fast run makes Grapple Run the better minigame, a slow one Ascending Heights; the two share one item timer.`),
        perRun ? small(`Per run: ${perRun.text}. The rows below also count what else changes in each set.`) : null));
      body.push(plainTable([
        { title: 'When a Grapple Run pays', width: '22%', render: g => [h('strong', null, regimeLabel(g)), g.yours ? [' ', badge('your input', 'accent')] : null] },
        { title: 'Best set then (against what is active now)', width: '36%', render: g => (noChange(g.shown.result) ? h('span', { class: 'muted' }, 'Nothing to change.') : switchLines(g.shown.result)) },
        { title: `Gain in ${goal.gain} then`, num: true, width: '14%', render: g => [rel(g.shown.result.gain.score, { fontWeight: '650' }), small(`at x${fmt(g.shown.step.multiplier)}`),
          small('coins per day ', rel(g.shown.result.gain.totals.coinsPerDay))] },
        { title: 'Option A in that case', num: true, width: '14%', render: g => (g.isRecommended ? h('span', { class: 'muted' }, 'this is option A') : rel(g.shown.recommendedGain)) },
        { title: 'This set with your inputs', num: true, width: '14%', render: g => (g.isRecommended ? rel(rec.gain.score) : rel(g.gainHere)) },
      ], [...scen.regimes].reverse(), { minWidth: '700px' }));      // fastest runs first
      body.push(small('If you are unsure of your finish time, compare the last two columns: they show what each set is worth in the other case. Unfinished runs pay next to nothing; treat them as the last row.'));
    }
    const sweepLine = (s, input, describe) => {
      if (!s) return null;
      const signs = new Set(s.points.map(p => Math.sign(Math.abs(p.change || 0) < NO_CHANGE ? 0 : p.change))), t = threshold(input);
      return h('div', { style: { marginTop: '8px' } }, h('strong', null, `${s.name}: `), `having it on changes ${s.total === 'coinsPerDay' ? 'coins per day' : 'souls per day'} by `,
        s.points.map((p, i) => [i ? ' · ' : '', rel(p.change), h('span', { class: 'muted' }, ` at ${p.value == null ? 'the worst case' : share(p.value)}`)]),
        small(signs.size <= 1 ? `${describe} The sign does not flip anywhere in that range: the input changes the size of the effect, not its direction.`
          : `${describe} The sign flips inside that range${t ? `: ${t.text}` : ''}. Set the input to what you really manage.`));
    };
    body.push(sweepLine(scen.goldenAccuracy, 'goldenAccuracyPickupKeep', 'The share is how many coins you still collect without the magnet.'));
    body.push(sweepLine(scen.darkProjectiles, 'darkProjectilesBowKeep', 'The share is how many of your bow kills you keep without the arrow-speed bonuses.'));
  }
  return body;
}

// ---------------------------------------------------------------------------------------------------------------
// 3. Dark Divinities: on or off?
// ---------------------------------------------------------------------------------------------------------------

const flips = d => (d.verdict === 'on' && !d.active) || (d.verdict === 'off' && d.active);
/** "No income effect: No income effect: …" (a label in front of a note that already starts with it) said once. */
const oncePrefixed = text => String(text || '').replace(/^(No income (?:effect|number): )\1/, '$1');
/** "coins per day +3.2%": the other goal a Divinity moves when it does nothing for the chosen one. */
const otherGoal = d => (d.forOtherGoal ? [`${OTHER_GOAL[d.forOtherGoal.goal] || d.forOtherGoal.goal} `, rel(d.forOtherGoal.gain)] : null);

function verdictCell(d) {
  const flip = flips(d);
  const [text, kind] = d.verdict === 'on' ? ['on', 'good'] : d.verdict === 'off' ? ['off', d.active ? 'bad' : ''] : d.verdict === 'either' ? ['either', ''] : ['your choice', 'info'];
  const sub = d.verdict === 'your choice' ? (d.status === 'not modelled' ? 'no income number' : 'no income effect')
    : d.verdict === 'either' ? (d.void ? 'has no effect in your current set' : d.forOtherGoal ? ['no effect on this goal; ', otherGoal(d)]
      : (d.reasonParts || []).some(p => p.threshold) ? 'at break-even with your inputs' : 'no measurable difference')
      : flip ? (d.active ? 'deactivate it' : 'activate it') : 'as it is now';
  return [badge(text, kind), h('div', { class: flip ? 'accent' : 'muted', style: { fontSize: '12px' } }, sub),
    d.void && d.verdict === 'your choice' ? small('has no effect in your current set') : null];
}

function effectCell(d) {
  if (!d.effect) return h('span', { class: 'muted' }, d.status === 'not modelled' ? 'No income number' : 'No income effect: it changes no stat');
  const t = d.effect.totals, b = d.effect.buckets;
  const parts = PART_LINES.filter(l => b[l.key] != null && Math.abs(b[l.key]) >= NO_CHANGE);
  return [
    h('div', null, 'Souls per day ', rel(t.soulsPerDay)),
    h('div', null, 'Coins per day ', rel(t.coinsPerDay)),
    small('active play ', rel(t.activeSoulsPerSecond), ' · game closed ', rel(t.offlineSoulsPerSecond)),
    parts.length ? small(parts.map((l, i) => [i ? ' · ' : '', `${l.short || l.label} `, rel(b[l.key])])) : null,
  ];
}

/** What a Dark Divinity does and what its number rests on: the engine's note and the inputs in use (reason parts). */
function reasonCell(v, d) {
  const e = v.byId.get(d.id) || {};
  return [
    h('div', null, h('span', { class: 'muted' }, 'Upside: '), d.upside || '–'),
    h('div', null, h('span', { class: 'muted' }, 'Downside: '), d.downside || '–'),
    d.void ? h('div', { style: { fontSize: '12px' } }, h('span', { class: 'warn' }, 'Has no effect in your current set: '), d.void) : null,
    small(d.effect ? e.reason : oncePrefixed(d.reason)),
    (d.reasonParts || []).map(p => small('· ', p.text, p.threshold ? `; ${p.threshold.text}` : '', INPUT_FIELD[p.input] ? h('span', { class: 'accent' }, ' (yours to set above)') : null)),
    d.available ? null : h('div', { class: 'warn', style: { fontSize: '12px' } }, d.availabilityReason || 'Not available yet.'),
  ];
}

function darkSection(v, { main }) {
  if (!main) return card(null, calculating());
  const { ctx } = v, { advice } = main, A = advice.best.mix, recommended = new Set(A.set), goal = GOALS.find(g => g.id === v.goal);
  const voidInA = new Set(A.best.void.map(x => x.id)), droppedInA = new Set(A.voidDropped.map(x => x.id));
  const rank = d => (flips(d) ? 0 : d.verdict === 'either' && (d.forOtherGoal || (d.reasonParts || []).some(p => p.threshold)) ? 1 : d.effect ? 2 : d.status !== 'not modelled' ? 3 : 4);
  const all = [...advice.dark].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  const toOn = all.filter(d => d.verdict === 'on' && !d.active), toOff = all.filter(d => d.verdict === 'off' && d.active);
  const neutral = all.filter(d => d.verdict === 'your choice' && d.status !== 'not modelled'), unvalued = all.filter(d => d.status === 'not modelled');
  const either = all.filter(d => d.verdict === 'either'), moving = either.filter(d => d.forOtherGoal && !d.void), onInput = either.filter(d => !d.forOtherGoal && !d.void && (d.reasonParts || []).some(p => p.threshold));
  const flat = either.filter(d => !moving.includes(d) && !onInput.includes(d) && !d.void), idle = all.filter(d => d.active && d.void);

  const filters = [
    { value: 'all', label: `All ${all.length}` },
    { value: 'income', label: 'With an income number' },
    { value: 'on', label: 'Active now' },
    { value: 'flip', label: 'Verdict differs from now' },
  ];
  const picker = select(ctx, 'darkFilter', filters, { label: 'Show' });
  const f = ctx.state.darkFilter;
  const rows = all.filter(d => (f === 'income' ? !!d.effect : f === 'on' ? d.active : f === 'flip' ? flips(d) : true));
  const line = (...c) => h('div', { style: { marginTop: '6px' } }, c);

  const summary = card('Short answer',
    h('div', null, h('strong', null, 'Flipping one switch on its own: '),
      toOn.length || toOff.length ? [toOn.length ? `activate ${toOn.map(d => (d.available ? d.name : `${d.name} (locked for now)`)).join(', ')}` : null, toOn.length && toOff.length ? '; ' : null, toOff.length ? `deactivate ${names(toOff)}` : null, '.']
        : 'no single Dark Divinity is worth flipping for this goal.'),
    neutral.length ? line(h('strong', null, `No income effect at all, on or off: ${names(neutral)}. `),
      'They change how the game plays, not what it pays, in active play, in Rage Mode and with the game closed alike.',
      neutral.map(d => small(h('strong', null, `${d.name}: `), `${d.upside} Downside: ${d.downside} ${d.reason.replace(/^No income effect: /, '')}`))) : null,
    idle.length ? line(h('strong', null, `Active, but doing nothing in your current set: ${names(idle)}. `), idle.map(d => small(`${d.name}: ${d.void}`))) : null,
    onInput.length ? line(h('strong', null, `Exactly at break-even with your inputs: ${names(onInput)}. `),
      onInput.map(d => small(`${d.name}: `, d.reasonParts.filter(p => p.threshold).map(p => `${p.text}; ${p.threshold.text}`).join('. '), '. Change the input under “It depends on how you play” and the verdict follows.'))) : null,
    moving.length ? line(h('strong', null, 'No effect on this goal, but they move another: '), moving.map((d, i) => [i ? ', ' : '', `${d.name} (`, otherGoal(d), ')']), '.') : null,
    flat.length ? line(h('strong', null, `No measurable difference: ${names(flat)}.`)) : null,
    unvalued.length ? line(`${fmt(unvalued.length)} Dark Divinities have no income number (aim, Bonus Stage, bosses, quality of life): your choice, and their points are the first place to look when a better set needs room.`) : null,
    small(`Verdicts follow the goal “${goal.label}” only, and are for flipping that one Divinity alone from your current set. A combination can differ: the two minigame Extinctions only make sense as a swap, which is why the column “In option A” can disagree with the single-switch verdict.`));

  const inA = d => {
    const on = recommended.has(d.id);
    return [on === d.active ? h('span', { class: 'muted' }, on ? 'on' : 'off') : badge(on ? 'activate' : 'deactivate', on ? 'good' : 'bad'),
      droppedInA.has(d.id) ? small('has no effect in that set') : voidInA.has(d.id) ? small('on, but no effect in that set') : null];
  };
  const table = plainTable([
    { title: 'Dark Divinity', width: '15%', render: d => [h('strong', null, d.name), small(`${fmt(d.cost)} points`),
      v.byId.get(d.id) && v.byId.get(d.id).group ? h('div', null, kindBadge(v.byId.get(d.id))) : null, d.available ? null : h('div', null, badge('locked', 'warn'))] },
    { title: 'Now', width: '6%', render: d => (d.active ? badge('on', 'good') : badge('off')) },
    { title: 'Verdict', width: '12%', render: verdictCell },
    { title: 'In option A', width: '9%', render: inA },
    { title: 'Effect of having it on', width: '20%', render: effectCell },
    { title: 'What it does, and what the number rests on', width: '38%', render: d => reasonCell(v, d) },
  ], rows, { minWidth: '780px', framed: true });

  return h('div', null, summary, gap(),
    h('div', { class: 'row', style: { marginBottom: '8px' } }, picker, h('span', { class: 'muted' }, `${fmt(rows.length)} of ${fmt(all.length)} shown`)),
    rows.length ? table : note('No Dark Divinity matches this filter.'));
}

// ---------------------------------------------------------------------------------------------------------------
// 4. All Divinities
// ---------------------------------------------------------------------------------------------------------------

function constraintsCard(v) {
  const { ctx } = v, p = v.st.points, pinsOn = v.effects.filter(e => v.pins[e.id] === 'on'), pinsOff = v.effects.filter(e => v.pins[e.id] === 'off');
  const setReserve = n => v.commit(() => { ctx.state.reserve = n; });
  const input = h('input', { type: 'number', value: v.reserve, min: 0, max: p.total, step: 10, style: { width: '90px' }, 'data-fk': 'reserve', 'aria-label': 'Divinity Points to keep free',
    onchange: e => { const n = Number(e.target.value); setReserve(Number.isFinite(n) ? n : 0); } });
  const ur = p.ultraReset || {}, up = p.armoryItemUpgrade || {};
  return card('Points to keep free, and pinned Divinities',
    h('div', { class: 'row' }, h('label', { class: 'row' }, h('span', { class: 'muted' }, 'Reserve'), input, h('span', { class: 'muted' }, 'Divinity Points left unallocated by every option')),
      v.reserve ? h('button', { class: 'small', onclick: () => setReserve(0) }, 'No reserve') : null),
    h('div', { style: { marginTop: '10px' } }, h('strong', null, 'What else uses Divinity Points (these are spent for good, and only free points count)')),
    kv([
      ['Armory item upgrade', [up.formula || `${fmt(up.base)} + ${fmt(up.perLevel)} x level Divinity Points`, ' ',
        up.base != null ? h('button', { class: 'small', onclick: () => setReserve(up.base) }, `Reserve ${fmt(up.base)} (first upgrade)`) : null]],
      ['Ultra Reset of the Stones of Time', ur.cost == null ? 'not available in this data' : [`${fmt(ur.cost)} Divinity Points now (1 per Ultra Slayer Point in the stones)`,
        ur.unlocked === false ? ' · not unlocked yet' : '', ' · ', ur.covered ? h('span', { class: 'good' }, 'covered by your free points') : h('span', { class: 'warn' }, `your ${fmt(p.left)} free points do not cover it`), ' ',
        ur.cost > 0 ? h('button', { class: 'small', onclick: () => setReserve(ur.cost) }, `Reserve ${fmt(ur.cost)}`) : null]],
      ['Reset Divinities', `${fmt(p.resetDivinitiesCost)} Divinity Points`],
    ]),
    h('div', { class: 'row', style: { marginTop: '10px' } },
      h('span', null, h('span', { class: 'muted' }, 'Pinned on: '), pinsOn.length ? names(pinsOn) : 'none'),
      h('span', null, h('span', { class: 'muted' }, 'Pinned off: '), pinsOff.length ? names(pinsOff) : 'none'),
      pinsOn.length || pinsOff.length ? h('button', { class: 'small', onclick: () => v.commit(() => { ctx.state.pins = {}; }) }, 'Clear pins') : null),
    small('Pin a Divinity in the “Plan” column of the table: “keep on” forces it into every option, “keep off” leaves it out. A normal Divinity that is active can only leave through a Reset, so “keep off” acts on it in option C alone.'));
}

function allSection(v, { main }, states) {
  const { ctx } = v, values = main ? main.values : null, A = main ? main.advice.best.mix : null, recommended = A ? new Set(A.set) : null;
  const voidInA = new Set(A ? A.best.void.map(x => x.id) : []), droppedInA = new Set(A ? A.voidDropped.map(x => x.id) : []);
  const pending = states.main.pending;                 // no numbers yet: "…"; none at all after an error: "–"
  const goal = GOALS.find(g => g.id === v.goal), left = v.st.points.left;
  const stateFilter = select(ctx, 'fState', [{ value: 'all', label: 'Any state' }, { value: 'active', label: 'Active' }, { value: 'inactive', label: 'Inactive' }, { value: 'locked', label: 'Locked' }], { label: 'State' });
  const kindFilter = select(ctx, 'fKind', [{ value: 'all', label: 'Any kind' }, { value: 'normal', label: 'Normal' }, { value: 'darkAny', label: 'Dark (all)' }, { value: 'boss', label: 'Boss Dark Divinities' }, { value: 'lock', label: 'Elemental Locks' }], { label: 'Kind' });
  const requirement = item => [item.requiredNode && !item.requiredNode.owned ? `needs ${item.requiredNode.name}` : null, item.requiredBoss && !item.requiredBoss.defeated ? `defeat ${item.requiredBoss.name}` : null].filter(Boolean).join(' · ');
  const finite = x => (typeof x === 'number' && Number.isFinite(x) ? x : null);
  const rows = v.effects.map(e => {
    const item = v.items.get(e.id) || {}, val = values ? values[e.id] : null;
    // availability from the engine once it is in (it also knows whether Divinities and Dark Divinities are enabled at all)
    const available = val ? val.available : !!(item.active || item.requirementMet);
    const state = item.active ? 'active' : available ? 'inactive' : 'locked';
    return { e, item, val, id: e.id, name: e.name, cost: e.cost, kind: kindOf(e), state, status: e.status, text: (item.effect && item.effect.text) || e.upside || '',
      why: state === 'locked' ? (val && val.availabilityReason) || requirement(item) || 'requirement not met' : null,
      worth: val ? val.gain : null, perPoint: val ? finite(val.gainPerPoint) : null, pin: v.pins[e.id] || 'auto', inSet: recommended ? recommended.has(e.id) : null };
  }).filter(r => (ctx.state.fState === 'all' || r.state === ctx.state.fState)
    && (ctx.state.fKind === 'all' || (ctx.state.fKind === 'darkAny' ? r.e.dark : r.kind === ctx.state.fKind)));

  const pinSelect = r => h('select', { 'aria-label': `Plan for ${r.name}`, 'data-fk': `pin:${r.id}`, disabled: r.state === 'locked', title: r.state === 'locked' ? `Locked: ${r.why}` : null,
    onchange: e => { const value = e.target.value; v.commit(() => { if (value === 'on' || value === 'off') v.pins[r.id] = value; else delete v.pins[r.id]; }); } },
  [['auto', 'auto'], ['on', 'keep on'], ['off', r.state === 'active' && !r.e.dark ? 'keep off (Reset only)' : 'keep off']].map(([value, label]) => h('option', { value, selected: value === r.pin }, label)));
  const blank = () => h('span', { class: 'muted' }, pending ? '…' : '–');
  const table = dataTable([
    { key: 'name', title: 'Divinity', render: r => [h('strong', null, r.name), h('div', null, kindBadge(r.e))] },
    { key: 'cost', title: 'Cost', num: true },
    { key: 'state', title: 'State', render: r => [r.state === 'active' ? badge('active', 'good') : r.state === 'locked' ? [badge('locked', 'warn'), h('div', { class: 'muted', style: { fontSize: '12px', whiteSpace: 'normal', minWidth: '130px' } }, r.why)]
      : [badge('inactive'), small(r.cost <= left ? 'free points cover it' : `${fmt(r.cost - left)} more free points needed`)],
    r.val && r.val.void ? h('div', { class: 'warn', style: { fontSize: '12px', whiteSpace: 'normal', minWidth: '130px' }, title: r.val.void }, r.state === 'active' ? 'has no effect in your current set' : 'would have no effect in your current set') : null] },
    { key: 'worth', title: `On versus off: ${goal.gain}`, num: true, render: r => (!main ? blank() : r.worth == null ? h('span', { class: 'muted' }, '–') : rel(r.worth)) },
    { key: 'perPoint', title: 'Per Divinity Point', num: true, render: r => (!main ? blank() : r.perPoint == null ? h('span', { class: 'muted' }, '–')
      : Math.abs(r.perPoint) < 5e-7 ? h('span', { class: 'muted' }, '0%') : h('span', { class: r.perPoint > 0 ? 'good' : 'bad' }, pct(r.perPoint, 3))) },
    { key: 'inSet', title: 'In option A', value: r => (r.inSet == null ? '' : r.inSet ? 'on' : 'off'), render: r => (r.inSet == null ? blank()
      : [r.inSet === (r.state === 'active') ? h('span', { class: 'muted' }, r.inSet ? 'on' : 'off') : badge(r.inSet ? 'activate' : 'deactivate', r.inSet ? 'good' : 'bad'),
        droppedInA.has(r.id) ? small('has no effect in that set') : voidInA.has(r.id) ? small('on, but no effect in that set') : null]) },
    { key: 'pin', title: 'Plan', render: pinSelect },
    { key: 'status', title: 'Valuation', render: r => (r.status === 'modelled' ? badge('modelled', 'good') : r.status === 'partial' ? badge('partial', 'warn') : badge('not modelled')) },
    { key: 'text', title: 'Effect, and what the valuation rests on', value: r => `${r.text} ${r.e.reason}`, render: r => h('div', { style: { minWidth: '240px', whiteSpace: 'normal' } }, r.text,
      r.e.dark && r.e.downside && !/^None/.test(r.e.downside) ? small(`Downside: ${r.e.downside}`) : null,
      small(oncePrefixed(`${r.status === 'modelled' ? (r.e.incomeRelevant ? 'Modelled' : 'No income effect') : r.status === 'partial' ? 'Valued in part' : 'Not modelled'}: ${r.e.reason}`)),
      r.val && r.val.void ? small(r.val.void) : null) },
  ], rows, { ctx, stateKey: 'allTable', search: true, limit: 100, sort: { key: 'perPoint', dir: 'desc' }, emptyText: 'No Divinity matches these filters.' });
  return h('div', null,
    states.main.error ? failure(states.main.error) : null,
    h('div', { class: 'row', style: { marginBottom: '8px' } }, stateFilter, kindFilter),
    table,
    small(`“On versus off” is the engine’s change of ${goal.gain} from having that one Divinity on rather than off, with the rest of your current set as it is; it reads the same for active and inactive ones. “Per Divinity Point” divides it by the cost. Not-modelled Divinities have no number and are never recommended for income.`));
}

// ---------------------------------------------------------------------------------------------------------------
// 5. Reset   6. Caveats
// ---------------------------------------------------------------------------------------------------------------

function resetSection(v, { main }) {
  if (!main) return card(null, calculating());
  const { reset, best } = main.advice, R = best.mixWithReset, p = v.st.points, goal = GOALS.find(g => g.id === v.goal);
  const dropped = R.switchOff.filter(x => !x.dark);
  return card(null,
    h('div', { class: 'row' }, badge(reset.worthIt ? 'worth it' : 'not worth it', reset.worthIt ? 'good' : ''), h('strong', null, reset.reason)),
    h('div', { style: { height: '8px' } }),
    kv([
      ['Price', `${fmt(reset.cost)} Divinity Points, gone for good. It deactivates every Divinity; you then allocate again from a pool of ${fmt(R.pool)}.`],
      [`Best set without a Reset (${goal.gain})`, rel(reset.gainWithout)],
      [`Best set with a Reset (${goal.gain})`, [rel(reset.gainWith), h('span', { class: 'muted' }, ' after its price')]],
      ['Normal Divinities a Reset would drop', dropped.length ? dropped.map(x => `${x.name} (${fmt(x.cost)})`).join(', ') : 'none: every active normal Divinity is worth keeping'],
      ['Can you pay it', p.canResetDivinities ? 'yes' : `no: it needs ${fmt(p.resetDivinitiesCost)} Divinity Points in the pool`],
    ]),
    reset.worthIt ? h('div', { style: { marginTop: '10px' } }, h('strong', null, 'After the Reset, compared with now:'), switchLines(R), R.notes.map(t => small(t))) : null,
    small('A Reset is the only way to deactivate a normal Divinity. Dark Divinities never need one: deactivating them is free.'));
}

function caveats(v, { main }) {
  const count = s => v.effects.filter(e => e.status === s).length;
  const nm = count('not modelled'), partial = count('partial'), total = v.effects.length;
  const loadouts = main ? main.advice.notes.find(t => /loadout/i.test(t)) : null;      // the engine says which loadout prices what
  return [
    note([h('strong', null, 'Keep in mind. '), h('ul', { style: { margin: '6px 0 0', paddingLeft: '18px' } },
      h('li', null, `${fmt(nm)} of ${fmt(total)} Divinities are not modelled (aim, Bonus Stage, bosses, Minions, quality of life). They are listed with what they do but never recommended for income. The ones you have on stay on as your choice; options A and C may deactivate Dark ones among them to free their points.`),
      h('li', null, 'A Dark Divinity that would do nothing in a recommended set (Higher Altitudes or Golden Spirit Platform without Ascending Heights, Grapple Run Sprint without Grapple Run, and the like) is deactivated in every option, option B included: that frees its points and costs nothing. A normal one in that position is only pointed out, because it can leave only through a Reset.'),
      h('li', null, `${fmt(partial)} are valued in part: the number rests on a habit or covers only some of the effect. The tables say which, with the inputs in use.`),
      loadouts ? h('li', null, loadouts) : null,
      h('li', null, 'The search evaluates every combination when there are up to 10 candidates. Above that it is a heuristic (dynamic programming plus swaps, tested against brute force), good but not a proof.'),
      h('li', null, 'Rules from the game’s code: Divinity Points are allocated, not spent; a Dark Divinity is deactivated for free; a normal one leaves only through Reset Divinities (20 points, clears everything); at most one boss Dark Divinity and one Elemental Lock at a time.'),
      h('li', null, 'Per-day figures depend on the play profile at the top; active hours read from the save are a low estimate.'))]),
    main && main.advice.notes.length ? fold(v.ctx, 'engineNotes', `Notes from the engine (${fmt(main.advice.notes.length)})`, false, main.advice.notes.map(t => small(t))) : null,
  ];
}

/** Whether Divinities count at all and whether anything can still be activated (the engine's system state and availability). */
function systemNotes(v, { main }) {
  if (!main) return h('span');
  const s = main.advice.system || {}, out = [], list = Object.values(main.values);
  if (s.enabled === false) out.push(note(s.reason || 'Divinities are switched off right now: nothing counts and nothing can be activated.', 'warn'));
  else {
    if (s.darkEnabled === false) { const d = main.advice.dark.find(x => !x.available && x.availabilityReason); out.push(note(`Dark Divinities are not unlocked yet. ${d ? d.availabilityReason : ''}`, 'warn')); }
    const inactive = list.filter(x => !x.active);
    if (inactive.length && !inactive.some(x => x.available)) out.push(note('None of the inactive Divinities can be activated yet; the table at the bottom says what each one needs.', 'warn'));
  }
  return h('div', null, out);
}

// ---------------------------------------------------------------------------------------------------------------

export default {
  id: 'divinities', title: TITLE,
  render(ctx) {
    const { game, save } = ctx;
    let st, effects, inputs;
    try {
      effects = D.divinityEffects(game);
      if (!effects.length) return page(TITLE, LEAD, note('The game data pack has no Divinities (class Divinity). Rebuild the data pack.', 'warn'));
      st = divinityState(game, save);
      inputs = readInputs(ctx);
    } catch (e) { console.error(e); return page(TITLE, LEAD, failure(e)); }

    const goal = GOALS.some(g => g.id === ctx.state.goal) ? ctx.state.goal : (ctx.state.goal = 'souls');
    const byId = new Map(effects.map(e => [e.id, e])), items = new Map(st.items.map(i => [i.id, i]));
    const pins = ctx.state.pins && typeof ctx.state.pins === 'object' && !Array.isArray(ctx.state.pins) ? ctx.state.pins : (ctx.state.pins = {});
    for (const [id, x] of Object.entries(pins)) if (!byId.has(id) || (x !== 'on' && x !== 'off')) delete pins[id];
    const reserve = Math.max(0, Math.min(Math.round(Number(ctx.state.reserve)) || 0, Math.max(0, st.points.total)));
    ctx.state.reserve = reserve;
    const base = {};
    for (const [k, x] of Object.entries(inputs.options)) if (x) base[k] = x;
    const opts = { ...base, goal, keep: effects.filter(e => pins[e.id] === 'on').map(e => e.id), exclude: effects.filter(e => pins[e.id] === 'off').map(e => e.id), reserve };

    const v = {
      ctx, st, effects, byId, items, inputs, goal, pins, reserve, base, opts, root: null,
      // A setting changed: store it, remember the focused field (after Tab that is already the next one), redraw.
      commit(change) {
        change();
        setTimeout(() => {
          const el = document.activeElement;
          focusKey = el && el.dataset && el.dataset.fk ? el.dataset.fk : null;
          ctx.rerender();
        }, 0);
      },
      /** Gives the focus back to the remembered field when a redraw took it away. */
      refocus() {
        if (!focusKey || !v.root || !v.root.isConnected) return;
        const a = document.activeElement;
        if (a && a !== document.body && v.root.contains(a)) return;
        const el = [...v.root.querySelectorAll('[data-fk]')].find(x => x.dataset.fk === focusKey);
        if (el) el.focus({ preventScroll: true });
      },
    };
    v.job = startJob(v);

    const goalSwitch = h('div', { class: 'tabs', style: { marginBottom: '10px' } }, GOALS.map(g => h('button', { class: g.id === goal ? 'active' : '', title: g.what,
      onclick: () => { ctx.state.goal = g.id; ctx.rerender(); } }, g.label)));

    const root = page(TITLE, LEAD,
      header(v),
      section(v, ['main'], d => systemNotes(v, d), { ownErrors: true }),
      st.points.total <= 0 ? note('You have no Divinity Points yet, so nothing can be activated. They come from Minion prestige and from breaking Armory items.', 'warn') : null,
      h('h2', null, 'What to change'),
      goalSwitch,
      section(v, ['main', 'scen'], (d, s) => changeCard(v, d, s)),
      gap(),
      dependsCard(v),
      h('h2', null, 'Dark Divinities: on or off?'),
      section(v, ['main'], d => darkSection(v, d)),
      h('h2', null, 'All Divinities'),
      constraintsCard(v),
      gap(),
      section(v, ['main'], (d, s) => allSection(v, d, s), { ownErrors: true }),
      h('h2', null, 'Reset Divinities: worth it?'),
      section(v, ['main'], d => resetSection(v, d)),
      gap(),
      section(v, ['main'], d => h('div', null, caveats(v, d)), { ownErrors: true }));
    v.root = root;
    setTimeout(() => { v.refocus(); if (v.job.ready) focusKey = null; }, 0);
    return root;
  },
};
