// View: Armory. Rendering only: every formula lives in engine/armoryPlan.js, engine/armory.js, engine/sources.js and
// engine/optimizer.js. Engine scores are RELATIVE, so this view only ever shows percentages between loadouts, items and
// dimensions, never "souls per second".
// The screen is built around the plan of engine/armoryPlan.js: every loadout has a purpose (what it is for), and the plan says
// whether it is optimal, what the ideal item of each slot is, what to hunt and what to upgrade. The plan looks at two
// evolution scenarios (the end of this run, and every enemy evolution unlocked): loadout verdicts use the first, the
// long-term lists both, and the screen shows where they differ instead of offering a scenario switch.
// Settings in ctx.state:
//   tab; purposes { loadoutId: { metric, dimension } } (purposes set by the player); huntWeights { purposeKey: number }
//   (how much each purpose matters for hunt / upgrade priorities; 1 when missing); horizon (planning horizon: highest item
//   level the ideal items use; 0 = as far as the equipment level allows); idealMetric / idealDim ("Ideal items" tab);
//   metric (any engine metric or 'mix'), weights { rage, offline, chest } (mix weights), dimension ('best' or a dimension id),
//   locks { slot: true } (slot stays on the equipped item): the "What to equip" tab; overrides { assumption: value };
//   open { key: bool }; invSlot, invUnused, item (uid of the selected item); scrapScope ('all' | 'souls');
//   bonusSet ('equipped' | 'recommended'); invTable / scrapTable (table memory).
// The default model follows the game's own code where it was read (S.CODE_RECONCILIATION) and the community sheet elsewhere.
import { h, page, card, grid, stat, badge, note, tabs, select, checkbox, dataTable, bar, kv, spacer, empty, fmt, pct } from './ui.js';
import * as A from '../engine/armory.js';
import * as S from '../engine/sources.js';
import * as O from '../engine/optimizer.js';
import * as P from '../engine/armoryPlan.js';
import { divinities } from '../state/progress.js';

const TITLE = 'Armory';
const LEAD = 'Every loadout has a job: the game switches one on for each minigame and for offline, and you keep a few for active play. '
  + 'This screen says for each of them whether it is the best you can build, which item would be ideal in every slot, what to hunt and what to upgrade. '
  + 'Every result is a comparison in percent: the model does not know your global souls multiplier.';
const MAX_WEIGHT = 10;                          // upper bound of a weight (mix weights, purpose weights)
const DEFAULT_HORIZON = 10;                     // planning horizon: item level the ideal items use unless the player sets another
const MAX_HORIZON = 60;                         // upper bound of the planning horizon field
const HORIZON_PRESETS = [10, 16, 20];           // quick choices of the planning horizon, next to the highest level the player owns
const CLOSEST_MARGIN = 0.10;                    // a loadout "looks like" another purpose when it is this much closer to that optimum
const HUNT_ROWS = 12;                           // hunt targets shown before "show all"

// Every engine metric (names from the plan engine) and, for the optimiser tab, the mix of the three soul sources.
const METRIC_LABEL = Object.fromEntries(S.ALL_METRICS.map(id => [id, P.PURPOSE_INFO[id]?.label ?? id]));
const METRIC_WHAT = Object.fromEntries(S.ALL_METRICS.map(id => [id, P.PURPOSE_INFO[id]?.what ?? '']));
const METRICS = [
  ...S.ALL_METRICS.map(id => ({ id, label: METRIC_LABEL[id], what: METRIC_WHAT[id] })),
  { id: 'mix', label: 'Mix of Rage Mode, Offline and Chest Hunt', what: 'weighted mix of the three sources (geometric mean of the Armory multipliers)' },
];
const SOURCE = { rage: S.rageSouls, offline: S.offlineSouls, chest: S.chestHuntSouls };
const SOURCE_LABEL = METRIC_LABEL;
const PLAY_ORIGIN = { save: ['from the save', 'info'], model: ['worked out by the model', ''], default: ['default guess', 'warn'], manual: ['set by hand', 'accent'] };
const PURPOSE_ORIGIN = { type: ['from its type', 'info'], name: ['from its name', 'info'], 'best-fit': ['best fit', ''], manual: ['set by you', 'accent'] };
const KIND_LABEL = { equipped: ['equipped now', 'good'], custom: ['custom', 'info'], auto: ['auto', ''], optimum: ['optimum', 'accent'] };
const ORIGIN_KIND = { save: 'info', gamedata: 'good', 'game code': 'good', 'sheet-constant': 'warn', assumption: '', override: 'accent' };   // badge colours; labels: S.ORIGIN_LABELS
const CONFIDENCE = { direct: ['read directly', 'good'], gaps: ['read with gaps', 'warn'] };   // CODE_RECONCILIATION[].confidence
const CLASS_LABEL = {
  Upgrade: 'upgrade', AscensionSkill: 'ascension', PermanentCraftableItem: 'crafting', TemporaryCraftableItem: 'crafting (temporary)',
  Divinity: 'divinity', StoneOfTime: 'stone',
};
const SELECTED_ROW = 'is-selected';             // class of the selected inventory row (styled inline, see markSelected)
const HIGHLIGHT = 'rgba(224, 169, 74, 0.07)';   // background of rows that need attention

let focusKey = null;       // field that should get focus after the redraw
let afterRender = null;    // one-off action on the freshly drawn inventory tab (restore table scroll, show the detail card)

// ---------------------------------------------------------------------------------------------------------------
// Cache: the plan (context, armory, purposes) depends on (game, save, assumptions, purposes, horizon); everything computed
// from it (reports, optimizer results per metric / dimension / locks, hunt and upgrade lists) lives in `cache` and goes with it.
// ---------------------------------------------------------------------------------------------------------------

const memo = { game: null, save: null, key: null, plan: null, armory: null, sctx: null, cache: new Map() };
function prepare(ctx, planOptions) {
  const key = JSON.stringify(planOptions);
  if (memo.game === ctx.game && memo.save === ctx.save && memo.key === key) return;
  memo.game = ctx.game; memo.save = ctx.save; memo.key = key; memo.cache = new Map();
  memo.plan = P.buildPlan(ctx.game, ctx.save, planOptions);
  memo.armory = memo.plan.armory; memo.sctx = memo.plan.ctx;       // one armory and one context for the whole screen
}
const cached = (key, make) => { if (!memo.cache.has(key)) memo.cache.set(key, make()); return memo.cache.get(key); };

// ---------------------------------------------------------------------------------------------------------------
// Formatting and small building blocks
// ---------------------------------------------------------------------------------------------------------------

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const pctAuto = x => (Number.isFinite(x) ? pct(x, Math.abs(x) >= 10 ? 0 : Math.abs(x) >= 1 ? 1 : 2) : '–');
const share = x => `${fmt(x * 100)}%`;
const times = x => `×${fmt(x, 4)}`;
const small = (...c) => h('div', { class: 'muted', style: { fontSize: '12px' } }, c);
const gainSpan = (x, strong = false) => h('span', {
  class: !Number.isFinite(x) || Math.abs(x) < 1e-9 ? 'muted' : x > 0 ? 'good' : 'bad', style: strong ? { fontWeight: '600' } : null,
}, pctAuto(x));
const yesNo = b => (b ? 'yes' : 'no');
const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;
const originBadge = o => badge(S.ORIGIN_LABELS[o] ?? o ?? '?', ORIGIN_KIND[o] ?? '');
const statLines = it => (it ? it.stats.map(l => l.text).join('\n') : '');
/** Loadout name to show: the equipped set is named here, saved loadouts keep the player's (or the game's) name. */
const loadoutName = lo => (!lo ? '' : lo.kind === 'equipped' ? 'Equipped now' : lo.name);

/** Badge of an item whose equipment level requirement is not met: the game then ignores all of its bonuses. */
const inactiveBadge = it => (it && it.meetsRequirement === false ? badge(`inactive: needs ${it.slot} level ${fmt(it.requiredEquipmentLevel)}`, 'bad') : null);

function itemNode(it, { strong = false } = {}) {
  if (!it) return h('span', { class: 'muted' }, 'empty slot');
  return h('span', { title: statLines(it) },
    h('span', { style: { whiteSpace: 'nowrap' } }, h('span', { style: strong ? { fontWeight: '600' } : null }, it.name),
      it.isKeyItem ? null : h('span', { class: 'muted' }, ` +${it.level}`)),
    it.excellent ? [' ', badge('Excellent', 'accent')] : null,
    it.isKeyItem ? [' ', badge(it.tier ? `Key ${it.tier.index + 1}/${it.tier.count}` : 'Key', 'info')] : null,
    it.meetsRequirement === false ? [' ', inactiveBadge(it)] : null);
}
const itemText = it => (it ? `${it.name}${it.isKeyItem ? '' : ` +${it.level}`}${it.excellent ? ' Excellent' : ''}` : 'empty slot');

/** Where an item sits. Bag position = `slot` from the save + 1; key items have their own bag with its own numbering. */
const whereText = it => (!it ? '' : it.equipped ? 'equipped' : it.bagSlot == null ? '?' : `${it.isKeyItem ? 'Key Items' : 'bag'} #${it.bagSlot + 1}`);
function whereNode(it) {
  if (!it) return '';
  if (it.equipped) return badge('equipped', 'good');
  if (it.bagSlot == null) return h('span', { class: 'muted' }, '?');
  return h('span', { style: { whiteSpace: 'nowrap' } }, it.isKeyItem ? 'Key Items ' : 'bag ', h('strong', null, `#${fmt(it.bagSlot + 1)}`));
}

function plainTable(cols, rows, { rowStyle, emptyText, tall = false } = {}) {
  if (!rows.length && emptyText) return empty(emptyText);
  return h('div', { class: 'table-wrap', style: tall ? { maxHeight: 'none' } : null }, h('table', { class: 'data' },
    h('thead', null, h('tr', null, cols.map(c => h('th', { class: c.num ? 'num' : '', style: { ...(c.wrap ? { whiteSpace: 'normal' } : {}), ...(c.width ? { width: c.width } : {}) } }, c.title)))),
    h('tbody', null, rows.map(r => h('tr', { style: rowStyle ? rowStyle(r) : null }, cols.map(c => h('td', { class: c.num ? 'num' : '' }, c.render(r))))))));
}

/** Collapsible section remembered in ctx.state.open[key]. */
function fold(ctx, key, summary, defaultOpen, ...body) {
  const mem = (ctx.state.open && typeof ctx.state.open === 'object') ? ctx.state.open : (ctx.state.open = {});
  const isOpen = typeof mem[key] === 'boolean' ? mem[key] : defaultOpen;
  return h('details', { open: isOpen, ontoggle: e => { if (e.target.open !== isOpen) { mem[key] = e.target.open; ctx.rerender(); } } },
    h('summary', null, summary), h('div', { style: { marginTop: '10px' } }, body));
}

const segmented = (options, current, onPick) => options.map(o => h('button', {
  class: o.id === current ? 'active' : '', title: o.what ?? null, onclick: () => { if (o.id !== current) onPick(o.id); },
}, o.label));

// ---------------------------------------------------------------------------------------------------------------
// Assumptions (overrides in ctx.state.overrides)
// ---------------------------------------------------------------------------------------------------------------

// Labels, hints and ranges come from the engine (ASSUMPTION_INFO); an assumption without an entry is labelled with its key.
const assumptionFields = () => Object.entries(S.DEFAULT_ASSUMPTIONS).map(([key, def]) => ({
  key, def, type: typeof def === 'boolean' ? 'bool' : 'int', label: key, min: 0, max: 1000, ...(S.ASSUMPTION_INFO[key] ?? {}),
}));

function sanitize(f, v) {
  if (f.type === 'bool') return typeof v === 'boolean' ? v : undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  return clamp(Math.round(v), f.min, f.max);
}

/** Cleans ctx.state.overrides and returns the overrides that really differ from the defaults. */
function readOverrides(ctx) {
  const o = (ctx.state.overrides && typeof ctx.state.overrides === 'object') ? ctx.state.overrides : (ctx.state.overrides = {});
  const clean = {};
  for (const f of assumptionFields()) {
    if (!(f.key in o)) continue;
    const v = sanitize(f, o[f.key]);
    if (v === undefined || v === f.def) { delete o[f.key]; continue; }
    o[f.key] = v; clean[f.key] = v;
  }
  for (const k of Object.keys(o)) if (!(k in S.DEFAULT_ASSUMPTIONS)) delete o[k];
  return clean;
}

// ---------------------------------------------------------------------------------------------------------------
// Evolution scenarios: where to play now, what the gear should aim for (engine: dimensionOutlook, lockedEvolutions)
// ---------------------------------------------------------------------------------------------------------------

/** Renders `make()` at once when its inputs are already computed, otherwise right after the first paint (it takes a moment). */
function deferred(ready, placeholder, make) {
  const safe = () => { try { return make(); } catch (e) { return note(`This part could not be worked out: ${e.message}`, 'bad'); } };
  if (ready) return safe();
  const box = h('div', null, placeholder);
  const fill = tries => setTimeout(() => { if (box.isConnected) box.replaceChildren(safe()); else if (tries > 0) fill(tries - 1); }, 40);
  fill(25);
  return box;
}

/** Badge of a hunt / farm / upgrade row: whether it pays in both long-term scenarios (engine: robust, serves). */
function servesBadge(row) {
  if (row.robust || row.serves === 'both') return badge('pays in both', 'good');
  if (row.serves === 'unlocked-all') return badge('long-term only', 'warn');
  if (row.serves === 'runEnd') return badge('this run only', 'warn');
  return null;
}
/** One figure of a row in both long-term scenarios, one under the other (engine: byScenario). */
function bothScenarios(row, field, format = x => gainSpan(x, true)) {
  const a = row.byScenario?.runEnd?.[field], b = row.byScenario?.['unlocked-all']?.[field];
  if (a == null && b == null) return format(row[field]);
  return [h('div', { style: { whiteSpace: 'nowrap' } }, h('span', { class: 'muted', style: { fontSize: '12px' } }, 'this run '), format(a ?? 0)),
    h('div', { style: { whiteSpace: 'nowrap' } }, h('span', { class: 'muted', style: { fontSize: '12px' } }, 'all unlocked '), format(b ?? 0))];
}

/** The facts behind one row of the outlook: best dimension today, at the end of this run and with everything unlocked. */
function outlookFacts(v, m) {
  const o = v.outlook(m);
  if (o.dimensionFree) return { o, free: true };
  const now = o.scenarios.current.best, end = o.scenarios.runEnd.best, all = o.scenarios['unlocked-all'].best;
  const dims = o.scenarios['unlocked-all'].dimensions, aim = all.ideal;
  const playRow = dims.find(d => d.key === end.owned), aimRow = dims.find(d => d.key === aim);
  // the aim dimension against the play dimension, both with ideal gear and every evolution unlocked (a ratio of engine scores)
  const idealRatio = playRow && aimRow && playRow.ideal > 0 ? aimRow.ideal / playRow.ideal : null;
  const flips = o.drivers.filter(d => d.flipsIdealDimensionTo === aim || d.flipsBestDimensionTo === aim);
  const drivers = flips.length ? flips : aim !== end.owned ? o.drivers.filter(d => d.dimensionKeys.includes(aim)).slice(0, 3) : [];
  return { o, free: false, now, end, all, aim, idealRatio, ownedShare: aimRow?.ownedVsBest ?? null, flips, drivers,
    same: now.owned === end.owned && end.owned === aim && all.owned === aim };
}

