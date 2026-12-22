// Armory optimizer: the best loadout from the player's inventory, a ranking of the saved loadouts, a list of items to break.
// Pure ES module, no dependencies. All results are RELATIVE (see sources.js): ratios matter, absolute values do not.

import { metricScore, evaluateLoadout, metricLabel, METRICS } from './sources.js';
import { ARMORY_SLOT_ORDER, EXCELLENT_MULTIPLIER, itemsBySlot } from './armory.js';
import { fmt, pct } from '../core/game.js';

/**
 * @typedef {('rage'|'offline'|'chest'|Object<string,number>)} Metric
 *   a source name, or a mix of weights such as { rage: 2, offline: 1 } (geometric mean of the Armory multipliers, see metricScore)
 */
/**
 * @typedef {Object} OptimizeOptions
 * @property {Metric} [metric='rage']
 * @property {('best'|string)} [dimension='best']  'best' = the best allowed dimension, or a dimension key (e.g. 'frozen_fields')
 * @property {Object<string,(number|null|'current')>} [locked]  slot -> uid of the item that must stay; 'current' = the one in
 *           the reference loadout; null = an empty slot. Slots missing from this map are free.
 * @property {Array} [current]        reference loadout (default: the items with equipped: true)
 * @property {Array<Array>} [starts]  extra starting points (e.g. saved loadouts: loadout.items)
 * @property {number} [randomStarts=4] random starting points (deterministic, from `seed`)
 * @property {number} [seed=1]
 * @property {boolean} [pairMoves=true] after convergence also try swaps in two slots at once
 * @property {boolean} [compat]        sheet-compatible mode (default: ctx.compat)
 * @property {boolean} [onlyUnlocked]  overrides ctx.assumptions.onlyUnlockedDimensions
 * @property {string[]} [targetDimensions]  for dimension: 'best': the dimensions tried as separate targets (default: every
 *           allowed dimension). A shorter list is faster; the run with the real target is always made.
 */
/**
 * @typedef {Object} SlotExplanation
 * @property {string} slot
 * @property {boolean} locked
 * @property {boolean} changed
 * @property {{uid:number,name:string,level:number,excellent:boolean,isKeyItem:boolean}|null} current
 * @property {{uid:number,name:string,level:number,excellent:boolean,isKeyItem:boolean}|null} chosen
 * @property {number} gainAlone        gain from this swap alone in the current loadout (0.05 = +5%)
 * @property {number} lossIfReverted   loss if the optimal loadout kept the current item in this slot
 * @property {string[]} lines          stat lines of the chosen item that count for this metric
 * @property {Array<{uid:number,name:string,ratio:number}>} alternatives  the next best items of this slot (ratio to the chosen one)
 * @property {string} reason           one English sentence
 */
/**
 * @typedef {Object} OptimizeResult
 * @property {true} relative
 * @property {Metric} metric
 * @property {string} dimension        what was asked for ('best' or a key)
 * @property {(string|Object<string,string>|null)} bestDimension  the dimension the loadout scores in (for a mix: per source)
 * @property {number} score
 * @property {Array} items             chosen items in slot order
 * @property {number[]} uids
 * @property {Object<string,object>} bySlot
 * @property {{items:Array,uids:number[],score:number,bestDimension:*}} current
 * @property {number} gain             score / current.score - 1
 * @property {number} changes          how many slots change
 * @property {SlotExplanation[]} perSlot
 * @property {number} evaluations
 */

// Ties: a swap must beat the current score by more than floating-point noise, otherwise what is there stays.
const EPS = 1e-12;

// Categories that affect each source (for explanations and for the 'souls' scope of scrapCandidates). 'type:' / 'map:' are prefixes.
// Following the game code (sources.js, C5 and C6): Giants spawn counts for Rage Mode, and a Chest Hunt soul token is
// multiplied by the critical yield, the in-game slay list and the Bow souls list.
const RELEVANT_CATEGORIES = {
  rage: ['soul', 'inGame', 'critical', 'critChance', 'achSoul', 'giants', 'enemySpawn', 'giantsSpawn', 'rageSouls', 'swordDamage', 'type:', 'map:'],
  offline: ['soul', 'critical', 'critChance', 'achSoul', 'offlineSoul', 'giants', 'swordDamage', 'bowDamageGiants', 'bowDamageSmall', 'type:', 'map:'],
  chest: ['soul', 'achSoul', 'chSouls', 'critical', 'inGame', 'bowSouls', 'map:'],
};
const metricsOf = metric => (typeof metric === 'string' ? [metric] : Object.entries(metric).filter(([, w]) => w > 0).map(([k]) => k));
const lineMatters = (line, metrics) => line.categories.some(c => metrics.some(m => (RELEVANT_CATEGORIES[m] ?? []).some(r => (r.endsWith(':') ? c.startsWith(r) : c === r))));

