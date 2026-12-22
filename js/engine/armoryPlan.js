// Armory plan: what each loadout is for, whether it is optimal, the ideal item of every slot, what to hunt and what to upgrade.
// Pure ES module, no dependencies. Formulas live in sources.js (metrics) and armory.js (item stats); this module only
// combines them. Every score is RELATIVE (see sources.js): ratios between loadouts and items, never in-game amounts.
//
// Nothing here needs manual input: Spellbook and Staff levels, the number of Achievements, upgrades and stones are read
// from the save by buildContext(); the play style comes from the save's counters through engine/income.js.
//
// Game-code facts used (research/reports/code_formulas.md, "read directly" unless noted):
//   - a dropped item: Excellent with (3 + bonuses)%, level uniform from the minimum to 4, EACH possible option rolled on its
//     own at (18 + bonuses)%; so an item can carry any subset of its possibleOptions, up to all of them (no cap);
//   - the base is a uniform pick from the pool of its source (WeaponsManager.RollRandomWeapon); the pools are in the scene data;
//   - upgrading a regular item from +L to +L+1 costs 80 + 20 x L Divinity Points (plus materials from +6); it never changes
//     Excellent or the options; there is NO level cap in the code (research/reports/code_secrets.md: the smithy just does
//     currentLevel++), so the only limit is the equipment level requirement below;
//   - where each base drops: one fixed pool of three bases per source, picked uniformly (code_secrets.md, section 2); the
//     source alone decides the equipment type, so "what to hunt" is really "which activity to play or which chest to craft"
//     (farmPriorities); the rolls use the Excellent / option bonuses of the loadout worn at that moment, which for a minigame
//     is its own auto loadout (equipped before the roll, reverted after it);
//   - options are saved by effect type and reloaded by first match, so the later option of a same-type pair (Kishar Axe:
//     Electric, Dark) only persists together with the earlier one; hypothetical items here follow the same rule;
//   - a key item is upgraded by tier, and in 7.4.4 the game stops at tier 1 (PopupSmithy.MaxKeyItemLevel);
//   - an item counts only while the equipment level is at least levelRequirement + increasePerLevel x item level.
//
// Evolution scenarios. Which enemies and Giants a dimension has is a momentary state: coin evolutions are bought again in
// every ascension and quest-gated ones again after every Ultra Ascension. Gear is a long-term decision, so:
//   - loadout verdicts ("is this loadout optimal") use 'runEnd': what the player will have by the end of a normal ascension;
//   - ideal items, hunt, farm and upgrade priorities are computed for 'runEnd' AND 'unlocked-all' (every evolution, after the
//     gating quests) and say where the two disagree; rows that pay in both rank first (`robustScore`);
//   - dimensionOutlook() ranks the dimensions under each scenario and names the locked evolutions that move them.

import { fmt, pct } from '../core/game.js';
import { ARMORY_SLOT_ORDER, itemsBySlot, makeItem, resolveArmory, sameTypeOptionGroups, SAME_TYPE_OPTION_RULE } from './armory.js';
import { buildContext, withEvolutions, metricScore, evaluateLoadout, dropOdds, isDimensionFree, GAME_CODE, ALL_METRICS, METRIC_INFO, EVOLUTION_STATES } from './sources.js';
import { optimizeLoadout } from './optimizer.js';
import * as income from './income.js';
import * as progress from '../state/progress.js';

/**
 * @typedef {Object} Purpose
 * @property {(string|Object<string,number>)} metric  one of ALL_METRICS, or a mix of weights
 * @property {('best'|string)} dimension              'best' or a dimension key
 * @property {('type'|'name'|'best-fit'|'manual')} purposeOrigin  how it was decided
 * @property {string} label                           e.g. 'Rage Mode' or 'Coins in Jungle'
 * @property {string} key                             stable id of metric + dimension
 * @property {string} why                             one sentence
 */

/**
 * Level cap of regular items: none. Game code (PopupSmithy.UpgradeSelectedItem, read directly): no maximum is checked, +15
 * is only the last change of the item's look. What limits an item is its equipment level requirement. buildPlan's
 * `maxItemLevel` option can set a lower planning horizon.
 */
export const ITEM_LEVEL_CAP = Infinity;
/** Kept for callers of the first version of this module (it assumed +15 before the smithy code was read). */
export const ITEM_LEVEL_CAP_ASSUMED = ITEM_LEVEL_CAP;
/** Key items stop at tier 1 in game 7.4.4 (PopupSmithy.MaxKeyItemLevel: min(1, upgrades.Length) while the Arida content is closed). */
export const KEY_ITEM_MAX_TIER = 1;
/** Materials of a regular item upgrade, from the level before the upgrade (PopupSmithy.SelectItem, read directly). */
export const UPGRADE_MATERIALS = Object.freeze([
  { fromLevel: 6, material: 'Spirit Boost', amount: 4 },
  { fromLevel: 9, material: 'Dragon Scale', amount: 4 },
  { fromLevel: 12, material: 'Simurgh Feather', amount: 3 },
]);

/** Display names of every metric a loadout can be for. */
export const PURPOSE_INFO = Object.freeze({
  ...METRIC_INFO,
  active: { label: 'Active play', what: 'souls in normal active play outside Rage Mode' },
  coins: { label: 'Coins', what: 'coin income in active play' },
  bonusStage: { label: 'Bonus Stage', what: 'souls of the reward phase of a Bonus Stage' },
  ascendingHeights: { label: 'Ascending Heights', what: 'souls of the Ascending Heights finish chest' },
  grappleRun: { label: 'Grapple Run', what: 'souls of a Grapple Run (soul tokens, priced like those of a Chest Hunt)' },
  boss: { label: 'Boss Fight', what: 'damage dealt in a Boss Fight' },
  tokenCoins: { label: 'Coin tokens', what: 'coins of one coin token (the coin side of Ascending Heights and Grapple Run)' },
  chestCoins: { label: 'Chest Hunt coins', what: 'coins of a coin chest in a Chest Hunt (token value x coin tokens per chest)' },
});

// Auto-loadouts: LoadoutType m_Name -> metric. The game's own description says when each one is equipped
// ("... auto equipped while the game is closed", "... during Chest Hunt", ...); the regexes cover renamed types.
/** Metrics for which an auto-loadout of a token minigame is also compared ("this looks like a coin loadout"). */
const TOKEN_COIN_METRICS = ['tokenCoins', 'chestCoins'];
/** Chests a player opens in an average Chest Hunt when the play style does not say (engine/income.js default). */
const DEFAULT_CHESTS_OPENED_PER_HUNT = 8;
const TYPE_METRIC = {
  'Idle Loadout': 'offline', 'Chest Hunt Loadout': 'chest', 'Bonus Stage Loadout': 'bonusStage',
  'Ascending Heights Loadout': 'ascendingHeights', 'Grapple Run Loadout': 'grappleRun', 'Boss Fight Loadout': 'boss',
};
const DESCRIPTION_METRIC = [[/game is closed|idle|offline/i, 'offline'], [/chest hunt/i, 'chest'], [/bonus stage/i, 'bonusStage'], [/ascending heights/i, 'ascendingHeights'], [/grapple run/i, 'grappleRun'], [/boss/i, 'boss']];
// Custom loadouts: words in the name -> metric.
const NAME_METRIC = [
  [/rage/i, 'rage'], [/money|coin|gold|cash|cps|rich/i, 'coins'], [/idle|offline|afk|sleep/i, 'offline'], [/chest/i, 'chest'],
  [/bonus/i, 'bonusStage'], [/boss/i, 'boss'], [/active|farm|run|bow|souls?/i, 'active'],
];
const NAME_TYPE = [[/fire|flame|magma/i, 'Fire'], [/ice|frost|frozen/i, 'Ice'], [/dark|shadow/i, 'Dark'], [/electric|volt|thunder|lightning/i, 'Electric']];
const BEST_FIT_METRICS = ['rage', 'active', 'coins', 'offline', 'chest'];

const EPS = 1e-12;
const slotRank = s => { const i = ARMORY_SLOT_ORDER.indexOf(s); return i < 0 ? 99 : i; };
const metricKey = m => (typeof m === 'string' ? m : Object.entries(m).filter(([, w]) => w > 0).sort().map(([k, w]) => `${k}*${w}`).join('+'));
const purposeKeyOf = (metric, dimension) => `${metricKey(metric)}@${dimension ?? 'best'}`;
const brief = it => (it ? { uid: it.uid, itemId: it.itemId, name: it.name, level: it.level, excellent: it.excellent, isKeyItem: it.isKeyItem, tier: it.tier?.index ?? null, options: it.options.map(o => o.text) } : null);
/** The name of a stat line without its value ("+16.25% Souls bonus" -> "Souls bonus"): the value depends on level and Excellent. */
export const lineName = text => { const t = String(text).replace(/^(Get\s+)?[+-]?[\d.,]+%?\s*/i, ''); return t.charAt(0).toUpperCase() + t.slice(1); };
const itemLabel = it => (it ? `${it.name}${it.isKeyItem ? '' : ` +${it.level}${it.excellent ? ' Excellent' : ''}`}` : 'empty slot');

// ───────────────────────────── plan: context, armory, activity, purposes ─────────────────────────────

const planCache = new WeakMap();

/** Scenario of the loadout verdicts, and the pair every long-term list is computed for (see sources.js EVOLUTION_STATES). */
export const EVOLUTION_SCENARIOS = Object.freeze({ verdict: 'runEnd', longTerm: Object.freeze(['runEnd', 'unlocked-all']) });
export const SCENARIO_LABELS = Object.freeze({ current: 'bought right now', runEnd: 'by the end of this run', 'unlocked-all': 'with every evolution unlocked' });
/** A row that pays in one scenario only gets this share of its gain as rank score; one that pays in both gets its smaller gain in full. */
export const SINGLE_SCENARIO_CREDIT = 0.25;
/** A row is `robust` when its smaller gain is at least this share of its larger one. */
export const ROBUST_SHARE = 0.5;

// Which evolution upgrades the player will have by the end of a normal ascension, and what gates the others.
// From state/progress.js upgrades(): an upgrade is reachable when it is owned, or when nothing but coins stands in its way
// (missing requirements are only Equipment levels or other reachable upgrades, both bought with coins in every ascension)
// and it was bought in an earlier ascension (`known`) or its effective cost is within the coins of this ascension.
const reachCache = new WeakMap();      // save -> result (reading every upgrade state is the slow part of building a plan)
function evolutionReach(game, save, notes) {
  const hit = reachCache.get(save);
  if (hit?.game === game) return hit.value;
  const value = computeEvolutionReach(game, save, notes);
  reachCache.set(save, { game, value });
  return value;
}
function computeEvolutionReach(game, save, notes) {
  const budget = Math.max(save.num('Coins', 0), save.num('Current Ascension Coins Record', 0));
  let items = null;
  try { items = typeof progress.upgrades === 'function' ? progress.upgrades(game, save).items : null; } catch (e) { notes.push(`Upgrade states could not be read (${e.message}); the end-of-run scenario equals the current state.`); }
  const byId = new Map((items ?? []).map(u => [u.id, u]));
  const memo = new Map();
  const reach = (id, depth = 0) => {
    if (memo.has(id)) return memo.get(id);
    const u = byId.get(id);
    let ok = false;
    if (u && depth < 8) {
      if (u.state === 'owned') ok = true;
      else {
        memo.set(id, false);      // guards against requirement cycles
        const hard = u.missing.filter(q => !(q.kind === 'equipment' || (q.kind === 'upgrade' && q.id && reach(q.id, depth + 1))));
        ok = hard.length === 0 && (u.currency === 'coins' || u.currency === 'none') && (u.known || (u.effectiveCost ?? 0) <= budget);
      }
    }
    memo.set(id, ok);
    return ok;
  };
  const reachable = new Set();
  for (const e of game.all('Enemy')) if (e.upgradeToUnlockIt?.id && reach(e.upgradeToUnlockIt.id)) reachable.add(e.upgradeToUnlockIt.id);
  return { budget, reachable, upgrades: byId, known: !!items };
}

/**
 * Everything the other functions need, built once per save: the model context, the armory, the play style and the
 * purpose of every loadout. Results are memoised inside the returned object; calling buildPlan again with the same
 * game, save and no options returns the same object.
 *
 * @param {object} game indexGame(...)
 * @param {object} save indexSave(...)
 * @param {{purposes?:Object<string,{metric:*,dimension?:string}>, weights?:Object<string,number>, assumptions?:object,
 *          context?:object, activity?:object, maxItemLevel?:number, evolutionState?:string, evolutions?:object, giants?:object}} [opts]
 *        purposes = manual purpose per loadout id; weights = purpose key (or metric) -> weight for hunt / upgrade priorities
 *        (default: equal over the distinct purposes of the loadouts); assumptions / context = passed to buildContext;
 *        activity = overrides of the play style (engine/income.js defaultActivity fields);
 *        evolutionState = 'current' | 'runEnd' (default) | 'unlocked-all': which evolutions count as unlocked (see the header);
 *        evolutions / giants = explicit overrides (family -> index / name / 'last'; dimension -> { unlocked, evolution }), which
 *        win in every scenario
 * @returns {object} plan: { game, save, ctx, armory, activity, activityOrigin, loadouts: [{...loadout, purpose}], purposes, weights,
 *          notes, evolutionState, evolution: { budget, reachable, upgrades } }
 */