function outlookSentence(v, m) {
  const f = outlookFacts(v, m), label = METRIC_LABEL[m] ?? m;
  if (f.free) return `${label} gives the same result in every dimension.`;
  if (f.same) return `Play ${label} in ${f.now.ownedName} and build your gear for it: it is the best dimension today, at the end of this run and with every evolution unlocked.`;
  const parts = [`Play ${label} in ${f.now.ownedName} now${f.end.owned !== f.now.owned ? ` (${f.end.ownedName} by the end of this run)` : ''}.`];
  if (f.aim !== f.end.owned) {
    const names = f.flips.map(d => d.evolution);
    const when = names.length ? `once ${names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}` : names[0]} is unlocked` : 'once its locked evolutions are unlocked';
    parts.push(`Aim your gear at ${f.all.idealName}: it becomes the best ${when}${f.idealRatio ? `, ×${fmt(f.idealRatio)} of ${f.end.ownedName} with ideal gear` : ''}.`);
    if (f.all.owned !== f.aim) parts.push(`With the gear you own today ${f.all.ownedName} would still be ahead${f.ownedShare ? ` (${f.all.idealName} at ${share(f.ownedShare)} of it)` : ''}.`);
  } else if (f.all.owned !== f.end.owned) parts.push(`With every evolution unlocked ${f.all.ownedName} takes over, also with the gear you own.`);
  return parts.join(' ');
}
const driverText = d => `${d.text}${d.effect?.[0] ? `; it makes ${d.effect[0].name} ×${fmt(d.effect[0].ratio)}` : ''}`;

function lockedTable(v, list) {
  return [h('div', { class: 'row', style: { marginBottom: '8px' } },
    h('span', { class: 'muted' }, 'Quest-gated evolutions come back only after their quest is done again; the others are bought with coins in every ascension.'),
    h('button', { onclick: () => v.ctx.navigate('quests') }, 'Open Quests')),
  plainTable([
    { title: 'Evolution', wrap: true, render: e => [h('span', { class: 'muted' }, `${e.from} → `), h('strong', null, e.evolution), e.type ? [' ', badge(e.type, 'info')] : null,
      e.pendingThisRun ? [' ', badge('counted for this run', 'good')] : null] },
    { title: 'Dimensions', wrap: true, render: e => e.dimensions.join(', ') },
    { title: 'Quest', wrap: true, render: e => (e.quest ? [`${e.quest.name}: ${fmt(e.quest.have)} / ${fmt(e.quest.need)}`, h('div', { style: { marginTop: '4px' } }, bar(e.quest.have, e.quest.need))]
      : e.gates?.length ? e.gates.map(g => h('div', null, g.text)) : h('span', { class: 'muted' }, 'no quest')) },
    { title: 'Then costs', num: true, render: e => (e.cost != null ? `${fmt(e.cost)} coins` : '–') },
  ], list, { tall: true })];
}

function outlookCard(v) {
  const { ctx } = v;
  const rows = S.METRICS.map(m => ({ m, f: outlookFacts(v, m) }));
  const locked = v.locked, quest = locked.filter(e => e.quest).length, pending = locked.filter(e => e.pendingThisRun).length;
  return card('Where to play, what to aim for',
    plainTable([
      { title: 'Source', render: x => h('strong', null, METRIC_LABEL[x.m]) },
      { title: 'Play now', wrap: true, render: x => (x.f.free ? 'any dimension' : [x.f.now.ownedName, x.f.end.owned !== x.f.now.owned ? small(`end of this run: ${x.f.end.ownedName}`) : null]) },
      { title: 'Aim your gear at', wrap: true, render: x => (x.f.free ? '–' : [h('span', { class: x.f.aim !== x.f.end.owned ? 'accent' : '', style: { fontWeight: '600' } }, x.f.all.idealName),
        x.f.aim !== x.f.end.owned && x.f.idealRatio ? small(`×${fmt(x.f.idealRatio)} of ${x.f.end.ownedName} with ideal gear, all unlocked`) : x.f.same ? small('the same in every scenario') : null]) },
      { title: 'In plain words', wrap: true, width: '52%', render: x => [outlookSentence(v, x.m), (x.f.drivers ?? []).map(d => small(driverText(d)))] },
    ], rows, { tall: true }),
    small('"Play now" uses the gear you own and the enemies you have today. "Aim" is where an all-ideal set scores best with every enemy and Giant evolution unlocked. ',
      'Which evolutions you have is a momentary state, gear is a long-term decision: that is why the two can differ.'),
    locked.length ? h('div', { style: { marginTop: '10px' } }, fold(ctx, 'locked',
      `Locked evolutions (${fmt(locked.length)}${quest === locked.length ? ', all behind a quest' : `: ${fmt(quest)} behind a quest`}${pending ? `, ${fmt(pending)} counted for this run` : ''})`, false, lockedTable(v, locked)))
      : small('Every enemy and Giant evolution is unlocked: the scenarios are the same.'));
}

// ---------------------------------------------------------------------------------------------------------------
// The plan: summary tiles and the tab "My loadouts"
// ---------------------------------------------------------------------------------------------------------------

/** "score / best - 1" (how far below the best something is) turned into the gain of getting there: best / score - 1. */
const gainToReach = below => (below > -1 ? 1 / (1 + below) - 1 : NaN);
const upgradeStep = u => (u.isKeyItem ? `tier ${fmt(u.level + 1)} → ${fmt(u.toLevel + 1)}` : `+${fmt(u.level)} → +${fmt(u.toLevel)}`);
/** Where an item base comes from (engine: farm source of the base), or null when the engine does not know. */
const farmText = farm => (farm ? `${farm.source}${farm.poolSize > 1 ? ` (one of ${fmt(farm.poolSize)} bases it gives)` : ' (its only base)'}${farm.available === false && farm.requires ? `; first ${farm.requires}` : ''}` : null);

/** An item the plan engine describes as a brief ({ uid, name, level, excellent, ... }): the owned item, or a hypothetical one. */
function briefNode(v, b, { strong = false } = {}) {
  if (!b) return h('span', { class: 'muted' }, 'empty slot');
  const owned = v.byUid.get(b.uid);                      // hypothetical items have uids that are not in the inventory
  if (owned) return itemNode(owned, { strong });
  return h('span', { title: (b.options ?? []).join('\n') },
    h('span', { style: { whiteSpace: 'nowrap' } }, h('span', { style: strong ? { fontWeight: '600' } : null }, b.name),
      b.isKeyItem ? null : h('span', { class: 'muted' }, ` +${b.level}`)),
    b.excellent ? [' ', badge('Excellent', 'accent')] : null,
    b.isKeyItem ? [' ', badge(b.tier != null ? `Key tier ${b.tier + 1}` : 'Key', 'info')] : null);
}

function planTiles(v) {
  const { ctx, reports, dp } = v;
  const go = (tab, node) => h('div', { style: { cursor: 'pointer', display: 'grid' }, title: 'Open this tab', onclick: () => { ctx.state.tab = tab; ctx.rerender(); } }, node);
  const optimal = reports.filter(r => r.optimal).length;
  const worst = reports.reduce((a, r) => (!a || r.vsBestOwned < a.vsBestOwned ? r : a), null);
  const top = v.hunt()[0], hunt = top && (top.robustScore > 0 || top.expectedGain > 0) ? top : null;
  const up = v.upgrades().find(u => u.divinityPoints != null && !u.neverWorth && (u.robustScore > 0 || u.gain > 0));
  return grid('c4',
    go('loadouts', stat('Loadouts at their best', `${fmt(optimal)} of ${fmt(reports.length)}`,
      worst && !worst.optimal ? `furthest: ${loadoutName(worst)}, ${pctAuto(worst.vsBestOwned)} from the best set you own` : 'every loadout is the best you can build')),
    go('hunt', stat('Best item to hunt', hunt ? hunt.name : '–', hunt ? `${pctAuto(hunt.expectedGain)} expected per drop · ${hunt.farm?.source ?? hunt.slot}` : 'no drop is expected to beat what you own')),
    go('upgrade', stat('Best upgrade', up ? `${up.name} ${upgradeStep(up)}` : '–', up ? `${pctAuto(up.gain)} for ${fmt(up.divinityPoints)} Divinity Points` : 'nothing worth upgrading right now')),
    go('upgrade', stat('Divinity Points left', dp ? fmt(dp.left) : '–', dp ? `of ${fmt(dp.total)} in your pool; the rest is allocated to Divinities` : 'not found in the save')));
}

function purposeControls(v, r) {
  const { ctx, sctx } = v, st = ctx.state, p = r.purpose, name = loadoutName(r);
  const metric = typeof p.metric === 'string' ? p.metric : null;
  const set = (m, d) => { if (!m) return; st.purposes[r.id] = { metric: m, dimension: d }; ctx.rerender(); };
  return h('div', { class: 'row', style: { gap: '8px' } },
    h('span', { class: 'muted' }, 'For'),
    h('select', { 'aria-label': `Purpose of ${name}`, title: metric ? METRIC_WHAT[metric] : null, onchange: e => set(e.target.value, p.dimension) },
      metric ? null : h('option', { value: '', selected: true }, p.label),
      S.ALL_METRICS.map(m => h('option', { value: m, selected: m === metric }, METRIC_LABEL[m]))),
    v.dimFree(metric) ? null : [h('span', { class: 'muted' }, 'in'),
      h('select', { 'aria-label': `Dimension for ${name}`, onchange: e => set(metric ?? S.ALL_METRICS[0], e.target.value) },
        h('option', { value: 'best', selected: p.dimension === 'best' }, 'its best dimension'),
        sctx.dimensions.map(d => h('option', { value: d.key, selected: d.key === p.dimension }, d.unlocked ? d.name : `${d.name} (locked)`)))],
    badge(...(PURPOSE_ORIGIN[p.purposeOrigin] ?? [p.purposeOrigin, ''])),
    p.purposeOrigin === 'manual' ? h('button', { title: 'Back to the purpose this screen works out by itself', style: { padding: '0 7px' },
      onclick: () => { delete st.purposes[r.id]; ctx.rerender(); } }, '↺') : null,
    h('span', { class: 'muted', style: { fontSize: '12px' } }, p.why));
}

/** One loadout slot by slot: what is in it, the best owned item, the ideal item and the gaps between them (engine: slotAnalysis, swaps). */
function loadoutSlots(v, r, lo) {
  const swapOf = Object.fromEntries(r.swaps.map(s => [s.slot, s]));
  const rows = r.slots.map(s => ({ s, swap: swapOf[s.slot] ?? null }));
  const bestOwned = x => {
    if (x.swap) {
      return [briefNode(v, x.swap.to, { strong: true }), small(whereText(v.byUid.get(x.swap.to?.uid)) || 'leave the slot empty'),
        x.swap.givesUp.length ? h('div', { class: 'warn', style: { fontSize: '12px' } }, `gives up (not scored): ${x.swap.givesUp.join(', ')}`) : null];
    }
    if (!x.s.isBestOwned) return [briefNode(v, x.s.bestOwned), small(`${whereText(v.byUid.get(x.s.bestOwned?.uid))} · better on its own, but the best set keeps the current item`)];
    return h('span', { class: 'muted' }, 'the one in the loadout');
  };
  const ideal = s => {
    if (s.slotIrrelevant) return h('span', { class: 'muted' }, 'no item of this slot changes this score');
    if (s.isIdeal) return h('span', { class: 'good' }, 'the item in the loadout is the ideal');
    const options = s.lines.filter(l => l.option).map(l => l.name);
    return [briefNode(v, s.ideal), v.byUid.has(s.ideal?.uid) ? small('you own it') : null,
      small(options.length ? `options that count: ${options.join(', ')}` : 'no option counts here: the base, the level and Excellent decide')];
  };
  const table = plainTable([
    { title: 'Slot', render: x => [h('strong', null, x.s.slot), x.swap ? [' ', badge('swap', 'accent')] : null] },
    { title: 'In this loadout', render: x => briefNode(v, x.s.equipped) },
    { title: 'Best you own', wrap: true, render: bestOwned },
    { title: 'This swap alone', num: true, wrap: true, render: x => (x.swap ? gainSpan(x.swap.gain, true) : h('span', { class: 'muted' }, '–')) },
    { title: 'Ideal item', wrap: true, render: x => ideal(x.s) },
    { title: 'Against the ideal', num: true, wrap: true, render: x => (x.s.slotIrrelevant ? h('span', { class: 'muted' }, '–')
      : [h('span', null, 'in the loadout ', gainSpan(x.s.equippedVsIdeal)), x.s.isBestOwned ? null : small('best owned ', pctAuto(x.s.bestOwnedVsIdeal))]) },
  ], rows, { tall: true, rowStyle: x => (x.swap ? { background: HIGHLIGHT } : null) });
  const odds = r.dropOdds, luck = odds && Object.values(odds.fromItems ?? {}).some(x => x > 0);
  return h('div', { style: { marginTop: '12px' } },
    lo?.missingUids.length ? note(`This loadout points to items that are no longer in the inventory (${fmt(lo.missingUids.length)}). Those slots are counted as empty.`, 'warn') : null,
    lo?.conflicts.length ? note(`This loadout has two items in one slot (${lo.conflicts.map(c => c.slot).join(', ')}); the first one is counted.`, 'warn') : null,
    table,
    r.swaps.some(s => s.gain < -1e-9) ? small('A swap with a negative "alone" figure only pays off together with the other swaps (for example two "Souls in <dimension>" items).') : null,
    luck ? small(`Armory drops while this loadout is on: Excellent ${share(odds.excellentChance)}, each option ${share(odds.optionChance)}, a Chest Hunt chest is an Armory Chest ${share(odds.chest.chestHuntPerChest)}. Its drop-chance lines are not part of the score.`) : null,
    small('"Ideal" = the best base for this purpose, Excellent, with every option, at the planning horizon level (set above the tabs). ',
      '"Against the ideal" compares the whole loadout with only this slot changed.'));
}

function loadoutCard(v, r) {
  const { ctx, armory } = v, st = ctx.state;
  const lo = armory.loadouts.find(l => l.id === r.id) ?? null;
  const key = `plan:${r.id}`, isOpen = !!st.open[key];
  const [kindText, kindClass] = KIND_LABEL[r.kind] ?? [r.kind, ''];
  const metric = typeof r.purpose.metric === 'string' ? r.purpose.metric : null;
  const closest = r.closest && metric && r.closest.metric !== metric && r.closest.vsBestOwned > r.vsBestOwned + CLOSEST_MARGIN ? r.closest : null;
  const verdict = r.optimal
    ? [badge('optimal', 'good'), h('span', { class: 'muted' }, 'nothing you own does better')]
    : [h('span', { class: 'muted' }, `${plural(r.swaps.length, 'swap', 'swaps')} would add`), h('span', { class: 'good', style: { fontSize: '18px', fontWeight: '650' } }, pctAuto(gainToReach(r.vsBestOwned)))];
  return h('section', { class: 'card', style: { borderLeft: `3px solid var(${r.optimal ? '--good' : '--accent'})` } },
    h('div', { class: 'row', style: { cursor: 'pointer' }, title: isOpen ? 'Hide the slots' : 'Show it slot by slot', onclick: () => { st.open[key] = !isOpen; ctx.rerender(); } },
      h('span', { class: 'muted' }, isOpen ? '▾' : '▸'), h('strong', { style: { fontSize: '15px' } }, loadoutName(r)), badge(kindText, kindClass),
      lo?.sameAsEquipped ? badge('= equipped', 'good') : null,
      r.missing ? badge(`${plural(r.missing, 'item', 'items')} missing`, 'bad') : null,
      lo?.conflicts.length ? badge('slot conflict', 'bad') : null,
      spacer(), verdict),
    h('div', { style: { margin: '8px 0 6px' } }, purposeControls(v, r)),
    small(r.dimensionFree ?? v.dimFree(metric) ? '' : `Scores best in ${v.dimName(r.dimension)}${!r.optimal && r.targetDimension !== r.dimension ? ` (after the swaps: ${v.dimName(r.targetDimension)})` : ''} · `,
      r.optimal ? '' : `now ${pctAuto(r.vsBestOwned)} from the best set you own · swap: ${r.swaps.map(s => s.slot).join(', ')} · `,
      `against the all-ideal set: this loadout ${pctAuto(r.vsIdeal)}, the best set you own ${pctAuto(r.bestOwnedVsIdeal)}`),
    closest ? note([`These items look built for ${closest.label} rather than ${r.purpose.label}: the loadout is ${pctAuto(closest.vsBestOwned)} from the best set you own for ${closest.label}, against ${pctAuto(r.vsBestOwned)} for ${r.purpose.label}. `,
      h('button', { onclick: () => { st.purposes[r.id] = { metric: closest.metric, dimension: 'best' }; ctx.rerender(); } }, `Judge it for ${closest.label}`)]) : null,
    isOpen ? loadoutSlots(v, r, lo) : null);
}

function loadoutsTab(v) {
  const { ctx, reports } = v, st = ctx.state;
  const manual = Object.keys(st.purposes).filter(id => reports.some(r => r.id === id)).length;
  return h('div', null,
    note(['Each loadout is judged for its own purpose: the game\'s automatic loadouts by their type, your custom ones by their name or by what they fit best. ',
      'Change a purpose with the two lists on its card. "Optimal" means no set of items you own scores higher for that purpose; ',
      'otherwise the card says how much the swaps would add. Click a loadout to see it slot by slot, with the ideal item of every slot. ',
      h('strong', null, `Judged for the enemies you have ${P.SCENARIO_LABELS?.[reports[0]?.evolutionState] ?? 'by the end of this run'}: `),
      'evolutions you have already unlocked count even if you have not bought them yet this ascension.']),
    h('div', { class: 'grid' }, reports.map(r => loadoutCard(v, r))),
    h('div', { class: 'row', style: { marginTop: '12px' } },
      manual ? h('button', { onclick: () => { st.purposes = {}; ctx.rerender(); } }, `Reset the ${plural(manual, 'purpose', 'purposes')} you set`) : null,
      h('span', { class: 'muted' }, 'What each score counts and assumes is listed once, in the '),
      h('a', { href: '#', onclick: e => { e.preventDefault(); st.tab = 'assumptions'; ctx.rerender(); } }, 'Assumptions tab'), h('span', { class: 'muted' }, '.')));
}

// ---------------------------------------------------------------------------------------------------------------
// Tab: Ideal items
// ---------------------------------------------------------------------------------------------------------------

function horizonControl(v) {
  const { ctx } = v, st = ctx.state, own = v.highestOwnedLevel;
  const set = n => v.commit(() => { st.horizon = n; });
  const presets = [...new Set([...HORIZON_PRESETS, ...(own > 0 ? [own] : [])])].sort((a, b) => a - b);
  return h('div', { class: 'row', style: { gap: '8px', marginTop: '12px' } },
    h('label', { class: 'row' }, h('span', { class: 'muted' }, 'Ideal items are counted at level +'),
      h('input', { type: 'number', value: v.horizon, min: 0, max: MAX_HORIZON, step: 1, style: { width: '70px' }, 'data-fk': 'horizon', 'aria-label': 'Planning horizon (item level)',
        onchange: e => v.commit(() => { const n = Number(e.target.value); st.horizon = e.target.value !== '' && Number.isFinite(n) ? clamp(Math.round(n), 0, MAX_HORIZON) : DEFAULT_HORIZON; }) })),
    presets.map(n => h('button', { class: v.horizon === n ? 'active' : '', title: n === own ? 'The highest level among the regular items you own' : null, onclick: () => set(n) },
      n === own ? `+${fmt(n)} (your highest)` : `+${fmt(n)}`)),
    h('button', { class: v.horizon === 0 ? 'active' : '', title: 'Only your equipment level limits the ideal items', onclick: () => set(0) }, 'no limit'),
    h('span', { class: 'muted', style: { fontSize: '12px', flex: '1 1 320px' } },
      'The planning horizon: the item level every "ideal item", hunt target and upgrade comparison on this screen is counted at. '
      + 'Set it to the level you expect to reach; regular items have no level cap in the game code, only your equipment level limits them.'));
}

/**
 * One slot of the "Ideal items" tab. `s` is the slot at the end of this run; `alt` the same slot with every evolution
 * unlocked, given only when the two scenarios differ somewhere; `differs` = this slot is one of the differences.
 */
function idealSlotCard(v, s, alt = null, differs = false) {
  const scenarioBadge = !alt ? null : differs ? badge('differs by scenario', 'warn') : s.slotIrrelevant ? null : badge('safe bet: same in both', 'good');
  const altBlock = differs && alt ? h('div', { style: { marginTop: '10px', paddingTop: '8px', borderTop: '1px dashed var(--line)' } },
    small('With every evolution unlocked'),
    alt.slotIrrelevant ? h('span', { class: 'muted' }, 'no item of this slot changes the score')
      : [h('div', null, briefNode(v, alt.ideal, { strong: true }), v.byUid.has(alt.ideal?.uid) ? [' ', badge('yours', 'good')] : null),
        small(`counts: ${alt.lines.map(l => `${l.text} (${share(l.contribution)})`).join(', ') || 'nothing'}`),
        Math.abs(alt.bestOwnedVsIdeal) > 1e-9 ? small('your best there ', pctAuto(alt.bestOwnedVsIdeal)) : small('you own the ideal for that state')]) : null;
  const owned = v.byUid.get(s.bestOwned?.uid) ?? null;
  const top = s.lines.reduce((m, l) => Math.max(m, l.contribution), 0);
  const ownsIdeal = Math.abs(s.bestOwnedVsIdeal) < 1e-9;
  const dropGain = s.idealAtDropLevel && s.score.bestOwned > 0 ? s.score.idealAtDropLevel / s.score.bestOwned - 1 : null;
  const head = h('div', { class: 'row', style: { marginBottom: '8px' } }, h('strong', { style: { fontSize: '15px' } }, s.slot), scenarioBadge, spacer(),
    s.slotIrrelevant ? badge(differs ? 'does not matter this run' : 'does not matter here') : ownsIdeal ? badge('you own the ideal', 'good') : [h('span', { class: 'muted' }, 'your best'), gainSpan(s.bestOwnedVsIdeal, true)]);
  if (s.slotIrrelevant) {
    return h('section', { class: 'card' }, head,
      h('div', { class: 'muted' }, differs ? 'By the end of this run no item of this slot changes this score.' : 'No item of this slot changes this score. Use the slot for something else (coins, drop chances, quests).'),
      altBlock,
      owned ? h('div', { style: { marginTop: '8px' } }, small('In your best set: '), itemNode(owned), ' ', h('span', { class: 'muted' }, `· ${whereText(owned)}`)) : null);
  }
  return h('section', { class: 'card' }, head,
    differs ? small('By the end of this run') : null,
    h('div', null, briefNode(v, s.ideal, { strong: true }), v.byUid.has(s.ideal?.uid) ? [' ', badge('yours', 'good')] : null),
    s.ideal?.levelReason ? small(`Level: ${s.ideal.levelReason}`) : null,
    farmText(s.ideal?.farm) ? small(`From: ${farmText(s.ideal.farm)}`) : null,
    h('div', { style: { margin: '10px 0 4px' }, class: 'muted' }, 'Lines that count, by their share of the score'),
    s.lines.map(l => h('div', { class: 'row', style: { gap: '8px', flexWrap: 'nowrap', margin: '3px 0' } },
      h('div', { style: { flex: '1 1 auto', minWidth: '0' } }, l.text, ' ', badge(l.option ? 'option' : 'base stat', l.option ? 'accent' : '')),
      h('div', { style: { flex: '0 0 64px' } }, bar(l.contribution, top)),
      h('span', { class: 'num', style: { flex: '0 0 54px' } }, share(l.contribution)))),
    s.irrelevant.length ? small(`Does not count here: ${s.irrelevant.join(', ')}`) : null,
    altBlock,
    h('div', { style: { marginTop: '10px', paddingTop: '8px', borderTop: '1px solid var(--line)' } },
      small('Your best for this purpose'),
      owned ? [itemNode(owned), ' ', h('span', { class: 'muted' }, `· ${whereText(owned)}`)] : h('span', { class: 'muted' }, 'nothing in this slot'),
      dropGain != null && !ownsIdeal ? small(dropGain > 1e-9
        ? `A perfect drop (${s.idealAtDropLevel.name} +${fmt(s.idealAtDropLevel.level)}, Excellent, every option) would already be ${pctAuto(dropGain)} better, before any upgrade.`
        : `Even a perfect drop (${s.idealAtDropLevel.name} +${fmt(s.idealAtDropLevel.level)}, Excellent, every option) would not beat it until it is upgraded.`) : null));
}

function idealTab(v) {
  const { ctx, plan, sctx } = v, st = ctx.state;
  const mine = plan.purposes.filter(p => typeof p.metric === 'string');
  if (!S.ALL_METRICS.includes(st.idealMetric)) { st.idealMetric = mine[0]?.metric ?? S.ALL_METRICS[0]; st.idealDim = mine[0]?.dimension ?? 'best'; }
  if (st.idealDim !== 'best' && !sctx.dimensions.some(d => d.key === st.idealDim)) st.idealDim = 'best';
  const r = cached(`ideal|${st.idealMetric}|${st.idealDim}`, () => P.idealItems(plan, { metric: st.idealMetric, dimension: st.idealDim }));
  const names = p => p.loadouts.map(id => loadoutName(plan.loadouts.find(l => l.id === id)) || id).join(', ');
  const counted = r.slots.filter(s => !s.slotIrrelevant);
  const free = v.dimFree(st.idealMetric);
  // the same slots with every evolution unlocked, shown only when the two long-term scenarios disagree somewhere
  const unlocked = r.scenarios?.['unlocked-all'] ?? null, disagree = new Set((r.disagreements ?? []).map(d => d.slot));
  const altOf = s => (r.agrees === false && unlocked ? unlocked.slots.find(x => x.slot === s.slot) ?? null : null);
  return h('div', null,
    h('div', { class: 'row', style: { marginBottom: '8px' } },
      h('span', { class: 'muted' }, 'Purposes of your loadouts'),
      mine.map(p => h('button', { class: p.metric === st.idealMetric && p.dimension === st.idealDim ? 'active' : '', title: `Used by: ${names(p)}`,
        onclick: () => { st.idealMetric = p.metric; st.idealDim = p.dimension; ctx.rerender(); } }, p.label))),
    h('div', { class: 'row', style: { marginBottom: '10px' } },
      select(ctx, 'idealMetric', S.ALL_METRICS.map(m => ({ value: m, label: METRIC_LABEL[m] })), { label: 'or any purpose' }),
      v.dimFree(st.idealMetric) ? null : select(ctx, 'idealDim', [{ value: 'best', label: 'its best dimension' },
        ...sctx.dimensions.map(d => ({ value: d.key, label: d.unlocked ? d.name : `${d.name} (locked)` }))], { label: 'in', fallback: 'best' })),
    v.levelCaveat ? small(v.levelCaveat) : null,
    note([h('strong', null, `${r.purpose.label}: `), `${METRIC_WHAT[st.idealMetric]}. `,
      free ? 'It is the same in every dimension. '
        : `By the end of this run the all-ideal set scores best in ${v.dimName(r.dimension)}${r.aimDiffers ? ` (the best set you own plays in ${v.dimName(r.playDimension)})` : ''}`
          + `${unlocked && unlocked.dimension !== r.dimension ? `; with every evolution unlocked in ${v.dimName(unlocked.dimension)}` : ''}. `,
      `${fmt(counted.length)} of ${fmt(r.slots.length)} slots count for it. `,
      'The ideal item of a slot is the best base, Excellent, with every option; each slot is judged with the best items you own in the other slots.']),
    !free && st.idealDim === 'best' ? note(outlookSentence(v, st.idealMetric), outlookFacts(v, st.idealMetric).same ? 'good' : 'warn') : null,
    r.agrees === false ? note([h('strong', null, 'The two scenarios want different items. '), r.scenarioNote ?? '',
      ` ${fmt(r.slots.length - disagree.size)} of ${fmt(r.slots.length)} slots are the same in both: those are safe bets. The others show both items.`], 'warn')
      : r.scenarios ? small('The ideal items are the same at the end of this run and with every evolution unlocked.') : null,
    h('div', { class: 'grid', style: { gridTemplateColumns: 'repeat(auto-fill, minmax(330px, 1fr))' } }, r.slots.map(s => idealSlotCard(v, s, altOf(s), disagree.has(s.slot)))));
}

// ---------------------------------------------------------------------------------------------------------------
// Tab: What to hunt
// ---------------------------------------------------------------------------------------------------------------

/** How much each purpose matters for the hunt and upgrade lists (ctx.state.huntWeights; 1 when not set). */
function weightControls(v) {
  const { ctx, plan } = v, st = ctx.state;
  const custom = plan.purposes.some(p => v.weightOf(p.key) !== 1);
  const names = p => p.loadouts.map(id => loadoutName(plan.loadouts.find(l => l.id === id)) || id).join(', ');
  return card('How much each purpose matters to you',
    h('div', { class: 'row', style: { gap: '14px' } }, plan.purposes.map(p => h('label', { class: 'row', style: { gap: '6px' }, title: `Used by: ${names(p)}` },
      h('span', null, p.label),
      h('input', { type: 'number', value: v.weightOf(p.key), min: 0, max: MAX_WEIGHT, step: 1, style: { width: '58px' }, 'data-fk': `hw:${p.key}`, 'aria-label': `Weight of ${p.label}`,
        onchange: e => v.commit(() => {
          const n = Number(e.target.value), w = e.target.value !== '' && Number.isFinite(n) ? clamp(Math.round(n), 0, MAX_WEIGHT) : 1;
          if (w === 1) delete st.huntWeights[p.key]; else st.huntWeights[p.key] = w;
        }) }))),
      custom ? h('button', { onclick: () => v.commit(() => { st.huntWeights = {}; }) }, 'All equal again') : null),
    small('Equal by default. A purpose with weight 0 is ignored; 3 counts three times as much as 1. The same weights rank "What to hunt" and "What to upgrade".'));
}

/** A recipe requirement as "name have / need", green when met (engine: farm row recipe). */
const requirementNode = q => h('span', { class: q.met === false ? 'bad' : q.met ? 'good' : 'muted', style: { whiteSpace: 'nowrap' } },
  `${q.name} ${q.have == null ? '?' : fmt(q.have)} / ${fmt(q.need)}`);

/**
 * Where to farm: the game decides the equipment type by the source, so the choice the player has is which activity to play
 * or which chest to craft (engine: farmPriorities). One row per source, ranked by expected Armory gain per run.
 */
function farmCard(v) {
  const { ctx, plan } = v;
  const rows = v.farm().map((f, i) => ({ ...f, rank: i + 1 }));
  const pays = f => (f.robustScore ?? f.expectedGainPerRun) > 0 || f.expectedGainPerRun > 0;
  const worth = rows.filter(pays), rest = rows.filter(f => !pays(f));
  const top = worth.reduce((m, f) => Math.max(m, f.robustScore ?? f.expectedGainPerRun), 0);
  const wornBy = f => loadoutName(plan.loadouts.find(l => l.id === f.loadoutId)) || f.loadoutName || '?';
  const where = f => [h('strong', null, f.label), ' ', badge(f.kind === 'craft' ? 'craft' : f.kind === 'boss' ? 'boss' : 'minigame'),
    f.recipe?.canCraft ? [' ', badge(`can craft ${fmt(f.recipe.craftsAffordable)} now`, 'good')] : null,
    !f.available && f.requires ? h('div', { class: 'warn', style: { fontSize: '12px' } }, `First: ${f.requires}`) : null,
    f.recipe ? h('div', { style: { fontSize: '12px', marginTop: '2px' } }, h('span', { class: 'muted' }, 'Recipe (have / need): '),
      f.recipe.requirements.map((q, i) => [i ? ', ' : '', requirementNode(q)]),
      f.recipe.needsFreeArmorySlot ? h('span', { class: 'muted' }, ' · needs a free Armory slot') : null) : null,
    f.recipe ? null : small(f.note)];        // a craft's note repeats its recipe
  const levers = f => [h('div', null, h('span', { class: 'muted' }, 'Rolled with '), wornBy(f), h('span', { class: 'muted' }, `: Excellent ${share(f.excellentChance)}, each option ${share(f.optionChance)}`)),
    f.divinities.map(d => h('div', { style: { fontSize: '12px', marginTop: '3px' } }, badge(d.active ? 'active' : 'off', d.active ? 'good' : ''), ' ',
      h('span', null, `Dark Divinity ${d.name}`), h('span', { class: 'muted' }, ` (${fmt(d.cost)} Divinity Points): ${d.effect}`)))];
  const cols = [
    { title: '#', num: true, render: f => fmt(f.rank) },
    { title: 'Where', wrap: true, width: '33%', render: where },
    { title: 'Feeds', wrap: true, width: '14%', render: f => [badge(f.slot, 'info'), small(f.pool.map(b => b.name).join(', '))] },
    { title: 'Gain per run', wrap: true, width: '19%', render: f => [bothScenarios(f, 'expectedGainPerRun'), h('div', { style: { margin: '4px 0' } }, bar(f.robustScore ?? f.expectedGainPerRun, top, f.rank === 1 ? 'good' : '')),
      servesBadge(f),
      small(`item chance ${share(f.chancePerRun)} per ${f.runUnit}`),
      Number.isFinite(f.runsPerBetterItem) && f.runsPerBetterItem > 0 ? small(`a better item about every ${fmt(Math.max(1, Math.round(f.runsPerBetterItem)))} runs`) : small('no better item expected')] },
    { title: 'Rolls and levers', wrap: true, width: '30%', render: levers },
  ];
  return card('Where to farm',
    note(['The game picks the equipment type by the source: each activity and each craftable chest gives one type only, and the base is a random pick from its pool. ',
      'So you choose what to play or craft, not which base drops. Gain per run (one completed stage, hunt, climb, boss kill or craft) is weighted over your purposes and shown for the end of this run and for every evolution unlocked; ',
      'sources that pay in both come first. Not per hour.']),
    plainTable(cols, worth, { tall: true, rowStyle: f => (f.recipe?.canCraft ? { background: 'rgba(94, 201, 138, 0.07)' } : null), emptyText: 'No source is expected to give a better item than you own.' }),
    rest.length ? h('div', { style: { marginTop: '10px' } }, fold(ctx, 'farmRest', `Sources with nothing to gain right now (${fmt(rest.length)})`, false, plainTable(cols, rest, { tall: true }))) : null);
}

function huntTab(v) {
  const { ctx, plan } = v, st = ctx.state;
  const rows = v.hunt().map((r, i) => ({ ...r, rank: i + 1 }));
  const pays = r => (r.robustScore ?? r.expectedGain) > 0 || r.expectedGain > 0;
  const worth = rows.filter(pays), rest = rows.filter(r => !pays(r));
  const showAll = !!st.open.huntAll, shown = showAll ? worth : worth.slice(0, HUNT_ROWS);
  const top = worth.reduce((m, r) => Math.max(m, r.robustScore ?? r.expectedGain), 0);
  const usedBy = r => r.usedBy.map(id => loadoutName(plan.loadouts.find(l => l.id === id)) || id);
  const odds = v.odds;
  // the same figure with no planning horizon, for the top row only (a second plan, built when this tab is first opened)
  const unlimited = v.horizon && worth[0] ? v.huntNoHorizon().find(r => r.itemId === worth[0].itemId) ?? null : null;
  const source = r => (r.farm ? [small(`From ${r.farm.source}${r.farm.poolSize > 1 ? ` (one of ${fmt(r.farm.poolSize)} bases)` : ' (its only base)'}`),
    !r.farm.available && r.farm.requires ? h('div', { class: 'warn', style: { fontSize: '12px' } }, `First: ${r.farm.requires}`) : null]
    : small('where it drops is not known to the engine'));
  const perfect = r => (r.perfectRoll && Number.isFinite(r.perfectRoll.oneInSourceDrops)
    ? small(`perfect roll (Excellent and the ${plural(r.perfectRoll.options, 'option', 'options')} that count): 1 in ${fmt(Math.round(r.perfectRoll.oneInSourceDrops))} items of its source`) : null);
  return h('div', null,
    weightControls(v),
    h('div', { style: { height: '14px' } }),
    farmCard(v),
    h('h2', null, 'Which bases are worth keeping'),
    note(['Item bases ranked by what one random drop of that base is worth to you, in two scenarios: the enemies you will have by the end of this run, and every evolution unlocked. ',
      'Bases that pay in both come first; "long-term only" pays once the locked evolutions are back, "this run only" stops paying then. ',
      h('strong', null, 'Expected gain per drop'), ' counts the roll taken to the level you can raise it to (levels are bought with Divinity Points), against your own items taken to theirs; ',
      '"as it drops" compares the drop at its drop level with what you own today. ',
      `Your drop odds: Excellent ${share(odds.excellentChance)}, each possible option ${share(odds.optionChance)}, level +${fmt(odds.minLevel)} to +${fmt(odds.maxLevel)}.`]),
    plainTable([
      { title: '#', num: true, render: r => fmt(r.rank) },
      { title: 'Item base', wrap: true, render: r => [h('strong', null, r.name), ' ', badge(r.slot, 'info'), source(r)] },
      { title: 'Expected gain per drop', wrap: true, render: r => [bothScenarios(r, 'expectedGain'), h('div', { style: { margin: '4px 0' } }, bar(r.robustScore ?? r.expectedGain, top, r.rank === 1 ? 'good' : '')),
        servesBadge(r),
        small(`as it drops: ${pctAuto(r.expectedGainNow)}`),
        r.rank === 1 && unlimited ? h('div', { class: 'muted', style: { fontSize: '12px' }, title: 'The same figure when ideal items are planned at the highest level your equipment level allows' },
          `with no planning horizon: ${pctAuto(unlimited.expectedGain)}`) : null] },
      { title: 'A better item', num: true, wrap: true, render: r => [h('strong', null, share(r.beatChance)), small('of drops of this base'),
        Number.isFinite(r.runsPerBetterItem) && r.runsPerBetterItem > 0 ? small(`about one every ${fmt(Math.max(1, Math.round(r.runsPerBetterItem)))} runs of its source`) : null,
        small(`as it drops: ${share(r.beatChanceNow)}`)] },
      { title: 'Keep a drop when it has', wrap: true, render: r => [r.keepOptions.length ? r.keepOptions.slice(0, 4).join(', ') : h('span', { class: 'muted' }, 'no option needed: Excellent and the base decide'),
        usedBy(r).length ? small(`for: ${usedBy(r).join(', ')}`) : null, perfect(r),
        r.optionQuirk ? small(r.optionQuirk) : null,
        h('details', { style: { fontSize: '12px', marginTop: '4px' } }, h('summary', null, 'by purpose'),
          r.byPurpose.map(b => h('div', { class: 'muted', style: { marginTop: '3px' } },
            h('span', { style: { color: 'var(--text)' } }, b.label), ` (weight ${share(b.weight)}): ${pctAuto(b.expectedGain)} per drop, beats yours in ${share(b.beatChance)}, a perfect roll is ${pctAuto(b.gapToIdeal)} above your best`,
            b.relevantOptions.length ? `; options: ${b.relevantOptions.join(', ')}` : '')))] },
    ], shown, { tall: true, emptyText: 'No drop is expected to beat what you own for the purposes that count.' }),
    worth.length > HUNT_ROWS ? h('div', { class: 'table-foot' }, h('a', { href: '#', onclick: e => { e.preventDefault(); st.open.huntAll = !showAll; ctx.rerender(); } },
      showAll ? `Show the top ${fmt(HUNT_ROWS)} only` : `Show all ${fmt(worth.length)} bases with something to gain`)) : null,
    rest.length ? h('div', { style: { marginTop: '12px' } }, fold(ctx, 'huntRest', `Not worth keeping now (${plural(rest.length, 'base', 'bases')})`, false, plainTable([
      { title: 'Item base', render: r => [r.name, ' ', badge(r.slot, 'info')] },
      { title: 'Why', wrap: true, render: r => r.reason },
      { title: 'A perfect roll over your best', num: true, wrap: true, render: r => (r.gapToIdeal > 1e-9 ? gainSpan(r.gapToIdeal) : h('span', { class: 'muted' }, '–')) },
    ], rest, { tall: true }))) : null,
    small('Key items are not on this list: they do not drop at random.'));
}

// ---------------------------------------------------------------------------------------------------------------
// Tab: What to upgrade
// ---------------------------------------------------------------------------------------------------------------

function upgradeTab(v) {
  const { ctx, plan, dp } = v;
  const rows = v.upgrades();
  const possible = rows.filter(u => u.divinityPoints != null && !u.neverWorth);
  const pays = u => (u.robustScore ?? u.gain) > 0 || u.gain > 0;
  const worth = possible.filter(pays).map((u, i) => ({ ...u, rank: i + 1 })), noGain = possible.filter(u => !pays(u));
  const never = rows.filter(u => u.neverWorth), done = rows.filter(u => u.divinityPoints == null && !u.neverWorth);
  // affordable = the engine's check of Divinity Points left and of every material of the next level
  const affordable = worth.filter(u => u.affordable === true);
  const first = worth[0] ?? null;
  const item = u => v.byUid.get(u.uid) ?? null;
  const serves = u => u.byLoadout.filter(b => b.gain > 1e-9).sort((a, b) => b.gain - a.gain)
    .map(b => ({ name: b.loadout ? loadoutName(plan.loadouts.find(l => l.id === b.loadout)) || b.name : b.name, gain: b.gain }));
  const materials = u => u.materials.map(m => h('div', { class: m.met === false ? 'bad' : 'muted', style: { fontSize: '12px' } },
    `+ ${fmt(m.amount)} ${m.material}${m.have != null ? ` (you have ${fmt(m.have)})` : ''}`));
  return h('div', null,
    weightControls(v),
    h('div', { style: { height: '14px' } }),
    grid('c3',
      stat('Divinity Points left', dp ? fmt(dp.left) : '–', dp ? `of ${fmt(dp.total)}; ${fmt(dp.allocated)} are allocated to active Divinities` : 'not found in the save'),
      stat('Affordable now', affordable.length ? plural(affordable.length, 'upgrade', 'upgrades') : 'none',
        affordable.length ? affordable.map(u => `${u.name} ${upgradeStep(u)}`).join(', ')
          : first?.missing?.length ? `the top upgrade is short by ${first.missing.join(', ')}` : ''),
      stat('Top upgrade', first ? `${first.name} ${upgradeStep(first)}` : '–', first ? `${pctAuto(first.gain)} for ${fmt(first.divinityPoints)} Divinity Points` : 'nothing worth upgrading right now')),
    note(['Items ranked by gain per Divinity Point of their next level, over every loadout that uses them (weighted as set above), ',
      'for the end of this run and for every evolution unlocked; upgrades that pay in both come first. ',
      dp?.armoryItemUpgrade?.formula ? `Cost rule from the game code: ${dp.armoryItemUpgrade.formula}. ` : '',
      'An upgrade never changes Excellent or the options, and spent points do not come back.']),
    v.levelCaveat ? small(v.levelCaveat) : null,
    plainTable([
      { title: '#', num: true, render: u => fmt(u.rank) },
      { title: 'Item', wrap: true, render: u => [itemNode(item(u), { strong: true }), h('span', { class: 'muted' }, ` → ${u.isKeyItem ? `tier ${fmt(u.toLevel + 1)}` : `+${fmt(u.toLevel)}`}`), ' ', badge(u.slot, 'info'),
        u.atIdeal ? [' ', badge('already the ideal roll', 'good')] : null, small(whereText(item(u)))] },
      { title: 'Cost', num: true, wrap: true, render: u => [h('strong', null, `${fmt(u.divinityPoints)} DP`), materials(u),
        u.affordable === true ? h('div', null, badge('affordable now', 'good'))
          : u.affordable === false ? h('div', { class: 'warn', style: { fontSize: '12px' } }, `short by ${u.missing.join(', ')}`) : null] },
      { title: 'Gain', wrap: true, render: u => [bothScenarios(u, 'gain'), small(`${pctAuto(u.gainPerDivinityPoint * 100)} per 100 DP this run`), servesBadge(u)] },
      { title: 'Which loadouts gain', wrap: true, render: u => { const list = serves(u); return [list.slice(0, 3).map(b => h('div', null, b.name, ' ', gainSpan(b.gain))),
        list.length > 3 ? h('details', { style: { fontSize: '12px' } }, h('summary', null, `${fmt(list.length - 3)} more`), list.slice(3).map(b => h('div', null, b.name, ' ', gainSpan(b.gain)))) : null]; } },
    ], worth, { tall: true, emptyText: 'No upgrade of an item you use would raise a score right now.' }),
    small('DP = Divinity Points. "Gain" is the weighted gain over your purposes; the per-loadout figures are the gain of that loadout alone. Levels are limited by the equipment level and by the planning horizon set above the tabs.'),
    h('h3', { style: { margin: '18px 0 8px' } }, `Never worth upgrading (${fmt(never.length)})`),
    plainTable([
      { title: 'Item', wrap: true, render: u => [itemNode(item(u)), ' ', badge(u.slot, 'info')] },
      { title: 'A better one you own', wrap: true, render: u => (u.betterOwned ? [briefNode(v, u.betterOwned), ' ', h('span', { class: 'muted' }, `· ${whereText(v.byUid.get(u.betterOwned.uid))}`)] : h('span', { class: 'muted' }, '–')) },
      { title: 'Why', wrap: true, render: () => 'at their top levels the other item scores higher in every loadout that uses this one' },
    ], never, { tall: true, emptyText: 'Every item you use is the best of its slot to invest in.' }),
    noGain.length || done.length ? h('div', { style: { marginTop: '12px' } }, fold(ctx, 'upgradeRest', `No gain or no further level (${plural(noGain.length + done.length, 'item', 'items')})`, false, plainTable([
      { title: 'Item', wrap: true, render: u => [itemNode(item(u)), ' ', badge(u.slot, 'info')] },
      { title: 'Why', wrap: true, render: u => (u.divinityPoints == null ? u.reason : 'its next level raises none of the scores of the loadouts that use it') },
    ], [...noGain, ...done], { tall: true }))) : null);
}

// ---------------------------------------------------------------------------------------------------------------
// Tab: What to equip (the optimiser: any metric, any dimension, slot locks)
// ---------------------------------------------------------------------------------------------------------------

function controls(v) {
  const { ctx, sctx } = v, st = ctx.state;
  const weightInput = k => h('label', { class: 'row', style: { gap: '4px' } }, h('span', { class: 'muted' }, SOURCE_LABEL[k]),
    h('input', { type: 'number', value: st.weights[k], min: 0, max: MAX_WEIGHT, step: 1, style: { width: '58px' }, 'data-fk': `w:${k}`, 'aria-label': `Weight: ${SOURCE_LABEL[k]}`,
      onchange: e => v.commit(() => { const n = Number(e.target.value); st.weights[k] = e.target.value !== '' && Number.isFinite(n) ? clamp(Math.round(n), 0, MAX_WEIGHT) : 1; }) }));
  return h('div', { class: 'row', style: { margin: '0 0 14px' } },
    h('label', { class: 'row' }, h('span', { class: 'muted' }, 'Optimize for'),
      h('select', { 'aria-label': 'Metric to optimize for', title: METRICS.find(m => m.id === st.metric)?.what ?? null, onchange: e => { st.metric = e.target.value; ctx.rerender(); } },
        METRICS.map(m => h('option', { value: m.id, selected: m.id === st.metric }, m.label)))),
    st.metric === 'mix' ? [h('span', { class: 'muted' }, 'weights:'), S.METRICS.map(weightInput)] : null,
    spacer(),
    select(ctx, 'dimension', [
      { value: 'best', label: 'best (picked by the engine)' },
      ...sctx.dimensions.map(d => ({ value: d.key, label: d.unlocked ? d.name : `${d.name} (locked)` })),
    ], { label: 'Dimension', fallback: 'best' }));
}

/**
 * One metric of a set of items by dimension: the values, the dimension it scores best in and the score there.
 * The three soul sources have a result object in the engine; the other metrics are read from evaluateLoadout, and their best
 * dimension is the best allowed one (unlocked only, unless the assumption says otherwise), which is how the optimizer picks it.
 */
function byDimension(v, m, items) {
  if (SOURCE[m]) { const r = v.src(m, items); return { values: r.byDimension, best: r.best?.dimension ?? null, bestScore: r.best?.score ?? 0 }; }
  const dims = cached(`ev|${items.map(i => i.uid).join(',')}`, () => S.evaluateLoadout(items, v.sctx).dimensions);
  const values = Object.fromEntries(Object.entries(dims).map(([k, d]) => [k, d[m]]));
  const allowed = v.sctx.dimensions.filter(d => !v.sctx.assumptions.onlyUnlockedDimensions || d.unlocked);
  let best = null;
  for (const d of (allowed.length ? allowed : v.sctx.dimensions)) if (best == null || values[d.key] > values[best]) best = d.key;
  return { values, best, bestScore: best ? values[best] : 0 };
}

function tiles(v) {
  const { rec, armory, dimension } = v;
  const changedSlots = rec.perSlot.filter(p => p.changed).map(p => p.slot);
  const single = typeof rec.bestDimension === 'string';
  const recDim = v.dimText(rec.bestDimension), curDim = v.dimText(rec.current.bestDimension);
  let dimHint;
  if (dimension === 'best') dimHint = single ? (recDim === curDim ? 'same as for the equipped loadout' : `equipped loadout: ${curDim}`) : recDim;
  else dimHint = single ? `the best one for this loadout would be ${v.dimName(byDimension(v, v.metric, rec.items).best)}` : 'picked by hand for every source';
  return grid('c4',
    stat('Gain over the equipped loadout', h('span', { class: rec.gain > 1e-9 ? 'good' : '' }, pctAuto(rec.gain)), `${v.metricLabel} · relative result`),
    stat('Slots to change', `${fmt(rec.changes)} of ${fmt(rec.perSlot.length)}`, changedSlots.length ? changedSlots.join(', ') : 'the equipped loadout is already the best'),
    v.dimFree(v.metric) ? stat('Best dimension', 'any', `${v.metricLabel} is the same in every dimension`)
      : stat(dimension === 'best' ? 'Best dimension' : 'Chosen dimension', dimension !== 'best' ? v.dimName(dimension) : single ? recDim : 'depends on the source', dimHint),
    stat('Inventory', plural(armory.items.length, 'item', 'items'), `in the bags: ${fmt(armory.items.filter(i => !i.equipped).length)} · saved loadouts: ${fmt(armory.loadouts.length - 1)}`));
}

function recommendation(v) {
  const { ctx, rec } = v, st = ctx.state;
  const lockCount = Object.keys(st.locks).length;
  const why = p => {
    if (p.locked) return 'locked on the current item';
    if (!p.changed) return p.lines.length ? `stays: ${p.lines.join(', ')}` : 'no item of this slot affects this result';
    return p.lines.length ? p.lines.join(', ') : 'no line of this item counts directly: the gain comes from a different best dimension';
  };
  const rows = rec.perSlot.map(p => ({ p, cur: v.item(p.current), ch: v.item(p.chosen) }));
  const table = plainTable([
    { title: 'Slot', render: r => [h('strong', null, r.p.slot), r.p.changed ? [' ', badge('change', 'accent')] : null] },
    { title: 'Now', render: r => itemNode(r.cur) },
    { title: 'Equip', wrap: true, render: r => [r.p.changed ? itemNode(r.ch, { strong: true }) : h('span', { class: 'muted' }, 'no change'), small(why(r.p))] },
    { title: 'Where it is', render: r => (r.p.changed ? whereNode(r.ch) : '') },
    { title: 'This swap alone', num: true, render: r => (r.p.changed ? [gainSpan(r.p.gainAlone, true), small(`without it ${pctAuto(-r.p.lossIfReverted)}`)] : h('span', { class: 'muted' }, '–')) },
    { title: 'Keep current', render: r => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!st.locks[r.p.slot], 'aria-label': `Lock slot ${r.p.slot}`,
      onchange: e => { if (e.target.checked) st.locks[r.p.slot] = true; else delete st.locks[r.p.slot]; ctx.rerender(); } }), h('span', { class: 'muted' }, 'lock')) },
  ], rows, { tall: true, rowStyle: r => (r.p.changed ? { background: HIGHLIGHT } : null) });

  const head = rec.changes
    ? h('div', { class: 'row', style: { margin: '0 0 10px' } },
      h('span', { class: 'good', style: { fontSize: '22px', fontWeight: '650' } }, pctAuto(rec.gain)),
      h('span', { class: 'muted' }, `${v.metricLabel} over the equipped loadout, after ${plural(rec.changes, 'swap', 'swaps')}, dimension: ${v.dimText(rec.bestDimension)}`))
    : note(lockCount ? 'With these locks there is nothing to improve.' : `The equipped loadout is already the best one your inventory can build for: ${v.metricLabel}.`, 'good');
  const lockLine = lockCount ? h('div', { class: 'row', style: { marginTop: '10px' } },
    badge(`locked slots: ${fmt(lockCount)}`, 'warn'),
    h('span', { class: 'muted' }, 'Without locks the gain would be ', gainSpan(v.free().optimum.gain), '.'),
    h('button', { onclick: () => { st.locks = {}; ctx.rerender(); } }, 'Unlock all')) : null;

  const alternatives = fold(ctx, 'alternatives', 'Next best items in every slot', false, plainTable([
    { title: 'Slot', render: r => r.p.slot },
    { title: 'Chosen', render: r => itemNode(r.ch) },
    { title: 'Instead of it (whole loadout compared with the recommended one)', wrap: true, render: r => (r.p.alternatives.length
      ? r.p.alternatives.map(a => h('div', null, itemNode(v.item(a)), ' ', gainSpan(a.ratio - 1), ' ', h('span', { class: 'muted' }, `· ${whereText(v.item(a))}`)))
      : h('span', { class: 'muted' }, r.p.locked ? 'slot locked' : 'no other items')) },
  ], rows));

  return card('What to equip', head, table, lockLine,
    h('div', { style: { marginTop: '10px' } }, alternatives),
    small('Bag position is the position stored in the save plus 1 (the first place is #1). Key items have a separate bag with its own numbering. ',
      '"This swap alone" = the gain when you change only this slot; "without it" = what the recommended loadout loses when this slot stays as it is.'));
}

function sourcesCard(v) {
  const { rec } = v;
  const rows = S.METRICS.map(m => {
    const r = v.src(m, rec.items);
    return { m, dim: r.dimension, gain: r.relativeTo(v.src(m, rec.current.items)).gain };
  });
  // a metric outside the three soul sources: its own row first (gain and dimension straight from the optimizer)
  if (typeof v.metric === 'string' && !SOURCE[v.metric]) rows.unshift({ m: v.metric, dim: typeof rec.bestDimension === 'string' && !v.dimFree(v.metric) ? rec.bestDimension : null, gain: rec.gain });
  const used = m => (typeof v.metric === 'string' ? v.metric === m : v.metric[m] > 0);
  return card('Recommended loadout in the soul sources',
    plainTable([
      { title: 'Source', render: r => [SOURCE_LABEL[r.m], used(r.m) ? [' ', badge('optimized', 'accent')] : null] },
      { title: 'Compared with equipped', num: true, wrap: true, render: r => gainSpan(r.gain, true) },
      { title: v.dimension === 'best' ? 'Best dimension' : 'Dimension', wrap: true, render: r => (r.dim ? v.dimName(r.dim) : '–') },
    ], rows, { tall: true }),
    small('A loadout built for one job can be worse at another. That is why every saved loadout has its own purpose in "My loadouts".'));
}

function dimensionsCard(v) {
  const { rec, sctx } = v;
  const list = typeof v.metric === 'string' ? [v.metric] : S.METRICS.filter(m => v.metric[m] > 0);
  const data = Object.fromEntries(list.map(m => [m, byDimension(v, m, rec.items)]));
  const first = data[list[0]];
  const current = list.length === 1 ? byDimension(v, list[0], rec.current.items) : null;
  const order = [...sctx.dimensions].sort((a, b) => (first.values[b.key] ?? 0) - (first.values[a.key] ?? 0));
  const top = first.values[order[0]?.key] ?? 0;
  if (list.length === 1 && order.every(d => Math.abs((first.values[d.key] ?? 0) - top) <= 1e-9 * Math.abs(top))) {
    return card('Dimensions for the recommended loadout', h('span', { class: 'muted' }, `${SOURCE_LABEL[list[0]]} gives the same result in every dimension.`));
  }
  const cols = [
    { title: 'Dimension', render: d => [d.name, d.key === v.dimension ? [' ', badge('chosen', 'accent')] : null, d.unlocked === false ? [' ', badge('locked', 'bad')] : null] },
    ...list.map(m => ({ title: list.length > 1 ? SOURCE_LABEL[m] : 'Compared with the best dimension', num: true, wrap: true, render: d => {
      const { best, bestScore, values } = data[m], score = values[d.key];
      if (!best || !(bestScore > 0)) return '–';
      const isBest = best === d.key;
      return [isBest ? h('span', { class: 'good', style: { fontWeight: '600' } }, 'best') : gainSpan(score / bestScore - 1),
        list.length === 1 ? h('div', { style: { marginTop: '4px' } }, bar(score, bestScore, isBest ? 'good' : '')) : null];
    } })),
    ...(current ? [{ title: 'Recommended vs equipped in this dimension', num: true, wrap: true,
      render: d => (current.values[d.key] > 0 ? gainSpan(first.values[d.key] / current.values[d.key] - 1) : '–') }] : []),
  ];
  return card('Dimensions for the recommended loadout', plainTable(cols, order, { tall: true }),
    small(sctx.assumptions.onlyUnlockedDimensions ? '"Best" is picked among your unlocked dimensions (change it in the assumptions).' : '"Best" is picked among all dimensions, locked ones included.'));
}

function equipTab(v) {
  const { ctx } = v, gap = () => h('div', { style: { height: '14px' } });
  return h('div', null,
    note(['The free optimiser: pick any metric and dimension, lock the slots you want to keep, and see the best set your inventory can build against what is equipped right now. ',
      'For the loadouts you have saved, "My loadouts" does this for each of them with its own purpose.']),
    controls(v), tiles(v), gap(), recommendation(v), gap(),
    h('div', { class: 'grid c2', style: { alignItems: 'start' } }, sourcesCard(v), dimensionsCard(v)), gap(),
    fold(ctx, 'ranking', `All saved loadouts ranked for ${v.metricLabel}`, false, ctx.state.open?.ranking ? savedRanking(v) : null));
}

// ---------------------------------------------------------------------------------------------------------------
// Saved loadouts ranked for the optimiser's metric (a fold of the "What to equip" tab)
// ---------------------------------------------------------------------------------------------------------------

/** Differences between a loadout and the optimum, slot by slot, with the gain of each single swap (a ratio of engine scores). */
function loadoutDiff(v, lo, opt) {
  return cached(`diff|${v.mkey}|${v.dimension}|${lo.id}`, () => {
    const mine = A.itemsBySlot(lo.items);
    const score = S.metricScore(Object.values(mine), v.sctx, v.metric, { dimension: v.dimension });
    return v.slotNames.map(slot => {
      const has = mine[slot] ?? null, want = opt.bySlot[slot] ?? null, same = (has?.uid ?? null) === (want?.uid ?? null);
      let gain = 0;
      if (!same) {
        const swapped = Object.values({ ...mine, [slot]: want }).filter(Boolean);
        gain = score > 0 ? S.metricScore(swapped, v.sctx, v.metric, { dimension: v.dimension }) / score - 1 : NaN;
      }
      return { slot, has, want, same, gain };
    });
  });
}

function savedRanking(v) {
  const { ctx, armory } = v, st = ctx.state;
  const ranked = v.free(), opt = ranked.optimum;
  const open = (st.open && typeof st.open === 'object') ? st.open : (st.open = {});
  const equippedRow = ranked.rows.find(r => r.kind === 'equipped');
  const body = [];
  ranked.rows.forEach((r, i) => {
    const lo = armory.loadouts.find(l => l.id === r.id) ?? null;
    const diff = lo ? loadoutDiff(v, lo, opt) : [];
    const differing = diff.filter(d => !d.same), counted = differing.filter(d => Math.abs(d.gain) > 1e-9 || !Number.isFinite(d.gain));
    const key = `lo:${r.id}`, isOpen = !!open[key];
    const [kindText, kindClass] = KIND_LABEL[r.kind] ?? [r.kind, ''];
    body.push(h('tr', { class: 'clickable', onclick: () => { open[key] = !isOpen; ctx.rerender(); } },
      h('td', { class: 'num muted' }, `${isOpen ? '▾' : '▸'} ${fmt(i + 1)}`),
      h('td', null, h('strong', null, r.isOptimum ? 'Optimal (from the whole inventory)' : loadoutName(lo) || r.name), ' ', badge(kindText, kindClass),
        lo?.sameAsEquipped ? [' ', badge('= equipped', 'good')] : null,
        r.missing ? [' ', badge(`${plural(r.missing, 'item', 'items')} missing`, 'bad')] : null,
        lo?.conflicts.length ? [' ', badge('slot conflict', 'bad')] : null),
      h('td', { class: 'num' }, r.isOptimum ? h('span', { class: 'accent' }, 'optimum') : [gainSpan(r.ratioToOptimum - 1, true), h('div', { style: { marginTop: '4px' } }, bar(r.ratioToOptimum, 1))]),
      h('td', { class: 'num' }, equippedRow && r.kind !== 'equipped' && equippedRow.score > 0 ? gainSpan(r.score / equippedRow.score - 1) : h('span', { class: 'muted' }, '–')),
      h('td', null, v.dimText(r.bestDimension)),
      h('td', { style: { whiteSpace: 'normal' } }, r.isOptimum ? h('span', { class: 'muted' }, '–')
        : !differing.length ? h('span', { class: 'good' }, 'identical to the optimum')
          : [counted.length ? `${counted.map(d => d.slot).join(', ')}` : h('span', { class: 'good' }, 'no slot that matters'),
            differing.length > counted.length ? small(`other items with no effect on the result: ${differing.filter(d => !counted.includes(d)).map(d => d.slot).join(', ')}`) : null])));
    if (!isOpen) return;
    const detail = r.isOptimum
      ? plainTable([
        { title: 'Slot', render: s => s },
        { title: 'Item', render: s => itemNode(opt.bySlot[s] ?? null) },
        { title: 'Where it is', render: s => whereNode(opt.bySlot[s] ?? null) },
      ], v.slotNames)
      : plainTable([
        { title: 'Slot', render: d => [d.slot, !d.same && counted.includes(d) ? [' ', badge('differs', 'accent')] : null] },
        { title: 'In this loadout', render: d => itemNode(d.has) },
        { title: 'In the optimum', render: d => (d.same ? h('span', { class: 'muted' }, 'the same') : [itemNode(d.want, { strong: true }), ' ', h('span', { class: 'muted' }, `· ${whereText(d.want)}`)]) },
        { title: 'Swapping only this slot', num: true, render: d => (d.same ? h('span', { class: 'muted' }, '–') : gainSpan(d.gain)) },
      ], diff, { rowStyle: d => (!d.same && counted.includes(d) ? { background: HIGHLIGHT } : null) });
    body.push(h('tr', null, h('td', { colSpan: 6, style: { background: 'var(--bg)', padding: '10px 12px 14px' } },
      lo?.missingUids.length ? note(`This loadout points to items that are no longer in the inventory (${fmt(lo.missingUids.length)}). Those slots are counted as empty.`, 'warn') : null,
      lo?.conflicts.length ? note(`This loadout has two items in one slot (${lo.conflicts.map(c => c.slot).join(', ')}); the first one is counted.`, 'warn') : null,
      detail)));
  });
  return h('div', null,
    note([`Ranked for: ${v.metricLabel}, dimension: ${v.dimension === 'best' ? 'the best one for each loadout' : v.dimName(v.dimension)}. `,
      '"To optimum" says how much a loadout loses against the best one that can be built from the whole inventory',
      Object.keys(st.locks).length ? ' (ignoring the slot locks set above).' : '.', ' Click a row to see its items and the slot-by-slot differences.']),
    h('div', { class: 'table-wrap', style: { maxHeight: 'none' } }, h('table', { class: 'data' },
      h('thead', null, h('tr', null, h('th', { class: 'num' }, '#'), h('th', null, 'Loadout'), h('th', { class: 'num' }, 'To optimum'),
        h('th', { class: 'num' }, 'Compared with equipped'), h('th', null, 'Best dimension'), h('th', null, 'Slots that differ from the optimum'))),
      h('tbody', null, body))),
    small('Every loadout is scored here with the metric chosen above, whatever its own purpose is.'));
}

// ---------------------------------------------------------------------------------------------------------------
// Tab: Inventory
// ---------------------------------------------------------------------------------------------------------------

/** Odds of a freshly dropped item with `n` possible options (engine: dropOdds). */
function dropLine(v, n) {
  const o = v.odds.options(n);
  return `${plural(n, 'possible option', 'possible options')}: ${fmt(o.expected)} on average, none ${share(o.none)}, all ${share(o.all)} · Excellent ${share(v.odds.excellentChance)}`;
}

function itemDetail(v, it) {
  const { ctx } = v;
  // The same item type at +0, not Excellent, with every option: the source of the base value texts.
  let base = null;
  if (!it.isKeyItem && !it.unknown) { try { base = A.makeItem(ctx.game, it.itemId, { options: 'all' }); } catch { base = null; } }
  const cats = l => (l.categories.length ? l.categories.map(v.catLabel).join(', ') : h('span', { class: 'muted' }, 'not in the model'));
  const rows = [
    ...it.baseStats.map((l, i) => ({ l, kind: 'base', baseText: base?.baseStats[i]?.text ?? l.text })),
    ...it.possibleOptions.map((l, i) => ({ l, kind: l.rolled ? 'rolled' : 'possible', baseText: base?.possibleOptions[i]?.text ?? l.text })),
  ];
  const KIND = { base: ['base', 'info'], rolled: ['option: has it', 'good'], possible: ['option: possible', ''] };
  const scale = it.isKeyItem ? null : A.scaleValue(1, it.level, it.excellent);
  const used = it.loadouts.map(id => loadoutName(v.armory.loadouts.find(l => l.id === id)) || id);
  return card(null,
    h('div', { class: 'row', style: { marginBottom: '8px' } },
      h('strong', { style: { fontSize: '16px' } }, it.name), badge(it.slot ?? '?', 'info'),
      it.isKeyItem ? badge(it.tier ? `Key item, tier ${it.tier.index + 1} of ${it.tier.count}` : 'Key item', 'info') : badge(`+${it.level}`),
      it.excellent ? badge('Excellent', 'accent') : null, spacer(), whereNode(it)),
    it.unknown ? note('This item is not in the game data: the data pack is older than the game or the save.', 'warn') : null,
    it.meetsRequirement === false ? note(`Inactive: this item needs ${it.slot} level ${fmt(it.requiredEquipmentLevel)} and yours is ${fmt(it.equipmentLevel ?? 0)}. Until then the game ignores all of its bonuses, and so does the model.`, 'bad') : null,
    it.optionQuirk ? note(it.optionQuirk) : null,
    rows.length ? plainTable([
      { title: 'Line (value now)', wrap: true, render: r => h('span', { class: r.kind === 'possible' ? 'muted' : '' }, r.l.text) },
      { title: 'Base (+0)', render: r => h('span', { class: 'muted' }, r.baseText) },
      { title: 'Kind', render: r => badge(...KIND[r.kind]) },
      { title: 'Counts in the model as', wrap: true, render: r => cats(r.l) },
    ], rows) : null,
    small(it.isKeyItem ? 'Key item: fixed values, no level and no Excellent. They only grow with the next tier.'
      : `Value = base × (level + 1)${it.excellent ? ` × ${fmt(A.EXCELLENT_MULTIPLIER)} for Excellent` : ''}, rounded to ${fmt(A.ITEM_STAT_ROUND_DIGITS)} decimals; this item: ×${fmt(scale)}. "Possible" options show the value they would have at this level.`),
    h('div', { style: { marginTop: '10px' } }, kv([
      ['Used by', used.length ? used.join(', ') : h('span', { class: 'muted' }, 'no loadout uses it')],
      it.requiredEquipmentLevel != null ? ['Needs', [`${it.slot} level ${fmt(it.requiredEquipmentLevel)}`, it.equipmentLevel != null ? h('span', { class: 'muted' }, ` (yours: ${fmt(it.equipmentLevel)})`) : null,
        ' ', it.meetsRequirement === false ? badge('not met', 'bad') : badge('met', 'good')]] : null,
      !it.isKeyItem && it.possibleOptions.length ? ['A new drop of this type', dropLine(v, it.possibleOptions.length)] : null,
      it.skills.length ? ['Skills', it.skills.map(s => s.name).join(', ')] : null,
      it.tier ? ['Tiers', it.tier.names.map((n, i) => [i ? ' → ' : '', i === it.tier.index ? h('strong', null, n) : h('span', { class: 'muted' }, n)])] : null,
      it.tier?.next ? ['Next tier', `${it.tier.next.name}: ${it.tier.next.requirements.map(r => `${fmt(r.amount)} × ${r.material}`).join(', ') || 'no requirements in the data'}`] : null,
    ])));
}

/** Styles the selected inventory row. The kit's table redraws itself on sort and search, hence the observer. */
function markSelected(tableBox) {
  const apply = () => {
    for (const tr of tableBox.querySelectorAll(`tr.${SELECTED_ROW}`)) {
      [...tr.children].forEach((td, i) => { td.style.background = 'rgba(224, 169, 74, 0.14)'; if (i === 0) td.style.boxShadow = 'inset 3px 0 0 var(--accent)'; });
    }
  };
  apply();
  new MutationObserver(apply).observe(tableBox, { childList: true, subtree: true });
}

function inventoryTab(v) {
  const { ctx, armory } = v, st = ctx.state;
  const slotOptions = [{ value: 'all', label: 'all slots' }, ...v.slotNames.map(s => ({ value: s, label: `${s} (${fmt(armory.items.filter(i => i.slot === s).length)})` }))];
  const slotSelect = select(ctx, 'invSlot', slotOptions, { label: 'Slot', fallback: 'all' });
  const unusedBox = checkbox(ctx, 'invUnused', 'only items not used by any loadout');
  const rank = s => { const i = v.slotNames.indexOf(s); return i < 0 ? 99 : i; };
  const rows = armory.items
    .filter(it => (st.invSlot === 'all' || it.slot === st.invSlot) && (!st.invUnused || !it.loadouts.length))
    .sort((a, b) => rank(a.slot) - rank(b.slot) || Number(b.equipped) - Number(a.equipped) || b.level - a.level || a.uid - b.uid)
    .map(it => ({
      // `name` also carries the base lines, so the search finds them together with the options (sorting still starts with the name)
      it, name: `${it.name} | ${it.baseStats.map(l => l.text).join(', ')}`, slot: it.slot ?? '?', level: it.isKeyItem ? null : it.level,
      kind: it.excellent ? 'Excellent' : it.tier ? `Key ${it.tier.index + 1}/${it.tier.count}` : it.isKeyItem ? 'Key' : '',
      options: it.options.map(l => l.text).join(', '), where: whereText(it),
      loadouts: it.loadouts.map(id => loadoutName(armory.loadouts.find(l => l.id === id)) || id).join(', '),
    }));
  const selected = v.byUid.get(st.item) ?? null;
  const holder = h('div', { style: { flex: '1 1 320px', minWidth: '0' } },
    selected ? itemDetail(v, selected) : card(null, h('span', { class: 'muted' }, 'Click an item in the table to see all of its lines (base and scaled value) and the options it could still get.')));
  const tableBox = h('div', { style: { flex: '3 1 560px', minWidth: '0' } });
  const scroller = () => tableBox.querySelector('.table-wrap');
  tableBox.append(dataTable([
    { key: 'name', title: 'Name', render: r => h('span', { title: statLines(r.it), style: { whiteSpace: 'nowrap' } }, r.it.name, r.it.meetsRequirement === false ? [' ', inactiveBadge(r.it)] : null) },
    { key: 'slot', title: 'Slot' },
    { key: 'level', title: 'Level', num: true, render: r => (r.level == null ? h('span', { class: 'muted' }, '–') : `+${r.level}`) },
    { key: 'kind', title: 'Excellent / Key tier', render: r => (r.kind ? badge(r.kind, r.it.excellent ? 'accent' : 'info') : '') },
    { key: 'options', title: 'Options', render: r => (r.it.options.length ? r.it.options.map(l => h('div', null, l.text)) : h('span', { class: 'muted' }, '–')) },
    { key: 'where', title: 'Where it is', render: r => whereNode(r.it) },
    { key: 'loadouts', title: 'Loadouts', render: r => (r.loadouts ? h('span', { title: r.loadouts }, fmt(r.it.loadouts.length)) : h('span', { class: 'muted' }, '–')) },
  ], rows, {
    ctx, stateKey: 'invTable', search: true, limit: 300, emptyText: 'No item matches the filter.',
    rowClass: r => (r.it.uid === st.item ? SELECTED_ROW : ''),
    // Selecting an item redraws the screen (that is what saves the choice at once); the table keeps its scroll position.
    onRow: r => { st.item = r.it.uid; afterRender = { scrollTop: scroller()?.scrollTop ?? 0, reveal: true }; ctx.rerender(); },
  }));
  markSelected(tableBox);
  if (afterRender) {
    const todo = afterRender;
    afterRender = null;
    setTimeout(() => {
      if (!tableBox.isConnected) return;
      const box = scroller();
      if (box) box.scrollTop = todo.scrollTop;
      if (todo.reveal) holder.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }, 0);
  }
  return h('div', null,
    h('div', { class: 'row', style: { marginBottom: '10px' } }, slotSelect, unusedBox,
      h('span', { class: 'muted' }, 'Search by name, stat line or loadout name. "Options" show scaled values (level, Excellent).')),
    h('div', { style: { display: 'flex', flexWrap: 'wrap-reverse', gap: '14px', alignItems: 'flex-start' } }, tableBox, holder),
    h('div', { style: { height: '14px' } }),
    dropOddsCard(v));
}

/** The player's Armory drop odds (engine: dropOdds, rules read from the game code). Every chance is a fraction. */
function dropOddsCard(v) {
  const d = v.odds, G = S.GAME_CODE, src = d.sources ?? {};
  const base = x => (x == null ? '' : h('span', { class: 'muted' }, `${fmt(x)}%`));
  const from = key => inputSources({ sources: src[key] ?? [] });
  const rows = [
    { what: 'A new item is Excellent', odds: share(d.excellentChance), base: base(G.excellentChance), from: from('excellent') },
    { what: 'Each possible option is rolled (every option on its own)', odds: share(d.optionChance), base: base(G.optionChance), from: from('options') },
    { what: 'Level of a new item (every level equally likely)', odds: `+${fmt(d.minLevel)} to +${fmt(d.maxLevel)} (average +${fmt(d.expectedLevel)})`, base: h('span', { class: 'muted' }, `up to +${fmt(G.maxRandomLevel)}`), from: from('minLevel') },
    { what: 'An item that has skills gets one', odds: share(d.skillChance), base: base(G.skillChance), from: '' },
    { what: 'A Chest Hunt chest is an Armory Chest', odds: share(d.chest.chestHuntPerChest), base: '', from: from('chestHunt') },
    ...d.chest.bonusStage.map((b, i) => ({ what: `Armory Chest from ${b.name}`, odds: share(b.chance), base: '', from: i ? '' : from('bonusStage') })),
    { what: 'Armory Chest from Ascending Heights', odds: share(d.chest.ascendingHeights), base: base(G.ascendingHeightsArmoryChance), from: from('ascendingHeights') },
    { what: 'Armory Chest from Grapple Run', odds: share(d.chest.grappleRun), base: base(G.grappleRunArmoryChance), from: from('grappleRun') },
  ];
  const maxOptions = Math.max(1, ...v.armory.items.map(it => it.possibleOptions.length));
  const counts = Array.from({ length: maxOptions }, (_, i) => ({ n: i + 1, o: d.options(i + 1) }));
  const worn = Object.values(d.fromItems ?? {}).some(x => x > 0);
  return card('Armory drop odds',
    h('div', { class: 'row', style: { marginBottom: '8px' } }, originBadge(d.origin),
      h('span', { class: 'muted' }, 'What a newly found Armory item looks like and how often you find one, with your upgrades.')),
    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '14px', alignItems: 'flex-start' } },
      h('div', { style: { flex: '3 1 480px', minWidth: '0' } }, plainTable([
        { title: 'Roll', wrap: true, width: '40%', render: r => r.what },
        { title: 'Your odds', num: true, render: r => h('strong', null, r.odds) },
        { title: 'Game base', num: true, render: r => r.base },
        { title: 'Contributing upgrades', wrap: true, render: r => r.from },
      ], rows, { tall: true })),
      h('div', { style: { flex: '1 1 260px', minWidth: '0' } }, plainTable([
        { title: 'Possible options', num: true, wrap: true, render: r => fmt(r.n) },
        { title: 'Average rolled', num: true, wrap: true, render: r => fmt(r.o.expected) },
        { title: 'None', num: true, render: r => share(r.o.none) },
        { title: 'All', num: true, render: r => share(r.o.all) },
      ], counts, { tall: true }))),
    small(worn ? 'Your equipped items add to these odds (lines such as Excellent Chance or Option Chance count only while the item is equipped). '
      : 'Item lines such as Excellent Chance or Option Chance (Ring of Luck) count only while the item is equipped; your equipped loadout has none. ',
      'Bosses always drop an Armory item. Click an item above to see the odds for its type.'));
}

// ---------------------------------------------------------------------------------------------------------------
// Tab: Safe to break
// ---------------------------------------------------------------------------------------------------------------

function scrapTab(v) {
  const { ctx, armory, sctx } = v, st = ctx.state;
  if (st.scrapScope !== 'souls') st.scrapScope = 'all';
  // Extra protection: the best set of every loadout, the best owned item of every slot for every purpose of the plan and for
  // every metric in its best dimension, and the items of the optimiser's current recommendation.
  const purposes = [...v.plan.purposes, ...S.ALL_METRICS.map(m => ({ metric: m, dimension: 'best' }))];
  const protect = [...new Set([
    ...v.reports.flatMap(r => r.bestOwnedUids),
    ...purposes.flatMap(p => P.idealItems(v.plan, p).slots.flatMap(x => [x.bestOwned?.uid, x.equipped?.uid])),
    ...v.rec.uids,
  ].filter(u => v.byUid.has(u)))].sort((a, b) => a - b);
  const lists = Object.fromEntries(['all', 'souls'].map(scope => [scope, cached(`scrap|${scope}|${protect.join(',')}`, () => O.scrapCandidates(armory.items, armory.loadouts, sctx, { scope, protect }))]));
  const list = lists[st.scrapScope];
  const rows = list.map(e => ({ e, name: itemText(e.item), slot: e.item.slot, place: e.item.bagSlot ?? -1, kind: e.kind, keeper: itemText(e.dominatedBy), better: e.better.join('; ') }));
  return h('div', null,
    h('div', { class: 'row', style: { marginBottom: '10px' } },
      h('span', { class: 'muted' }, 'Compared lines'),
      segmented([
        { id: 'all', label: `Careful: every line (${fmt(lists.all.length)})`, what: 'the other item must be at least as good in every line, including coins, gems and Bonus Stage' },
        { id: 'souls', label: `Soul lines only (${fmt(lists.souls.length)})`, what: 'only lines that matter for Rage / Offline / Chest Hunt are compared' },
      ], st.scrapScope, id => { st.scrapScope = id; ctx.rerender(); })),
    note([h('strong', null, 'This is advice, the decision is yours. '),
      'The list only has items for which you own another item of the same slot that is at least as good in every compared line, now and after any equal upgrading of both (or an identical duplicate). ',
      h('strong', null, 'Never listed: '), 'equipped items, items used by any loadout (custom or automatic), key items ',
      'and every item that is part of the best set for one of your loadouts or the best you own for any purpose. Breaking an item cannot be undone: compare both items in the game before you click.'], 'warn'),
    st.scrapScope === 'souls' ? note('In this scope coin, gem, material and Bonus Stage lines are ignored: the list may contain an item that is good for something other than souls.', 'bad') : null,
    dataTable([
      { key: 'name', title: 'Safe to break', render: r => [itemNode(r.e.item, { strong: true }), small(r.e.item.stats.map(l => l.text).join(', '))] },
      { key: 'slot', title: 'Slot' },
      { key: 'place', title: 'Bag position', num: true, render: r => h('strong', null, `#${fmt(r.e.item.bagSlot + 1)}`) },
      { key: 'kind', title: 'Reason', render: r => (r.kind === 'duplicate' ? badge('duplicate', 'info') : badge('dominated', 'warn')) },
      { key: 'keeper', title: 'Better item you keep', render: r => [itemNode(r.e.dominatedBy), small(whereText(r.e.dominatedBy), r.e.dominatedBy.loadouts.length ? ` · used by ${plural(r.e.dominatedBy.loadouts.length, 'loadout', 'loadouts')}` : '')] },
      { key: 'better', title: 'Where it is better', render: r => (r.kind === 'duplicate' ? h('span', { class: 'muted' }, 'identical item')
        : r.e.better.length ? r.e.better.map(t => h('div', null, t)) : h('span', { class: 'muted' }, 'at least as good in every line')) },
    ], rows, { ctx, stateKey: 'scrapTable', limit: 300, emptyText: 'No item is safe to break in this scope.' }),
    small('"Where it is better": the line of the item you keep, and in brackets the line of the listed item. Bag position = position in the save plus 1.'));
}