const slotRank = s => { const i = ARMORY_SLOT_ORDER.indexOf(s); return i < 0 ? 99 : i; };
const brief = it => (it ? { uid: it.uid, name: it.name, level: it.level, excellent: it.excellent, isKeyItem: it.isKeyItem } : null);
const itemLabel = it => (it ? `${it.name}${it.isKeyItem ? '' : ` +${it.level}${it.excellent ? ' Excellent' : ''}`}` : 'empty slot');

// A small deterministic generator (mulberry32), so that an optimization run is repeatable.
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function bestDimensionOf(items, ctx, metric, opts) {
  const ev = evaluateLoadout(items, ctx, { compat: opts.compat });
  const only = opts.onlyUnlocked ?? ctx.assumptions?.onlyUnlockedDimensions ?? false;
  const dims = ctx.dimensions.filter(d => !only || d.unlocked);
  const pick = m => {
    if (opts.dimension && opts.dimension !== 'best') return opts.dimension;
    let best = null, s = -Infinity;
    for (const d of dims.length ? dims : ctx.dimensions) { const v = ev.dimensions[d.key]?.[m]; if (v > s) { s = v; best = d.key; } }
    return best;
  };
  if (typeof metric === 'string') return pick(metric);
  return Object.fromEntries(metricsOf(metric).map(m => [m, pick(m)]));
}

/**
 * The best item for every slot from the player's inventory.
 *
 * One item per slot; a key item and a regular item of the same slot exclude each other (they are candidates of the same slot).
 * Slots are not fully independent (summed categories, min() gates, the choice of the best dimension), therefore:
 *   1. coordinate ascent (slot by slot, until convergence) from several starts: the current loadout, a greedy start,
 *      the given loadouts, random starts;
 *   2. for dimension: 'best' a separate run with each dimension as the target (with a fixed dimension the function is
 *      almost a product over the slots) plus a run with the real target;
 *   3. polishing: swaps in two slots at once.
 * The test (tests/optimizer.test.mjs) compares the result with an exhaustive search on a reduced candidate set.
 *
 * @param {Array} items  the whole inventory (ArmoryItem from resolveArmory)
 * @param {object} ctx   context from buildContext / sheetContext
 * @param {OptimizeOptions} [opts]
 * @returns {OptimizeResult}
 */
