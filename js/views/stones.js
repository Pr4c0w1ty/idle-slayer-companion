// View: Stones of Time planner. Rendering only: every formula and constant lives in engine/stones.js.
// Stones of Time and Upgrades of Time share the same Ultra Slayer Points (an active upgrade reserves its cost, a
// stone rank spends it), so the screen puts three options next to each other: keep everything and spend what is
// spendable, re-pick the upgrades without a reset, or Ultra Reset.
// Settings kept in ctx.state: k (USP to spend; null = the spendable USP), loadout (Armory loadout id; null =
// currently equipped), target (target total ranks; null = auto), sp (SP amount to convert; null = SP of the current
// Ultra Ascension), overrides { 'assumption.path': value }, open { key: bool } (expanded sections), resetCost
// (override of the Ultra Reset price in Divinity Points; null = the game's price), myStyle (the player's own
// typed playstyle shares, kept while another style is in use), profile ({ activeHoursPerDay, offlineHoursPerDay }
// overrides of the play profile behind the save-derived shares), crossMode (tab of the robustness table).
import { h, page, card, grid, stat, badge, note, dataTable, tabs, bar, kv, spacer, fmt, pct } from './ui.js';
import * as S from '../engine/stones.js';

const MAX_K = 1000;        // upper bound of the "USP to spend" field
const MAX_TARGET = 2000;   // upper bound of the "target total ranks" field
const NEXT_USP_ROWS = 5;   // how many upcoming USP the cost table lists

let focusKey = null;       // field that should get focus after the redraw (e.g. Tab after typing a value)
const strategyMemo = { key: '', data: null, token: 0 };   // last playstyle / reset comparison (slow to compute)

// ---------------------------------------------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------------------------------------------

const signed = n => `${n > 0 ? '+' : ''}${fmt(n)}`;
/** Signed percentage; the larger the number, the fewer decimals. */
const pctAuto = x => pct(x, Math.abs(x) >= 10 ? 0 : Math.abs(x) >= 1 ? 1 : 2);
const share = x => `${(x * 100).toFixed(1).replace(/\.0$/, '')}%`;
const mult = value => `×${fmt(1 + value)}`;
const small = (...c) => h('div', { class: 'muted', style: { fontSize: '12px' } }, c);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const yesNo = v => (v === true ? 'yes' : v === false ? 'no' : v == null ? '–' : typeof v === 'number' ? fmt(v, 4) : String(v));
const shortStone = name => String(name).replace(/^Stone of /, '');
const keyOf = x => (typeof x === 'string' ? x : x.key);
const gainSpan = g => h('span', { class: g > 1e-9 ? 'good' : g < -1e-9 ? 'bad' : 'muted' }, pct(g));

/** Static table. bare = no scrolling frame around it (for tables that should grow with their card). */
function plainTable(cols, rows, footRows = [], bare = false) {
  const line = (r, foot) => h('tr', { style: r._style || null }, cols.map(c => h('td', { class: c.num ? 'num' : '', style: foot ? { fontWeight: '600' } : null }, c.render(r))));
  const table = h('table', { class: 'data' },
    h('thead', null, h('tr', null, cols.map(c => h('th', { class: c.num ? 'num' : '', style: c.wrap || c.width ? { whiteSpace: c.wrap ? 'normal' : null, width: c.width || null } : null }, c.title)))),
    h('tbody', null, rows.map(r => line(r, false)), footRows.map(r => line(r, true))));
  return bare ? h('div', { style: { overflowX: 'auto' } }, table) : h('div', { class: 'table-wrap' }, table);
}

/** Collapsible section remembered in ctx.state.open[key]. */
function fold(ctx, key, summary, defaultOpen, ...body) {
  const mem = (ctx.state.open && typeof ctx.state.open === 'object') ? ctx.state.open : (ctx.state.open = {});
  const isOpen = typeof mem[key] === 'boolean' ? mem[key] : defaultOpen;
  return h('details', { open: isOpen, ontoggle: e => { if (e.target.open !== isOpen) { mem[key] = e.target.open; ctx.rerender(); } } },
    h('summary', null, summary), h('div', { style: { marginTop: '10px' } }, body));
}

// ---------------------------------------------------------------------------------------------------------------
// Assumptions: editable fields (paths inside the Assumptions object of engine/stones.js)
// ---------------------------------------------------------------------------------------------------------------

// type: bool | int | num | pct (a fraction shown as %) | choice. min / max are in the units shown in the field.
// optional: an empty field means "not set". get / apply: fields that are not a plain path of the assumptions.
const SHARE_FIELDS = [
  { path: 'shares.chestHunt', label: 'Chest Hunt', type: 'pct', min: 0, max: 100, step: 1, hint: 'includes Ascending Heights and Grapple Run souls' },
  { path: 'shares.rage', label: 'Rage Mode', type: 'pct', min: 0, max: 100, step: 1 },
  { path: 'shares.offline', label: 'Offline', type: 'pct', min: 0, max: 100, step: 1 },
];
const MODE_FIELDS = [
  { path: 'random.balanced', label: 'Random balanced mode', type: 'bool', hint: 'minimum ranks of Stone of Random first' },
  { path: 'random.balancedAmount', label: 'Minimum Random ranks', type: 'int', min: 0, max: 300 },
  { path: 'rage.balanced', label: 'Rage balanced mode', type: 'bool', hint: 'minimum ranks of Stone of Rage first' },
  { path: 'rage.balancedAmount', label: 'Minimum Rage ranks', type: 'int', min: 0, max: 300 },
  { path: 'rage.countDuration', label: 'Count Rage Mode duration as a bonus', type: 'bool' },
  { path: 'prioritizeUser', label: 'Only the multipliers chosen below', type: 'bool', hint: 'off: adds the sheet’s fixed “All Upgrades” factors' },
  { path: 'compat', label: 'Reproduce the sheet including its bugs', type: 'bool' },
];
// Inputs of the sheet that are not a single game object; the game-object ones come from S.flagSources(game).
const EXTRA_FIELDS = {
  crit: [
    { path: 'crit.extraChance', label: 'Extra critical chance', type: 'pct', min: -100, max: 100, step: 1, hint: `above the sheet’s ${share(S.SHEET_BASE_CRIT_CHANCE)}` },
    { path: 'crit.extraSoulsMultiplier', label: 'Extra critical souls multiplier', type: 'num', min: 0, max: 1000, step: 0.01, hint: 'sources the sheet does not know' },
  ],
  coins: [
    { path: 'unlockedEquipments', label: 'Unlocked equipment', type: 'int', min: 0, max: 100 },
    { path: 'coimboShield', label: 'Coimbo Shield', type: 'choice', options: Object.keys(S.SHEET_COIMBO_FACTORS) },
    { path: 'minimumCoimbo', label: 'Minimum coimbo multiplier', type: 'num', min: 1, max: 100, step: 1 },
  ],
  offlineCps: [],
};
const FLAG_GROUP_TITLES = { crit: 'Criticals', coins: 'Coins to souls', offlineCps: 'Offline CpS' };
const BUY_RULES = ['auto', 'include', 'exclude'];   // 'include' / 'exclude' are the list names in assumptions.upgradesOfTime

/** Per Upgrade of Time: a manual soul value (factor upgrades only) and the auto / always / never rule. */
function upgradeFields(model, a) {
  const fields = [];
  if (!a.upgradesOfTime) return fields;
  for (const u of model.upgradesOfTime) {
    if (u.kind === 'factor') {
      fields.push({ path: `upgradesOfTime.manual.${u.key}`, label: `${u.name}: manual value (% souls)`, type: 'pct', min: 0, max: 100000, step: 1, optional: true, placeholder: 'auto' });
    }
    fields.push({ path: `upgradesOfTime.rule.${u.key}`, label: `${u.name}: buy rule`, type: 'choice', options: BUY_RULES,
      get: () => 'auto', apply: (target, value) => { if (value !== 'auto') target.upgradesOfTime[value].push(u.key); } });
  }
  return fields;
}

function fieldGroups(game, model, a) {
  const stoneFields = [];
  for (const st of model.stones) {
    stoneFields.push({ path: `unlocked.${st.key}`, label: `${st.name}: unlocked`, type: 'bool' });
    if (st.overchargeSkills.length) stoneFields.push({ path: `overcharge.${st.key}`, label: `${st.name}: Overcharge (+${fmt(st.overcharge * 100)}%)`, type: 'bool' });
  }
  for (const [key, skill] of Object.entries(model.features || {})) {
    if (skill && a.features && typeof a.features[key] === 'boolean') stoneFields.push({ path: `features.${key}`, label: `Ascension skill “${skill.name}” owned`, type: 'bool' });
  }
  const flags = S.flagSources(game);
  const flagGroup = id => ({
    id, title: FLAG_GROUP_TITLES[id],
    fields: [
      ...flags.filter(f => f.group === id).map(f => (f.kind === 'level'
        ? { path: f.path, label: `${f.label} (level 0–5)`, type: 'int', min: 0, max: 5, hint: f.effect }
        : { path: f.path, label: f.label, type: 'bool', hint: f.effect })),
      ...EXTRA_FIELDS[id],
    ],
  });
  const armoryFields = Object.entries(S.ARMORY_INPUTS).map(([key, def]) => (def.unit === 'percent'
    ? { path: `armory.${key}`, label: def.label, type: 'pct', min: 0, max: 1000, step: 1 }
    : { path: `armory.${key}`, label: def.label, type: 'num', min: 0, max: 100000, step: def.unit === 'absolute' ? 1 : 0.01 }));
  return [
    { id: 'shares', title: 'Playstyle', fields: SHARE_FIELDS },
    { id: 'modes', title: 'Optimisation modes', fields: MODE_FIELDS },
    { id: 'stones', title: 'Stones (what if)', fields: stoneFields },
    flagGroup('crit'), flagGroup('coins'), flagGroup('offlineCps'),
    { id: 'armory', title: 'Armory: combined effects of the items in the loadout', fields: armoryFields },
    { id: 'uot', title: 'Upgrades of Time', fields: upgradeFields(model, a) },
  ];
}

const getPath = (o, path) => path.split('.').reduce((x, p) => (x == null ? undefined : x[p]), o);
function setPath(o, path, value) {
  const parts = path.split('.');
  let x = o;
  for (const p of parts.slice(0, -1)) { if (x[p] == null || typeof x[p] !== 'object') return; x = x[p]; }
  x[parts[parts.length - 1]] = value;
}
const scaleOf = def => (def.type === 'pct' ? 100 : 1);

/** An override value coerced to the field's type and range, or undefined when it cannot be used. */
function sanitize(def, v) {
  if (def.type === 'bool') return typeof v === 'boolean' ? v : undefined;
  if (def.type === 'choice') return def.options.includes(v) ? v : undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  let x = def.type === 'int' ? Math.round(v) : v;
  if (def.min != null) x = Math.max(def.min / scaleOf(def), x);
  if (def.max != null) x = Math.min(def.max / scaleOf(def), x);
  return x;
}