// ---------------------------------------------------------------------------------------------------------------
// Tab: Loadout bonuses
// ---------------------------------------------------------------------------------------------------------------

function bonusesTab(v) {
  const { ctx, sctx, rec } = v, st = ctx.state;
  if (st.bonusSet !== 'recommended') st.bonusSet = 'equipped';
  const B = {
    equipped: cached('bonus|equipped', () => A.loadoutBonuses(rec.current.items, sctx, { breakdown: true })),
    recommended: cached(`bonus|${rec.uids.join(',')}`, () => A.loadoutBonuses(rec.items, sctx, { breakdown: true })),
  };
  const sel = B[st.bonusSet];
  const order = Object.keys(A.CATEGORY_LABELS);
  const pos = c => { const i = order.indexOf(c); return i < 0 ? order.length + (c.startsWith('type:') ? 0 : 1) : i; };
  const present = [...new Set([...Object.keys(B.equipped.breakdown), ...Object.keys(B.recommended.breakdown)])].sort((a, b) => pos(a) - pos(b) || a.localeCompare(b));
  const value = (c, x) => {
    if (!A.SUM_CATEGORIES.has(c)) return [times(x), small(pctAuto(x - 1))];
    if (c === 'rageSouls') return `+${fmt(x)}x`;
    if (c === 'critChance') return `+${fmt(x * 100)} pp`;
    if (c === 'achSoul') return [`+${fmt(x * 100, 4)}%`, small('per achievement')];
    return `+${fmt(x * 100)}%`;
  };
  const rows = present.map(c => ({ c, eq: A.categoryValue(B.equipped, c), rc: A.categoryValue(B.recommended, c), lines: sel.breakdown[c] ?? [] }));
  const unused = Object.keys(sel.categories).filter(c => !(sel.breakdown[c]?.length)).map(v.catLabel);
  return h('div', null,
    h('div', { class: 'row', style: { marginBottom: '10px' } },
      h('span', { class: 'muted' }, 'Per-item breakdown for'),
      segmented([{ id: 'equipped', label: 'Equipped now' }, { id: 'recommended', label: `Recommended (${v.metricLabel})` }], st.bonusSet, id => { st.bonusSet = id; ctx.rerender(); }),
      rec.changes ? null : h('span', { class: 'muted' }, 'both loadouts are the same right now')),
    plainTable([
      { title: 'Category', render: r => v.catLabel(r.c) },
      { title: 'Equipped', num: true, render: r => value(r.c, r.eq) },
      { title: 'Recommended', num: true, render: r => h('span', { class: Math.abs(r.rc - r.eq) < 1e-12 ? '' : r.rc > r.eq ? 'good' : 'bad' }, value(r.c, r.rc)) },
      { title: `Lines: ${st.bonusSet === 'equipped' ? 'equipped' : 'recommended'}`, wrap: true, render: r => (r.lines.length ? r.lines.map(e => h('div', null,
        h('span', { class: 'muted' }, `${e.slot}: `), `${e.item}: ${e.text}`,
        Math.abs(e.effective - e.amount) > 1e-12 ? h('span', { class: 'muted' }, ` → multiplied by the equipment level: ${pctAuto(e.effective)}`) : null))
        : h('span', { class: 'muted' }, 'no line in this loadout')) },
    ], rows, { emptyText: 'Neither loadout has a line the model uses.' }),
    kv([
      [v.catLabel('achSoul'), `achievements: ${fmt(sctx.achievements)} → multiplier ${times(B.equipped.achievementMultiplier ?? 1)} equipped, ${times(B.recommended.achievementMultiplier ?? 1)} recommended`],
      unused.length ? ['Categories with no line', h('span', { class: 'muted' }, unused.join(', '))] : null,
    ]),
    small(`Lines of one category multiply (two lines of one item too). Only these add up: ${[...A.SUM_CATEGORIES].map(v.catLabel).join(', ')}.`),
    h('h3', { style: { margin: '18px 0 8px' } }, `Inactive items (${fmt(sel.inactive.length)})`),
    sel.inactive.length ? note([`These items of the ${st.bonusSet === 'equipped' ? 'equipped' : 'recommended'} loadout give nothing, because the equipment level is below what the item needs:`,
      h('ul', { style: { margin: '4px 0 0', paddingLeft: '18px' } }, sel.inactive.map(e => h('li', null, `${e.slot}: ${e.item} needs ${e.slot} level ${fmt(e.required)} (yours: ${fmt(e.level)})`)))], 'bad')
      : small('Every item of this loadout meets its equipment level requirement, so all of its lines count.'),
    h('h3', { style: { margin: '18px 0 8px' } }, `Lines the model does not use (${fmt(sel.unmodelled.length)})`),
    plainTable([
      { title: 'Slot', render: e => e.slot },
      { title: 'Item', render: e => e.item },
      { title: 'Line', render: e => e.text },
    ], sel.unmodelled, { emptyText: 'Every line of this loadout is part of the model.' }),
    small('These lines (gems, materials, quests, bow speed, Chest Hunt Coin Tokens...) affect none of the three results. They may matter to you for other reasons.'));
}