export function buildPlan(game, save, opts = {}) {
  const plain = !opts || Object.keys(opts).length === 0;
  if (plain && planCache.get(save)?.game === game) return planCache.get(save);
  const notes = [];
  const evolutionState = opts.evolutionState ?? EVOLUTION_SCENARIOS.verdict;
  if (!EVOLUTION_STATES.includes(evolutionState)) throw new Error(`buildPlan: unknown evolutionState "${evolutionState}" (use ${EVOLUTION_STATES.join(', ')})`);
  const evolution = evolutionReach(game, save, notes);
  const explicit = { evolutions: { ...(opts.context?.evolutions ?? {}), ...(opts.evolutions ?? {}) }, giants: { ...(opts.context?.giants ?? {}), ...(opts.giants ?? {}) } };
  const ctx = buildContext(game, save, {
    ...(opts.context ?? {}), ...(opts.assumptions ? { assumptions: { ...(opts.context?.assumptions ?? {}), ...opts.assumptions } } : {}),
    ...explicit, evolutionState, evolutionReachable: evolution.reachable,
  });
  for (const w of ctx.overrideWarnings ?? []) notes.push(`Evolution override: ${w}`);
  // Play style: engine/income.js reads it from the save's counters. That module is developed separately, so a missing or
  // failing function falls back to the defaults of sources.js (DEFAULT_PLAY).
  let activity = {}, activityOrigin = {};
  try {
    const r = typeof income.resolveActivity === 'function' ? income.resolveActivity(game, save, opts.activity ?? {}) : null;
    if (r?.activity) { activity = r.activity; activityOrigin = r.origin ?? {}; }
    else if (typeof income.defaultActivity === 'function') activity = { ...income.defaultActivity(), ...(opts.activity ?? {}) };
    else notes.push('The play style could not be read from the save; default kill and coin shares are used.');
  } catch (e) {
    activity = { ...(opts.activity ?? {}) };
    notes.push(`The play style could not be read from the save (${e.message}); default kill and coin shares are used.`);
  }
  ctx.activity = activity;
  const levels = ctx.equipmentLevels ?? {};
  const armory = resolveArmory(game, save);
  const plan = {
    game, save, ctx, armory, activity, activityOrigin, notes, opts,
    maxItemLevel: opts.maxItemLevel ?? ITEM_LEVEL_CAP,
    levels, cache: new Map(), variants: new Map(), nextUid: -1000,
    evolutionState, evolution, explicitEvolutions: explicit, twins: new Map(),
  };
  plan.twins.set(evolutionState, plan);
  plan.account = accountState(plan);
  plan.mapLineDimensions = [...new Set(armory.items.flatMap(it => it.stats.map(l => l.map).filter(Boolean)))];
  plan.bases = itemBases(plan);
  plan.loadouts = armory.loadouts.map(lo => ({ ...lo, items: Object.values(itemsBySlot(lo.items)) }));
  derivePurposes(plan, opts.purposes ?? {});
  plan.purposes = distinctPurposes(plan);
  plan.weights = purposeWeights(plan, opts.weights);
  notes.push(`Regular items have no level cap in the game code: the ideal level of an item is the highest one your equipment level allows${Number.isFinite(plan.maxItemLevel) ? ` (planning horizon set to +${plan.maxItemLevel})` : ''}; it rises when you level the equipment. Key items stop at tier ${KEY_ITEM_MAX_TIER} in this game version.`);
  notes.push('A Ring of Luck inside the Bonus Stage or Chest Hunt loadout raises the Armory Chest chance and the Excellent / option rolls of those drops (game code). The scores here count souls, coins or damage only, so a swap that removes it lists what is given up.');
  notes.push('Chest Hunt, Ascending Heights and Grapple Run pay in the same coin and soul tokens, priced with the minigame\'s own auto loadout (game code). Token counts and the Grapple Run finish-time multiplier (x10 to x300) are yours, not the loadout\'s, so they are left out of the relative scores.');
  notes.push('Bonus Stage, Ascending Heights and Grapple Run are maps of their own: "Souls in <dimension>" bonuses are taken not to apply there (inferred from the game code; assumption minigameSoulsUseDimension). Chest Hunt uses the dimension it starts in.');
  notes.push(`Loadout verdicts use the enemies and Giants you will have ${SCENARIO_LABELS[evolutionState]}; hunt, farm, upgrade and ideal-item lists also look at the state ${SCENARIO_LABELS[otherScenario(plan)]} and rank what pays in both first. Coin evolutions come back every ascension, quest-gated ones only after their quest.`);
  notes.push('Item levels are limited by your Equipment levels as they are in the save right now; Equipment levels are bought again in every ascension, so early in a run items can sit above what you can use yet.');
  notes.push('Farm priorities compare one run of each activity (one Bonus Stage, one Chest Hunt, one boss kill, one craft): they are not per hour. Bow and Spellbook skills (Electro Shot, Fire Wisp...) are not scored.');
  if (plain) planCache.set(save, plan);
  return plan;
}

/** Score of a set of items for a purpose (relative). */
function score(plan, items, purpose, dimension = purpose.dimension) {
  const list = items.filter(Boolean);
  if (dimension === 'best' && isDimensionFree(purpose.metric, plan.ctx)) dimension = plan.ctx.dimensions[0]?.key ?? 'best';   // the same in every dimension
  const key = `${purpose.metricKey}@${dimension}|${list.map(i => i.uid).sort((a, b) => a - b).join(',')}`;
  let v = plan.cache.get(key);
  if (v === undefined) { v = metricScore(list, plan.ctx, purpose.metric, { dimension }); plan.cache.set(key, v); }
  return v;
}

/** The dimension a set of items scores best in for a purpose (the purpose's own dimension when it is fixed). */
function bestDimension(plan, items, purpose) {
  if (purpose.dimension !== 'best') return purpose.dimension;
  if (typeof purpose.metric !== 'string') return 'best';
  const ev = evaluateLoadout(items.filter(Boolean), plan.ctx);
  const only = plan.ctx.assumptions?.onlyUnlockedDimensions ?? false;
  let best = null, s = -Infinity;
  for (const d of plan.ctx.dimensions) { if (only && !d.unlocked) continue; const v = ev.dimensions[d.key][purpose.metric]; if (v > s) { s = v; best = d.key; } }
  return best ?? plan.ctx.dimensions[0]?.key ?? 'best';
}

function makePurpose(plan, metric, dimension, purposeOrigin, why) {
  const dim = dimension ?? 'best';
  const dimName = dim === 'best' ? null : plan.ctx.dimensions.find(d => d.key === dim)?.name ?? dim;
  const base = typeof metric === 'string' ? PURPOSE_INFO[metric]?.label ?? metric : `Mix (${metricKey(metric)})`;
  return { metric, dimension: dim, purposeOrigin, why, metricKey: metricKey(metric), key: purposeKeyOf(metric, dim), label: dimName ? `${base} in ${dimName}` : base };
}

/** The best set from the inventory for a purpose (memoised). Returns { items, score, dimension }. */
function optimum(plan, purpose) {
  const key = `opt|${purpose.key}`;
  let o = plan.cache.get(key);
  if (!o) {
    // Start from the loadout that already scores best for this purpose. For 'best dimension' purposes only the dimensions
    // that can win are tried as separate targets: the top three of that loadout, plus those some owned item has a
    // "Souls in <dimension>" line for.
    let start = plan.loadouts[0]?.items ?? [], sStart = -Infinity;
    for (const lo of plan.loadouts) { const v = score(plan, lo.items, purpose); if (v > sStart) { start = lo.items; sStart = v; } }
    let targetDimensions;
    const free = isDimensionFree(purpose.metric, plan.ctx);
    if (purpose.dimension === 'best' && typeof purpose.metric === 'string' && !free) {
      const ev = evaluateLoadout(start, plan.ctx);
      const ranked = Object.entries(ev.dimensions).sort((a, b) => b[1][purpose.metric] - a[1][purpose.metric]).slice(0, 3).map(([k]) => k);
      targetDimensions = [...new Set([...ranked, ...plan.mapLineDimensions])];
    }
    const r = optimizeLoadout(plan.armory.items, plan.ctx, {
      metric: purpose.metric, dimension: free && purpose.dimension === 'best' ? plan.ctx.dimensions[0]?.key ?? 'best' : purpose.dimension,
      current: start, randomStarts: 0, pairMoves: false, targetDimensions,
    });
    o = { items: r.items, score: r.score, dimension: typeof r.bestDimension === 'string' ? r.bestDimension : purpose.dimension };
    plan.cache.set(key, o);
  }
  return o;
}