/** The player's corrections of the play profile (hours per day), or null when the estimate from the save is used. */
function playProfileOverride(ctx) {
  const raw = ctx.state.profile && typeof ctx.state.profile === 'object' ? ctx.state.profile : null;
  if (!raw) return null;
  const out = {};
  for (const key of ['activeHoursPerDay', 'offlineHoursPerDay']) {
    if (typeof raw[key] === 'number' && Number.isFinite(raw[key])) out[key] = clamp(raw[key], 0, 24);
  }
  return Object.keys(out).length ? out : null;
}

/** Assumptions read from the save with the player's changes (ctx.state.overrides) applied on top. */
function effectiveAssumptions(ctx, model) {
  const loadoutId = typeof ctx.state.loadout === 'string' && ctx.state.loadout ? ctx.state.loadout : undefined;
  const profile = playProfileOverride(ctx);
  const base = S.assumptionsFromSave(ctx.game, ctx.save, { loadoutId, ...(profile ? { profile } : {}) });
  const a = base.assumptions, groups = fieldGroups(ctx.game, model, a);
  const overrides = (ctx.state.overrides && typeof ctx.state.overrides === 'object') ? ctx.state.overrides : (ctx.state.overrides = {});
  const baseValues = {}, changed = new Set(), known = new Set();
  for (const g of groups) for (const f of g.fields) {
    known.add(f.path);
    baseValues[f.path] = f.get ? f.get(a) : getPath(a, f.path);
    if (!(f.path in overrides)) continue;
    const v = sanitize(f, overrides[f.path]);
    if (v === undefined || v === baseValues[f.path]) { delete overrides[f.path]; continue; }
    overrides[f.path] = v;
    if (f.apply) f.apply(a, v); else setPath(a, f.path, v);
    changed.add(f.path);
  }
  for (const key of Object.keys(overrides)) if (!known.has(key)) delete overrides[key];
  const lookup = (map, path) => map[path] ?? map[path.split('.')[0]];
  return {
    a, groups, overrides, baseValues, changed,
    /** Value shown in a field: the player's override or the value from the save / defaults. */
    valueOf: path => (changed.has(path) ? overrides[path] : baseValues[path]),
    field: path => { for (const g of groups) { const f = g.fields.find(x => x.path === path); if (f) return f; } return null; },
    originOf: path => { const o = lookup(base.origin, path); return changed.has(path) ? 'changed' : o === 'save' ? 'save' : o === 'save (income model)' ? 'income' : 'default'; },
    income: base.income || null,
    noteOf: path => lookup(base.notes, path),
    notes: base.notes,
    armory: base.armory || null,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Field controls
// ---------------------------------------------------------------------------------------------------------------

function originBadge(v, def) {
  const o = v.eff.originOf(def.path);
  if (o === 'changed') {
    return h('span', { class: 'row', style: { justifyContent: 'flex-end', gap: '6px', flexWrap: 'nowrap' } }, badge('changed', 'accent'), resetButton(v, def));
  }
  if (o === 'income') return h('span', { title: 'From your save (income model): souls per day by source' }, badge('income model', 'info'));
  return o === 'save' ? badge('from save', 'info') : badge('default');
}

const resetButton = (v, def) => h('button', { title: 'Restore the original value', 'aria-label': `Restore ${def.label}`, style: { padding: '0 7px' },
  onclick: () => v.commit(() => { delete v.eff.overrides[def.path]; }) }, '↺');

/** Input for one assumption field. optionLabels: text per option of a choice field. */
function control(v, def, optionLabels = null) {
  const value = v.eff.valueOf(def.path), fk = `as:${def.path}`;
  const set = x => v.commit(() => {
    const clean = sanitize(def, x), base = v.eff.baseValues[def.path];
    const same = typeof clean === 'number' && typeof base === 'number' ? Math.abs(clean - base) < 5e-7 : clean === base;
    if (clean === undefined || same) delete v.eff.overrides[def.path];
    else v.eff.overrides[def.path] = clean;
  });
  if (def.type === 'bool') return h('input', { type: 'checkbox', checked: !!value, 'data-fk': fk, 'aria-label': def.label, onchange: e => set(e.target.checked) });
  if (def.type === 'choice') {
    return h('select', { 'data-fk': fk, 'aria-label': def.label, onchange: e => set(e.target.value) },
      def.options.map(o => h('option', { value: o, selected: o === value }, optionLabels && optionLabels[o] ? optionLabels[o] : o)));
  }
  const scale = scaleOf(def);
  const input = h('input', { type: 'number', value: value == null ? '' : Number((value * scale).toFixed(4)), min: def.min, max: def.max, step: def.step ?? 1,
    placeholder: def.placeholder, style: { width: '84px' }, 'data-fk': fk, 'aria-label': def.label,
    onchange: e => { const n = Number(e.target.value); set(e.target.value !== '' && Number.isFinite(n) ? n / scale : undefined); } });
  return def.type === 'pct' ? h('span', { style: { whiteSpace: 'nowrap' } }, input, ' %') : input;
}

function fieldTable(v, fields) {
  return h('table', { class: 'data' }, h('tbody', null, fields.map(f => {
    const tip = v.eff.noteOf(f.path);
    return h('tr', null,
      h('td', { title: tip }, f.label, f.hint ? small(f.hint) : null),
      h('td', { class: 'num' }, control(v, f)),
      h('td', { class: 'num' }, originBadge(v, f)));
  })));
}

// ---------------------------------------------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------------------------------------------

function topTiles(v) {
  const { usp } = v.st;
  return [
    grid('c4',
      stat('Spendable USP', fmt(usp.spendable), `${fmt(usp.balance)} outside the stones − ${fmt(usp.reserved)} reserved by active Upgrades of Time`),
      stat('All your USP', fmt(usp.total), `${fmt(usp.inStones)} in stones + ${fmt(usp.balance)} outside · Ultra Ascensions: ${fmt(usp.ultraAscensions)}`),
      stat('Next USP', `${fmt(usp.nextCostSP)} SP`, `${fmt(usp.spToNext)} SP short · Ultra Ascending now: +${fmt(usp.pending)} USP`),
      stat('Souls multiplier now', mult(v.before), 'stones and Upgrades of Time; depends on the assumptions')),
    h('p', { class: 'muted', style: { margin: '10px 0 0', maxWidth: '110ch' } },
      `Active Upgrades of Time do not spend USP, they reserve them: ${fmt(usp.reserved)} of your ${fmt(usp.balance)} USP outside the stones are held by the active upgrades, so ${fmt(usp.spendable)} can be spent right now. Switching an upgrade off costs nothing and frees its points.`),
  ];
}

/** The player's Divinity Points as one figure for the whole screen: the unallocated part pays for a reset. */
const divinityText = reset => `${fmt(reset.divinityPointsLeft)} unallocated of ${fmt(reset.divinityPoints)} total`;

function unlockText(unlock) {
  if (!unlock) return null;
  return unlock.kind === 'upgradeOfTime'
    ? `Unlock: Upgrade of Time “${unlock.name}” (${fmt(unlock.costUSP)} USP).`
    : `Unlock: Ascension skill “${unlock.name}” (${fmt(unlock.costSP)} SP).`;
}

/** One-line description of a plan: upgrades bought, upgrades switched off, ranks added. */
function planText(v, p) {
  const { model } = v;
  const uName = x => { const u = v.uotByKey[keyOf(x)]; return u ? u.name : keyOf(x); };
  const parts = [];
  if (p.upgrades && p.upgrades.length) parts.push(p.upgrades.map(uName).join(' + '));
  if (p.dropped && p.dropped.length) parts.push(`switch off ${p.dropped.map(uName).join(', ')}`);
  const adds = model.stones.filter(s => p.add && p.add[s.key] > 0).map(s => `+${fmt(p.add[s.key])} ${shortStone(s.name)}`);
  if (adds.length) parts.push(adds.join(', '));
  return parts.length ? parts.join('; ') : 'no change';
}

/**
 * The slow comparison (reset advice, playstyle comparison) shared by the options card and the "Playstyles and
 * Ultra Reset" section. It is computed once per set of inputs, after the page is shown; `data` is set at once
 * when the same inputs were computed before.
 * @returns {{data: object|null, whenReady: (fn: (data: object|null, error?: Error) => void) => void}}
 */
function strategyJob(v) {
  const { ctx, model, st, a } = v;
  const custom = typeof ctx.state.resetCost === 'number' && Number.isFinite(ctx.state.resetCost) && ctx.state.resetCost >= 0 ? ctx.state.resetCost : null;
  const opts = { unspent: st.usp.spendable, divinityPoints: st.reset.divinityPointsLeft, resetAvailable: st.reset.available, totalUsp: st.usp.total };
  if (custom != null) opts.resetCost = custom;          // otherwise the engine uses the game's price
  // While another style is in use, the player's own mix stays in the comparison as one more row.
  const style = v.style;
  const presets = style && style.fromSave && style.activeId !== 'save'
    ? [{ id: 'myPlay', title: 'My play (from the save)', description: 'The mix derived from your save.', shares: { ...style.income.shares } }, ...S.PLAYSTYLE_PRESETS]
    : S.PLAYSTYLE_PRESETS;
  opts.presets = presets;
  const key = JSON.stringify([st.ranks, a, opts]);
  if (strategyMemo.key === key) return { data: strategyMemo.data, whenReady: fn => fn(strategyMemo.data) };
  const listeners = [];
  const token = ++strategyMemo.token;
  setTimeout(() => {
    if (token !== strategyMemo.token) return;                       // a newer render took over
    let data = null, error = null;
    try {
      data = {
        advice: S.resetAdvice(model, st.ranks, a, opts),
        strategy: S.strategyComparison(model, st.ranks, a, { presets }),
        info: S.ultraResetInfo(ctx.game),
        computedPrice: S.ultraResetCost(model, st.ranks, a), customPrice: custom,
      };
      strategyMemo.key = key;
      strategyMemo.data = data;
    } catch (e) { error = e; }
    for (const fn of listeners) fn(data, error);
  }, 30);
  return { data: null, whenReady: fn => listeners.push(fn) };
}

/** What an upgrade does and how sure we are that it has no soul effect, for a plan that switches it off. */
function upgradeLossLine(v, key) {
  const u = v.uotByKey[key];
  if (!u) return h('div', null, key);
  const basis = u.kind === 'stoneUnlock'
    ? [`Unlocks the stone: its ranks${u.stoneValue != null ? ` (worth ${pctAuto(u.stoneValue)} souls now)` : ''} go to other stones.`, 'muted']
    : u.status === 'unvalued'
      ? (u.confirmed ? ['No soul effect: confirmed by the game code.', 'good'] : ['Soul effect unknown: the model has no value for it.', 'warn'])
      : [`Valued at ${pct(u.value)} souls (${u.source || u.status}).`, 'muted'];
  return h('div', { style: { marginBottom: '6px' }, title: u.rule },
    h('strong', null, u.name), u.effect ? small(`In game: ${u.effect}`) : null,
    h('div', { class: basis[1], style: { fontSize: '12px' } }, basis[0]));
}

/** "What you do" of a spending plan: upgrades to switch off, upgrades to activate, ranks to buy. */
function planActions(v, p) {
  const { model, st } = v;
  const name = x => (v.uotByKey[keyOf(x)] ? v.uotByKey[keyOf(x)].name : keyOf(x));
  const lines = [
    ...p.dropped.map(u => h('div', null, 'Switch off ', h('strong', null, name(u)), h('span', { class: 'muted' }, ` (frees ${fmt(v.uotByKey[keyOf(u)] ? v.uotByKey[keyOf(u)].uspCost : 0)} USP)`))),
    ...p.upgrades.map(u => h('div', null, 'Activate ', h('strong', null, name(u)), h('span', { class: 'muted' }, ` (reserves ${fmt(v.uotByKey[keyOf(u)] ? v.uotByKey[keyOf(u)].uspCost : 0)} USP)`),
      v.uotByKey[keyOf(u)] && v.uotByKey[keyOf(u)].effect ? small(v.uotByKey[keyOf(u)].effect) : null)),
    ...model.stones.filter(s => p.add[s.key] > 0).map(s => h('div', null, `${s.name}: ${fmt(st.ranks[s.key] || 0)} → ${fmt(p.ranks[s.key])}`)),
  ];
  return lines.length ? lines : h('span', { class: 'muted' }, 'Nothing to change.');
}

function stepsTable(v, steps) {
  const stoneName = key => (v.model.byKey[key] ? v.model.byKey[key].name : key);
  const text = s => (s.type === 'drop' ? `Switch off ${s.name}` : s.type === 'upgrade' ? `Activate ${s.name}` : `${stoneName(s.stone)} to rank ${fmt(s.toRank)}`);
  return plainTable([
    { title: '#', num: true, render: r => fmt(r.i) },
    { title: 'Step', render: r => text(r) },
    { title: 'USP', num: true, render: r => (r.usp < 0 ? `−${fmt(-r.usp)}` : fmt(r.usp)) },
    { title: 'Step gain', num: true, render: r => pct(r.gain) },
  ], steps.map((s, i) => ({ ...s, i: i + 1 })));
}

function verdictBadges(verdict) {
  const [text, kind] = verdict.worthIt === true ? ['worth it', 'good'] : verdict.worthIt === false ? ['not worth it', ''] : ['depends', 'warn'];
  return h('span', { title: verdict.reasons.join(' ') }, badge(text, kind), verdict.affordable === false ? [' ', badge('cannot afford it yet', 'bad')] : null);
}

/**
 * "What to do now": the three options next to each other. A = keep every Upgrade of Time and spend the spendable
 * USP; B = re-pick Upgrades of Time without a reset (switching one off is free and releases its reserved USP);
 * C = Ultra Reset and place everything again (filled in when the reset advice has been computed).
 */
function optionsCard(v) {
  const { ctx, st, model, keep, repick, k } = v;
  const spendable = st.usp.spendable;
  const gainBig = g => h('span', { class: g > 1e-9 ? 'good' : 'muted', style: { fontSize: '18px', fontWeight: '650' } }, pctAuto(g));
  const best = { a: h('span'), b: h('span'), c: h('span') };
  const title = (letter, text, slot, extra) => [h('strong', null, `${letter}. ${text}`), ' ', slot, extra || null];

  // A: keep everything
  const aActs = keep.feasible && k > 0 && model.stones.some(s => keep.add[s.key] > 0) || keep.upgrades.length > 0;
  const rowA = {
    title: title('A', 'Keep every upgrade', best.a, small(k === spendable ? `spend your ${fmt(k)} spendable USP` : `spend ${fmt(k)} USP`)),
    todo: !keep.feasible ? keep.notes.map(t => h('div', null, t))
      : aActs ? planActions(v, keep)
        : [h('span', { class: 'muted' }, k > 0 ? 'Nothing to buy with this budget.' : 'No spendable USP.'),
          keep.next ? small(`Best single rank when you get one: ${model.byKey[keep.next.stone] ? model.byKey[keep.next.stone].name : keep.next.stone} ${fmt(keep.next.toRank - 1)} → ${fmt(keep.next.toRank)} (${pct(keep.next.gain)}).`) : null],
    gain: gainBig(keep.gain), cost: k > 0 && aActs ? `${fmt(keep.uspUsed)} USP` : 'Nothing', lose: 'Nothing',
  };

  // B: re-pick upgrades without a reset
  const changes = repick.feasible && (repick.dropped.length > 0 || repick.upgrades.length > keep.upgrades.length);
  const rowB = {
    title: title('B', 'Re-pick upgrades, no reset', best.b, small('switch Upgrades of Time off and on, keep the stone ranks')),
    todo: !repick.feasible ? repick.notes.map(t => h('div', null, t))
      : changes ? planActions(v, repick) : h('span', { class: 'muted' }, 'No switch beats option A under these assumptions.'),
    gain: changes ? gainBig(repick.gain) : h('span', { class: 'muted' }, 'same as A'),
    cost: changes ? ['Free', small('switching an upgrade off or on costs nothing: its USP are reserved, not spent')] : '–',
    lose: !changes ? '–' : repick.dropped.length ? repick.dropped.map(u => upgradeLossLine(v, u.key)) : 'Nothing',
  };

  // C: Ultra Reset (from the reset advice of the assumptions in use)
  const cell = () => h('div', { style: { whiteSpace: 'normal' } });
  const cTodo = cell(), cGain = cell(), cCost = cell(), cLose = cell(), cTitle = h('span');
  const rowC = { title: title('C', 'Ultra Reset', best.c, [small('reset the stones, place everything again'), cTitle]), todo: cTodo, gain: cGain, cost: cCost, lose: cLose };
  cTodo.append(h('span', { class: 'muted' }, 'Calculating…'));

  const fillC = (data, error) => {
    if (!data) { cTodo.replaceChildren(h('span', { class: 'bad' }, error ? `The reset comparison failed: ${error.message}` : 'Not available.')); return; }
    const { advice, info } = data;
    const s = advice.current, c = s.joint || s.stones;
    const activeNow = v.uot.filter(u => u.active).map(u => u.key);
    const after = c.reset.upgrades || activeNow;
    const added = after.filter(key => !activeNow.includes(key)), dropped = activeNow.filter(key => !after.includes(key));
    const name = key => (v.uotByKey[key] ? v.uotByKey[key].name : key);
    const moved = model.stones.filter(x => (c.reset.delta[x.key] || 0) !== 0);
    const nothing = st.usp.inStones === 0;
    cTitle.replaceChildren(nothing ? '' : h('div', { style: { marginTop: '4px' } }, verdictBadges(s.verdict)));
    cTodo.replaceChildren(...(nothing ? [h('span', { class: 'muted' }, 'No ranks in the stones yet: nothing to reset.')] : [
      ...dropped.map(key => h('div', null, 'Switch off ', h('strong', null, name(key)))),
      ...added.map(key => h('div', null, 'Activate ', h('strong', null, name(key)))),
      ...moved.map(x => h('div', null, `${x.name}: ${fmt(st.ranks[x.key] || 0)} → ${fmt(c.reset.ranks[x.key])}`)),
      moved.length || added.length || dropped.length ? null : h('span', { class: 'muted' }, 'The reset would rebuild what you already have.'),
    ].filter(Boolean)));
    cGain.replaceChildren(...(nothing ? ['–'] : [gainBig(c.reset.gain), small(`${pct(c.resetGain)} on top of option A`)]));
    cCost.replaceChildren(...(nothing ? ['–'] : [
      h('div', null, `${fmt(s.verdict.price)} ${info.currency}`),
      small(`gone for good · you have ${divinityText(st.reset)}`),
      st.reset.available ? null : small(badge(`needs the ${info.skillName} skill${info.skillCostSP != null ? ` (${fmt(info.skillCostSP)} SP)` : ''}`, 'warn')),
    ].filter(Boolean)));
    cLose.replaceChildren(...(nothing ? ['–'] : [
      h('div', null, `The ${fmt(s.verdict.price)} ${info.currency}`),
      ...dropped.map(key => upgradeLossLine(v, key)),
      small('Upgrades the model cannot value stay active in this option.'),
    ]));
    // Mark the option with the highest gain (the reset only when it can actually be done).
    const canReset = !nothing && st.reset.available && s.verdict.affordable !== false;
    const options = [['a', keep.feasible ? keep.gain : -Infinity], ['b', changes ? repick.gain : -Infinity], ['c', canReset ? c.reset.gain : -Infinity]];
    const top = options.reduce((x, y) => (y[1] > x[1] ? y : x));
    for (const [id] of options) best[id].replaceChildren(id === top[0] && top[1] > 1e-9 ? badge('highest gain', 'good') : '');
  };
  if (v.job.data) fillC(v.job.data); else v.job.whenReady(fillC);

  const table = plainTable([
    { title: 'Option', width: '19%', render: r => r.title },
    { title: 'What you do', width: '27%', render: r => r.todo },
    { title: 'Gain in souls', num: true, width: '13%', render: r => r.gain },
    { title: 'What it costs', width: '15%', render: r => r.cost },
    { title: 'What you give up', width: '26%', render: r => r.lose },
  ], [rowA, rowB, rowC], [], true);

  const notes = [...new Set([...(keep.feasible ? keep.notes : []), ...(repick.feasible ? repick.notes : [])])];
  const kInput = h('input', { type: 'number', value: k, min: 0, max: MAX_K, step: 1, style: { width: '84px' }, 'data-fk': 'k', 'aria-label': 'USP to spend',
    onchange: e => { const n = Number(e.target.value); v.commit(() => { ctx.state.k = e.target.value !== '' && Number.isFinite(n) ? clamp(Math.round(n), 0, MAX_K) : null; }); } });
  return card('What to do now: your three options',
    table,
    h('div', { style: { marginTop: '8px' } },
      small('All gains are against what you have now. Options A and B can be combined with a later reset; B and C both re-pick Upgrades of Time, but only C moves stone ranks.'),
      notes.map(t => small(t)),
      !model.stones.some(s => v.a.unlocked[s.key]) && model.stones[0] && model.stones[0].unlock ? small(unlockText(model.stones[0].unlock)) : null,
      keep.feasible && v.keepFree && v.keepFree.feasible && v.keepFree.after > keep.after * (1 + 1e-9)
        ? small(`Balanced mode forces minimum ranks ahead of pure gain. Without it option A would give ${pctAuto(v.keepFree.gain)} instead of ${pctAuto(keep.gain)} (change it in the assumptions below).`) : null,
      k > spendable ? small(`${fmt(k)} USP is more than you can spend now (${fmt(spendable)}): planning ahead.`) : null,
      small(`Playstyle: ${v.style.title} (change it in “Playstyles and Ultra Reset” below).`)),
    keep.steps.length > 1 ? h('div', { style: { marginTop: '8px' } }, fold(ctx, 'steps', `Option A step by step (${fmt(keep.steps.length)} steps)`, false, stepsTable(v, keep.steps),
      small('Each step is the action with the largest souls gain per USP at that point.'))) : null,
    changes && repick.steps.length > 1 ? h('div', { style: { marginTop: '8px' } }, fold(ctx, 'stepsRepick', `Option B step by step (${fmt(repick.steps.length)} steps)`, false, stepsTable(v, repick.steps))) : null,
    h('div', { class: 'row', style: { marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--line)' } },
      h('label', { class: 'row' }, h('span', { class: 'muted' }, 'USP to spend'), kInput),
      v.kCustom ? h('button', { onclick: () => v.commit(() => { ctx.state.k = null; }) }, `= spendable (${fmt(spendable)})`) : null));
}

/** Trade-off inside option B: the best re-pick against keeping everything and against insisting on each upgrade. */
function tradeoffCard(v) {
  const { repick, k } = v;
  const alt = repick.alternatives || { stonesOnly: null, mustBuy: [] };
  const rows = [];
  if (repick.feasible) rows.push({ title: 'Best re-pick (option B)', plan: planText(v, repick), gain: repick.gain, vs: null, tag: badge('best', 'good') });
  if (alt.stonesOnly) rows.push({ title: 'Keep every upgrade (option A)', plan: planText(v, alt.stonesOnly), gain: alt.stonesOnly.gain, vs: alt.stonesOnly.gainVsBest });
  for (const m of alt.mustBuy) {
    const inPlan = repick.upgrades.some(u => u.key === m.upgrade.key);
    rows.push({
      title: `Must activate ${m.upgrade.name} (${fmt(m.upgrade.uspCost)} USP${m.upgrade.status === 'unvalued' ? ', unvalued' : ''})`,
      plan: m.feasible ? planText(v, m) : m.reason, gain: m.feasible ? m.gain : null, vs: m.feasible ? m.gainVsBest : null,
      tag: inPlan ? badge('in option B', 'accent') : null, muted: !m.feasible,
    });
  }
  return card('Re-picking: what insisting on each upgrade costs',
    rows.length ? plainTable([
      { title: 'Choice and the best plan with it', render: r => [h('strong', null, r.title), small(r.plan)] },
      { title: 'Gain', num: true, render: r => (r.gain == null ? '–' : pctAuto(r.gain)) },
      { title: 'vs best', num: true, render: r => r.tag || (r.vs == null ? '–' : gainSpan(r.vs)) },
    ], rows, [], true) : note('No alternatives to compare for this budget.'),
    small(`Every row is the best plan without a reset for the same ${fmt(k)} spendable USP plus whatever the switched-off upgrades free. “vs best” is how much total souls you give up by insisting on it.`),
    alt.mustBuy.some(m => m.upgrade.status === 'unvalued') ? small('For unvalued upgrades the loss is only the USP they keep reserved: whatever they are really worth to you is not counted.') : null);
}

const STATUS_BADGE = { data: ['data', 'good'], model: ['model', 'info'], manual: ['manual', 'accent'], unvalued: ['unvalued', 'warn'] };

function upgradesCard(v) {
  const { ctx, keep, repick, eff } = v;
  const keepBuys = new Set(keep.upgrades.map(u => u.key));
  const bought = new Set(repick.upgrades.map(u => u.key)), dropped = new Set(repick.dropped.map(u => u.key));
  const breakEven = Object.fromEntries(repick.upgrades.map(u => [u.key, u.breakEven]));
  const valueCell = u => {
    if (u.kind === 'stoneUnlock') return ['–', u.stoneValue != null ? small(`its ranks: ${pctAuto(u.stoneValue)}`) : null];
    if (u.status === 'unvalued') return h('span', { class: 'muted' }, 'no number');
    return [pct(u.value), u.uspCost > 0 ? small(`${pct(u.valuePerUsp)} per USP`) : null, u.kind === 'flag' ? small('at current ranks') : null];
  };
  const stateCell = u => [
    u.active ? badge('active', 'good') : u.available ? badge('available') : badge('locked', 'bad'),
    !u.available && u.missing.length ? small(`needs ${u.missing.join(', ')}`) : null,
    keepBuys.has(u.key) ? h('div', { style: { marginTop: '3px' } }, badge('on in option A', 'accent')) : null,
    bought.has(u.key) && !keepBuys.has(u.key) ? h('div', { style: { marginTop: '3px' } }, badge('on in option B', 'accent')) : null,
    bought.has(u.key) && typeof breakEven[u.key] === 'number' ? small(`stays in while worth over ${pct(breakEven[u.key])}`) : null,
    dropped.has(u.key) ? h('div', { style: { marginTop: '3px' } }, badge('off in option B', 'bad')) : null,
  ];
  const manualCell = u => {
    const def = eff.field(`upgradesOfTime.manual.${u.key}`);
    if (!def) return h('span', { class: 'muted', title: 'Its value comes from the stone model, so a manual figure does not apply.' }, '–');
    return h('span', { class: 'row', style: { justifyContent: 'flex-end', gap: '6px', flexWrap: 'nowrap' } }, control(v, def), eff.changed.has(def.path) ? resetButton(v, def) : null);
  };
  const ruleCell = u => {
    const def = eff.field(`upgradesOfTime.rule.${u.key}`);
    if (!def) return '';
    const labels = u.active ? { auto: 'Auto', include: 'Always keep', exclude: 'Switch off' } : { auto: 'Auto', include: 'Always buy', exclude: 'Never buy' };
    return [control(v, def, labels),
      u.excludeNeedsRepick ? small('applies to option B') : null];
  };
  const table = plainTable([
    { title: 'Upgrade of Time', width: '30%', render: u => [h('strong', null, u.name), u.effect ? small(u.effect) : null] },
    { title: 'USP', num: true, render: u => fmt(u.uspCost) },
    { title: 'State', render: stateCell },
    { title: 'Souls value', num: true, render: valueCell },
    { title: 'Basis', render: u => {
      const [text, kind] = STATUS_BADGE[u.status] || [u.status, ''];
      return [h('span', { title: u.rule }, badge(text, kind)),
        h('div', { style: { marginTop: '3px' }, title: u.confirmed ? 'What this upgrade does is confirmed by the game code.' : 'What this upgrade does to souls is not settled by the game code.' },
          u.confirmed ? badge('confirmed', 'good') : badge('not confirmed')),
        u.source ? small(`value: ${u.source}`) : null];
    } },
    { title: 'Manual value', num: true, render: manualCell },
    { title: 'Rule', render: ruleCell },
  ], v.uot, [], true);
  return card(null, table,
    h('div', { style: { marginTop: '8px' } },
      small(h('strong', { style: { color: 'var(--text)' } }, 'Basis. '), 'data: the soul value is read from the game data. model: estimated by the valuation model. manual: your own figure. ',
        h('strong', { style: { color: 'var(--text)' } }, 'unvalued: no soul value'),
        '. “confirmed” says the game code settles what the upgrade does: an unvalued and confirmed upgrade really has no effect on souls, an unvalued one that is not confirmed is simply unknown. Either way you may want it for what it does (see its in-game text), and it is never activated by the options unless you give it a manual value or set it to “always buy”.'),
      small('Manual value = extra souls in percent, applied as a multiplier of its own (5 means +5% souls). Leave it empty to use the automatic value. The rule forces an upgrade into or out of the plan whatever its value.')),
    h('div', { style: { marginTop: '10px' } }, fold(ctx, 'uotRules', 'How each value is estimated', false,
      kv(v.uot.map(u => [u.name, u.rule])))));
}

// ---------------------------------------------------------------------------------------------------------------
// Playstyles and Ultra Reset
// ---------------------------------------------------------------------------------------------------------------

/**
 * Which playstyle the screen's assumptions use, and how to switch. The base is the player's own mix derived from the
 * save (income model; the sheet's default mix when that cannot be built). A preset or typed shares are applied
 * through the normal overrides (the shares and the rage / random inputs a preset names). Typed shares are
 * remembered in ctx.state.myStyle while they are in use, so that "Custom" can bring them back.
 * activeId: 'save' (no style override), a preset id, or 'custom'. preset: the active preset or null.
 */
function styleState(v) {
  const { ctx, eff } = v;
  const presets = S.PLAYSTYLE_PRESETS;
  const income = eff.income;
  const fromSave = !!(income && income.ok);
  const named = presets.flatMap(p => ['rage', 'random'].flatMap(g => Object.keys(p[g] || {}).map(key => `${g}.${key}`)));
  const paths = [...new Set([...SHARE_FIELDS.map(f => f.path), ...named])].filter(path => eff.field(path));
  const expected = (p, path) => { const x = getPath(p, path); return x === undefined ? eff.baseValues[path] : x; };
  const same = (x, y) => (typeof x === 'number' && typeof y === 'number' ? Math.abs(x - y) < 1e-9 : x === y);
  const untouched = !paths.some(path => eff.changed.has(path));
  const preset = untouched && fromSave ? null : presets.find(p => paths.every(path => same(eff.valueOf(path), expected(p, path)))) || null;
  const activeId = untouched && fromSave ? 'save' : preset ? preset.id : untouched ? 'save' : 'custom';
  if (activeId === 'custom') ctx.state.myStyle = Object.fromEntries(paths.filter(path => eff.changed.has(path)).map(path => [path, eff.overrides[path]]));
  const stored = ctx.state.myStyle && typeof ctx.state.myStyle === 'object' ? ctx.state.myStyle : null;
  const custom = stored && Object.keys(stored).length ? stored : null;
  const apply = valueFor => v.commit(() => {
    for (const path of paths) {
      const x = valueFor(path);
      if (x === undefined || same(x, eff.baseValues[path])) delete eff.overrides[path]; else eff.overrides[path] = x;
    }
  });
  const title = activeId === 'save' ? (fromSave ? 'My play (from the save)' : 'Sheet default') : preset ? preset.title : 'Custom';
  return {
    presets, preset, activeId, custom, income, fromSave, title,
    /** Title of a style row of the engine's comparisons ('current' is whatever the screen uses now). */
    nameOf: (id, engineTitle) => (id === 'current' ? title : engineTitle),
    pick: p => apply(path => expected(p, path)),
    pickSave: () => apply(() => undefined),
    pickCustom: () => { if (custom) apply(path => custom[path]); },
  };
}

const sharesText = sh => `Chest Hunt and minigames ${share(sh.chestHunt)} · Rage Mode ${share(sh.rage)} · offline ${share(sh.offline)} · other active kills (bow) ${share(sh.bow ?? 1 - sh.chestHunt - sh.rage - sh.offline)}`;

/** Souls per day by source and the play profile behind the save-derived shares (hours are editable). */
function incomeBlock(v, style) {
  const { ctx } = v;
  const income = style.income;
  if (!income) return null;
  if (!income.ok) {
    return note([h('strong', null, 'Your own mix could not be derived from the save, so the sheet’s default mix is used. '), income.reason], 'warn');
  }
  const d = income.soulsPerDay, prof = income.profile, override = playProfileOverride(ctx) || {};
  const hours = (key, label) => h('label', { class: 'row' }, h('span', { class: 'muted' }, label),
    h('input', { type: 'number', value: Number(prof[key].toFixed(2)), min: 0, max: 24, step: 0.5, style: { width: '76px' }, 'data-fk': `profile:${key}`, 'aria-label': label,
      onchange: e => { const n = Number(e.target.value); v.commit(() => {
        const next = { ...(ctx.state.profile && typeof ctx.state.profile === 'object' ? ctx.state.profile : {}) };
        const other = key === 'activeHoursPerDay' ? 'offlineHoursPerDay' : 'activeHoursPerDay';
        if (e.target.value !== '' && Number.isFinite(n)) {
          next[key] = clamp(n, 0, 24);
          if (typeof next[other] !== 'number') next[other] = 24 - next[key];   // the two modes fill the day unless the player says otherwise
        } else delete next[key];
        ctx.state.profile = Object.keys(next).length ? next : null;
      }); } }));
  const rows = [
    { name: 'Chest Hunt, Ascending Heights, Grapple Run', detail: `Chest Hunt ${fmt(d.chestHunt)} · Ascending Heights ${fmt(d.ascendingHeights)} · Grapple Run ${fmt(d.grappleRun)}`,
      souls: d.chestHunt + d.ascendingHeights + d.grappleRun, share: income.shares.chestHunt, field: 'Chest Hunt share' },
    { name: 'Rage Mode kills', souls: d.rage, share: income.shares.rage, field: 'Rage Mode share' },
    { name: 'Kills while the game is closed', souls: d.offline, share: income.shares.offline, field: 'Offline share' },
    { name: 'Other kills in active play (bow, sword)', souls: d.activeKills, share: income.bow, field: 'Bow (the rest)' },
  ];
  const total = prof.activeHoursPerDay + prof.offlineHoursPerDay;
  return h('div', { style: { marginTop: '10px' } },
    h('div', { class: 'row', style: { marginBottom: '6px' } }, h('strong', null, 'Your play, from the save'), badge('from your save (income model)', 'info')),
    plainTable([
      { title: 'Where your souls come from', render: r => [r.name, r.detail ? small(r.detail) : null] },
      { title: 'Souls per day', num: true, render: r => fmt(r.souls) },
      { title: 'Share', num: true, render: r => h('strong', null, share(r.share)) },
      { title: 'Used as', render: r => h('span', { class: 'muted' }, r.field) },
    ], rows, [{ name: 'Total', souls: d.total, share: 1, field: '' }], true),
    h('div', { class: 'row', style: { marginTop: '10px' } },
      hours('activeHoursPerDay', 'Hours of active play per day'), hours('offlineHoursPerDay', 'Hours with the game closed per day'),
      Object.keys(override).length ? h('button', { onclick: () => v.commit(() => { ctx.state.profile = null; }) }, 'use the estimate from the save') : null),
    total > 24.001 ? note(`These hours add up to ${fmt(total)} per day, more than 24.`, 'warn') : null,
    small('The hours are a rough estimate from your lifetime counters, and they decide the shares: more closed hours means a larger offline share. Correct them if that is not how you play (changing one sets the other to the rest of the day; you can then change that too). ',
      'The Chest Hunt share includes Ascending Heights and Grapple Run souls, as in the community sheet’s own definition.'),
    Array.isArray(prof.notes) ? prof.notes.map(t => small(t)) : null);
}

function stylePickerCard(v, style) {
  const a = v.a;
  const button = (label, isActive, onclick, title, disabled) => h('button', { class: isActive ? 'active' : '', onclick, title, disabled: disabled || null }, label);
  const description = style.activeId === 'save'
    ? (style.fromSave ? 'the mix of sources your souls actually come from, derived from your save.' : 'the mix stored in the community sheet (your own mix could not be derived).')
    : style.preset ? style.preset.description : 'the shares you typed in the assumptions panel.';
  return card('Playstyle used for every number on this screen',
    h('div', { class: 'row' },
      button('My play (from the save)', style.activeId === 'save' && style.fromSave, () => style.pickSave(),
        style.fromSave ? 'The shares derived from your save by the income model' : `Not available: ${style.income ? style.income.reason : 'no income model'}`, !style.fromSave),
      style.presets.map(p => button(p.title, style.activeId === p.id || (style.activeId === 'save' && !style.fromSave && p.id === 'sheetDefault'), () => style.pick(p), p.description)),
      style.custom || style.activeId === 'custom' ? button('Custom', style.activeId === 'custom', () => style.pickCustom(), 'The shares you typed yourself in the assumptions panel') : null),
    h('p', { style: { margin: '10px 0 4px' } }, h('strong', null, `${style.title}: `), description),
    small(sharesText(a.shares), a.rage.countDuration ? ' · Rage Mode duration counted as a bonus' : ''),
    small('Picking a style overrides the playstyle shares (and the Rage inputs a style names) in the assumptions below, so the options at the top, the ranking and every table follow it. “My play” or “Reset all assumptions” returns to the mix derived from your save.'),
    incomeBlock(v, style));
}

function resetCard(v, style, data) {
  const { ctx, st } = v;
  const { advice, strategy, info } = data;
  const byId = Object.fromEntries(strategy.styles.map(s => [s.id, s]));
  const shown = advice.styles.filter(s => !style.preset || s.id !== 'current');
  const isActive = s => (style.preset ? s.id === style.preset.id : s.id === 'current');
  const limit = advice.thresholds.catchUpLimit;
  const catchUp = s => {
    const c = s.joint || s.stones;
    if (c.catchUpUsp === 0) return h('span', { class: 'muted' }, 'none needed');
    if (c.catchUpUsp == null) return `more than ${fmt(limit)} USP`;
    return [`${fmt(c.catchUpUsp)} USP`, c.catchUpSP != null ? small(`${fmt(c.catchUpSP)} SP`) : null];
  };
  const priceInput = h('input', { type: 'number', value: advice.resetCost, min: 0, step: 1, placeholder: fmt(data.computedPrice), style: { width: '110px' },
    'data-fk': 'resetCost', 'aria-label': 'Reset price in Divinity Points',
    onchange: e => { const n = Number(e.target.value); v.commit(() => { ctx.state.resetCost = e.target.value !== '' && Number.isFinite(n) && n >= 0 ? n : null; }); } });
  const table = plainTable([
    { title: 'Playstyle', width: '40%', render: s => [h('strong', null, style.nameOf(s.id, s.title)), isActive(s) ? [' ', badge('active', 'accent')] : null,
      small(s.id === 'current' ? (style.activeId === 'custom' ? 'The shares you typed in the assumptions panel.' : style.fromSave ? 'The mix derived from your save.' : 'The sheet’s default mix.') : s.description), small(sharesText(s.shares))] },
    { title: 'Best stone ranks for this style would give', num: true, wrap: true, render: s => {
      const x = byId[s.id];
      return x ? [pct(x.stones.loss), x.stones.feasible && x.stones.label ? h('div', { class: 'muted', style: { fontSize: '12px', whiteSpace: 'normal' } }, x.stones.label) : null] : '–';
    } },
    { title: 'A reset adds, on top of option A', num: true, wrap: true, render: s => [
      h('strong', null, pct((s.joint || s.stones).resetGain)), s.joint ? small(`stones only: ${pct(s.stones.resetGain)}`) : null] },
    { title: 'Without a reset you catch up after', num: true, wrap: true, render: catchUp },
    { title: 'Verdict', render: s => verdictBadges(s.verdict) },
  ], shown.map(s => (isActive(s) ? { ...s, _style: { background: 'var(--panel2)' } } : s)), [], true);

  return card('Is an Ultra Reset worth it?',
    h('div', { class: 'row', style: { marginBottom: '10px' } },
      h('label', { class: 'row' }, h('span', { class: 'muted' }, 'Reset price in Divinity Points'), priceInput),
      data.customPrice != null && data.customPrice !== data.computedPrice
        ? h('button', { onclick: () => v.commit(() => { ctx.state.resetCost = null; }) }, `use the game's price (${fmt(data.computedPrice)})`) : null,
      h('span', { class: 'muted' }, `Divinity Points: ${divinityText(st.reset)}.`),
      spacer(),
      st.reset.available ? badge(`${info.skillName}: owned`, 'good') : badge(`${info.skillName}: not owned${info.skillCostSP != null ? ` (${fmt(info.skillCostSP)} SP)` : ''}`, 'warn')),
    table,
    h('div', { style: { marginTop: '8px' } },
      small(h('strong', { style: { color: 'var(--text)' } }, 'The price. '), advice.divinityPointsContext.text,
        data.customPrice != null && data.customPrice !== data.computedPrice ? ` (You typed ${fmt(data.customPrice)}; the game's rule gives ${fmt(data.computedPrice)}.)` : ` The price follows the game's rule (${info.cost}); type another number only to test it.`),
      small(`Verdict: a gain of ${share(advice.thresholds.clear)} or more is “worth it”, under ${share(advice.thresholds.negligible)} “not worth it”, anything between “depends” on what else you want the ${info.currency} for. These thresholds are this app’s judgement, not game facts. Whether you can afford the price is shown separately.`),
      small(`“A reset adds” compares the best you can do with your ${fmt(advice.unspent)} spendable USP while keeping your upgrades (option A) against resetting and placing everything again.`),
      small(h('strong', { style: { color: 'var(--text)' } }, `What ${info.skillName} does (${info.source}). `), `It returns ${info.refund}; it needs ${info.requires}. Upgrades of Time: ${info.upgradesOfTime}.`,
        info.texts && info.texts[info.sources[0]] ? ` In-game text: “${info.texts[info.sources[0]]}”` : '')),
    h('div', { style: { marginTop: '10px' } }, fold(ctx, 'resetReasons', 'Why: the reasons behind each verdict', false,
      kv(shown.map(s => [style.nameOf(s.id, s.title), s.verdict.reasons.join(' ')])))));
}

/** For the active style: where the ranks would go, and which Upgrades of Time its joint optimum changes. */
function styleDetailCard(v, style, data) {
  const { model } = v;
  const s = data.strategy.styles.find(x => (style.preset ? x.id === style.preset.id : x.id === 'current'));
  if (!s) return null;
  const names = keys => (keys && keys.length ? keys.map(key => (v.uotByKey[key] ? v.uotByKey[key].name : key)).join(', ') : 'none');
  const normal = { fontWeight: '400', whiteSpace: 'normal' };
  const cols = [{ title: `Best stone ranks: ${s.stones.label}`, ranks: s.stones.ranks, value: s.stones.value, gain: s.stones.loss, upgrades: s.stones.upgrades }];
  if (s.joint) cols.push({ title: `Best ranks and upgrades together: ${s.joint.label}`, ranks: s.joint.ranks, value: s.joint.value, gain: s.joint.loss, upgrades: s.joint.upgrades });
  const viaData = s.joint ? s.joint.added.filter(key => v.uotByKey[key] && v.uotByKey[key].status === 'data').map(key => v.uotByKey[key].name) : [];
  return card(`${style.nameOf(s.id, s.title)}: where the ${fmt(data.strategy.budget.total)} USP you have placed or reserved would go`,
    allocTable(model, { title: 'Now', ranks: s.current.ranks, value: s.current.value }, cols,
      [{ title: 'Upgrades of Time', base: h('span', { style: normal }, names(s.current.upgrades)), cells: cols.map(c => h('span', { style: normal }, names(c.upgrades))) }]),
    s.joint ? small(`Together with upgrades the optimum adds: ${names(s.joint.added)}; switches off: ${names(s.joint.dropped)}. Active upgrades the model cannot value are always kept.`) : null,
    viaData.length ? small(h('strong', { style: { color: 'var(--text)' } }, 'Do not read the last column as the price of your ranks. '),
      `Almost all of that gain is ${viaData.join(', ')} itself, which you can activate without any reset (option B at the top). What a reset really adds is the “A reset adds” column above.`) : null,
    small('Spendable USP are left out here on purpose: the table shows pure misallocation of what is already placed.'));
}

function crossTable(v, style, cross) {
  const all = cross.ids.map((id, i) => i);
  const idx = all.filter(i => !style.preset || cross.ids[i] !== 'current');
  const title = i => style.nameOf(cross.ids[i], cross.titles[i]);
  const activeIndex = cross.ids.indexOf(style.preset ? style.preset.id : 'current');
  const robustId = cross.robust.id === 'current' && style.preset ? style.preset.id : cross.robust.id;
  const cell = x => (Math.abs(x) < 5e-7 ? h('span', { class: 'muted' }, 'best') : Math.abs(x) < 5e-4 ? h('span', { class: 'muted' }, '≈ best')
    : h('span', { class: x < -0.10 ? 'bad' : x < -0.02 ? 'warn' : '' }, pct(x, 1)));
  const behind = x => share(Math.abs(x));
  const rows = idx.map(p => ({ title: p === activeIndex ? [h('strong', null, title(p)), ' ', badge('active', 'accent')] : title(p),
    cells: idx.map(b => cross.relative[p][b]), current: cross.currentAllocation.relative[p], _style: p === activeIndex ? { background: 'var(--panel2)' } : null }));
  const foot = [{ title: 'Worst case', cells: idx.map(b => Math.min(...idx.map(p => cross.relative[p][b]))), current: cross.currentAllocation.worstCase }];
  const worstName = id => { const i = cross.ids.indexOf(id === 'current' && style.preset ? style.preset.id : id); return i < 0 ? id : title(i); };
  return [
    plainTable([
      { title: 'If you actually play ↓ / build made for →', wrap: true, render: r => r.title },
      ...idx.map((b, n) => ({ title: [title(b), cross.ids[b] === robustId ? [h('br'), badge('most robust', 'good')] : null], num: true, wrap: true, render: r => cell(r.cells[n]) })),
      { title: 'Your current build', num: true, wrap: true, render: r => cell(r.current) },
    ], rows, foot, true),
    small(`Most robust build: the one made for “${worstName(robustId)}”; at worst it is ${behind(cross.robust.worstCase)} behind (when you actually play “${worstName(cross.robust.worstStyle)}”). Your current build is at worst ${behind(cross.currentAllocation.worstCase)} behind (“${worstName(cross.currentAllocation.worstStyle)}”).`),
  ];
}

function crossCard(v, style, data) {
  const { ctx } = v;
  const { cross } = data.strategy;
  const list = [{ id: 'stones', title: 'Stone ranks only', render: () => h('div', null, crossTable(v, style, cross.stones)) }];
  if (cross.joint) {
    list.push({ id: 'joint', title: 'With Upgrades of Time', render: () => h('div', null, crossTable(v, style, cross.joint),
      small('In this view your current build looks far behind mainly because of Upgrades of Time it does not have yet (Soul Chronology above all), not because of the stone ranks.')) });
  }
  return card('How robust is each build',
    small('Read along a row: if that is how you really play, each cell is how many souls you lose with the build optimised for the column’s style, compared with the build made for your own. A build with no bad cell in its column is safe when you are not sure how you play.'),
    h('div', { style: { marginTop: '8px' } }, tabs(ctx, 'crossMode', list)));
}

/** The whole "Playstyles and Ultra Reset" section; the slow comparison arrives through v.job. */
function strategySection(v) {
  const { style } = v;
  const holder = h('div', { class: 'grid' });
  const caveats = note([
    h('strong', null, 'Keep in mind. '),
    '“My play” is an estimate: the income model and the hours per day behind it are approximations. The presets are this app’s own guesses at typical mixes, not something from the game or the sheet (except “Sheet default”). ',
    'How much each stone stat and each upgrade other than Soul Chronology is worth in souls is the community sheet’s heuristic. ',
    'The USP accounting, the reset price and Soul Chronology’s ×1.55 follow the game code.',
  ]);
  const fill = (data, error) => {
    if (!data) { holder.replaceChildren(stylePickerCard(v, style), note(`The playstyle comparison failed${error ? `: ${error.message}` : '.'}`, 'bad')); return; }
    holder.replaceChildren(...(data.strategy.budget.total === 0 && data.advice.unspent === 0
      ? [stylePickerCard(v, style), note('You have no USP in stones or Upgrades of Time yet, so there is nothing to compare or reset.')]
      : [stylePickerCard(v, style), resetCard(v, style, data), styleDetailCard(v, style, data), crossCard(v, style, data), caveats].filter(Boolean)));
  };
  if (v.job.data) fill(v.job.data);
  else {
    holder.replaceChildren(stylePickerCard(v, style), note('Comparing playstyles and reset options…'));
    v.job.whenReady(fill);
  }
  return holder;
}

function ranking(v) {
  const { gains } = v;
  const max = gains.reduce((m, g) => Math.max(m, g.gain), 0);
  const firstOpen = gains.find(g => g.unlocked);
  return card('Next rank: stone ranking', plainTable([
    { title: 'Stone', render: r => [r.unlocked ? `${fmt(gains.indexOf(r) + 1)}. ` : '', r.name, r.unlocked ? null : [' ', badge('locked', 'bad')]] },
    { title: 'Rank', num: true, render: r => `${fmt(r.rank)} → ${fmt(r.rank + 1)}` },
    { title: 'Worth now', num: true, render: r => pctAuto(r.value) },
    { title: 'Gain', num: true, render: r => (r.unlocked ? [
      h('span', { class: r === firstOpen ? 'good' : '', style: { fontWeight: r === firstOpen ? '600' : '400' } }, pct(r.gain)),
      h('div', { style: { marginTop: '4px' } }, bar(r.gain, max, r === firstOpen ? 'good' : '')),
    ] : '–') },
  ], gains),
  small('Gain = how much the total souls multiplier grows from one more rank. “Worth now” = the valuation of the whole stone at its current rank.'));
}

function stoneCards(v) {
  const { st, model, gains, a } = v;
  return grid('c3', st.stones.map(s => {
    const def = model.byKey[s.key], g = gains.find(x => x.key === s.key);
    const hasOvercharge = def && def.overchargeSkills.length > 0;
    const assumedDiffers = !!a.unlocked[s.key] !== s.unlocked || (hasOvercharge && !!a.overcharge[s.key] !== s.overcharged);
    return h('section', { class: 'card' },
      h('div', { class: 'row', style: { marginBottom: '8px' } },
        h('strong', { style: { fontSize: '15px' } }, s.name), spacer(),
        s.unlocked ? null : badge('locked', 'bad'),
        hasOvercharge ? (s.overcharged ? badge(`Overcharge ${pct(s.overchargeMultiplier - 1, 0)}`, 'good')
          : s.overchargeMultiplier > 1 ? badge(`partial Overcharge ${pct(s.overchargeMultiplier - 1, 0)}`, 'warn') : badge('no Overcharge', 'warn')) : null,
        badge(`rank ${fmt(s.rank)}`, 'accent')),
      h('table', { class: 'data' },
        h('thead', null, h('tr', null, h('th', null, 'Effect now'), h('th', { class: 'num' }, 'Next rank adds'))),
        h('tbody', null, s.benefits.map(b => h('tr', null,
          h('td', null, b.sentence || `${b.text} ${b.name}`),
          h('td', { class: 'num' }, b.atCap ? badge('cap reached', 'warn') : h('span', { class: b.gain > 0 ? 'good' : 'muted' }, b.gainText)))))),
      h('div', { style: { marginTop: '8px' } },
        def && !def.modelled ? small('The engine has no valuation formula for this stone.')
          : g ? small('Valuation: ', h('span', { style: { color: 'var(--text)' } }, pctAuto(g.value)), ' souls', g.unlocked ? [' · next rank ', h('span', { class: 'good' }, pct(g.gain))] : null) : null,
        s.unlocked ? null : small(unlockText(s.unlock)),
        assumedDiffers ? small(badge('changed in assumptions', 'accent'), ' the valuation uses a different state than the save.') : null));
  }), ranking(v));
}

function uspCards(v, spCard) {
  const { usp, upgradesOfTime } = v.st;
  const active = upgradesOfTime.filter(u => u.active);
  const rows = Array.from({ length: NEXT_USP_ROWS }, (_, i) => ({ n: usp.total + i + 1, i: i + 1 }));
  return grid('c3',
    card('Status', kv([
      ['Outside the stones', fmt(usp.balance)],
      ['Reserved by active upgrades', active.length ? `${fmt(usp.reserved)} (${active.map(u => `${u.name} ${fmt(u.uspCost)}`).join(', ')})` : fmt(usp.reserved)],
      ['Spendable now', h('strong', null, fmt(usp.spendable))],
      ['In stones', fmt(usp.inStones)],
      ['All your USP', `${fmt(usp.total)} (stones + outside)`],
      ['Ultra Ascensions', fmt(usp.ultraAscensions)],
      ['SP in the current Ultra Ascension', `${fmt(usp.currentUaSP)} SP`],
      ['Ultra Ascending now would give', `+${fmt(usp.pending)} USP`],
      ['Short of the next USP', `${fmt(usp.spToNext)} SP`],
    ])),
    card('Cost of the next USP', plainTable([
      { title: 'USP no.', num: true, render: r => fmt(r.n) },
      { title: 'Cost (SP)', num: true, render: r => fmt(S.uspCost(r.n)) },
      { title: 'Cumulative (SP)', num: true, render: r => fmt(S.uspCumulativeCost(r.n, usp.total)) },
      { title: '', render: r => (r.i <= usp.pending ? badge('affordable', 'good') : '') },
    ], rows), small(`Each USP costs ${share(S.USP_COST_GROWTH - 1)} more than the previous one. The cost is counted from all the USP you own (${fmt(usp.total)}).`)),
    spCard);
}

/**
 * Table of distributions: a reference column and variant columns with the rank difference against the reference.
 * extraRows: [{ title, base, cells: [...] }] shown between the stones and the totals.
 */
function allocTable(model, base, cols, extraRows = []) {
  const sum = ranks => model.stones.reduce((s, x) => s + (ranks[x.key] || 0), 0);
  const delta = d => h('span', { class: d > 0 ? 'good' : d < 0 ? 'bad' : 'muted' }, d === 0 ? ' (=)' : ` (${signed(d)})`);
  const columns = [
    { title: '', render: r => r.title },
    { title: base.title, num: true, wrap: true, render: r => r.base },
    ...cols.map((c, i) => ({ title: c.title, num: true, wrap: true, render: r => r.cells[i] })),
  ];
  const rows = model.stones.map(s => ({
    title: s.name, base: fmt(base.ranks[s.key] || 0),
    cells: cols.map(c => [fmt(c.ranks[s.key] || 0), delta((c.ranks[s.key] || 0) - (base.ranks[s.key] || 0))]),
  }));
  const foot = [
    { title: 'Total ranks', base: fmt(sum(base.ranks)), cells: cols.map(c => fmt(sum(c.ranks))) },
    ...extraRows,
    { title: 'Souls multiplier', base: mult(base.value), cells: cols.map(c => mult(c.value)) },
    { title: `Compared with “${base.title}”`, base: '–', cells: cols.map(c => gainSpan(c.gain)) },
  ];
  return plainTable(columns, rows, foot);
}

/** The "same unlocks" variant (missing when it is not feasible). */
const sameUnlocks = (dist, a) => dist.variants.find(x => Object.keys(x.unlocked).every(key => !!x.unlocked[key] === !!a.unlocked[key]));

/** Joint full-reset table (stones and Upgrades of Time re-chosen together). */
function jointResetTable(v, dist, baseTitle, variantPrefix) {
  const { model } = v;
  const names = keys => (keys.length ? keys.map(key => (v.uotByKey[key] ? v.uotByKey[key].name : key)).join(', ') : 'none');
  const cost = keys => keys.reduce((s, key) => s + (v.uotByKey[key] ? v.uotByKey[key].uspCost : 0), 0);
  const normal = { fontWeight: '400', whiteSpace: 'normal' };
  return allocTable(model, { title: baseTitle, ranks: dist.current.ranks, value: dist.current.value },
    dist.variants.map(x => ({ title: `${variantPrefix}${x.label}`, ranks: x.ranks, value: x.value, gain: x.gainOverCurrent })),
    [
      { title: 'Upgrades of Time', base: h('span', { style: normal }, names(dist.current.upgrades)), cells: dist.variants.map(x => h('span', { style: normal }, names(x.upgrades))) },
      { title: 'USP in upgrades', base: fmt(cost(dist.current.upgrades)), cells: dist.variants.map(x => fmt(x.uspInUpgrades)) },
    ]);
}

function distribution(v) {
  const { model, st, a } = v;
  const out = [];
  const dist = S.distanceFromOptimum(model, st.ranks, a);
  if (dist.budget === 0) {
    return [note('You have no ranks in the stones yet, so there is nothing to compare or reset.')];
  }
  if (!dist.feasible) {
    out.push(note(dist.reason || 'No optimum can be computed under these assumptions.', 'warn'));
  } else {
    const same = sameUnlocks(dist, a);
    const tiny = same && Math.abs(same.gainOverCurrent) < 0.0005;
    out.push(note([
      !same ? `The current number of ranks (${fmt(dist.budget)}) cannot be placed with the same unlocks.`
        : tiny ? `Your stone ranks (${fmt(dist.budget)}) are split practically optimally: the ideal split of the same number of ranks would give ${pct(same.gainOverCurrent)} souls.`
          : `The ideal split of the same number of ranks (${fmt(dist.budget)}) would give ${pct(same.gainOverCurrent)} souls compared with now.`,
      dist.optimum !== same ? ` The best stones-only variant${same ? ', however,' : ''} is “${dist.optimum.label}”: ${pct(dist.optimum.gainOverCurrent)}.` : '',
      dist.optimum.gainOverCurrent < -0.0005 ? ' A negative result means the assumptions (balanced mode, or a locked stone that holds ranks) force a worse split than the current one.' : '',
    ], tiny && dist.optimum === same ? 'good' : ''));
    out.push(card(`Stones only: current ranks vs optimum (${fmt(dist.budget)} ranks)`, allocTable(model, { title: 'Now', ranks: dist.current.ranks, value: dist.current.value },
      dist.variants.map(x => ({ title: `Optimum: ${x.label}`, ranks: x.ranks, value: x.value, gain: x.gainOverCurrent }))),
      (dist.notes || []).map(t => small(t))));
  }
  // Stones and Upgrades of Time re-chosen together with everything that is spent now.
  const jointNow = S.distanceFromOptimumJoint(model, st.ranks, a);
  if (jointNow.feasible) {
    out.push(card(`Stones and Upgrades of Time together: full reset of the ${fmt(jointNow.budget)} USP placed or reserved now`,
      jointResetTable(v, jointNow, 'Now', 'Reset: '),
      small(`Best variant: “${jointNow.optimum.label}”, ${pct(jointNow.loss)} souls compared with now.`),
      (jointNow.notes || []).map(t => small(t))));
  } else if (jointNow.reason) {
    out.push(note(jointNow.reason, 'warn'));
  }
  out.push(note([
    h('strong', null, 'Moving stone ranks requires a full reset. '),
    'Ranks cannot be taken back one by one: Ultra Reset returns all USP from the stones for Divinity Points ',
    `(${fmt(st.reset.costDivinityPoints)} now, 1 per USP placed; you have ${divinityText(st.reset)}). `,
    'Upgrades of Time are switched off one by one, for free, except Stone of Random while the stone holds ranks. Option C at the top weighs the reset against the alternatives. ',
    st.reset.available ? badge('Ultra Reset: owned', 'good') : badge('Ultra Reset: not owned', 'warn'),
  ], 'warn'));
  return out;
}

function planning(v) {
  const { ctx, model, st, a } = v;
  const { usp } = st;
  const autoTarget = clamp(usp.inStones + usp.unspent + 10, 0, MAX_TARGET);
  const target = typeof ctx.state.target === 'number' && Number.isFinite(ctx.state.target) ? clamp(Math.round(ctx.state.target), 0, MAX_TARGET) : autoTarget;
  const targetInput = h('input', { type: 'number', value: target, min: 0, max: MAX_TARGET, step: 1, style: { width: '90px' }, 'data-fk': 'target', 'aria-label': 'Target total ranks',
    onchange: e => { const n = Number(e.target.value); v.commit(() => { ctx.state.target = e.target.value !== '' && Number.isFinite(n) ? clamp(Math.round(n), 0, MAX_TARGET) : null; }); } });

  const extra = target - usp.inStones;                      // ranks beyond the current ones
  const keep = extra >= 0 ? S.planSpend(model, st.ranks, extra, a) : null;
  const fresh = S.distanceFromOptimum(model, st.ranks, a, { extraUsp: extra });
  const cols = [];
  if (keep && keep.feasible) cols.push({ title: `No reset (+${fmt(extra)} USP)${keep.unlocks.length ? ', with unlock' : ''}`, ranks: keep.ranks, value: keep.after, gain: keep.gain });
  for (const x of fresh.variants) cols.push({ title: `From scratch: ${x.label}`, ranks: x.ranks, value: x.value, gain: x.gainOverCurrent });
  const missing = extra - usp.unspent;
  const targetCard = card(null,
    h('div', { class: 'row', style: { marginBottom: '10px' } },
      h('label', { class: 'row' }, h('span', { class: 'muted' }, 'Target total ranks across all stones'), targetInput),
      ctx.state.target != null && target !== autoTarget ? h('button', { onclick: () => v.commit(() => { ctx.state.target = null; }) }, `auto (${fmt(autoTarget)})`) : null),
    cols.length ? allocTable(model, { title: 'Now', ranks: st.ranks, value: fresh.current.value }, cols)
      : note(fresh.reason || 'No distribution can be built for this number of ranks under the current assumptions.', 'warn'),
    extra < 0 ? small(`That is fewer than you already have in the stones (${fmt(usp.inStones)}): only the from-scratch split is shown.`) : null,
    missing > 0
      ? small(`You are ${fmt(missing)} USP short. USP no. ${fmt(usp.total + 1)}–${fmt(usp.total + missing)} cost ${fmt(S.uspCumulativeCost(usp.total + missing, usp.total))} SP in total.`)
      : extra >= 0 ? small(`You have enough spendable USP for this (${fmt(-missing)} left over).`) : null,
    small('This table looks at stone ranks only (no new Upgrades of Time). “From scratch” needs Ultra Reset (1 Divinity Point per USP placed in the stones). Columns with or without an unlock have a different number of ranks because the Upgrade of Time costs USP.'));

  const spText = typeof ctx.state.sp === 'string' ? ctx.state.sp : '';
  const parsed = Number(spText.replace(/\s/g, '').replace(',', '.'));
  const custom = spText.trim() !== '' && Number.isFinite(parsed) && parsed >= 0;
  const sp = custom ? parsed : usp.currentUaSP;
  const buy = S.uspAffordable(sp, usp.total);
  const spInput = h('input', { type: 'text', value: custom ? spText : '', placeholder: `${fmt(usp.currentUaSP)} (current UA)`, style: { width: '190px' }, 'data-fk': 'sp', 'aria-label': 'SP amount',
    onchange: e => v.commit(() => { ctx.state.sp = e.target.value.trim() || null; }) });
  const spCard = card('How many USP an amount of SP buys',
    h('div', { class: 'row', style: { marginBottom: '10px' } },
      h('label', { class: 'row' }, h('span', { class: 'muted' }, 'SP amount'), spInput),
      custom ? h('button', { onclick: () => v.commit(() => { ctx.state.sp = null; }) }, 'current UA') : null),
    spText.trim() !== '' && !custom ? note('Cannot read that number. Try 2.5e18 or 150000000.', 'warn') : null,
    kv([
      ['Amount', `${fmt(sp)} SP${custom ? '' : ' (SP of the current Ultra Ascension)'}`],
      ['You can buy', [h('strong', null, `${fmt(buy.count)} USP`), buy.count > 0 ? h('span', { class: 'muted' }, ` (no. ${fmt(usp.total + 1)}–${fmt(usp.total + buy.count)})`) : null]],
      ['You spend', `${fmt(buy.spent)} SP`],
      ['Left over', `${fmt(buy.remaining)} SP`],
      ['The next one would cost', `${fmt(buy.nextCost)} SP`],
    ]),
    small('The game counts the price of the next USP from all the USP you own. Scientific notation such as 1.5e18 works.'));
  return { targetCard, spCard };
}

/** Which loadout the Armory inputs are read from (selectable) and how many stayed at the sheet default. */
function armorySource(v) {
  const { ctx, eff } = v, info = eff.armory, fields = eff.groups.find(g => g.id === 'armory').fields;
  const kept = fields.filter(f => eff.originOf(f.path) === 'default').length;
  const loadouts = (info && info.loadouts) || [];
  const current = info && info.loadoutId ? info.loadoutId : 'equipped';
  const picker = loadouts.length ? h('label', { class: 'row', style: { margin: '0 0 10px' } }, h('span', { class: 'muted' }, 'Read the items from loadout'),
    h('select', { 'data-fk': 'loadout', 'aria-label': 'Armory loadout',
      onchange: e => v.commit(() => { ctx.state.loadout = e.target.value === 'equipped' ? null : e.target.value; }) },
      loadouts.map(l => h('option', { value: l.id, selected: l.id === current }, `${l.name} (${fmt(l.itemCount)} items)`)))) : null;
  return {
    picker,
    notes: [
      eff.notes.armory ? small(eff.notes.armory) : null,
      kept ? small(`${fmt(kept)} of ${fmt(fields.length)} inputs kept the sheet default: hover a row to see why.`) : null,
      info && info.warnings && info.warnings.length ? small(info.warnings.join(' ')) : null,
    ],
  };
}

function assumptions(v) {
  const { ctx, a, eff } = v;
  const sh = a.shares, sum = sh.chestHunt + sh.rage + sh.offline, bow = 1 - sum;
  const listed = eff.groups.filter(g => g.id !== 'uot').flatMap(g => g.fields);
  const count = kind => listed.filter(f => { const o = eff.originOf(f.path); return (o === 'income' ? 'save' : o) === kind; }).length;
  const profileSet = !!playProfileOverride(ctx);
  const shareRows = [...SHARE_FIELDS.map(f => ({ def: f, value: getPath(a, f.path) })), { def: null, value: bow }];
  const sharesCard = card('Playstyle: where your Slayer Points come from',
    h('table', { class: 'data' }, h('tbody', null, shareRows.map(r => h('tr', null,
      h('td', { title: r.def ? eff.noteOf(r.def.path) : null }, r.def ? [r.def.label, r.def.hint ? small(r.def.hint) : null] : ['Bow (the rest)', small('other kills in active play')]),
      h('td', { style: { width: '30%', paddingTop: '13px' } }, bar(Math.max(0, r.value), 1, r.def ? '' : 'good')),
      h('td', { class: 'num' }, r.def ? control(v, r.def) : h('strong', { class: bow < 0 ? 'bad' : '' }, share(bow))),
      h('td', { class: 'num' }, r.def ? originBadge(v, r.def) : badge('derived')))))),
    bow < 0 ? note(`The shares add up to ${share(sum)}, which is over 100%. Lower them: with a negative bow share the valuation is meaningless.`, 'bad') : null,
    eff.income && eff.income.ok
      ? small('These shares come from your save: the income model estimates your souls per day by source (see “Playstyles and Ultra Reset” for the numbers and the hours behind them). Type your own to override them; the rest is other kills in active play.')
      : small(`Your own mix could not be derived from the save${eff.income && eff.income.reason ? ` (${eff.income.reason})` : ''}, so the sheet’s default mix is shown. Type your own shares to replace it; the rest is other kills in active play.`));
  const group = id => eff.groups.find(g => g.id === id);
  const groupCard = id => {
    const src = id === 'armory' ? armorySource(v) : null;
    return card(group(id).title, src ? src.picker : null, fieldTable(v, group(id).fields), src ? src.notes : null);
  };

  return [
    note([
      h('strong', null, 'Where the valuation comes from. '),
      `The “souls multiplier” and every gain on this screen follow the heuristic of the community sheet “Stones of Time Megasheet 2” (v${S.SHEET_REFERENCE.sheetVersion}, written for game ${S.SHEET_REFERENCE.gameVersion}), not a formula from the game. `,
      'Rank parameters, the USP accounting, the reset price and Soul Chronology’s ×1.55 come from the game files and code, but turning stone stats into “souls” relies on the assumptions below. ',
      h('strong', null, 'The result is very sensitive to the playstyle shares'), eff.income && eff.income.ok ? ', which now come from your own income mix: ' : ': ', 'change them and watch the options move.',
    ]),
    h('div', { class: 'row', style: { margin: '10px 0' } },
      badge(`from save: ${count('save')}`, 'info'), badge(`default: ${count('default')}`), eff.changed.size ? badge(`changed: ${eff.changed.size}`, 'accent') : null,
      spacer(),
      profileSet ? badge('play hours changed', 'accent') : null,
      eff.changed.size || profileSet ? h('button', { onclick: () => v.commit(() => { ctx.state.overrides = {}; ctx.state.myStyle = null; ctx.state.profile = null; }) }, 'Reset all assumptions') : null),
    grid('c2', sharesCard, groupCard('modes')),
    h('div', { style: { marginTop: '14px' } }, fold(ctx, 'inputs', 'Other valuation inputs: criticals, coins, offline CpS, Armory, stone state', true,
      grid('c2', groupCard('crit'), groupCard('offlineCps'), groupCard('coins'), groupCard('stones'), groupCard('armory')))),
  ];
}

function details(v) {
  const { ctx, st, a, eff } = v;
  const m = S.deriveMultipliers(a);
  const diffs = S.parameterDiffs(ctx.game);
  const noteRows = Object.entries(eff.notes);
  return fold(ctx, 'details', `Details: derived multipliers, engine notes, game vs sheet differences (${fmt(diffs.length)})`, false,
    grid('c2',
      card('Derived multipliers (from the assumptions)', kv([
        ['Critical chance', share(m.critChance)],
        ['Critical souls multiplier', `×${fmt(m.critMultiplier)}`],
        ["Joey's Amulet: souls from coins", pct(m.joey, 3)],
        ['Bow souls', `×${fmt(m.active.bowSouls)}`],
        ['Chest Hunt souls', `×${fmt(m.active.chestHunt)}`],
        ['Offline souls', `×${fmt(m.active.offlineSouls)}`],
        ['Coins from enemies', `×${fmt(m.active.enemyCoins)}`],
        ['Offline CpS', `×${fmt(m.active.offlineCps)}`],
        ['Coin pick-up value', `×${fmt(m.active.coinPickup)}`],
      ]), small('Intermediate values the engine derives from the assumptions and feeds into the sheet formulas.')),
      card('Engine notes', h('ul', { style: { margin: '0', paddingLeft: '18px' } }, st.notes.map(t => h('li', null, t))))),
    h('h3', { style: { margin: '16px 0 8px' } }, 'Notes on the assumptions'),
    card(null, noteRows.length ? kv(noteRows.map(([path, text]) => [h('code', null, path), text])) : small('No notes.')),
    h('h3', { style: { margin: '16px 0 8px' } }, 'Differences between the game data and the sheet'),
    diffs.length ? dataTable([
      { key: 'area', title: 'Area' },
      { key: 'item', title: 'Item' },
      { key: 'field', title: 'Field' },
      { key: 'game', title: 'Game', num: true, render: r => yesNo(r.game) },
      { key: 'sheet', title: 'Sheet', num: true, render: r => yesNo(r.sheet) },
      { key: 'note', title: 'Note', render: r => [r.note || '', r.impact === 'none' ? [' ', badge('no effect on the result', 'good')] : null] },
    ], diffs, { ctx, stateKey: 'diffTable', emptyText: 'No items.' })
      : note('The parameters in the game data match the sheet.', 'good'));
}

// ---------------------------------------------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------------------------------------------

export default {
  id: 'stones', title: 'Stones of Time',
  render(ctx) {
    const title = 'Stones of Time';
    const lead = 'Where you stand, what to do with your Ultra Slayer Points (stone ranks spend them, Upgrades of Time reserve them), and whether re-picking upgrades or an Ultra Reset would pay off.';
    const model = S.buildStoneModel(ctx.game);
    if (!model.stones.length) return page(title, lead, note('The game data pack has no stones (class StoneOfTime). Rebuild the data pack.', 'warn'));

    const st = S.resolveStones(ctx.game, ctx.save);
    const eff = effectiveAssumptions(ctx, model);
    const a = eff.a;
    const spendable = clamp(Math.round(st.usp.spendable) || 0, 0, MAX_K);
    if (typeof ctx.state.k !== 'number' || !Number.isFinite(ctx.state.k) || ctx.state.k === spendable) ctx.state.k = null;
    const k = ctx.state.k == null ? spendable : clamp(Math.round(ctx.state.k), 0, MAX_K);
    const keep = S.planSpendJoint(model, st.ranks, k, a, { mode: 'keep' });
    const repick = S.planSpendJoint(model, st.ranks, k, a, { mode: 'repick' });
    const balancedOn = (a.unlocked.rage && a.rage.balanced) || (a.unlocked.random && a.random.balanced);
    const uot = S.upgradeOfTimeValues(ctx.game, ctx.save, a);

    const v = {
      ctx, model, st, eff, a, k, keep, repick, kCustom: ctx.state.k != null,
      keepFree: keep.feasible && k > 0 && balancedOn ? S.planSpendJoint(model, st.ranks, k, a, { mode: 'keep', respectBalanced: false }) : null,
      before: keep.before,
      uot, uotByKey: Object.fromEntries(uot.map(u => [u.key, u])),
      gains: S.nextRankGains(model, st.ranks, a),
      // A setting changed: store it, remember the focused field (after Tab that is already the next one), redraw.
      commit(change) {
        change();
        setTimeout(() => {
          const el = document.activeElement;
          focusKey = el && el.dataset && el.dataset.fk ? el.dataset.fk : null;
          ctx.rerender();
        }, 0);
      },
    };

    v.style = styleState(v);
    v.job = strategyJob(v);
    const plans = planning(v);
    const root = page(title, lead,
      topTiles(v),
      h('div', { style: { height: '14px' } }),
      optionsCard(v),
      h('div', { style: { height: '14px' } }),
      tradeoffCard(v),
      eff.changed.size ? note(`Changed assumptions in use: ${fmt(eff.changed.size)}. Ranks and USP counts always come from the save.`, 'warn') : null,
      h('h2', null, 'Playstyles and Ultra Reset'),
      strategySection(v),
      h('h2', null, 'Upgrades of Time'),
      upgradesCard(v),
      h('h2', null, 'Your stones'),
      stoneCards(v),
      h('h2', null, 'Ultra Slayer Points'),
      uspCards(v, plans.spCard),
      h('h2', null, 'How good is the current distribution'),
      h('div', { class: 'grid' }, distribution(v)),
      h('h2', null, 'Planning: target number of stone ranks'),
      plans.targetCard,
      h('h2', null, 'Valuation assumptions'),
      assumptions(v),
      h('h2', null, 'Details'),
      details(v));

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