// ---------------------------------------------------------------------------------------------------------------
// Tab: Assumptions
// ---------------------------------------------------------------------------------------------------------------

const INPUT_FORMAT = {
  critChance: share, offlineGiantChance: share, offlineKills: share,
  stoneOfIdleOvercharge: pctAuto, stoneOfIdleCritSouls: pctAuto, spawn: pctAuto, rageDuration: pctAuto, activeTime: pctAuto,
  deathBringer: x => (x > 0 ? pctAuto(x) : 'not active'),
  critMultiplier: times, giantSoulMult: times, bowVsGiants: times, bowVsSmall: times,
  rageSoulsBase: x => `${x.toLocaleString('en-US', { maximumFractionDigits: 2 })}x`, offlineInterval: x => `${fmt(x, 3)} s`, swordDamage: x => fmt(x, 2),
  rageSeconds: x => `${fmt(x, 2)} s`, rageDistance: x => `${fmt(x)} units`, giantSpawn: pctAuto,
};

function inputValue(v, inp) {
  const { sctx } = v, x = inp.value;
  if (inp.key === 'equipmentLevels') return v.slotNames.map(s => `${s} ${fmt(x[s] ?? 0)}`).join(' · ');
  if (inp.key === 'typeMult') return Object.entries(x).map(([t, m]) => `${t} ${times(m)}`).join(' · ');
  if (inp.key === 'mapMult') return sctx.dimensions.map(d => `${d.name} ${times(x[d.key] ?? 1)}`).join(' · ');
  if (inp.key === 'enemies') {
    const fams = Object.values(x);
    return h('details', null, h('summary', null, `${fmt(fams.length)} enemy families, current evolutions`),
      h('div', { style: { marginTop: '6px' } }, fams.map(f => h('div', null, `${f.key}: `, h('strong', null, f.name), h('span', { class: 'muted' }, ` (${fmt(f.evolutionIndex + 1)} of ${fmt(f.evolutions.length)}; souls ${fmt(f.souls)}, HP ${fmt(f.hp)}${f.type ? `, type ${f.type}` : ''})`)))));
  }
  if (inp.key === 'dimensions') {
    return h('details', null, h('summary', null, `${fmt(x.length)} dimensions, unlocked: ${fmt(x.filter(d => d.unlocked).length)}, with a giant: ${fmt(x.filter(d => d.giant?.unlocked).length)}`),
      h('div', { style: { marginTop: '6px' } }, x.map(d => h('div', null, h('strong', null, d.name), d.unlocked ? null : [' ', badge('locked', 'bad')],
        h('span', { class: 'muted' }, ` · giant: ${d.giant ? `${d.giant.name} (${d.giant.unlocked ? 'unlocked' : 'not unlocked'})` : 'none'} · patterns: ${fmt(d.patterns.length)}`)))));
  }
  if (inp.key === 'armoryDrop') return h('span', { class: 'muted' }, 'see "Armory drop odds" in the Inventory tab');
  if (typeof x === 'boolean') return yesNo(x);
  if (typeof x === 'number') return (INPUT_FORMAT[inp.key] ?? (n => fmt(n, 4)))(x);
  if (x && typeof x === 'object') return h('code', null, JSON.stringify(x).slice(0, 160));
  return String(x);
}