function derivePurposes(plan, manual) {
  const { game, ctx } = plan;
  const byName = n => ctx.dimensions.find(d => new RegExp(d.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(n));
  const bestFit = lo => {
    let pick = null;
    for (const m of BEST_FIT_METRICS) {
      const p = makePurpose(plan, m, 'best', 'best-fit', '');
      const opt = optimum(plan, p);
      const ratio = opt.score > 0 ? score(plan, lo.items, p) / opt.score : 0;
      if (!pick || ratio > pick.ratio) pick = { m, ratio };
    }
    return makePurpose(plan, pick.m, 'best', 'best-fit', `Closest to its optimum for ${PURPOSE_INFO[pick.m].label} (${pct(pick.ratio - 1)} from the best set you own).`);
  };
  for (const lo of plan.loadouts) {
    if (manual[lo.id]) { lo.purpose = makePurpose(plan, manual[lo.id].metric, manual[lo.id].dimension, 'manual', 'Set by hand.'); continue; }
    if (lo.kind === 'auto') {
      const type = game.get(lo.id.replace(/^auto_/, ''));
      const text = `${type?.m_Name ?? ''} ${game.loc(type?.description) ?? ''}`;
      const metric = TYPE_METRIC[type?.m_Name] ?? DESCRIPTION_METRIC.find(([re]) => re.test(text))?.[1];
      if (metric) { lo.purpose = makePurpose(plan, metric, 'best', 'type', game.loc(type?.description) ?? `The game equips it automatically (${type?.m_Name}).`); continue; }
    }
    if (lo.kind === 'custom') {
      const dim = byName(lo.name);
      const type = NAME_TYPE.find(([re]) => re.test(lo.name))?.[1];
      const named = NAME_METRIC.find(([re]) => re.test(lo.name))?.[1];
      if (named || dim || type) {
        const metric = named ?? 'active';
        let dimension = dim?.key ?? 'best', why = `Named "${lo.name}".`;
        if (!dim && type) {
          // a loadout themed on an enemy type: the unlocked dimension with enemies of that type where it scores best
          const p = makePurpose(plan, metric, 'best', 'name', '');
          const has = d => d.families.some(f => ctx.enemies[f]?.type === type) || d.giant?.types?.includes(type);
          const cands = ctx.dimensions.filter(d => d.unlocked && has(d));
          let top = null;
          for (const d of cands) { const v = score(plan, lo.items, p, d.key); if (!top || v > top.v) top = { d, v }; }
          if (top) { dimension = top.d.key; why = `Named "${lo.name}": ${type}-type enemies, strongest in ${top.d.name}.`; }
        }
        lo.purpose = makePurpose(plan, metric, dimension, 'name', why);
        continue;
      }
    }
    lo.purpose = null;      // decided below
  }
  for (const lo of plan.loadouts) {
    if (lo.purpose) continue;
    // What is equipped right now: the purpose of the loadout it is (or nearly is: at most three slots differ).
    let twin = null, shared = 0;
    if (lo.kind === 'equipped') {
      for (const o of plan.loadouts) {
        if (o === lo || !o.purpose) continue;
        const n = o.uids.filter(u => lo.uids.includes(u)).length;
        if (n > shared || (n === shared && twin && o.kind === 'custom' && twin.kind !== 'custom')) { twin = o; shared = n; }
      }
      if (shared < Math.max(1, lo.uids.length - 3)) twin = null;
    }
    lo.purpose = twin ? { ...twin.purpose, why: shared === lo.uids.length && twin.uids.length === shared ? `Same items as "${twin.name}".` : `Almost the same items as "${twin.name}" (${shared} of ${lo.uids.length}).` } : bestFit(lo);
  }
}

function distinctPurposes(plan) {
  const out = new Map();
  for (const lo of plan.loadouts) {
    const e = out.get(lo.purpose.key) ?? { ...lo.purpose, loadouts: [] };
    e.loadouts.push(lo.id);
    out.set(lo.purpose.key, e);
  }
  return [...out.values()];
}

function purposeWeights(plan, given) {
  const w = {};
  let sum = 0;
  for (const p of plan.purposes) { w[p.key] = given?.[p.key] ?? given?.[p.metricKey] ?? (given ? 0 : 1); sum += w[p.key]; }
  if (!(sum > 0)) { for (const p of plan.purposes) w[p.key] = 1; sum = plan.purposes.length; }
  for (const k of Object.keys(w)) w[k] /= sum;
  return w;
}

/** The purpose of every loadout: [{ id, name, kind, purpose }]. */
export const loadoutPurposes = plan => plan.loadouts.map(lo => ({ id: lo.id, name: lo.name, kind: lo.kind, purpose: lo.purpose }));

// ───────────────────────────── evolution scenarios ─────────────────────────────

const otherScenario = plan => (plan.evolutionState === 'unlocked-all' ? 'runEnd' : 'unlocked-all');
const worldKey = ctx => `${Object.values(ctx.enemies).map(f => f.evolutionIndex).join('.')}|${ctx.dimensions.map(d => (d.giant ? `${d.giant.evolutionIndex}${d.giant.unlocked ? 'u' : 'l'}` : '-')).join('.')}`;

/**
 * The same plan under another evolution state ('current', 'runEnd', 'unlocked-all'): same armory, purposes, weights and
 * account, other enemies and Giants. Memoised; when the state changes nothing for this save the SAME plan object is
 * returned (compare with ===, or see scenarioSummary().agree).
 * @param {object} plan @param {string} state
 * @returns {object} plan
 */
export function scenarioPlan(plan, state) {
  if (!EVOLUTION_STATES.includes(state)) throw new Error(`scenarioPlan: unknown evolutionState "${state}" (use ${EVOLUTION_STATES.join(', ')})`);
  let twin = plan.twins.get(state);
  if (!twin) {
    const ctx = withEvolutions(plan.ctx, { evolutionState: state, evolutionReachable: plan.evolution.reachable, ...plan.explicitEvolutions });
    const key = worldKey(ctx);
    twin = [...new Set(plan.twins.values())].find(t => worldKey(t.ctx) === key)
      ?? { ...plan, ctx, cache: new Map(), variants: new Map(), nextUid: -1000, evolutionState: state };
    plan.twins.set(state, twin);
  }
  return twin;
}

/**
 * Evolutions the player does not have in this plan's state, with what gates each: the quest (name and progress), other
 * requirements and the coin cost, from state/progress.js. `pendingThisRun` = not bought yet but counted by 'runEnd'.
 * @returns {Array<{kind:('enemy'|'giant'),key:string,evolution:string,from:string,type:(string|null),souls:number,dimensions:string[],
 *           dimensionKeys:string[],dimensionsUnlocked:boolean,upgrade:(object|null),gates:object[],quest:(object|null),cost:(number|null),
 *           pendingThisRun:boolean,text:string}>}
 */
export function lockedEvolutions(plan) {
  const key = 'lockedEvolutions';
  let out = plan.cache.get(key);
  if (out) return out;
  out = [];
  const { ctx, evolution } = plan;
  const describe = (kind, k, name, evs, index, dims, baseLocked) => {
    for (let i = baseLocked ? 0 : index + 1; i < evs.length; i++) {
      const e = evs[i];
      const u = e.unlockUpgradeId ? evolution.upgrades.get(e.unlockUpgradeId) ?? null : null;
      const gates = (u?.missing ?? []).map(q => ({ kind: q.kind, name: q.name, have: q.have, need: q.need, text: q.text }));
      const quest = gates.find(g => g.kind === 'quest') ?? null;
      const cost = u?.currency === 'coins' ? u.effectiveCost ?? u.cost ?? null : null;
      const pending = !!e.unlockUpgradeId && evolution.reachable.has(e.unlockUpgradeId) && !e.unlocked;
      out.push({
        kind, key: k, evolution: e.name, from: name, index: i, type: e.type, souls: e.souls, hp: e.hp,
        dimensions: dims.map(d => d.name), dimensionKeys: dims.map(d => d.key), dimensionsUnlocked: dims.some(d => d.unlocked),
        upgrade: u ? { id: u.id, name: u.name, state: u.state, boughtBefore: !!u.known, cost: u.cost, effectiveCost: u.effectiveCost } : null,
        gates, quest: quest ? { name: quest.name, have: quest.have ?? 0, need: quest.need ?? null } : null, cost, pendingThisRun: pending,
        text: `${e.name}${e.type ? ` (${e.type})` : ''} in ${dims.map(d => d.name).join(', ') || 'no dimension'}: ${pending ? 'not bought yet in this ascension' : quest ? `quest "${quest.name}" ${fmt(quest.have ?? 0)}/${fmt(quest.need ?? 0)}` : gates.length ? gates.map(g => g.text).join('; ') : 'not bought'}${cost != null ? `, then ${fmt(cost)} coins` : ''}`,
      });
    }
  };
  for (const f of Object.values(ctx.enemies)) describe('enemy', f.key, f.name, f.evolutions, f.evolutionIndex, ctx.dimensions.filter(d => d.families.includes(f.key)), false);
  for (const d of ctx.dimensions) if (d.giant) describe('giant', d.key, d.giant.unlocked ? d.giant.name : 'no Giant', d.giant.evolutions, d.giant.evolutionIndex, [d], !d.giant.unlocked);
  plan.cache.set(key, out);
  return out;
}

// Rank score of a row that has a value in two scenarios.
function robustness(plan, own, other) {
  const lo = Math.min(own, other), hi = Math.max(own, other), otherState = otherScenario(plan);
  const serves = !(hi > 0) ? 'none' : lo >= ROBUST_SHARE * hi ? 'both' : own >= other ? plan.evolutionState : otherState;
  return { robustScore: lo + SINGLE_SCENARIO_CREDIT * (hi - lo), robust: lo > 0 && lo >= ROBUST_SHARE * hi, serves };
}
const servesText = (plan, serves) => (serves === 'both' ? 'pays in both scenarios' : serves === 'none' ? 'no gain in either scenario' : `pays mainly ${SCENARIO_LABELS[serves]}`);

/**
 * Where the two long-term scenarios stand for every purpose of the player's loadouts: the best dimension and the score of the
 * best owned set in each, and whether they agree.
 * @returns {{verdict:string, longTerm:string[], sameWorld:boolean, purposes:object[], lockedEvolutions:object[], text:string}}
 */
export function scenarioSummary(plan) {
  const key = 'scenarioSummary';
  let out = plan.cache.get(key);
  if (out) return out;
  const a = plan, b = scenarioPlan(plan, otherScenario(plan));
  const name = (pl, k) => pl.ctx.dimensions.find(d => d.key === k)?.name ?? k;
  const purposes = plan.purposes.map(p => {
    const free = isDimensionFree(p.metric, plan.ctx);
    const oa = optimum(a, p), ob = optimum(b, p);
    const best = p.dimension === 'best' && !free;
    const aa = best ? aimDimension(a, p) : oa.dimension, ab = best ? aimDimension(b, p) : ob.dimension;
    const agree = !best || (oa.dimension === ob.dimension && aa === ab);
    const side = (pl, o, aim) => ({ dimension: free ? null : o.dimension, dimensionName: free ? null : name(pl, o.dimension), aimDimension: free ? null : aim, aimDimensionName: free ? null : name(pl, aim), score: o.score });
    const say = (pl, o, aim) => `${name(pl, o.dimension)}${aim !== o.dimension ? ` (ideal gear: ${name(pl, aim)})` : ''}`;
    return {
      purpose: p.key, label: p.label, dimensionFree: free, agree,
      [a.evolutionState]: side(a, oa, aa), [otherScenario(plan)]: side(b, ob, ab),
      text: !best ? `${p.label}: ${free ? 'does not depend on the dimension' : `fixed to ${name(a, oa.dimension)}`}`
        : agree ? `${p.label}: ${say(a, oa, aa)} in both scenarios`
        : `${p.label}: ${say(a, oa, aa)} ${SCENARIO_LABELS[a.evolutionState]}, ${say(b, ob, ab)} ${SCENARIO_LABELS[otherScenario(plan)]}`,
    };
  });
  const locked = lockedEvolutions(plan).filter(e => e.dimensionsUnlocked);
  out = {
    verdict: plan.evolutionState, longTerm: [plan.evolutionState, otherScenario(plan)], sameWorld: a === b, purposes, lockedEvolutions: locked,
    text: a === b ? 'Every evolution of your dimensions is unlocked or within reach this run: the two scenarios are the same.'
      : purposes.some(x => !x.agree) ? purposes.filter(x => !x.agree).map(x => x.text).join('. ') : 'Locked evolutions change scores, but not which dimension is best for any of your loadouts.',
  };
  plan.cache.set(key, out);
  return out;
}

/**
 * Where to play now versus where the gear should aim: for one purpose, the ranking of the dimensions under each evolution
 * state ('current', 'runEnd', 'unlocked-all'), with the best set the player owns for that dimension and with the all-ideal
 * set, and the locked evolutions that move the ranking.
 *
 * `drivers` applies one locked evolution at a time on top of 'runEnd' (with the evolutions before it in its chain) and
 * re-scores the best owned sets: `effect` = score of its dimensions after / before, `flipsBestDimensionTo` when that alone
 * changes the best dimension. Scores are comparable across dimensions and scenarios.
 *
 * @param {object} plan
 * @param {{metric:*, dimension?:string}} purpose  the dimension of the purpose is ignored
 * @param {{allDimensions?:boolean}} [opts]  also rank dimensions the player has not unlocked
 * @returns {{purpose:object, dimensionFree:boolean, scenarios:Object<string,{best:{owned:string,ideal:string},dimensions:object[]}>,
 *           agree:{owned:boolean,ideal:boolean}, drivers:object[], summary:string}}
 */
export function dimensionOutlook(plan, purpose, opts = {}) {
  const metric = purpose.metric;
  const key = `outlook|${metricKey(metric)}|${opts.allDimensions ? 1 : 0}`;
  let out = plan.cache.get(key);
  if (out) return out;
  const base = makePurpose(plan, metric, 'best', purpose.purposeOrigin ?? 'manual', '');
  const free = isDimensionFree(metric, plan.ctx);
  const only = !opts.allDimensions && (plan.ctx.assumptions?.onlyUnlockedDimensions ?? true);
  const scenarios = {};
  const sets = {};       // state -> dimension -> { owned: items, ideal: items }
  for (const state of EVOLUTION_STATES) {
    const sp = scenarioPlan(plan, state);
    const rows = [];
    sets[state] = {};
    for (const d of sp.ctx.dimensions) {
      if (only && !d.unlocked) continue;
      const q = makePurpose(sp, metric, d.key, 'manual', '');
      const opt = optimum(sp, q);
      const ideal = idealSetFor(sp, metric, d.key).items;
      const sIdeal = Math.max(score(sp, ideal, q), opt.score);
      sets[state][d.key] = { owned: opt.items, ideal };
      rows.push({
        key: d.key, name: d.name, unlocked: d.unlocked, owned: opt.score, ideal: sIdeal, ownedUids: opt.items.map(i => i.uid),
        enemies: d.families.map(f => ({ family: f, name: sp.ctx.enemies[f].name, type: sp.ctx.enemies[f].type })),
        giant: d.giant ? { name: d.giant.name, type: d.giant.types[0] ?? null, unlocked: d.giant.unlocked } : null,
      });
      if (free) break;      // one row is enough: the same in every dimension
    }
    const top = f => rows.reduce((a, r) => (r[f] > (a?.[f] ?? -Infinity) ? r : a), null);
    const bo = top('owned'), bi = top('ideal');
    for (const r of rows) { r.ownedVsBest = bo?.owned > 0 ? r.owned / bo.owned : 0; r.idealVsBest = bi?.ideal > 0 ? r.ideal / bi.ideal : 0; }
    rows.sort((x, y) => y.owned - x.owned);
    scenarios[state] = { label: SCENARIO_LABELS[state], sameAs: null, best: { owned: bo?.key ?? null, ideal: bi?.key ?? null, ownedName: bo?.name ?? null, idealName: bi?.name ?? null }, dimensions: rows };
  }
  for (const [i, state] of EVOLUTION_STATES.entries()) for (const prev of EVOLUTION_STATES.slice(0, i)) if (!scenarios[state].sameAs && scenarioPlan(plan, state) === scenarioPlan(plan, prev)) scenarios[state].sameAs = prev;
  const R = scenarios.runEnd, U = scenarios['unlocked-all'], C = scenarios.current;
  const agree = { owned: free || R.best.owned === U.best.owned, ideal: free || R.best.ideal === U.best.ideal, currentVsRunEnd: free || C.best.owned === R.best.owned };

  // what each locked evolution does on its own
  const drivers = [];
  if (!free) {
    const runEnd = scenarioPlan(plan, 'runEnd');
    // owned: the best owned sets of both scenarios re-scored in the patched world; ideal: the all-ideal set rebuilt there
    const ownedIn = (ctx, k) => Math.max(...['runEnd', 'unlocked-all'].map(st => (sets[st][k] ? metricScore(sets[st][k].owned, ctx, metric, { dimension: k }) : 0)));
    const before = { per: {}, perIdeal: {} };
    for (const r of R.dimensions) { before.per[r.key] = ownedIn(runEnd.ctx, r.key); before.perIdeal[r.key] = r.ideal; }
    const reference = optimum(runEnd, makePurpose(runEnd, metric, 'best', 'manual', '')).items;
    const top = per => Object.keys(per).reduce((a, k) => (a == null || per[k] > per[a] ? k : a), null);
    before.best = top(before.per); before.bestIdeal = top(before.perIdeal);
    for (const ev of lockedEvolutions(runEnd)) {
      const dims = ev.dimensionKeys.filter(k => k in before.per);
      if (!dims.length) continue;
      const patch = ev.kind === 'giant' ? { giants: { ...plan.explicitEvolutions.giants, [ev.key]: { unlocked: true, evolution: ev.index } } } : { evolutions: { ...plan.explicitEvolutions.evolutions, [ev.key]: ev.index } };
      const ctx = withEvolutions(runEnd.ctx, { evolutionState: 'runEnd', evolutionReachable: plan.evolution.reachable, ...plan.explicitEvolutions, ...patch });
      const tmp = { ...runEnd, ctx, cache: new Map(), variants: new Map(), nextUid: -1000 };
      const after = { per: { ...before.per }, perIdeal: { ...before.perIdeal } };
      for (const k of dims) { after.per[k] = ownedIn(ctx, k); after.perIdeal[k] = Math.max(idealSetFor(tmp, metric, k, reference).score, after.per[k]); }
      after.best = top(after.per); after.bestIdeal = top(after.perIdeal);
      const effect = dims.map(k => ({
        dimension: k, name: R.dimensions.find(r => r.key === k).name, ratio: before.per[k] > 0 ? after.per[k] / before.per[k] : 1,
        vsBestBefore: before.per[before.best] > 0 ? after.per[k] / before.per[before.best] : 0,
        idealRatio: before.perIdeal[k] > 0 ? after.perIdeal[k] / before.perIdeal[k] : 1,
      }));
      if (!effect.some(e => Math.abs(e.ratio - 1) > 1e-9 || Math.abs(e.idealRatio - 1) > 1e-9)) continue;
      drivers.push({
        ...ev, effect, flipsBestDimensionTo: after.best !== before.best ? after.best : null,
        flipsIdealDimensionTo: after.bestIdeal !== before.bestIdeal ? after.bestIdeal : null,
        impact: Math.max(...effect.map(e => e.vsBestBefore)),
      });
    }
    const flipRank = d => (d.flipsBestDimensionTo ? 2 : 0) + (d.flipsIdealDimensionTo ? 1 : 0);
    drivers.sort((x, y) => flipRank(y) - flipRank(x) || y.impact - x.impact);
  }
  const nm = (sc, k) => sc.dimensions.find(r => r.key === k)?.name ?? k;
  const label = base.label;
  let summary;
  if (free) summary = `${label} does not depend on the dimension.`;
  else {
    const parts = [`${label}: ${agree.currentVsRunEnd ? `today and at the end of this run ${R.best.ownedName} is your best dimension` : `today ${C.best.ownedName} is your best dimension, by the end of this run ${R.best.ownedName}`}`];
    parts.push(agree.owned && agree.ideal ? `with every evolution unlocked it stays ${U.best.ownedName}`
      : `with every evolution unlocked it is ${U.best.ownedName} with the gear you own${U.best.ideal !== U.best.owned ? ` and ${U.best.idealName} with ideal gear` : ''}${agree.ideal ? '' : ` (ideal gear at the end of this run: ${R.best.idealName})`}`);
    const flips = drivers.filter(d => d.flipsBestDimensionTo || d.flipsIdealDimensionTo);
    const main = (flips.length ? flips : drivers.slice(0, 2)).map(d => `${d.evolution} (${d.quest ? `quest "${d.quest.name}" ${fmt(d.quest.have)}/${fmt(d.quest.need ?? 0)}` : d.pendingThisRun ? 'bought again this run' : 'locked'}${d.cost != null ? `, ${fmt(d.cost)} coins` : ''}) makes ${d.effect.map(e => `${e.name} x${fmt(e.ratio, 2)}`).join(', ')}${d.flipsBestDimensionTo ? ` and on its own moves the best dimension to ${nm(R, d.flipsBestDimensionTo)}` : d.flipsIdealDimensionTo ? ` and on its own makes ${nm(R, d.flipsIdealDimensionTo)} the best dimension for ideal gear` : ''}`);
    if (main.length) parts.push(main.join('; '));
    summary = `${parts.map(t => t.charAt(0).toUpperCase() + t.slice(1)).join('. ')}.`;
  }
  out = { purpose: base, dimensionFree: free, scenarios, agree, drivers, summary };
  plan.cache.set(key, out);
  return out;
}

// ───────────────────────────── item bases and hypothetical items ─────────────────────────────

// Every item base of the game with its slot, level limits and where it drops.
function itemBases(plan) {
  const { game, levels } = plan;
  const ownedMax = {};
  for (const it of plan.armory.items) if (!it.isKeyItem && it.meetsRequirement !== false) ownedMax[it.slot] = Math.max(ownedMax[it.slot] ?? 0, it.level);
  const farms = farmSources(plan);
  const out = [];
  for (const cls of ['WeaponItem', 'KeyWeaponItem']) for (const def of game.all(cls)) {
    const slot = game.get(def.forEquipment)?.m_Name ?? def.forEquipment?.name;
    if (!slot) continue;
    const isKey = cls === 'KeyWeaponItem', eq = levels[slot] ?? 0;
    const req = def.levelRequirement ?? 0, inc = def.levelRequirementIncreasePerLevel ?? 0;
    const byRequirement = eq < req ? -1 : inc > 0 ? Math.floor((eq - req) / inc) : Infinity;
    const cap = isKey ? Math.min(KEY_ITEM_MAX_TIER, def.upgrades?.length ?? 0) : Math.max(plan.maxItemLevel, ownedMax[slot] ?? 0);
    const maxLevel = Math.min(cap, byRequirement);
    const levelReason = byRequirement < 0 ? `needs ${slot} level ${fmt(req)} (you have ${fmt(eq)})`
      : byRequirement < cap ? `${slot} level ${fmt(eq)} allows ${isKey ? 'tier ' : '+'}${maxLevel} (requirement ${fmt(req)} + ${fmt(inc)} per ${isKey ? 'tier' : 'level'})`
      : isKey ? `tier ${cap} is the highest the game allows in this version` : `+${cap}: planning horizon (your ${slot} level would allow more)`;
    out.push({ def, id: def.id, name: game.label(def), slot, isKey, maxLevel, usable: maxLevel >= 0, levelReason, optionCount: def.possibleOptions?.length ?? 0, sameType: isKey ? [] : sameTypeOptionGroups(def), farm: farms.get(def.id) ?? null });
  }
  return out;
}

// What the plan needs from the rest of the account: materials, Divinity Points left, Divinities, craft recipes. Read through
// state/progress.js (developed separately: a missing or failing function leaves the field null and the plan still works).
function accountState(plan) {
  const { game, save } = plan;
  const safe = fn => { try { return fn(); } catch (e) { plan.notes.push(`Part of the account state could not be read (${e.message}).`); return null; } };
  const mats = typeof progress.materials === 'function' ? safe(() => progress.materials(game, save)) : null;
  const divs = typeof progress.divinities === 'function' ? safe(() => progress.divinities(game, save)) : null;
  const craft = typeof progress.crafting === 'function' ? safe(() => progress.crafting(game, save)) : null;
  const materials = new Map((mats?.items ?? []).map(m => [m.name, m.amount ?? 0]));
  // Divinity state straight from the save when the progress module is not there: "unlocked#active"
  const divinities = new Map(game.all('Divinity').map(d => {
    const f = String(save.str?.get?.(d.id) ?? '').split('#');
    const viaProgress = divs?.items?.find(i => i.id === d.id);
    return [d.m_Name, { id: d.id, name: game.label(d), cost: d.cost ?? 0, dark: !!d.isDark, def: d, unlocked: viaProgress ? viaProgress.unlocked : f[0] === '1', active: viaProgress ? viaProgress.active : f[1] === '1', canActivate: viaProgress?.canActivate ?? null }];
  }));
  return {
    known: !!mats, materials, material: name => (mats ? materials.get(name) ?? 0 : null),
    divinityPointsLeft: divs?.points?.left ?? null, divinityPointsTotal: divs?.points?.total ?? null,
    divinities, recipes: (craft?.temporary ?? []).filter(t => t.opensLootBox),
  };
}

// One Dark Divinity as a lever of a farm source.
function divinityLever(plan, name, effect, extra = {}) {
  const d = plan.account.divinities.get(name);
  if (!d) return null;
  return { id: d.id, name: d.name, cost: d.cost, unlocked: d.unlocked, active: d.active, canActivate: d.canActivate, effect, ...extra };
}

// Where each base drops, and what one run of that source gives.
// Game code (research/reports/code_secrets.md section 2, read directly): every source rolls from its own fixed pool, uniformly
// (WeaponsManager.RollRandomWeapon: items[Random.Range(0, items.Length)]); dimension, stage tier and owned items are not inputs.
// The pools are scene / data arrays. Chance tests are "chance >= Random(0, 100)", so the Stats screen numbers are these chances.
function farmSources(plan) {
  const { game, ctx, account } = plan;
  const scene = cls => game.scene?.[cls]?.[0] ?? {};
  const equipped = plan.armory.loadouts[0]?.items ?? [];
  // The auto loadout of a minigame is worn while its item is rolled; a loadout that is switched off or empty leaves the runner loadout on.
  const worn = typeName => {
    const lt = game.all('LoadoutType').find(t => t.m_Name === typeName);
    const lo = lt ? plan.armory.loadouts.find(l => l.id === `auto_${lt.id}`) : null;
    return lo && lo.items.length && lo.flag !== '0' ? { id: lo.id, name: lo.name, items: lo.items } : { id: 'equipped', name: plan.armory.loadouts[0]?.name ?? 'Currently equipped', items: equipped };
  };
  const out = new Map(), activities = [];
  const pct1 = x => pct(x).replace('+', '');
  const add = (a, pool) => {
    const refs = (pool ?? []).filter(r => r?.id);
    if (!refs.length) return;
    const odds = a.odds;
    const act = {
      id: a.id, kind: a.kind, label: a.label, source: a.source ?? a.label, runUnit: a.runUnit,
      slot: game.get(game.get(refs[0].id)?.forEquipment)?.m_Name ?? null,
      pool: refs.map(r => ({ itemId: r.id, name: game.label(game.get(r.id)) || r.name })), poolSize: refs.length,
      chancePerRun: a.chancePerRun, itemsPerRun: a.itemsPerRun ?? a.chancePerRun, note: a.note,
      available: a.available !== false, requires: a.requires ?? null,
      loadoutId: a.loadout?.id ?? 'equipped', loadoutName: a.loadout?.name ?? null,
      excellentChance: a.forceExcellent ? 1 : odds.excellentChance, optionChance: odds.optionChance, levelChances: odds.levelChances,
      forcedExcellent: a.forcedExcellent ?? null, divinities: (a.divinities ?? []).filter(Boolean), recipe: a.recipe ?? null,
      chancePerChest: a.chancePerChest ?? null, chestsOpenedPerHunt: a.chestsOpenedPerHunt ?? null, byStage: a.byStage ?? null,
      odds: a.forceExcellent ? { ...odds, excellentChance: 1 } : odds,
    };
    activities.push(act);
    for (const r of refs) {
      if (out.has(r.id)) continue;
      out.set(r.id, {
        source: act.source, activityId: act.id, kind: act.kind, runUnit: act.runUnit, slot: act.slot,
        poolSize: act.poolSize, shareOfPool: 1 / act.poolSize, chancePerRun: act.chancePerRun, itemsPerRun: act.itemsPerRun,
        dropsPerRun: act.itemsPerRun / act.poolSize, note: act.note, available: act.available, requires: act.requires,
        loadoutId: act.loadoutId, excellentChance: act.excellentChance, optionChance: act.optionChance,
        forcedExcellent: act.forcedExcellent, divinities: act.divinities, recipe: act.recipe,
      });
    }
  };

  // Bonus Stage: one chest at the end of a completed stage. Swords, or Bows while the Dark Divinity Long Range Weapons is active.
  {
    const loadout = worn('Bonus Stage Loadout'), odds = dropOdds(ctx, loadout.items);
    const stages = odds.chest.bonusStage.filter(b => !/special/i.test(b.name));
    const top = stages.reduce((a, b) => (b.chance > a.chance ? b : a), stages[0] ?? { name: 'Bonus Stage', chance: 0 });
    const longRange = account.divinities.get('Long Range Weapons');
    const bows = !!longRange?.active;
    const bonus = scene('BonusMapController');
    const levers = [
      divinityLever(plan, 'Long Range Weapons', 'The chest holds a Bow instead of a Sword (it replaces, it does not add). Bows have no other source.'),
      divinityLever(plan, 'Regret', 'Plays the previous Bonus Stage version: 2 percentage points less chest chance per version.'),
    ];
    const note = `${pct1(top.chance)} per completed ${top.name} with the ${loadout.name} on (stage modifier 0 / 2 / 4 points for stage 1 / 2 / 3, plus your bonuses; an Ascendant Badge Boost adds 60 points for one stage)`;
    const common = { kind: 'minigame', label: 'Bonus Stage', runUnit: 'completed Bonus Stage', chancePerRun: top.chance, loadout, odds, divinities: levers, byStage: odds.chest.bonusStage };
    add({ ...common, id: 'bonusStage', source: 'Bonus Stage', note: `${note}; ${bows ? 'Bows, because Long Range Weapons is active' : 'Swords'}` }, bows ? bonus.longRangeWeaponDrops : bonus.itemDrops);
    add({ ...common, id: 'bonusStage:other', source: 'Bonus Stage', available: false,
      requires: bows ? 'switch the Dark Divinity Long Range Weapons off' : `activate the Dark Divinity Long Range Weapons (${fmt(longRange?.cost ?? 0)} Divinity Points${longRange?.unlocked === false ? ', not unlocked yet' : ''})`,
      note: `${note}; ${bows ? 'Swords only with Long Range Weapons switched off' : 'Bows only while Long Range Weapons is active'}` }, bows ? bonus.itemDrops : bonus.longRangeWeaponDrops);
  }
  // Chest Hunt: every generated chest is an Armory Chest with the Chest In a Chest chance; it has to be opened.
  {
    const loadout = worn('Chest Hunt Loadout'), odds = dropOdds(ctx, loadout.items);
    const perChest = odds.chest.chestHuntPerChest;
    const opened = plan.activity?.chestsOpenedPerHunt ?? DEFAULT_CHESTS_OPENED_PER_HUNT;
    add({ id: 'chestHunt', kind: 'minigame', label: 'Chest Hunt', source: 'Chest Hunt (Armory Chest)', runUnit: 'Chest Hunt', loadout, odds,
      chancePerRun: 1 - (1 - perChest) ** opened, itemsPerRun: perChest * opened, chancePerChest: perChest, chestsOpenedPerHunt: opened,
      available: perChest > 0, requires: perChest > 0 ? null : 'the Ascension Upgrade Chest In a Chest (without it no chest is an Armory Chest)',
      note: `${pct1(perChest)} per chest with the ${loadout.name} on, about ${fmt(opened, 1)} chests opened per hunt (30 on the board; an Armory Chest must be opened to count; "x2 next pick" doubles its items)` },
      scene('ChestHuntManager').itemDrops);
  }
  // Ascending Heights and Grapple Run: one roll at the finish.
  {
    const loadout = worn('Ascending Heights Loadout'), odds = dropOdds(ctx, loadout.items), chance = odds.chest.ascendingHeights;
    const d = account.divinities.get('Higher Altitudes'), points = (d?.def?.newBenefit?.value ?? 25) / 100;
    const lever = divinityLever(plan, 'Higher Altitudes', `+${fmt(points * 100)} percentage points of Armory chance; Stage 1 is 1,000 m longer and its chest pays double.`,
      { chanceIfActive: Math.min(1, chance + (d?.active ? 0 : points)), chanceIfInactive: Math.max(0, chance - (d?.active ? points : 0)) });
    add({ id: 'ascendingHeights', kind: 'minigame', label: 'Ascending Heights', runUnit: 'finished climb', loadout, odds, chancePerRun: chance, divinities: [lever],
      note: `${pct1(chance)} per finished climb${lever && !lever.active ? ` (${pct1(lever.chanceIfActive)} with the Dark Divinity Higher Altitudes)` : ''}; a failed climb gives nothing` },
      scene('AscendingHeightsController').itemDrops);
  }
  {
    const loadout = worn('Grapple Run Loadout'), odds = dropOdds(ctx, loadout.items), chance = odds.chest.grappleRun;
    const d = account.divinities.get('Grapple Run Sprint'), points = (d?.def?.newBenefit?.value ?? 20) / 100;
    const lever = divinityLever(plan, 'Grapple Run Sprint', `+${fmt(points * 100)} percentage points of Armory chance; the time limit is 30 s shorter (the payout multiplier for a given finish time is unchanged).`,
      { chanceIfActive: Math.min(1, chance + (d?.active ? 0 : points)), chanceIfInactive: Math.max(0, chance - (d?.active ? points : 0)) });
    add({ id: 'grappleRun', kind: 'minigame', label: 'Grapple Run', runUnit: 'finished run', loadout, odds, chancePerRun: chance, divinities: [lever],
      note: `${pct1(chance)} per finished run${lever && !lever.active ? ` (${pct1(lever.chanceIfActive)} with the Dark Divinity Grapple Run Sprint)` : ''}` },
      scene('ODMGearMapController').itemDrops);
  }
  // Bosses: one fixed Ring per boss, on every kill; Excellent when the kill is inside the boss's star time.
  {
    const loadout = worn('Boss Fight Loadout'), odds = dropOdds(ctx, loadout.items);
    for (const b of game.all('BossMap')) {
      if (!b.itemsDrop?.length) continue;
      const f = String(plan.save.str?.get?.(b.id) ?? '').split('#');
      const wins = Number(f[0]) || 0, best = f.length > 1 && Number.isFinite(Number(f[1])) ? Number(f[1]) : null;
      const star = b.maxTimeToStar ?? null;
      const fast = best != null && star != null && wins > 0 && best <= star;
      const divName = [...account.divinities.values()].find(d => d.def.newBenefit?.map?.id === b.id)?.def.m_Name;
      const lever = divName ? divinityLever(plan, divName, 'Half of the Special Random Box portals lead to this boss instead of the Bonus Stage (the Armory needs a free slot). Only one boss Dark Divinity can be active.') : null;
      add({ id: `boss:${b.id}`, kind: 'boss', label: `Boss: ${b.m_Name}`, source: `Boss: ${b.m_Name}`, runUnit: 'boss kill', loadout, odds, chancePerRun: 1,
        forceExcellent: fast, forcedExcellent: { starTime: star, bestTime: best, wins, reached: fast },
        available: !!lever?.active, requires: lever?.active ? null : lever ? `activate the Dark Divinity ${lever.name} (${fmt(lever.cost)} Divinity Points${lever.unlocked ? '' : ', not unlocked yet'}) or replay the fight with Jewels of Soul` : 'reach the boss fight',
        divinities: [lever],
        note: `always drops on a kill; Excellent when the boss dies within ${star ?? '?'} s${best != null && wins > 0 ? ` (your record: ${fmt(best, 1)} s, ${fast ? 'so Excellent is counted as certain' : 'not fast enough yet'})` : ''}` },
        b.itemsDrop);
    }
  }
  // Craftable Armory chests: one item per craft.
  {
    const odds = dropOdds(ctx, equipped);
    for (const lb of game.all('LootBox')) {
      if (!lb.chestDrops?.length) continue;
      const rc = account.recipes.find(t => t.opensLootBox === lb.m_Name) ?? null;
      let recipe = null;
      if (rc) {
        const mats = rc.requirements.filter(q => q.kind === 'material' && q.need > 0);
        const others = rc.requirements.filter(q => q.kind !== 'material' && q.met !== true);
        const crafts = others.length ? 0 : mats.reduce((a, q) => Math.min(a, Math.floor((q.have ?? 0) / q.need)), Infinity);
        recipe = {
          id: rc.id, name: rc.name, unlocked: rc.unlockedInSave, canCraft: rc.canCraft, craftsAffordable: Number.isFinite(crafts) ? crafts : 0,
          requirements: rc.requirements.map(q => ({ kind: q.kind, name: q.name, need: q.need, have: q.have, met: q.met === true })),
          missing: rc.missing.map(q => ({ name: q.name, need: q.need, have: q.have, short: q.need != null && q.have != null ? Math.max(0, q.need - q.have) : null })),
          needsFreeArmorySlot: !!rc.needsFreeArmorySlot,
        };
      }
      const label = recipe ? `Craft: ${recipe.name}` : `Craft: ${lb.m_Name}`;
      add({ id: `craft:${lb.m_Name}`, kind: 'craft', label, source: `Craft: ${lb.m_Name}`, runUnit: 'craft', loadout: { id: 'equipped', name: plan.armory.loadouts[0]?.name }, odds, chancePerRun: 1, recipe,
        available: recipe ? recipe.canCraft : true,
        requires: recipe && !recipe.canCraft ? `missing ${recipe.missing.map(q => (q.short != null ? `${fmt(q.short)} ${q.name}` : q.name)).join(', ') || 'requirements'}` : null,
        note: recipe ? `one item per craft (${recipe.requirements.filter(q => q.kind === 'material').map(q => `${fmt(q.need)} ${q.name}`).join(', ')}); ${recipe.canCraft ? `you can craft ${fmt(recipe.craftsAffordable)} now` : 'you cannot craft it now'}; rolled with what you wear at that moment` : 'one item per crafted chest' },
        lb.chestDrops);
    }
  }
  plan.activities = activities;
  return out;
}

// The options of a roll as the game keeps them: within a group of same-type options the first k persist (SAME_TYPE_OPTION_RULE).
function persistedOptions(base, options) {
  if (!base.sameType?.length || options === 'all') return options;
  const set = new Set(options);
  for (const g of base.sameType) {
    const k = g.filter(i => set.has(i)).length;
    g.forEach((i, n) => (n < k ? set.add(i) : set.delete(i)));
  }
  return [...set].sort((a, b) => a - b);
}

// A hypothetical copy of a base (memoised). Uids are negative so they never collide with owned items.
function variant(plan, base, level, excellent, options) {
  options = persistedOptions(base, options);
  const optKey = options === 'all' ? 'all' : options.join('.');
  const key = `${base.id}|${level}|${excellent ? 1 : 0}|${optKey}`;
  let it = plan.variants.get(key);
  if (!it) {
    if (base.isKey || options === 'all') {
      it = makeItem(plan.game, base.id, base.isKey ? { tier: level, uid: plan.nextUid-- } : { level, excellent, options, uid: plan.nextUid-- });
    } else {
      // a subset of the options: cut from the full roll of the same level (much cheaper than building it from the data again)
      const full = variant(plan, base, level, excellent, 'all');
      const picked = options.map(i => full.options[i]);
      it = { ...full, uid: plan.nextUid--, options: picked, stats: [...full.baseStats, ...picked], possibleOptions: full.possibleOptions.map((o, i) => ({ ...o, rolled: options.includes(i) })) };
    }
    it.hypothetical = true;
    plan.variants.set(key, it);
  }
  return it;
}

// An owned regular item raised to another level (same roll).
function ownedAtLevel(plan, it, level) {
  if (it.isKeyItem || level === it.level) return it;
  const base = plan.bases.find(b => b.id === it.itemId);
  if (!base) return it;
  const options = it.possibleOptions.map((o, i) => (o.rolled ? i : -1)).filter(i => i >= 0);
  const v = variant(plan, base, level, it.excellent, options);
  return { ...v, uid: v.uid, upgradedFrom: it.uid, skills: it.skills };
}

const idealOf = (plan, base) => (base.usable ? variant(plan, base, base.maxLevel, !base.isKey, base.isKey ? [] : 'all') : null);

// ───────────────────────────── where the gear should aim ─────────────────────────────

// The all-ideal set of a purpose in one dimension: per slot the base whose full roll (Excellent, every option, top usable
// level) scores best next to the other slots of a reference set: the best owned set of the purpose (always the same one, so
// the result does not depend on who asks first), or the items given. A light version of slotAnalysis, for ranking dimensions.
function idealSetFor(plan, metric, dimKey, givenItems = null) {
  const mk = metricKey(metric), key = givenItems ? null : `idealset|${mk}@${dimKey}`;
  let r = key ? plan.cache.get(key) : null;
  if (r) return r;
  const contextItems = givenItems ?? optimum(plan, makePurpose(plan, metric, 'best', 'manual', '')).items;
  const P = { metric, metricKey: mk, dimension: dimKey };
  const mine = itemsBySlot(contextItems), items = [];
  for (const slot of slotsOf(plan)) {
    const rest = contextItems.filter(i => i.slot !== slot);
    let best = mine[slot] ?? null, sBest = score(plan, best ? [...rest, best] : rest, P, dimKey);
    for (const base of plan.bases) {
      if (base.slot !== slot || !base.usable) continue;
      const it = idealOf(plan, base), v = score(plan, [...rest, it], P, dimKey);
      if (v > sBest * (1 + EPS)) { best = it; sBest = v; }
    }
    if (best) items.push(best);
  }
  r = { items, score: score(plan, items, P, dimKey) };
  if (key) plan.cache.set(key, r);
  return r;
}

/**
 * The dimension a purpose's gear should aim at: where the all-ideal set scores best. For a purpose with a fixed dimension
 * that dimension; for a dimension-free metric the first dimension. It can differ from where the best OWNED set plays today:
 * swapping one slot at a time never leaves the dimension the owned set is built for, so the ideal items are judged here.
 */
export function aimDimension(plan, purpose) {
  if (purpose.dimension && purpose.dimension !== 'best') return purpose.dimension;
  const first = plan.ctx.dimensions[0]?.key ?? 'best';
  if (typeof purpose.metric !== 'string' || isDimensionFree(purpose.metric, plan.ctx)) return typeof purpose.metric === 'string' ? first : 'best';
  const key = `aim|${purpose.metric}`;
  let aim = plan.cache.get(key);
  if (!aim) {
    const P = purpose.key ? purpose : makePurpose(plan, purpose.metric, 'best', 'manual', '');
    const opt = optimum(plan, P), only = plan.ctx.assumptions?.onlyUnlockedDimensions ?? false;
    let top = -Infinity;
    aim = opt.dimension;
    for (const d of plan.ctx.dimensions) {
      if (only && !d.unlocked) continue;
      const v = idealSetFor(plan, purpose.metric, d.key).score;
      if (v > top * (1 + EPS) || (d.key === opt.dimension && v >= top * (1 - EPS))) { top = v; aim = d.key; }
    }
    plan.cache.set(key, aim);
  }
  return aim;
}

// ───────────────────────────── the ideal item of a slot ─────────────────────────────

/**
 * One slot of one set of items, for one purpose: the item that is there, the best one the player owns, and the best one
 * that can exist. Scores are compared with the other slots left as they are.
 *
 * ideal            Excellent, every possible option, at the highest level the player can use (key items: highest tier).
 *                  Every line of every item only ever helps, so the full roll at the top level is the maximum; the base
 *                  is the one that scores highest.
 * idealAtDropLevel the same roll as it drops, at the highest level a drop can have (scene WeaponsManager.maxRandomLevel).
 *
 * @returns {{slot:string, equipped:object|null, bestOwned:object|null, ideal:object|null, idealAtDropLevel:object|null,
 *            score:{equipped:number,bestOwned:number,ideal:number,idealAtDropLevel:number},
 *            equippedVsBestOwned:number, equippedVsIdeal:number, bestOwnedVsIdeal:number, isBestOwned:boolean, isIdeal:boolean,
 *            lines:Array<{text:string,name:string,contribution:number,option:boolean}>, irrelevant:string[], items:object}}
 *          lines = the lines of the ideal item that matter, by the share of the score lost without the line (text carries the
 *          value at the ideal level, name is the line without a value; option = a rolled option rather than a fixed stat)
 *          equippedVsIdeal = equipped / ideal - 1 (0 = already ideal, -0.2 = 20% worse); the same for the other two
 */
export function slotAnalysis(plan, purpose, contextItems, slot) {
  const cacheKey = `slot|${purpose.metricKey ?? metricKey(purpose.metric)}@${purpose.dimension}|${slot}|${contextItems.filter(Boolean).map(i => i.uid).sort((a, b) => a - b).join(',')}`;
  const cached = plan.cache.get(cacheKey);
  if (cached) return cached;
  if (!purpose.metricKey) purpose = { ...purpose, metricKey: metricKey(purpose.metric), dimension: purpose.dimension ?? 'best' };
  const rest = contextItems.filter(i => i && i.slot !== slot);
  const equipped = contextItems.find(i => i && i.slot === slot) ?? null;
  const dim = purpose.dimension;
  const scoreWith = it => score(plan, it ? [...rest, it] : rest, purpose, dim);
  const sEquipped = scoreWith(equipped);
  // best owned: on a tie keep the equipped item, then the higher level
  let bestOwned = equipped, sBest = sEquipped;
  for (const it of plan.armory.items) {
    if (it.slot !== slot || it === equipped) continue;
    const v = scoreWith(it);
    if (v > sBest * (1 + EPS)) { bestOwned = it; sBest = v; }
  }
  const dropTop = plan.ctx.armoryDrop?.maxLevel ?? GAME_CODE.maxRandomLevel;
  let ideal = null, sIdeal = -Infinity, idealBase = null, dropIdeal = null, sDrop = -Infinity;
  for (const base of plan.bases) {
    if (base.slot !== slot || !base.usable) continue;
    const full = idealOf(plan, base), v = scoreWith(full);
    if (v > sIdeal * (1 + EPS) || ideal == null) { ideal = full; sIdeal = v; idealBase = base; }
    if (!base.isKey) {
      const d = variant(plan, base, Math.min(dropTop, base.maxLevel), true, 'all'), vd = scoreWith(d);
      if (vd > sDrop * (1 + EPS) || dropIdeal == null) { dropIdeal = d; sDrop = vd; }
    }
  }
  // nothing better can exist than what is owned (also when no item of this slot matters for the purpose): the owned item IS the ideal
  if (!ideal || sBest >= sIdeal * (1 - EPS)) { ideal = bestOwned; sIdeal = Math.max(sBest, sIdeal); idealBase = bestOwned ? plan.bases.find(b => b.id === bestOwned.itemId) ?? null : null; }
  // which lines of the ideal item matter here: the loss when one line is taken away
  const lines = [], irrelevant = [];
  if (ideal) {
    for (const l of ideal.stats) {
      const without = { ...ideal, uid: plan.nextUid--, stats: ideal.stats.filter(x => x !== l) };
      const v = metricScore([...rest, without], plan.ctx, purpose.metric, { dimension: dim });
      const contribution = sIdeal > 0 ? 1 - v / sIdeal : 0;
      if (contribution > 1e-9) lines.push({ text: l.text, name: lineName(l.text), contribution, option: !l.permanent });
      else irrelevant.push(l.text);
    }
    lines.sort((a, b) => b.contribution - a.contribution);
  }
  const ratio = (a, b) => (b > 0 ? a / b - 1 : 0);
  const describe = (it, base) => (it ? { ...brief(it), levelReason: base?.levelReason ?? null, farm: base?.farm ?? null } : null);
  const result = {
    slot, equipped: brief(equipped), bestOwned: brief(bestOwned), ideal: describe(ideal, idealBase),
    idealAtDropLevel: dropIdeal ? brief(dropIdeal) : null,
    score: { equipped: sEquipped, bestOwned: sBest, ideal: sIdeal, idealAtDropLevel: dropIdeal ? sDrop : sIdeal },
    equippedVsBestOwned: ratio(sEquipped, sBest), equippedVsIdeal: ratio(sEquipped, sIdeal), bestOwnedVsIdeal: ratio(sBest, sIdeal),
    isBestOwned: sEquipped >= sBest * (1 - EPS), isIdeal: sEquipped >= sIdeal * (1 - 1e-9),
    lines, irrelevant, slotIrrelevant: lines.length === 0, items: { equipped, bestOwned, ideal },
  };
  plan.cache.set(cacheKey, result);
  return result;
}

/**
 * The ideal item of every slot for a purpose, with the best set the player owns as the context.
 * @param {object} plan @param {{metric:*,dimension?:string}} purpose a loadout's purpose or any { metric, dimension }
 * @param {{scenarios?:boolean}} [opts]  false: the plan's own evolution state only
 * @returns {{purpose:Purpose, dimension:string, slots:object[], scenarios:object, agrees:boolean, disagreements:object[], scenarioNote:string}}
 *          `dimension` and `slots` are for the plan's own state ('runEnd' by default); `scenarios` holds both long-term
 *          scenarios; `disagreements` = slots whose ideal base or useful options differ between them.
 *          For a 'best dimension' purpose `dimension` is where the ALL-IDEAL set scores best (aimDimension), and
 *          `playDimension` where the best owned set plays today; `aimDiffers` when they are not the same
 */
export function idealItems(plan, purpose, opts = {}) {
  const p = purpose.key ? purpose : makePurpose(plan, purpose.metric, purpose.dimension, 'manual', '');
  const own = idealItemsOwn(plan, p);
  if (opts.scenarios === false) return own;
  const key = `ideal:merged|${p.key}`;
  let r = plan.cache.get(key);
  if (!r) {
    const otherState = otherScenario(plan), twin = scenarioPlan(plan, otherState);
    const other = twin === plan ? own : idealItemsOwn(twin, p);
    const sig = sl => (sl.slotIrrelevant || !sl.ideal ? '' : `${sl.ideal.name}|${sl.lines.filter(l => l.option).map(l => l.name).sort().join(',')}`);
    const show = sl => (sl.slotIrrelevant || !sl.ideal ? 'any item' : `${sl.ideal.name}${sl.lines.some(l => l.option) ? ` with ${sl.lines.filter(l => l.option).map(l => l.name).join(', ')}` : ''}`);
    const disagreements = [];
    own.slots.forEach((sl, i) => { const o = other.slots[i]; if (sig(sl) !== sig(o)) disagreements.push({ slot: sl.slot, [plan.evolutionState]: show(sl), [otherState]: show(o) }); });
    const dimName = (pl, k) => pl.ctx.dimensions.find(d => d.key === k)?.name ?? k;
    r = {
      ...own, evolutionState: plan.evolutionState,
      scenarios: { [plan.evolutionState]: { dimension: own.dimension, playDimension: own.playDimension, slots: own.slots }, [otherState]: { dimension: other.dimension, playDimension: other.playDimension, slots: other.slots } },
      agrees: disagreements.length === 0 && own.dimension === other.dimension, disagreements,
      scenarioNote: disagreements.length === 0 && own.dimension === other.dimension ? 'The ideal items are the same in both scenarios.'
        : `${own.dimensionFree ? '' : `${dimName(plan, own.dimension)} ${SCENARIO_LABELS[plan.evolutionState]}, ${dimName(twin, other.dimension)} ${SCENARIO_LABELS[otherState]}. `}${disagreements.length ? `Different ideal item in: ${disagreements.map(d => `${d.slot} (${d[plan.evolutionState]} / ${d[otherState]})`).join('; ')}.` : 'The same ideal items in both.'}`,
    };
    plan.cache.set(key, r);
  }
  return r;
}

function idealItemsOwn(plan, p) {
  const key = `ideal|${p.key}`;
  let r = plan.cache.get(key);
  if (!r) {
    const opt = optimum(plan, p);
    const free = isDimensionFree(p.metric, plan.ctx);
    const play = p.dimension === 'best' ? bestDimension(plan, opt.items, p) : p.dimension;
    const aim = p.dimension === 'best' && !free ? aimDimension(plan, p) : play;
    // the items of the other slots: the best owned set for the dimension the ideal items are judged in
    const context = aim === play ? opt.items : optimum(plan, makePurpose(plan, p.metric, aim, 'manual', '')).items;
    const fixed = { ...p, dimension: aim };
    const slots = slotsOf(plan).map(s => slotAnalysis(plan, fixed, context, s));
    r = { purpose: p, dimension: aim, playDimension: play, aimDiffers: aim !== play, dimensionFree: free, slots };
    plan.cache.set(key, r);
  }
  return r;
}

const slotsOf = plan => plan.armory.slots.map(s => s.name).sort((a, b) => slotRank(a) - slotRank(b));

// ───────────────────────────── loadout report ─────────────────────────────

/**
 * One loadout (or all of them): what it is for, how far it is from the best set the player owns and from the all-ideal
 * set, and slot by slot what to swap. Auto and custom loadouts are edited separately in the game, so every loadout gets
 * its own recommendation even when the same item sits in several of them.
 *
 * @param {object} plan
 * @param {string} [loadoutId]  omit for every loadout
 * @returns {object|object[]} { id, name, kind, purpose, dimension, targetDimension, closest, score, optimal, vsBestOwned, vsIdeal,
 *          swaps[], slots[], bestOwnedUids, dropOdds }
 *          dimension = where this loadout scores best now; targetDimension = where the best owned set does (for a 'best'
 *          purpose the swaps aim at that dimension); closest = { metric, label, vsBestOwned } the purpose the loadout is
 *          nearest to its optimum for, so the screen can say "this looks like a Coins loadout";
 *          vsBestOwned = score / best set from the inventory - 1 (0 when optimal); vsIdeal likewise against the all-ideal set;
 *          swaps = [{ slot, from, to, gain, givesUp }] to make now; gain = that swap alone (it can be negative when two swaps
 *          only pay off together, e.g. both "Souls in Frozen Fields" items); givesUp = lines of the removed item that the
 *          model does not count (Armory Chest chances, quest progress...); slots = slotAnalysis per slot
 */
export function loadoutReport(plan, loadoutId) {
  if (loadoutId == null) return plan.loadouts.map(lo => loadoutReport(plan, lo.id));
  const key = `report|${loadoutId}`;
  let r = plan.cache.get(key);
  if (r) return r;
  const lo = plan.loadouts.find(l => l.id === loadoutId);
  if (!lo) throw new Error(`loadoutReport: no loadout "${loadoutId}"`);
  const p = lo.purpose, opt = optimum(plan, p);
  const s = score(plan, lo.items, p);
  const dimension = bestDimension(plan, lo.items, p);
  // Start from the best set of the inventory, but keep this loadout's own item wherever it loses nothing.
  const mine = itemsBySlot(lo.items);
  let target = itemsBySlot(opt.items), sTarget = opt.score;
  for (const slot of slotsOf(plan)) {
    if (target[slot] === mine[slot]) continue;
    const trial = { ...target, [slot]: mine[slot] };
    const v = score(plan, Object.values(trial), p);
    if (v >= sTarget * (1 - EPS)) { target = trial; sTarget = v; }
  }
  const swaps = [];
  for (const slot of slotsOf(plan)) {
    if (target[slot] === mine[slot]) continue;
    const alone = score(plan, Object.values({ ...mine, [slot]: target[slot] }), p);
    // lines of the item taken out that no metric counts (drop chances, quest progress...): the player may want them anyway
    const givesUp = (mine[slot]?.stats ?? []).filter(l => !l.categories.length).map(l => l.text);
    swaps.push({ slot, from: brief(mine[slot] ?? null), to: brief(target[slot] ?? null), gain: s > 0 ? alone / s - 1 : 0, givesUp,
      text: `${slot}: ${itemLabel(target[slot])} instead of ${itemLabel(mine[slot])} (${pct(s > 0 ? alone / s - 1 : 0)} alone)` });
  }
  // What the loadout looks built for, whatever its purpose says (e.g. a Bonus Stage loadout made of coin items).
  let closest = null;
  for (const m of [...BEST_FIT_METRICS, ...(lo.kind === 'auto' && ['chest', 'ascendingHeights', 'grappleRun'].includes(p.metric) ? TOKEN_COIN_METRICS : [])]) {
    const q = makePurpose(plan, m, 'best', 'best-fit', ''), o = optimum(plan, q);
    const v = o.score > 0 ? score(plan, lo.items, q) / o.score - 1 : -1;
    if (!closest || v > closest.vsBestOwned) closest = { metric: m, label: q.label, vsBestOwned: v };
  }
  const slots = slotsOf(plan).map(slot => slotAnalysis(plan, p, lo.items, slot));
  const idealSet = slots.map(x => x.items.ideal).filter(Boolean);
  const sIdeal = Math.max(score(plan, idealSet, p), sTarget, s);
  r = {
    id: lo.id, name: lo.name, kind: lo.kind, purpose: p, evolutionState: plan.evolutionState, dimension, targetDimension: opt.dimension, dimensionFree: isDimensionFree(p.metric, plan.ctx), closest, score: s,
    optimal: s >= sTarget * (1 - 1e-9), vsBestOwned: sTarget > 0 ? s / sTarget - 1 : 0, vsIdeal: sIdeal > 0 ? s / sIdeal - 1 : 0,
    bestOwnedVsIdeal: sIdeal > 0 ? sTarget / sIdeal - 1 : 0,
    swaps, slots, bestOwnedUids: Object.values(target).filter(Boolean).map(i => i.uid), missing: lo.missingUids?.length ?? 0,
    // Armory drop odds while this loadout is equipped (its Ring of Luck counts): what the Bonus Stage / Chest Hunt loadouts are often built for
    dropOdds: dropOdds(plan.ctx, lo.items),
  };
  plan.cache.set(key, r);
  return r;
}

// ───────────────────────────── what to hunt ─────────────────────────────

// Odds and value of a random drop of one base for one purpose. Context: the best set the player owns for the purpose,
// in the dimension that set scores best in. "now" = the item as it drops against what is owned today; "potential" =
// the same roll taken to the top usable level against the owned items taken to theirs (a better roll is worth hunting
// even when it drops at a low level, because levels are bought with Divinity Points).
function dropValue(plan, purpose, base, odds, at = null) {
  if (at && purpose.dimension !== at) purpose = makePurpose(plan, purpose.metric, at, 'manual', '');
  const key = `drop|${purpose.key}|${base.id}`;
  let r = plan.cache.get(key);
  if (r) return r;
  const opt = optimum(plan, purpose);
  const dim = purpose.dimension === 'best' ? opt.dimension : purpose.dimension;
  const rest = opt.items.filter(i => i.slot !== base.slot);
  const P = { ...purpose };
  const scoreWith = it => score(plan, it ? [...rest, it] : rest, P, dim);
  const owned = plan.armory.items.filter(i => i.slot === base.slot && i.meetsRequirement !== false);
  let sNow = scoreWith(null), sPot = sNow;
  for (const it of owned) {
    sNow = Math.max(sNow, scoreWith(it));
    const top = plan.bases.find(b => b.id === it.itemId)?.maxLevel ?? it.level;
    sPot = Math.max(sPot, scoreWith(ownedAtLevel(plan, it, Math.max(it.level, top))));
  }
  const full = idealOf(plan, base);
  const sFull = full ? scoreWith(full) : 0;
  r = { beatNow: 0, gainNow: 0, beatPotential: 0, gainPotential: 0, idealGap: sPot > 0 ? Math.max(0, sFull / sPot - 1) : 0, dimension: dim, bestOwnedScore: sNow, relevantOptions: [], relevantCount: 0 };
  const n = base.optionCount, pe = odds.excellentChance, po = odds.optionChance;
  const dropLevels = Object.keys(odds.levelChances).map(Number).filter(l => l <= base.maxLevel);
  const dropTop = dropLevels.length ? Math.max(...dropLevels) : -1;
  const nowPossible = dropTop >= 0 && scoreWith(variant(plan, base, dropTop, true, 'all')) > sNow * (1 + 1e-9);
  const potPossible = sFull > sPot * (1 + 1e-9);
  if (!base.usable || (!nowPossible && !potPossible)) { plan.cache.set(key, r); return r; }
  // Only the options that change this purpose's score need enumerating; the others are summed out (their rolls do not matter).
  const all = Array.from({ length: n }, (_, i) => i);
  const relevant = all.filter(i => scoreWith(variant(plan, base, base.maxLevel, true, all.filter(j => j !== i))) < sFull * (1 - 1e-12));
  // a same-type group is enumerated whole: which of its options persist depends on how many were rolled
  for (const g of base.sameType ?? []) if (g.some(i => relevant.includes(i))) for (const i of g) if (!relevant.includes(i)) relevant.push(i);
  relevant.sort((a, b) => a - b);
  r.relevantOptions = relevant.map(i => lineName(full.options[i].text));
  r.relevantCount = relevant.length;
  const levelTotal = dropLevels.reduce((a, l) => a + odds.levelChances[l], 0) || 1;
  const k = relevant.length;
  for (let mask = 0; mask < (1 << k); mask++) {
    const options = [];
    let pOpt = 1;
    for (let i = 0; i < k; i++) { if (mask & (1 << i)) { options.push(relevant[i]); pOpt *= po; } else pOpt *= 1 - po; }
    for (const exc of [false, true]) {
      const pRoll = pOpt * (exc ? pe : 1 - pe);
      if (pRoll <= 0) continue;
      if (potPossible) {
        const v = scoreWith(variant(plan, base, base.maxLevel, exc, options));
        if (v > sPot * (1 + 1e-9)) { r.beatPotential += pRoll; r.gainPotential += pRoll * (v / sPot - 1); }
      }
      if (nowPossible) for (const l of dropLevels) {
        const v = scoreWith(variant(plan, base, l, exc, options));
        if (v > sNow * (1 + 1e-9)) { const pl = pRoll * odds.levelChances[l] / levelTotal; r.beatNow += pl; r.gainNow += pl * (v / sNow - 1); }
      }
    }
  }
  plan.cache.set(key, r);
  return r;
}

/**
 * Which item bases are worth hunting, across the purposes of the player's loadouts.
 *
 * For every regular base: the chance that one random drop of it beats what the player owns, and the expected gain of the
 * slot per drop, per purpose and weighted over the purposes (plan.weights: equal by default, or buildPlan's `weights`).
 * Ranked by the weighted expected gain of the roll taken to the top usable level ("potential"); the gap between the best
 * owned item and the ideal breaks ties.
 *
 * The roll is the game's (WeaponsManager.RollRandomWeapon, read directly): Excellent with chance E, every possible option
 * on its own with chance O, level uniform from the minimum to +4, no cap and no pity; E and O are those of the loadout worn
 * at the source (farm.excellentChance / farm.optionChance; a boss kill inside the star time forces Excellent). So a drop
 * that needs Excellent and k given options has chance E x O^k, and (1 / pool size) x E x O^k per item of its source:
 * `perfectRoll`. A base cannot be chosen, only its source: see farmPriorities for what to play or craft.
 *
 * @param {object} plan
 * @param {{limit?:number}} [opts]
 * @returns {Array<{itemId:string,name:string,slot:string,expectedGain:number,beatChance:number,expectedGainNow:number,
 *           beatChanceNow:number,gapToIdeal:number,keepOptions:string[],usedBy:string[],byPurpose:object[],farm:object|null,
 *           dropsPerBetterItem:number,expectedGainPerRun:number,beatChancePerRun:number,runsPerBetterItem:number,
 *           perfectRoll:object,optionQuirk:(string|null),reason:string}>}
 *          expectedGain / beatChance are per drop OF THIS BASE; ...PerRun multiply by farm.dropsPerRun (items per run of the
 *          source x 1 / pool size). perfectRoll = { options, perDropOfBase, perSourceDrop, oneInSourceDrops, allOptions: {...} }
 *
 * Scenarios: the row's own numbers are for the plan's evolution state ('runEnd' by default). `byScenario` holds them for both
 * long-term scenarios; `robustScore` = the smaller expected gain + SINGLE_SCENARIO_CREDIT x the rest, and the list is ranked
 * by it; `robust` = good in both; `serves` = 'both' | 'runEnd' | 'unlocked-all' | 'none'; `scenarioNote` says it in words;
 * `keepOptionsLongTerm` = options worth keeping in either scenario. { scenarios: false } gives the plan's own state only,
 * ranked by expectedGain.
 */
export function huntPriorities(plan, opts = {}) {
  const rows = opts.scenarios === false ? huntRows(plan) : mergedRows(plan, 'hunt:merged', huntRows, r => r.itemId, r => r.expectedGain,
    r => ({ expectedGain: r.expectedGain, beatChance: r.beatChance, expectedGainNow: r.expectedGainNow, gapToIdeal: r.gapToIdeal, expectedGainPerRun: r.expectedGainPerRun, keepOptions: r.keepOptions, usedByNames: r.usedByNames }),
    (r, other) => { r.keepOptionsLongTerm = [...new Set([...r.keepOptions, ...(other?.keepOptions ?? [])])]; });
  return opts.limit ? rows.slice(0, opts.limit) : rows;
}

// Rows of a long-term list for this plan's own evolution state and for the other long-term scenario, merged: every row keeps
// its own numbers and gains byScenario, robustScore, robust, serves and scenarioNote; rows that pay in both scenarios rank first.
function mergedRows(plan, cacheKey, rawRows, idOf, valueOf, pick, extra) {
  let rows = plan.cache.get(cacheKey);
  if (rows) return rows;
  const own = rawRows(plan), otherState = otherScenario(plan), twin = scenarioPlan(plan, otherState);
  const theirs = new Map((twin === plan ? own : rawRows(twin)).map(r => [idOf(r), r]));
  rows = own.map(r => {
    const o = theirs.get(idOf(r)) ?? null;
    const a = valueOf(r), b = o ? valueOf(o) : 0;
    const rb = robustness(plan, a, b);
    const row = { ...r, byScenario: { [plan.evolutionState]: pick(r), [otherState]: o ? pick(o) : null }, ...rb, scenarioNote: servesText(plan, rb.serves) };
    if (extra) extra(row, o);
    return row;
  });
  rows.sort((x, y) => y.robustScore - x.robustScore || valueOf(y) - valueOf(x));
  plan.cache.set(cacheKey, rows);
  return rows;
}

function huntRows(plan) {
  const key = 'hunt';
  let rows = plan.cache.get(key);
  if (!rows) {
    const fallback = dropOdds(plan.ctx, plan.armory.loadouts[0]?.items ?? []);
    rows = [];
    for (const base of plan.bases) {
      if (base.isKey || !base.usable) continue;
      const act = plan.activities.find(a => a.id === base.farm?.activityId);
      const odds = act?.odds ?? fallback;
      const row = { itemId: base.id, name: base.name, slot: base.slot, expectedGain: 0, beatChance: 0, expectedGainNow: 0, beatChanceNow: 0, gapToIdeal: 0, byPurpose: [], usedBy: [], keepOptions: [], farm: base.farm, maxLevel: base.maxLevel };
      const keep = new Map();
      for (const p of plan.purposes) {
        const w = plan.weights[p.key] ?? 0;
        if (!(w > 0)) continue;
        // A 'best dimension' purpose is judged where the owned set plays and where the gear should aim (aimDimension); the
        // better of the two counts: a drop is worth keeping when it improves the set in use or builds the target set.
        let d = dropValue(plan, p, base, odds), aimed = false;
        if (p.dimension === 'best') {
          const aim = aimDimension(plan, p);
          if (aim !== d.dimension && aim !== 'best') { const d2 = dropValue(plan, p, base, odds, aim); if (d2.gainPotential > d.gainPotential * (1 + EPS)) { d = d2; aimed = true; } }
        }
        row.expectedGain += w * d.gainPotential; row.beatChance += w * d.beatPotential;
        row.expectedGainNow += w * d.gainNow; row.beatChanceNow += w * d.beatNow; row.gapToIdeal += w * d.idealGap;
        if (d.idealGap > 1e-9 || d.gainPotential > 0) {
          row.byPurpose.push({ purpose: p.key, label: p.label, weight: w, beatChance: d.beatPotential, expectedGain: d.gainPotential, beatChanceNow: d.beatNow, expectedGainNow: d.gainNow, gapToIdeal: d.idealGap, dimension: d.dimension, forTargetSet: aimed, relevantOptions: d.relevantOptions ?? [],
            perfectChance: odds.excellentChance * odds.optionChance ** (d.relevantCount ?? 0) });
          for (const id of p.loadouts) if (!row.usedBy.includes(id)) row.usedBy.push(id);
          // options that make a drop of this base worth keeping for this purpose (weighted by the gap they help close)
          for (const t of d.relevantOptions ?? []) keep.set(t, (keep.get(t) ?? 0) + w * Math.max(d.idealGap, 1e-6));
        }
      }
      row.keepOptions = [...keep].sort((a, b) => b[1] - a[1]).map(([t]) => t);
      row.usedByNames = row.usedBy.map(id => plan.loadouts.find(l => l.id === id)?.name ?? id);
      row.dropsPerBetterItem = row.beatChance > 0 ? 1 / row.beatChance : Infinity;
      // per run of the source: the base is one of `poolSize`, and a run gives `itemsPerRun` items on average
      const perRun = base.farm?.dropsPerRun ?? 0;
      row.expectedGainPerRun = row.expectedGain * perRun; row.expectedGainNowPerRun = row.expectedGainNow * perRun;
      row.beatChancePerRun = row.beatChance * perRun; row.runsPerBetterItem = row.beatChancePerRun > 0 ? 1 / row.beatChancePerRun : Infinity;
      // perfect-roll odds: Excellent with every option some purpose of yours uses (k), and with every option of the base (n)
      const E = odds.excellentChance, O = odds.optionChance, pool = base.farm?.poolSize ?? 1, k = row.keepOptions.length, n = base.optionCount;
      const odd = (kk) => { const per = E * O ** kk; return { options: kk, perDropOfBase: per, perSourceDrop: per / pool, oneInSourceDrops: per > 0 ? pool / per : Infinity }; };
      row.perfectRoll = { ...odd(k), excellentChance: E, optionChance: O, poolSize: pool, allOptions: odd(n), formula: '(1 / pool size) x Excellent chance x option chance ^ options needed' };
      row.optionQuirk = base.sameType.length
        ? `The game saves options by effect type and reloads the first match: of ${base.sameType.map(g => g.map(i => lineName(idealOf(plan, base).possibleOptions[i].text)).join(' / ')).join('; ')} the later one only lasts across a restart together with the earlier one (${SAME_TYPE_OPTION_RULE}).`
        : null;
      row.reason = row.expectedGain > 0
        ? `${pct(row.expectedGain)} expected per drop (a better roll than you own in ${pct(row.beatChance).replace('+', '')} of drops); look for ${row.keepOptions.slice(0, 3).join(', ') || 'Excellent'}`
        : row.gapToIdeal > 1e-9 ? 'a perfect roll would beat what you own, but an ordinary drop will not' : 'nothing to gain: you own the best this base can be for your loadouts';
      rows.push(row);
    }
    rows.sort((a, b) => b.expectedGain - a.expectedGain || b.gapToIdeal - a.gapToIdeal || slotRank(a.slot) - slotRank(b.slot));
    plan.cache.set(key, rows);
  }
  return rows;
}

/**
 * What to play or craft for better Armory items: the player cannot pick a base, only a source, and every source rolls one
 * equipment type from a fixed pool (uniformly). For each source: the chance of an item per run, and the expected improvement
 * of that slot per run = items per run x mean over the pool of huntPriorities' expected gain per drop.
 *
 * A "run" is one completed Bonus Stage, one Chest Hunt, one finished climb or Grapple Run, one boss kill or one craft; the
 * rows are not per hour. `available` is false when the source needs something first (a Dark Divinity, materials): `requires`
 * says what. Like the hunt list, every row carries `byScenario`, `robustScore`, `robust`, `serves` and `scenarioNote`, and the
 * list is ranked by `robustScore` of the expected gain per run ({ scenarios: false }: the plan's own state only).
 *
 * @param {object} plan
 * @param {{limit?:number, availableOnly?:boolean}} [opts]
 * @returns {Array<{id:string,kind:('minigame'|'boss'|'craft'),label:string,slot:string,runUnit:string,chancePerRun:number,itemsPerRun:number,
 *           expectedGainPerRun:number,expectedGainPerDrop:number,expectedGainNowPerRun:number,beatChancePerRun:number,runsPerBetterItem:number,
 *           bases:object[],available:boolean,requires:(string|null),recipe:(object|null),divinities:object[],loadoutId:string,
 *           excellentChance:number,optionChance:number,note:string,text:string}>}
 */
export function farmPriorities(plan, opts = {}) {
  const rows = opts.scenarios === false ? farmRows(plan) : mergedRows(plan, 'farm:merged', farmRows, r => r.id, r => r.expectedGainPerRun,
    r => ({ expectedGainPerRun: r.expectedGainPerRun, expectedGainPerDrop: r.expectedGainPerDrop, beatChancePerRun: r.beatChancePerRun, runsPerBetterItem: r.runsPerBetterItem, bestBase: r.bestBase }));
  const list = opts.availableOnly ? rows.filter(r => r.available) : rows;
  return opts.limit ? list.slice(0, opts.limit) : list;
}

function farmRows(plan) {
  const key = 'farm';
  let rows = plan.cache.get(key);
  if (!rows) {
    const hunt = new Map(huntRows(plan).map(h => [h.itemId, h]));
    rows = plan.activities.map(a => {
      const bases = a.pool.map(b => {
        const h = hunt.get(b.itemId);
        return { itemId: b.itemId, name: b.name, usable: !!h, expectedGain: h?.expectedGain ?? 0, beatChance: h?.beatChance ?? 0, expectedGainNow: h?.expectedGainNow ?? 0,
          gapToIdeal: h?.gapToIdeal ?? 0, keepOptions: h?.keepOptions ?? [], perfectRoll: h?.perfectRoll ?? null, usedByNames: h?.usedByNames ?? [] };
      });
      const mean = f => bases.reduce((x, b) => x + f(b), 0) / (bases.length || 1);
      const perDrop = mean(b => b.expectedGain), beat = mean(b => b.beatChance);
      const { odds, ...pub } = a;
      const best = [...bases].sort((x, y) => y.expectedGain - x.expectedGain)[0];
      const row = {
        ...pub, bases,
        expectedGainPerDrop: perDrop, beatChancePerDrop: beat,
        expectedGainPerRun: perDrop * a.itemsPerRun, expectedGainNowPerRun: mean(b => b.expectedGainNow) * a.itemsPerRun,
        beatChancePerRun: beat * a.itemsPerRun, runsPerBetterItem: beat * a.itemsPerRun > 0 ? 1 / (beat * a.itemsPerRun) : Infinity,
        bestBase: best ? best.name : null,
      };
      row.text = perDrop > 0
        ? `${a.label}: ${pct(row.expectedGainPerRun)} to your ${a.slot} slot per ${a.runUnit} (${fmt(a.itemsPerRun, 2)} item${a.itemsPerRun === 1 ? '' : 's'} per run, a better ${a.slot} than you own once in about ${fmt(row.runsPerBetterItem, 0)} runs)${a.available ? '' : `; first ${a.requires}`}`
        : `${a.label}: nothing to gain for your ${a.slot} slot`;
      return row;
    });
    rows.sort((x, y) => y.expectedGainPerRun - x.expectedGainPerRun || y.expectedGainPerDrop - x.expectedGainPerDrop || x.label.localeCompare(y.label));
    plan.cache.set(key, rows);
  }
  return rows;
}

// ───────────────────────────── what to upgrade ─────────────────────────────

/**
 * Divinity Points and materials of the next upgrade of an item (null when it cannot be upgraded), and whether the player
 * has them. Game code (PopupSmithy.SelectItem / UpgradeSelectedItem, read directly): +L to +L+1 costs 80 + 20 x L Divinity
 * Points; from L >= 6 also 4 Spirit Boost, from L >= 9 also 4 Dragon Scale, from L >= 12 also 3 Simurgh Feather.
 * A key item pays the requirements of its next tier from the game data.
 * @returns {{divinityPoints:number, divinityPointsLeft:(number|null), materials:Array<{material:string,amount:number,have:(number|null),met:(boolean|null)}>,
 *           toLevel:number, kind:('level'|'tier'), affordable:(boolean|null), missing:string[]}|null}
 *          have / met / affordable are null when the account state could not be read; Divinity Points left = the pool minus
 *          what active Divinities hold
 */
export function upgradeCost(plan, item) {
  const base = plan.bases.find(b => b.id === item.itemId);
  if (!base) return null;
  const wm = plan.game.scene?.WeaponsManager?.[0] ?? {};
  const account = plan.account ?? { material: () => null, divinityPointsLeft: null };
  const finish = (divinityPoints, list, toLevel, kind) => {
    const materials = list.map(m => { const have = account.material(m.material); return { material: m.material, amount: m.amount, have, met: have == null ? null : have >= m.amount }; });
    const left = account.divinityPointsLeft;
    const missing = [
      ...(left != null && left < divinityPoints ? [`${fmt(divinityPoints - left)} Divinity Points`] : []),
      ...materials.filter(m => m.met === false).map(m => `${fmt(m.amount - m.have)} ${m.material}`),
    ];
    const known = left != null && materials.every(m => m.met != null);
    return { divinityPoints, divinityPointsLeft: left, materials, toLevel, kind, affordable: known ? missing.length === 0 : null, missing };
  };
  if (item.isKeyItem) {
    const tier = item.tier?.index ?? 0, def = base.def;
    if (tier >= base.maxLevel || !def.upgrades?.[tier]) return null;
    const reqs = def.upgrades[tier].requirements ?? [];
    return finish(reqs.filter(r => r.divinityPoints).reduce((a, r) => a + r.amount, 0),
      reqs.filter(r => !r.divinityPoints).map(r => ({ material: r.material ? plan.game.label(plan.game.get(r.material)) || r.material.name : '?', amount: r.amount })), tier + 1, 'tier');
  }
  if (item.level >= base.maxLevel) return null;
  const L = item.level;
  // divinitiesUpgradeCost + divinitiesCostIncrementPerLevel x L (scene WeaponsManager: 80 and 20)
  return finish((wm.divinitiesUpgradeCost ?? 80) + (wm.divinitiesCostIncrementPerLevel ?? 20) * L,
    UPGRADE_MATERIALS.filter(m => L >= m.fromLevel).map(m => ({ material: m.material, amount: m.amount })), L + 1, 'level');
}

/**
 * Which owned items to upgrade: the gain of one more level (key items: one more tier) for the purpose of every loadout
 * that uses the item, against its price in Divinity Points. The same item often sits in several loadouts: the gains are
 * added with the purpose weights (plan.weights). Items of the best owned sets that are not in a loadout yet are included.
 *
 * @param {object} plan
 * @param {{limit?:number}} [opts]
 * @returns {Array<{uid:number,name:string,slot:string,level:number,toLevel:number,maxLevel:number,divinityPoints:number,materials:object[],
 *           gain:number,gainPerDivinityPoint:number,byLoadout:object[],atIdeal:boolean,neverWorth:boolean,betterOwned:object|null,reason:string}>}
 *          gain = weighted relative gain of the next level; gainPerDivinityPoint = gain / divinityPoints.
 *          Like the hunt list: `byScenario`, `robustScore` (of the gain per Divinity Point), `robust`, `serves`, `scenarioNote`;
 *          ranked by `robustScore` ({ scenarios: false }: the plan's own state only, ranked by gainPerDivinityPoint)
 */
export function upgradePriorities(plan, opts = {}) {
  const rows = opts.scenarios === false ? upgradeRows(plan) : mergedRows(plan, 'upgrade:merged', upgradeRows, r => r.uid, r => r.gainPerDivinityPoint,
    r => ({ gain: r.gain, gainPerDivinityPoint: r.gainPerDivinityPoint, atIdeal: r.atIdeal, neverWorth: r.neverWorth }));
  return opts.limit ? rows.slice(0, opts.limit) : rows;
}

function upgradeRows(plan) {
  const key = 'upgrade';
  let rows = plan.cache.get(key);
  if (!rows) {
    // every (item, set it sits in, purpose): the loadouts themselves, and the best owned set of each purpose
    const uses = new Map();
    const use = (it, entry) => { if (!uses.has(it.uid)) uses.set(it.uid, { item: it, entries: [] }); uses.get(it.uid).entries.push(entry); };
    for (const lo of plan.loadouts) for (const it of lo.items) use(it, { loadout: lo.id, name: lo.name, purpose: lo.purpose, items: lo.items });
    for (const p of plan.purposes) for (const it of optimum(plan, p).items) {
      if (!uses.get(it.uid)?.entries.some(e => e.purpose.key === p.key)) use(it, { loadout: null, name: `best set for ${p.label}`, purpose: p, items: optimum(plan, p).items });
    }
    rows = [];
    for (const { item, entries } of uses.values()) {
      const base = plan.bases.find(b => b.id === item.itemId);
      if (!base) continue;
      const cost = upgradeCost(plan, item);
      const up = cost ? (item.isKeyItem ? variant(plan, base, cost.toLevel, false, []) : ownedAtLevel(plan, item, cost.toLevel)) : null;
      const byPurpose = new Map(), byLoadout = [];
      let atIdeal = true, neverWorth = true, betterOwned = null;
      for (const e of entries) {
        const p = e.purpose, s0 = score(plan, e.items, p);
        const rest = e.items.filter(i => i.slot !== item.slot);
        const gain = up && s0 > 0 ? score(plan, [...rest, up], p) / s0 - 1 : 0;
        byLoadout.push({ loadout: e.loadout, name: e.name, purpose: p.key, label: p.label, gain });
        byPurpose.set(p.key, Math.max(byPurpose.get(p.key) ?? 0, gain));
        // at its ideal: taken to the top level it equals the best item that can exist in this slot for this purpose
        const a = slotAnalysis(plan, p, e.items, item.slot);
        const top = item.isKeyItem ? variant(plan, base, base.maxLevel, false, []) : ownedAtLevel(plan, item, Math.max(item.level, base.maxLevel));
        const sTop = score(plan, [...rest, top], p);
        if (sTop < a.score.ideal * (1 - 1e-9)) atIdeal = false;
        // never worth it: another owned item of the slot, taken to ITS top level, beats this one at its top level
        let rival = null, sRival = sTop;
        for (const o of plan.armory.items) {
          if (o.slot !== item.slot || o === item || o.meetsRequirement === false) continue;
          const ob = plan.bases.find(b => b.id === o.itemId);
          const oTop = o.isKeyItem ? o : ownedAtLevel(plan, o, Math.max(o.level, ob?.maxLevel ?? o.level));
          const v = score(plan, [...rest, oTop], p);
          if (v > sRival * (1 + 1e-9)) { rival = o; sRival = v; }
        }
        if (!rival) neverWorth = false; else if (!betterOwned) betterOwned = brief(rival);
      }
      let gain = 0;
      for (const [k, g] of byPurpose) gain += (plan.weights[k] ?? 0) * g;
      const dp = cost?.divinityPoints ?? 0;
      rows.push({
        uid: item.uid, name: item.name, slot: item.slot, level: item.isKeyItem ? item.tier?.index ?? 0 : item.level, excellent: item.excellent, isKeyItem: item.isKeyItem,
        toLevel: cost?.toLevel ?? null, maxLevel: base.maxLevel, levelReason: base.levelReason,
        divinityPoints: cost ? dp : null, materials: cost?.materials ?? [], affordable: cost?.affordable ?? null, missing: cost?.missing ?? [],
        gain, gainPerDivinityPoint: cost && dp > 0 ? gain / dp : 0,
        byLoadout, atIdeal, neverWorth: neverWorth && entries.length > 0, betterOwned: neverWorth ? betterOwned : null,
        reason: !cost ? `cannot be upgraded further (${base.levelReason})`
          : neverWorth ? `not worth upgrading: ${betterOwned ? `${betterOwned.name} would be better at its top level` : 'a better item is owned'}`
          : `${pct(gain)} for ${fmt(dp)} Divinity Points${cost.materials.length ? ` + ${cost.materials.map(m => `${m.amount} ${m.material}`).join(', ')}` : ''}${cost.affordable === false ? ` (you lack ${cost.missing.join(', ')})` : ''}${atIdeal ? '; this roll is already the ideal one' : ''}`,
      });
    }
    rows.sort((a, b) => b.gainPerDivinityPoint - a.gainPerDivinityPoint || b.gain - a.gain || a.uid - b.uid);
    plan.cache.set(key, rows);
  }
  return rows;
}

/**
 * The whole Armory plan in one call: loadout reports, hunt list and upgrade list.
 * @param {object} game @param {object} save @param {object} [opts] see buildPlan
 * @returns {{plan:object, purposes:object[], loadouts:object[], hunt:object[], farm:object[], upgrades:object[], dropOdds:object, notes:string[]}}
 */
export function armoryPlan(game, save, opts = {}) {
  const plan = buildPlan(game, save, opts);
  return {
    plan, purposes: loadoutPurposes(plan), loadouts: loadoutReport(plan), hunt: huntPriorities(plan), farm: farmPriorities(plan), upgrades: upgradePriorities(plan),
    dropOdds: dropOdds(plan.ctx, plan.armory.loadouts[0]?.items ?? []), notes: plan.notes, metrics: ALL_METRICS,
    evolutionState: plan.evolutionState, scenarios: scenarioSummary(plan),
  };
}