export function optimizeLoadout(items, ctx, opts = {}) {
  const metric = opts.metric ?? 'rage', dimension = opts.dimension ?? 'best';
  const usable = items.filter(it => it && it.slot && !it.unknown);
  const currentItems = opts.current ?? usable.filter(it => it.equipped);
  const current = itemsBySlot(currentItems);
  const slots = [...new Set([...usable.map(it => it.slot), ...Object.keys(current)])].sort((a, b) => slotRank(a) - slotRank(b));
  const byUid = new Map(usable.map(it => [it.uid, it]));
  const locked = opts.locked ?? {};
  const candidates = {}, isLocked = {};
  for (const s of slots) {
    if (s in locked) {
      const want = locked[s];
      const fixed = want === 'current' ? current[s] ?? null : want == null ? null : byUid.get(want) ?? null;
      if (want != null && want !== 'current' && !fixed) throw new Error(`optimizeLoadout: the locked slot ${s} points to a missing uid ${want}`);
      if (fixed && fixed.slot !== s) throw new Error(`optimizeLoadout: item uid ${fixed.uid} does not fit the ${s} slot`);
      candidates[s] = [fixed]; isLocked[s] = true;
    } else {
      candidates[s] = usable.filter(it => it.slot === s); isLocked[s] = false;
      if (!candidates[s].length) candidates[s] = [null];
    }
  }
  const free = slots.filter(s => !isLocked[s]);
  const scoreOpts = { compat: opts.compat, onlyUnlocked: opts.onlyUnlocked };
  let evaluations = 0;
  const makeScorer = dim => {
    const cache = new Map();
    return assign => {
      let key = '';
      for (const s of slots) key += (assign[s]?.uid ?? '-') + ',';
      let v = cache.get(key);
      if (v === undefined) {
        evaluations++;
        const list = [];
        for (const s of slots) if (assign[s]) list.push(assign[s]);
        v = metricScore(list, ctx, metric, { ...scoreOpts, dimension: dim });
        cache.set(key, v);
      }
      return v;
    };
  };
  const ascend = (start, scorer) => {
    let cur = { ...start }, best = scorer(cur);
    for (let pass = 0, improved = true; improved && pass < 30; pass++) {
      improved = false;
      for (const s of free) {
        let pick = cur[s], pickScore = best;
        for (const cand of candidates[s]) {
          if (cand === cur[s]) continue;
          const v = scorer({ ...cur, [s]: cand });
          if (v > pickScore * (1 + EPS)) { pick = cand; pickScore = v; }
        }
        if (pick !== cur[s]) { cur = { ...cur, [s]: pick }; best = pickScore; improved = true; }
      }
    }
    return { assign: cur, score: best };
  };
  const pairPolish = (res, scorer) => {
    let { assign: cur, score: best } = res;
    for (let round = 0, improved = true; improved && round < 5; round++) {
      improved = false;
      for (let i = 0; i < free.length; i++) for (let j = i + 1; j < free.length; j++) {
        const a = free[i], b = free[j];
        for (const ca of candidates[a]) { if (ca === cur[a]) continue;
          for (const cb of candidates[b]) { if (cb === cur[b]) continue;
            const v = scorer({ ...cur, [a]: ca, [b]: cb });
            if (v > best * (1 + EPS)) { cur = { ...cur, [a]: ca, [b]: cb }; best = v; improved = true; }
          }
        }
      }
      if (improved) ({ assign: cur, score: best } = ascend(cur, scorer));
    }
    return { assign: cur, score: best };
  };

  // Starting points. Locked slots always hold their item.
  const withLocks = assign => { const out = {}; for (const s of slots) out[s] = isLocked[s] ? candidates[s][0] : assign[s] && candidates[s].includes(assign[s]) ? assign[s] : candidates[s][0]; return out; };
  const base = withLocks(current);
  const finalScorer = makeScorer(dimension);
  const starts = [base];
  { // greedy start: in every slot the item that is best with the rest of the reference loadout
    const g = { ...base };
    for (const s of free) { let pick = base[s], ps = finalScorer(base); for (const c of candidates[s]) { const v = finalScorer({ ...base, [s]: c }); if (v > ps * (1 + EPS)) { pick = c; ps = v; } } g[s] = pick; }
    starts.push(g);
  }
  for (const st of opts.starts ?? []) starts.push(withLocks(itemsBySlot(st)));
  const rand = rng(opts.seed ?? 1);
  for (let k = 0; k < (opts.randomStarts ?? 4); k++) { const r = {}; for (const s of slots) r[s] = candidates[s][Math.floor(rand() * candidates[s].length)]; starts.push(r); }

  const only = opts.onlyUnlocked ?? ctx.assumptions?.onlyUnlockedDimensions ?? false;
  const dimKeys = (ctx.dimensions.filter(d => !only || d.unlocked).length ? ctx.dimensions.filter(d => !only || d.unlocked) : ctx.dimensions).map(d => d.key);
  const targets = dimension === 'best' ? [...(opts.targetDimensions ? dimKeys.filter(k => opts.targetDimensions.includes(k)) : dimKeys), 'best'] : [dimension];
  let pool = [];
  for (const t of targets) {
    const scorer = t === dimension ? finalScorer : makeScorer(t);
    for (const st of starts) pool.push(ascend(st, scorer).assign);
  }
  // Score every loadout found with the real target, then polish the best ones.
  const changesOf = assign => slots.reduce((n, s) => n + (assign[s] !== base[s] ? 1 : 0), 0);
  const better = (x, y) => x.score > y.score * (1 + EPS) || (x.score >= y.score * (1 - EPS) && changesOf(x.assign) < changesOf(y.assign));
  const seen = new Set();
  pool = pool.map(a => ({ assign: a, score: finalScorer(a) })).filter(r => { const k = slots.map(s => r.assign[s]?.uid ?? '-').join(); if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((x, y) => y.score - x.score);
  let best = { assign: base, score: finalScorer(base) };
  for (const r of pool.slice(0, 4)) {
    let res = ascend(r.assign, finalScorer);
    if (opts.pairMoves ?? true) res = pairPolish(res, finalScorer);
    if (better(res, best)) best = res;
  }
  // A tie with the current loadout in slots that do not matter: go back to the current items, so that no empty swaps are proposed.
  for (const s of free) {
    if (best.assign[s] === base[s]) continue;
    const reverted = { ...best.assign, [s]: base[s] };
    if (finalScorer(reverted) >= best.score * (1 - EPS)) best = { assign: reverted, score: finalScorer(reverted) };
  }

  const baseScore = finalScorer(base);
  const chosen = slots.map(s => best.assign[s]).filter(Boolean);
  const names = metricsOf(metric);
  const perSlot = slots.map(s => {
    const cur = base[s] ?? null, ch = best.assign[s] ?? null, changed = cur !== ch;
    const alone = changed ? finalScorer({ ...base, [s]: ch }) : baseScore;
    const reverted = changed ? finalScorer({ ...best.assign, [s]: cur }) : best.score;
    const alternatives = isLocked[s] ? [] : candidates[s].filter(c => c && c !== ch)
      .map(c => ({ uid: c.uid, name: c.name, ratio: best.score > 0 ? finalScorer({ ...best.assign, [s]: c }) / best.score : 0 }))
      .sort((x, y) => y.ratio - x.ratio).slice(0, 3);
    const lines = ch ? ch.stats.filter(l => lineMatters(l, names)).map(l => l.text) : [];
    const gainAlone = baseScore > 0 ? alone / baseScore - 1 : 0, lossIfReverted = best.score > 0 ? 1 - reverted / best.score : 0;
    const reason = isLocked[s] ? `locked: ${itemLabel(ch)}`
      : !changed ? `keep ${itemLabel(ch)}${lines.length ? '' : ' (no item of this slot affects this result)'}`
      : `${itemLabel(ch)} instead of ${itemLabel(cur)}: ${pct(lossIfReverted > 0 ? 1 / (1 - lossIfReverted) - 1 : 0)} in the optimal loadout, ${pct(gainAlone)} as the only change${lines.length ? ` (${lines.join(', ')})` : ''}`;
    return { slot: s, locked: isLocked[s], changed, current: brief(cur), chosen: brief(ch), gainAlone, lossIfReverted, lines, alternatives, reason };
  });
  const baseItems = slots.map(s => base[s]).filter(Boolean);
  return {
    relative: true, metric, metricLabel: metricLabel(metric), dimension,
    bestDimension: bestDimensionOf(chosen, ctx, metric, { ...scoreOpts, dimension }),
    score: best.score, items: chosen, uids: chosen.map(i => i.uid), bySlot: Object.fromEntries(slots.map(s => [s, best.assign[s] ?? null])),
    current: { items: baseItems, uids: baseItems.map(i => i.uid), score: baseScore, bestDimension: bestDimensionOf(baseItems, ctx, metric, { ...scoreOpts, dimension }) },
    gain: baseScore > 0 ? best.score / baseScore - 1 : NaN,
    changes: perSlot.filter(p => p.changed).length, perSlot, evaluations,
  };
}

/**
 * Exhaustive search over every combination (one item from each slot). For tests and small sets.
 * @param {Object<string,Array>} candidatesBySlot  slot -> list of items (null = the slot may stay empty)
 * @param {object} ctx
 * @param {{metric?:Metric, dimension?:string, compat?:boolean, onlyUnlocked?:boolean, maxCombinations?:number}} [opts]
 * @returns {{score:number, items:Array, uids:number[], combinations:number}}
 */
export function exhaustiveSearch(candidatesBySlot, ctx, opts = {}) {
  const slots = Object.keys(candidatesBySlot).sort((a, b) => slotRank(a) - slotRank(b));
  const lists = slots.map(s => (candidatesBySlot[s].length ? candidatesBySlot[s] : [null]));
  const combinations = lists.reduce((n, l) => n * l.length, 1);
  if (combinations > (opts.maxCombinations ?? 300000)) throw new Error(`exhaustiveSearch: ${fmt(combinations)} combinations is too many`);
  const metric = opts.metric ?? 'rage';
  const sOpts = { compat: opts.compat, onlyUnlocked: opts.onlyUnlocked, dimension: opts.dimension ?? 'best' };
  let best = { score: -Infinity, items: [] };
  const idx = lists.map(() => 0);
  for (;;) {
    const set = [];
    for (let k = 0; k < lists.length; k++) { const it = lists[k][idx[k]]; if (it) set.push(it); }
    const v = metricScore(set, ctx, metric, sOpts);
    if (v > best.score) best = { score: v, items: set };
    let k = 0;
    while (k < idx.length && ++idx[k] === lists[k].length) idx[k++] = 0;
    if (k === idx.length) break;
  }
  return { score: best.score, items: best.items, uids: best.items.map(i => i.uid), combinations };
}

// ───────────────────────────── items to break ─────────────────────────────

const lineKey = l => `${l.benefitKey}|${l.enemyType ?? ''}|${l.map ?? ''}|${l.equipment ?? ''}`;
const TOL = 1e-9;

/**
 * Items that are safe to break: dominated by another owned item of the same slot, or exact duplicates.
 *
 * B dominates A when (all at once):
 *   - same slot, both are regular items (key items are neither candidates nor dominators), neither is `ambiguous`;
 *   - for every stat line of A that counts, B has a line of the same effect (and type / dimension) whose value is >= now
 *     AND whose growth per level is >= (base x Excellent), and the level of B >= the level of A: B is no worse now and
 *     after any equal levelling of both;
 *   - the skills of A (e.g. the Bow shots) are a subset of the skills of B;
 *   - B is strictly better in at least one line that counts (or has an extra one).
 * Never listed: an equipped item, an item used by any loadout (custom or automatic), a key item, an item with
 * ambiguous options. When in doubt the item stays.
 *
 * Which lines count (opts.scope):
 *   'all'   (default) - every line of the item, including coins, gems, Bonus Stage: the most careful;
 *   'souls' - only lines that count for Rage Mode / offline / Chest Hunt: more candidates, but it can point at an item
 *             that is good for coins.
 *
 * @param {Array} items  the whole inventory (ArmoryItem)
 * @param {Array} [loadouts]  loadouts from resolveArmory (each with a `uids` field)
 * @param {object} [ctx]  not used by the dominance rules (they do not depend on the account); kept in the signature
 * @param {{scope?:('all'|'souls'), protect?:number[]}} [opts]  protect = extra uids that must not be listed
 * @returns {Array<{uid:number, item:object, kind:('dominated'|'duplicate'), dominatedBy:object, reason:string, better:string[]}>}
 */
export function scrapCandidates(items, loadouts = [], ctx = {}, opts = {}) {
  const scope = opts.scope ?? 'all';
  const protectedUids = new Set(opts.protect ?? []);
  for (const it of items) if (it?.equipped) protectedUids.add(it.uid);
  for (const lo of loadouts ?? []) for (const u of lo.uids ?? []) protectedUids.add(u);
  const counts = l => scope === 'all' || lineMatters(l, METRICS);
  const vector = it => {
    const v = new Map();
    for (const l of it.stats) {
      if (!counts(l)) continue;
      const k = lineKey(l), prev = v.get(k) ?? { now: 0, rate: 0, text: '' };
      v.set(k, { now: prev.now + l.value, rate: prev.rate + l.baseValue * (it.excellent ? EXCELLENT_MULTIPLIER : 1), text: prev.text ? `${prev.text} + ${l.text}` : l.text });
    }
    return v;
  };
  const regular = items.filter(it => it && it.slot && !it.isKeyItem && !it.unknown);
  const info = new Map(regular.map(it => [it.uid, { vec: vector(it), skills: new Set(it.skills.map(s => s.id)) }]));
  // Full signature (every line) for finding duplicates regardless of the scope.
  const signature = it => `${it.itemId}|${it.level}|${it.excellent}|${it.stats.map(l => `${lineKey(l)}=${l.value}`).sort().join(';')}|${it.skills.map(s => s.id).sort().join(',')}`;
  const sig = new Map(regular.map(it => [it.uid, signature(it)]));

  const dominates = (b, a) => {
    if (a === b || a.slot !== b.slot || a.ambiguous || b.ambiguous) return null;
    if (b.level < a.level || (a.excellent && !b.excellent)) return null;
    const va = info.get(a.uid), vb = info.get(b.uid);
    for (const s of va.skills) if (!vb.skills.has(s)) return null;
    const better = [];
    for (const [k, la] of va.vec) {
      const lb = vb.vec.get(k);
      if (!lb || lb.now < la.now - TOL || lb.rate < la.rate - TOL) return null;
      if (lb.now > la.now + TOL) better.push(`${lb.text} (here: ${la.text})`);
    }
    for (const [k, lb] of vb.vec) if (!va.vec.has(k) && lb.now > TOL) better.push(`${lb.text} (here: none)`);
    return better.length ? better : null;
  };

  const found = new Map();
  for (const a of regular) {
    if (protectedUids.has(a.uid) || a.ambiguous) continue;
    // duplicate: an identical copy that stays (protected, or with a lower uid)
    const twin = regular.find(b => b !== a && sig.get(b.uid) === sig.get(a.uid) && !b.ambiguous && (protectedUids.has(b.uid) || b.uid < a.uid));
    if (twin) { found.set(a.uid, { uid: a.uid, item: a, kind: 'duplicate', dominatedBy: twin, better: [] }); continue; }
    let pick = null;
    for (const b of regular) {
      const better = dominates(b, a);
      if (!better) continue;
      // pick the dominator with the largest lead (most better lines); on a tie a protected one / a higher level
      const score = better.length * 100 + (protectedUids.has(b.uid) ? 10 : 0) + b.level;
      if (!pick || score > pick.score) pick = { b, better, score };
    }
    if (pick) found.set(a.uid, { uid: a.uid, item: a, kind: 'dominated', dominatedBy: pick.b, better: pick.better });
  }
  // A dominator that is itself listed is replaced by the one that stays (dominance is transitive).
  for (const e of found.values()) {
    const seen = new Set([e.uid]);
    while (found.has(e.dominatedBy.uid) && !seen.has(e.dominatedBy.uid)) { seen.add(e.dominatedBy.uid); e.dominatedBy = found.get(e.dominatedBy.uid).dominatedBy; }
  }
  return [...found.values()].sort((x, y) => slotRank(x.item.slot) - slotRank(y.item.slot) || x.uid - y.uid).map(e => ({
    ...e,
    reason: e.kind === 'duplicate'
      ? `duplicate: an identical copy, ${itemLabel(e.dominatedBy)} (uid ${e.dominatedBy.uid}), stays`
      : `dominated by ${itemLabel(e.dominatedBy)} (uid ${e.dominatedBy.uid}): not worse in any stat line${scope === 'souls' ? ' that counts for souls' : ''}${e.better.length ? `, better in: ${e.better.join('; ')}` : ''}`,
  }));
}

// ───────────────────────────── ranking of loadouts ─────────────────────────────

/**
 * Compares the player's saved loadouts with each other and (when the inventory is given) with the optimum.
 * @param {Array} loadouts  loadouts from resolveArmory (fields id, name, kind, items)
 * @param {object} ctx
 * @param {Metric} [metric='rage']
 * @param {{dimension?:string, compat?:boolean, onlyUnlocked?:boolean, items?:Array, optimize?:OptimizeOptions}} [opts]
 *        items = the whole inventory; when given, the optimal loadout joins the ranking
 * @returns {{relative:true, metric:Metric, rows:Array<{id:string,name:string,kind:string,score:number,bestDimension:*,ratioToBest:number,
 *            ratioToOptimum:(number|null),slots:number,missing:number,isOptimum:boolean}>, optimum:(OptimizeResult|null)}}
 */
export function rankLoadouts(loadouts, ctx, metric = 'rage', opts = {}) {
  const sOpts = { compat: opts.compat, onlyUnlocked: opts.onlyUnlocked, dimension: opts.dimension ?? 'best' };
  const rows = loadouts.map(lo => {
    const its = Object.values(itemsBySlot(lo.items ?? []));
    return {
      id: lo.id, name: lo.name, kind: lo.kind, score: metricScore(its, ctx, metric, sOpts), bestDimension: bestDimensionOf(its, ctx, metric, sOpts),
      slots: its.length, missing: lo.missingUids?.length ?? 0, isOptimum: false,
    };
  });
  let optimum = null;
  if (opts.items) {
    const equipped = loadouts.find(l => l.kind === 'equipped');
    optimum = optimizeLoadout(opts.items, ctx, {
      metric, dimension: sOpts.dimension, compat: opts.compat, onlyUnlocked: opts.onlyUnlocked,
      current: equipped?.items, starts: loadouts.map(l => l.items ?? []), ...(opts.optimize ?? {}),
    });
    rows.push({ id: 'optimum', name: 'Optimal', kind: 'optimum', score: optimum.score, bestDimension: optimum.bestDimension, slots: optimum.items.length, missing: 0, isOptimum: true });
  }
  rows.sort((a, b) => b.score - a.score || (a.isOptimum ? -1 : 1));
  const top = rows.length ? rows[0].score : 0;
  for (const r of rows) { r.ratioToBest = top > 0 ? r.score / top : NaN; r.ratioToOptimum = optimum && optimum.score > 0 ? r.score / optimum.score : null; }
  return { relative: true, metric, metricLabel: metricLabel(metric), rows, optimum };
}