function inputSources(inp) {
  if (!inp.sources.length) return '';
  const owned = inp.sources.filter(s => s.owned), rest = inp.sources.filter(s => !s.owned);
  const line = s => h('div', null, s.name, h('span', { class: 'muted' }, ` · ${CLASS_LABEL[s.cls] ?? s.cls} · ${fmt(s.value, 4)}`));
  return h('details', null, h('summary', null, `${fmt(owned.length)} of ${fmt(inp.sources.length)} owned`),
    h('div', { style: { marginTop: '6px' } }, owned.map(line),
      rest.length ? h('div', { class: 'muted', style: { marginTop: '4px' } }, `Not owned: ${rest.map(s => `${s.name} (${fmt(s.value, 4)})`).join(', ')}`) : null));
}

function assumptionRow(v, f) {
  const { sctx, overrides } = v;
  const value = sctx.assumptions[f.key], origin = sctx.origin[`assumptions.${f.key}`], fk = `as:${f.key}`;
  const set = x => v.commit(() => { const clean = sanitize(f, x); if (clean === undefined || clean === f.def) delete overrides[f.key]; else overrides[f.key] = clean; });
  const control = f.type === 'bool'
    ? h('input', { type: 'checkbox', checked: !!value, 'data-fk': fk, 'aria-label': f.label, onchange: e => set(e.target.checked) })
    : h('input', { type: 'number', value, min: f.min, max: f.max, step: 1, style: { width: '84px' }, 'data-fk': fk, 'aria-label': f.label,
      onchange: e => { const n = Number(e.target.value); set(e.target.value !== '' && Number.isFinite(n) ? n : undefined); } });
  return h('tr', null,
    h('td', null, f.label, f.hint ? small(f.hint) : null,
      f.key === 'megaHorde' ? small('Mega Horde skill: ', sctx.megaHordeUnlocked ? badge('bought', 'good') : badge('not bought', 'warn')) : null),
    h('td', { class: 'num' }, control),
    h('td', { class: 'num' }, origin === 'override'
      ? h('span', { class: 'row', style: { justifyContent: 'flex-end', gap: '6px', flexWrap: 'nowrap' } }, originBadge(origin),
        h('button', { title: `Restore the default (${typeof f.def === 'boolean' ? yesNo(f.def) : fmt(f.def)})`, style: { padding: '0 7px' }, onclick: () => v.commit(() => { delete overrides[f.key]; }) }, '↺'))
      : originBadge(origin)));
}

function differences(v) {
  const d = cached('diffs', () => S.gameVsSheetDifferences(v.ctx.game));
  const fields = [...d.enemies, ...d.giants];
  const total = fields.length + d.onlyInGame.length + d.onlyInSheet.length + d.patterns.length;
  const show = x => (x == null ? '–' : typeof x === 'number' ? fmt(x) : String(x));
  const byField = list => ['souls', 'coins', 'hp', 'type'].map(f => `${f === 'hp' ? 'HP' : f} ${fmt(list.filter(x => x.field === f).length)}`).join(', ');
  return fold(v.ctx, 'diffs', `Differences between the installed game's data and the sheet's tables (${fmt(total)})`, false,
    h('ul', { style: { margin: '0 0 10px', paddingLeft: '18px' } },
      h('li', null, `Enemies: ${plural(d.enemies.length, 'field differs', 'fields differ')} (${byField(d.enemies)}).`),
      h('li', null, `Giants: ${plural(d.giants.length, 'field differs', 'fields differ')} (${byField(d.giants)}).`),
      h('li', null, `Only in the game: ${d.onlyInGame.map(x => `${x.name} (souls ${fmt(x.souls)}, HP ${fmt(x.hp)})`).join(', ') || '–'}.`),
      h('li', null, `Only in the sheet: ${d.onlyInSheet.map(x => x.name).join(', ') || '–'}.`),
      h('li', null, `Dimensions and patterns: ${plural(d.patterns.length, 'difference', 'differences')}.`)),
    fields.length ? plainTable([
      { title: 'Kind', render: r => (r.kind === 'giant' ? 'giant' : 'enemy') },
      { title: 'Family', render: r => r.family },
      { title: 'Name in the game', render: r => r.gameName },
      { title: 'Field', render: r => (r.field === 'hp' ? 'HP' : r.field) },
      { title: 'Sheet', num: true, render: r => show(r.sheet) },
      { title: 'Game (used)', num: true, render: r => h('strong', null, show(r.game)) },
    ], fields) : note('Enemy and giant values in the game match the sheet.', 'good'),
    d.patterns.length ? plainTable([
      { title: 'Dimension', render: r => r.name },
      { title: 'Field', render: r => r.field },
      { title: 'Sheet', render: r => show(r.sheet) },
      { title: 'Game', render: r => show(r.game) },
    ], d.patterns) : null);
}

/** A limit the engine states only in its code comments (sources.js: DEFAULT_PLAY.bossBowShare). */
function viewNotes(v) {
  const bow = v.plan.activity?.bossBowShare ?? S.DEFAULT_PLAY?.bossBowShare;
  return [`The Boss Fight score is rough: only Bow damage to Bosses and Bow attack speed lines move it${bow != null ? `, and it assumes ${share(bow)} of the damage comes from the Bow` : ''}.`];
}

function assumptionsTab(v) {
  const { ctx, sctx } = v;
  const fields = assumptionFields(), changed = Object.keys(v.overrides).length;
  const count = o => sctx.inputs.filter(i => i.origin === o).length;
  const extra = { enemies: sctx.origin['enemies.values'], dimensions: sctx.origin['dimensions.patterns'] };
  const code = S.CODE_RECONCILIATION, direct = code.filter(c => c.confidence === 'direct').length;
  return h('div', null,
    note([h('strong', null, 'Where the result comes from. '),
      `The model follows the game's own code wherever it was read: of the ${fmt(code.length)} rules listed below, ${fmt(direct)} were read directly and ${fmt(code.length - direct)} with gaps. `,
      `The community sheet "${S.SHEET_INFO.name}" (version ${S.SHEET_INFO.version}, written for game ${S.SHEET_INFO.targetGameVersion}) remains the source for the parts the code did not settle, `,
      'and the reference the model is checked against. ',
      `Enemy, dimension and item numbers come from the installed game (${ctx.game.meta?.gameVersion ?? '?'}), and the account state from your save. `,
      'Results are relative: the model does not know the global souls multiplier, so it only says by how many percent one loadout beats another.',
      sctx.unmappedSheetConstants.length ? small(`Still taken from the sheet: ${sctx.unmappedSheetConstants.map(c => c.note).join('; ')}.`) : null]),
    h('h2', null, 'Assumptions that cannot be read from the save'),
    card(null,
      h('div', { class: 'row', style: { marginBottom: '8px' } },
        badge(`default: ${fmt(fields.length - changed)}`), changed ? badge(`changed: ${fmt(changed)}`, 'accent') : null, spacer(),
        changed ? h('button', { onclick: () => v.commit(() => { ctx.state.overrides = {}; }) }, 'Restore all assumptions') : null),
      h('table', { class: 'data' }, h('tbody', null, fields.map(f => assumptionRow(v, f)))),
      small('Every change recalculates the recommendation, the loadout ranking and the best dimension at once.')),
    h('h2', null, 'Model inputs'),
    h('div', { class: 'row', style: { marginBottom: '8px' } },
      Object.keys(S.ORIGIN_LABELS).filter(o => count(o)).map(o => badge(`${S.ORIGIN_LABELS[o]}: ${fmt(count(o))}`, ORIGIN_KIND[o] ?? '')),
      badge(`sheet constants: ${fmt(sctx.unmappedSheetConstants.length)}`, 'warn')),
    plainTable([
      { title: 'Input', wrap: true, render: i => i.label },
      { title: 'Value', wrap: true, render: i => inputValue(v, i) },
      { title: 'Origin', render: i => [originBadge(i.origin), extra[i.key] ? [' ', originBadge(extra[i.key])] : null] },
      { title: 'Contributing upgrades', wrap: true, render: i => inputSources(i) },
      { title: 'Sheet cell', render: i => (i.sheetCell ? h('code', null, i.sheetCell) : '') },
    ], sctx.inputs, { tall: true }),
    small(`"${S.ORIGIN_LABELS.save}" = the state of your upgrades multiplied by values from the game data. Enemies: values from the game data; dimensions: line-ups from the game, spawn patterns from the sheet. RC / DU / DP are the sheets "Rage calculator", "Data(Upgrade)" and "Data(Patterns)".`),
    h('h2', null, 'Sheet constants that are not in the game files'),
    plainTable([
      { title: 'Constant', render: c => h('code', null, c.name) },
      { title: 'Value', num: true, render: c => (typeof c.value === 'number' ? fmt(c.value, 4) : String(c.value)) },
      { title: 'Cell', render: c => h('code', null, c.cell) },
      { title: 'Description', wrap: true, render: c => c.note },
      { title: '', render: () => originBadge('sheet-constant') },
    ], sctx.unmappedSheetConstants, { tall: true }),
    small('These are measurements and conventions of the sheet\'s author. They are used where the game code was not recovered (what a Mega Horde spawns, which enemies make up a spawn pattern) and as the fallback when a "from the game code" assumption is switched off. They cannot be checked against the game files.'),
    h('h2', null, 'What each score counts and assumes'),
    plainTable([
      { title: 'Purpose', render: m => h('strong', null, METRIC_LABEL[m]) },
      { title: 'What the score is', wrap: true, render: m => METRIC_WHAT[m] },
      { title: 'Your loadouts with this purpose', wrap: true, render: m => v.reports.filter(r => r.purpose.metric === m).map(r => loadoutName(r)).join(', ') || h('span', { class: 'muted' }, '–') },
    ], S.ALL_METRICS, { tall: true }),
    h('div', { style: { height: '10px' } }),
    card(null, h('ul', { style: { margin: '0', paddingLeft: '18px' } }, [...v.plan.notes, ...sctx.notes, ...viewNotes(v)].map(t => h('li', null, t))),
      h('div', { style: { height: '10px' } }),
      fold(ctx, 'play', 'Play style behind Active play, Coins and Boss Fight (read from the counters in your save where it can be)', false, plainTable([
        { title: 'Field', render: ([k]) => h('code', null, k) },
        { title: 'Value', wrap: true, render: ([k, x]) => (x == null ? h('span', { class: 'muted' }, v.plan.activityOrigin?.[k] === 'model' ? 'left to the model' : 'not known: the engine default is used')
          : typeof x === 'number' ? fmt(x, 4) : typeof x === 'object' ? Object.entries(x).map(([a, b]) => `${a} ${typeof b === 'number' ? share(b) : b}`).join(' · ') : String(x)) },
        { title: 'Origin', render: ([k]) => badge(...(PLAY_ORIGIN[v.plan.activityOrigin?.[k]] ?? [v.plan.activityOrigin?.[k] ?? '?', ''])) },
      ], Object.entries(v.plan.activity ?? {}), { tall: true, emptyText: 'The play style could not be read; engine defaults are used.' }))),
    h('h2', null, 'Game code, the sheet and this model'),
    card(null,
      fold(ctx, 'code', `What follows the game code (${plural(code.length, 'rule', 'rules')}: ${fmt(direct)} read directly, ${fmt(code.length - direct)} read with gaps)`, false,
        plainTable([
          { title: '', render: c => h('span', { class: 'muted' }, c.id) },
          { title: 'Rule', wrap: true, render: c => [h('strong', null, c.title), h('div', { style: { marginTop: '4px' } }, badge(...(CONFIDENCE[c.confidence] ?? [c.confidence, ''])))] },
          { title: 'The sheet-based model', wrap: true, render: c => h('span', { class: 'muted' }, c.sheet) },
          { title: 'The game code', wrap: true, render: c => c.code },
          { title: 'Effect on results', wrap: true, render: c => c.effect },
        ], [...code], { tall: true })),
      h('div', { style: { height: '10px' } }),
      fold(ctx, 'fixes', `Sheet bugs fixed in this model (${plural(S.SHEET_FIXES.length, 'deliberate difference', 'deliberate differences')})`, false,
        plainTable([
          { title: '', render: f => h('span', { class: 'muted' }, f.id) },
          { title: 'Difference', wrap: true, render: f => h('strong', null, f.title) },
          { title: 'The sheet', wrap: true, render: f => h('span', { class: 'muted' }, f.sheet) },
          { title: 'This model', wrap: true, render: f => f.ours },
        ], [...S.SHEET_FIXES], { tall: true })),
      h('div', { style: { height: '10px' } }),
      differences(v)));
}

// ---------------------------------------------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------------------------------------------

export default {
  id: 'armory', title: TITLE,
  render(ctx) {
    const st = ctx.state;
    const overrides = readOverrides(ctx);
    const open = (st.open && typeof st.open === 'object') ? st.open : (st.open = {});

    // Plan settings: purposes set by the player, planning horizon, weights of the purposes.
    const mapIds = new Set(ctx.game.all('Map').map(m => m.id));
    const purposes = (st.purposes && typeof st.purposes === 'object') ? st.purposes : (st.purposes = {});
    for (const [id, p] of Object.entries(purposes)) {
      if (!p || !S.ALL_METRICS.includes(p.metric)) { delete purposes[id]; continue; }
      if (p.dimension !== 'best' && !mapIds.has(p.dimension)) p.dimension = 'best';
    }
    const horizon = st.horizon = Number.isFinite(st.horizon) ? clamp(Math.round(st.horizon), 0, MAX_HORIZON) : DEFAULT_HORIZON;
    const huntWeights = (st.huntWeights && typeof st.huntWeights === 'object') ? st.huntWeights : (st.huntWeights = {});
    for (const [k, x] of Object.entries(huntWeights)) {
      if (typeof x !== 'number' || !Number.isFinite(x) || Math.round(x) === 1) delete huntWeights[k]; else huntWeights[k] = clamp(Math.round(x), 0, MAX_WEIGHT);
    }
    const weightOf = key => (key in huntWeights ? huntWeights[key] : 1);
    const planOptions = { assumptions: overrides, purposes: JSON.parse(JSON.stringify(purposes)), ...(horizon ? { maxItemLevel: horizon } : {}) };
    prepare(ctx, planOptions);
    const { plan, armory, sctx } = memo;
    const warnings = armory.warnings.length ? note([h('strong', null, `Notes on reading the Armory from the save (${fmt(armory.warnings.length)}):`),
      h('ul', { style: { margin: '4px 0 0', paddingLeft: '18px' } }, armory.warnings.map(w => h('li', null, w)))], 'warn') : null;
    if (!armory.items.length) return page(TITLE, LEAD, warnings, note('The save has no Armory items yet.', 'warn'));

    // Settings of the optimiser tab: metric, mix weights, dimension, slot locks.
    if (!METRICS.some(m => m.id === st.metric)) st.metric = 'rage';
    const w = (st.weights && typeof st.weights === 'object') ? st.weights : (st.weights = {});
    for (const k of S.METRICS) { const n = Number(w[k]); w[k] = w[k] != null && Number.isFinite(n) ? clamp(Math.round(n), 0, MAX_WEIGHT) : 1; }
    if (!S.METRICS.some(k => w[k] > 0)) for (const k of S.METRICS) w[k] = 1;
    const metric = st.metric === 'mix' ? Object.fromEntries(S.METRICS.map(k => [k, w[k]])) : st.metric;
    const mkey = st.metric === 'mix' ? `mix:${S.METRICS.map(k => w[k]).join(':')}` : st.metric;
    if (st.dimension !== 'best' && !sctx.dimensions.some(d => d.key === st.dimension)) st.dimension = 'best';
    const dimension = st.dimension;
    const slotNames = armory.slots.map(s => s.name);
    const locks = (st.locks && typeof st.locks === 'object') ? st.locks : (st.locks = {});
    for (const k of Object.keys(locks)) if (!slotNames.includes(k) || locks[k] !== true) delete locks[k];
    const locked = Object.fromEntries(Object.keys(locks).map(s => [s, 'current']));

    const byUid = new Map(armory.items.map(it => [it.uid, it]));
    const dimName = key => sctx.dimensions.find(d => d.key === key)?.name ?? key ?? '–';
    // Ranking of the saved loadouts together with the optimum: one optimizer call per (metric, dimension, locks).
    const rank = (m, mk, dim, lk) => cached(`rank|${mk}|${dim}|${Object.keys(lk).sort().join(',')}`,
      () => O.rankLoadouts(armory.loadouts, sctx, m, { dimension: dim, items: armory.items, optimize: { locked: lk } }));
    // The plan with the player's purpose weights: the same plan while every weight is 1, a second one otherwise
    // (only the hunt and upgrade lists read it).
    const weights = Object.fromEntries(plan.purposes.map(p => [p.key, weightOf(p.key)]));
    const weighted = () => (plan.purposes.every(p => weights[p.key] === 1) ? plan
      : cached(`weighted|${JSON.stringify(weights)}`, () => P.buildPlan(ctx.game, ctx.save, { ...planOptions, weights })));
    const v = {
      ctx, plan, armory, sctx, overrides: st.overrides, metric, mkey, dimension, slotNames, byUid, dimName, rank, horizon, weightOf, open,
      /** Highest level among the regular (non key) items the player owns: one of the quick choices of the planning horizon. */
      highestOwnedLevel: armory.items.reduce((m, it) => (it.isKeyItem ? m : Math.max(m, it.level ?? 0)), 0),
      metricLabel: st.metric === 'mix' ? `mix (${S.METRICS.filter(k => w[k] > 0).map(k => `${SOURCE_LABEL[k]} ×${w[k]}`).join(', ')})` : SOURCE_LABEL[st.metric],
      /** Every loadout judged for its own purpose (engine: loadoutReport). */
      reports: cached('reports', () => P.loadoutReport(plan)),
      /** Item bases worth hunting and items worth upgrading, with the purpose weights of the player. */
      hunt: () => P.huntPriorities(weighted()),
      /** Activities and crafts ranked by expected Armory gain per run. */
      farm: () => P.farmPriorities(weighted()),
      /** The hunt list of a plan without a planning horizon (same purposes and weights): a second plan, built on demand. */
      huntNoHorizon: () => cached(`huntNoHorizon|${JSON.stringify(weights)}`, () => {
        const { maxItemLevel, ...rest } = planOptions;
        return P.huntPriorities(P.buildPlan(ctx.game, ctx.save, plan.purposes.every(p => weights[p.key] === 1) ? rest : { ...rest, weights }), { scenarios: false });
      }),
      /** Where one metric plays best under each evolution state, and the locked evolutions that move it (engine: dimensionOutlook). */
      outlook: m => cached(`outlook|${m}`, () => P.dimensionOutlook(plan, { metric: m })),
      outlookReady: list => list.every(m => memo.cache.has(`outlook|${m}`)),
      /** Evolutions the player does not have, with the quest and cost that gate each (engine: lockedEvolutions). */
      get locked() { return cached('locked', () => P.lockedEvolutions(plan)); },
      /** The engine's caveat that item levels are limited by the Equipment levels in the save right now. */
      levelCaveat: plan.notes.find(t => /equipment levels/i.test(t) && /save/i.test(t)) ?? null,
      /** Whether a metric gives the same result in every dimension (engine: isDimensionFree). */
      dimFree: m => m != null && S.isDimensionFree(m, sctx),
      upgrades: () => P.upgradePriorities(weighted()),
      /** Divinity Points of the player ({ total, allocated, left, ... }) or null when the progress module cannot read them. */
      dp: cached('dp', () => { try { return divinities(ctx.game, ctx.save).points ?? null; } catch { return null; } }),
      /** The optimiser's recommendation for the chosen metric, dimension and locks (computed when a tab first needs it). */
      get rec() { return rank(metric, mkey, dimension, locked).optimum; },
      /** Armory drop odds of the player; item lines count only for equipped items. */
      odds: cached('odds', () => S.dropOdds(sctx, armory.items.filter(it => it.equipped))),
      /** Ranking and optimum without slot locks. */
      free: () => rank(metric, mkey, dimension, {}),
      /** Result of one soul source for a loadout in the chosen dimension. */
      src: (m, items) => cached(`src|${m}|${dimension}|${items.map(i => i.uid).join(',')}`, () => SOURCE[m](items, sctx, { dimension })),
      item: brief => (brief ? byUid.get(brief.uid) ?? null : null),
      dimText: bd => (bd == null ? '–' : typeof bd === 'string' ? dimName(bd) : Object.entries(bd).map(([m, k]) => `${SOURCE_LABEL[m]}: ${dimName(k)}`).join(' · ')),
      catLabel: c => (c.startsWith('map:') ? `Souls in ${dimName(c.slice(4))}` : A.categoryLabel(c)),
      // A setting changed from a field: store it, remember the focused field (after Tab that is already the next field) and redraw.
      commit(change) {
        change();
        setTimeout(() => {
          const el = document.activeElement;
          focusKey = el && el.dataset && el.dataset.fk ? el.dataset.fk : null;
          ctx.rerender();
        }, 0);
      },
    };

    const changed = Object.keys(overrides).length;
    const root = page(TITLE, LEAD,
      warnings,
      changed ? note(`Results use ${plural(changed, 'changed assumption', 'changed assumptions')}. Change or restore them in the "Assumptions" tab.`, 'warn') : null,
      (sctx.overrideWarnings ?? []).length ? note([h('strong', null, 'Check your settings: '), sctx.overrideWarnings.join(' ')], 'warn') : null,
      planTiles(v),
      horizonControl(v),
      h('div', { style: { height: '14px' } }),
      deferred(v.outlookReady(S.METRICS), card('Where to play, what to aim for', h('span', { class: 'muted' }, 'Working out the best dimensions…')), () => outlookCard(v)),
      h('div', { style: { height: '18px' } }),
      tabs(ctx, 'tab', [
        { id: 'loadouts', title: `My loadouts (${fmt(armory.loadouts.length)})`, render: () => loadoutsTab(v) },
        { id: 'ideal', title: 'Ideal items', render: () => idealTab(v) },
        { id: 'hunt', title: 'What to hunt', render: () => huntTab(v) },
        { id: 'upgrade', title: 'What to upgrade', render: () => upgradeTab(v) },
        { id: 'equip', title: 'What to equip', render: () => equipTab(v) },
        { id: 'inventory', title: `Inventory (${fmt(armory.items.length)})`, render: () => inventoryTab(v) },
        { id: 'scrap', title: 'Safe to break', render: () => scrapTab(v) },
        { id: 'bonuses', title: 'Loadout bonuses', render: () => bonusesTab(v) },
        { id: 'assumptions', title: changed ? `Assumptions (changed: ${fmt(changed)})` : 'Assumptions', render: () => assumptionsTab(v) },
      ]));
    afterRender = null;    // only the inventory tab consumes it; never carry it over to a later redraw

    if (focusKey) {
      const key = focusKey;
      focusKey = null;
      setTimeout(() => {
        const el = [...root.querySelectorAll('[data-fk]')].find(x => x.dataset.fk === key);
        if (el && root.isConnected) el.focus({ preventScroll: true });
      }, 0);
    }
    return root;
  },
};
