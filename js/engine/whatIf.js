// "What if": a cart of hypothetical changes valued together, before anything is spent.
// Pure ES module, no dependencies; runs in the browser and in Node.
//
// HOW A CART IS VALUED
//   There is no formula in this file. The cart is written into a copy of the save (virtualSave: the upgrade is marked
//   bought, the equipment level is raised, the soul upgrade gets its new level, the Armory item its new level, the
//   loadout its new items) and the existing engines read that copy exactly as they read the real save:
//     income by activity     engine/divinities.js evaluateDivinitySet (kills while running, Rage, each minigame, coins,
//                            the closed game, and souls / coins per day under the play profile), with the Divinity set
//                            of the cart
//     Stones of Time         engine/stones.js jointValue, as the advisor does: stone ranks and Upgrades of Time keep
//                            their own model and their own number, and are NOT part of the income figures
//     prices                 income.js upgradeCost / equipmentCost, progress.js, mechanics.js armoryUpgradeStep
//     time to afford         advisor.js timeToAfford (the income and the reliability rules of the ranking)
//   Before and after are evaluated under ONE activity profile and ONE play profile, those of the real save, so a
//   purchase never changes "how you play" behind the player's back. The only exception is what the Divinities engine
//   itself changes for Short Burst, Dark Projectiles, Golden Accuracy and Silver Bank (its ASSUME defaults).
//
// CONSISTENT WITH THE ADVISOR: a cart of exactly one purchase gives the gain evaluatePurchase gives for it
//   (deltas.souls.kills = gainSouls, deltas.coins.scalable = gainCoins), one Divinity gives the totals of
//   divinityToggle, one stone rank or Upgrade of Time gives the gain of the Stones of Time model, one soul upgrade
//   enhancement gives the advisor's per-day gain. tests/whatIf.test.mjs checks each of these on the real save.
//
// MARGINAL CONTRIBUTIONS: effects multiply and interact, so an item is judged by leaving it out: the cart against the
//   cart without it. An item the model has no term for is reported as 'unmodelled' ("no modelled effect"), never as a
//   zero gain; an item with a term that changes nothing next to the others is 'nothing'.
//
// NOT SUPPORTED (UNSUPPORTED below is the list a screen shows): key item tiers, switching off a normal Divinity,
//   re-picking stone ranks, ascending, quests, minions, Bonus Stage.

import { indexSave } from '../core/game.js';
import { buildIncomeModel, resolveActivity, expectedCoinsPerSecond, equipmentCost, upgradeCost, applyPurchase, EFFECT_RULES, ACTIVITY_LOADOUTS } from './income.js';
import { evaluateDivinitySet, divinitySetModel, divinityEffects, ASSUME } from './divinities.js';
import { listPurchases, evaluatePurchase, timeToAfford, CURRENCY_LABELS } from './advisor.js';
import { divinities as divinityState, equipment as equipmentState, soulUpgrades, upgrades as upgradeState, ascensionTree } from '../state/progress.js';
import { buildStoneModel, resolveStones, assumptionsFromSave, jointValue, activeUpgradeKeys, withUpgradesOfTime, upgradeOfTimeValues } from './stones.js';
import { resolveArmory } from './armory.js';
import { armoryUpgradeStep } from './mechanics.js';

// ───────────────────────────── constants ─────────────────────────────

/** Kinds of change a cart can hold, in the order a screen lists them. */
export const CHANGE_KINDS = Object.freeze(['purchase', 'equipment', 'divinity', 'stone', 'upgradeOfTime', 'soulUpgrade', 'armoryLevel', 'loadout']);
export const CHANGE_LABELS = Object.freeze({ purchase: 'Purchase', equipment: 'Equipment levels', divinity: 'Divinity', stone: 'Stone of Time ranks', upgradeOfTime: 'Upgrade of Time',
  soulUpgrade: 'Soul upgrade enhancement', armoryLevel: 'Armory item level', loadout: 'Armory loadout' });

/** Choices of the simulator that are not facts of the game; a view may change them through opts. */
export const WHATIF_DEFAULTS = Object.freeze({
  marginals: true,            // value every item by leaving it out (one more evaluation per item)
  maxMarginalItems: 24,       // above this the cart is valued as a whole only [guard on the number of evaluations]
  negligible: 1e-9,           // a relative change below this counts as "no change" [numerical noise of two evaluations]
  maxEquipmentLevels: 100000, // per piece in one cart item [guard against typos; 1.15^n overflows a double near n = 5000 anyway]
  maxStoneRanks: 500,         // per stone in one cart item [guard]
  maxArmoryLevels: 20,        // levels of one Armory item in one cart item [guard; the level cap of items is not in the game files]
  unlockPasses: 4,            // how many rounds of "this cart item unlocks that one" are followed [guard]
});

/** What the simulator cannot evaluate, and why. A screen shows this list instead of pretending. */
export const UNSUPPORTED = Object.freeze([
  { what: 'Key item tiers (Armory)', why: 'A tier needs its own materials and requirements from the game data; only levels of regular items are simulated.' },
  { what: 'Switching off a normal Divinity', why: 'The game only allows that through "Reset Divinities", which clears all of them: plan that on the Divinities screen.' },
  { what: 'Re-picking stone ranks or an Ultra Reset', why: 'Only adding ranks and Upgrades of Time is simulated; re-picks are planned on the Stones of Time screen.' },
  { what: 'Ascending and Ultra Ascending', why: 'They reset part of your state; see "When to ascend". An Ultra Ascension is not valued by any engine yet.' },
  { what: 'Quests, minions, Bonus Stage, drop chances', why: 'The income model has no term for them, so there would be nothing to compare.' },
]);

/** Purposes a loadout change can target: the equipped set (kills and Rage in active play) and the auto loadouts the model prices. */
export const LOADOUT_PURPOSES = Object.freeze({ equipped: 'Equipped set (kills and Rage Mode in active play)', offline: 'Idle Loadout (game closed)', chestHunt: 'Chest Hunt Loadout',
  ascendingHeights: 'Ascending Heights Loadout', grappleRun: 'Grapple Run Loadout' });

const STONE_KINDS = new Set(['stone', 'upgradeOfTime']);
const rel = (after, before) => (before > 0 ? after / before - 1 : after > 0 ? Infinity : 0);
const clean = x => (Math.abs(x) < 1e-12 ? 0 : x);
const sum = (list, f) => list.reduce((t, x) => t + f(x), 0);

// ───────────────────────────── changes ─────────────────────────────

/** Identity of a change inside a cart (one item per key). */
export const changeKey = ch => (ch?.kind === 'loadout' ? `loadout:${ch.id}` : `${ch?.kind}:${ch?.id}`);

/**
 * A cart in canonical form: unknown kinds dropped, one item per key (counts of duplicates add up; for a Divinity or a
 * loadout the last one wins), counts as positive integers.
 * @param {object[]} changes  { kind, id, n?, on?, to? } (see listChanges for what each kind means)
 */
export function normalizeCart(changes) {
  const out = new Map();
  for (const ch of Array.isArray(changes) ? changes : []) {
    if (!ch || typeof ch !== 'object' || !CHANGE_KINDS.includes(ch.kind) || ch.id == null) continue;
    const key = changeKey(ch), n = Math.max(1, Math.round(Number(ch.n) || 1)), prev = out.get(key);
    if (ch.kind === 'divinity') out.set(key, { kind: ch.kind, id: String(ch.id), on: ch.on !== false });
    else if (ch.kind === 'loadout') out.set(key, { kind: ch.kind, id: String(ch.id), to: String(ch.to ?? '') });
    else if (ch.kind === 'purchase' || ch.kind === 'upgradeOfTime') out.set(key, { kind: ch.kind, id: String(ch.id) });
    else out.set(key, { kind: ch.kind, id: ch.kind === 'armoryLevel' ? Number(ch.id) : String(ch.id), n: (prev?.n ?? 0) + n });
  }
  return [...out.values()];
}

/**
 * The cart changes that stand for advisor purchases (listPurchases / rankPurchases entries). An equipment step to a
 * milestone becomes two changes: the levels and the upgrade that unlocks there.
 * @param {object[]} purchases  @returns {object[]} changes (normalised)
 */
export function changesFromPurchases(purchases) {
  const out = [];
  for (const p of purchases ?? []) {
    if (!p) continue;
    if (p.kind === 'equipment') {
      out.push({ kind: 'equipment', id: p.refId, n: p.apply?.equipment?.levels ?? p.levels ?? 1 });
      for (const id of p.apply?.own ?? []) out.push({ kind: 'purchase', id: `upgrade:${id}` });
    } else if (p.kind === 'divinity') out.push({ kind: 'divinity', id: p.refId, on: true });
    else if (p.kind === 'stoneRank') for (const [key, n] of Object.entries(p.apply?.stoneRanks ?? {})) out.push({ kind: 'stone', id: key, n });
    else if (p.kind === 'upgradeOfTime') out.push({ kind: 'upgradeOfTime', id: p.refId });
    else if (p.kind === 'soulUpgrade') out.push({ kind: 'soulUpgrade', id: p.refId, n: 1 });
    else out.push({ kind: 'purchase', id: p.id });
  }
  return normalizeCart(out);
}

/**
 * The advisor's first N picks as cart changes: the ranked, valued purchases of a rankPurchases result whose
 * requirements are met and whose score is positive, in the ranking's own order (gain per cost). An equipment piece is
 * taken once (its best step), as whatNext does. Without a currency the lists are merged round-robin (the first of
 * every currency, then the second ...), because gains of different currencies are never compared.
 * @param {object} ranking rankPurchases(...)  @param {{n?: number, currency?: string}} [o]
 * @returns {{changes: object[], picks: {id: string, name: string, currency: string, cost: number}[]}}
 */
export function advisorTop(ranking, o = {}) {
  const n = Math.max(1, Math.round(o.n ?? 5));
  const lists = Object.values(ranking?.currencies ?? {}).filter(c => !o.currency || c.currency === o.currency).map(cur => {
    const seen = new Set();
    return cur.ranked.filter(e => e.state === 'available' && e.score > 0 && !(e.kind === 'equipment' && (seen.has(e.refId) || !seen.add(e.refId))));
  });
  const picks = [];
  for (let i = 0; picks.length < n && lists.some(l => l.length > i); i++) for (const l of lists) if (l[i] && picks.length < n) picks.push(l[i]);
  return { changes: changesFromPurchases(picks), picks: picks.map(e => ({ id: e.id, name: e.name, currency: e.currency, cost: e.cost })) };
}

/** The joint plan for the unspent Ultra Slayer Points (rankPurchases(...).currencies.usp.plan) as cart changes. */
export function changesFromUspPlan(plan) {
  if (!plan?.feasible) return [];
  return normalizeCart([...(plan.upgrades ?? []).map(u => ({ kind: 'upgradeOfTime', id: u.id })), ...Object.entries(plan.add ?? {}).filter(([, n]) => n > 0).map(([key, n]) => ({ kind: 'stone', id: key, n }))]);
}

// ───────────────────────────── context of one save ─────────────────────────────

const CONTEXTS = new WeakMap();
/** Everything that does not depend on the cart, once per (save, options). */
function context(game, save, opts = {}) {
  const key = JSON.stringify([opts.activity ?? null, opts.assumptions ?? null, opts.profile ?? null, opts.assume ?? null, opts.bulkLevels ?? null]);
  let bySave = CONTEXTS.get(save);
  if (!bySave) CONTEXTS.set(save, bySave = new Map());
  const hit = bySave.get(key);
  if (hit && hit.game === game) return hit;
  const model = buildIncomeModel(game, save, { assumptions: opts.assumptions });
  const resolved = resolveActivity(game, save, opts.activity, { model });
  const purchases = listPurchases(game, save, { model, includeLocked: true, ...(opts.bulkLevels ? { bulkLevels: opts.bulkLevels } : {}) });
  const div = divinityState(game, save), effects = divinityEffects(game);
  const current = new Set(div.items.filter(d => d.active).map(d => d.id));
  const divOpts = { activity: opts.activity, assumptions: opts.assumptions, profile: opts.profile, assume: opts.assume };
  const base = evaluateDivinitySet(game, save, current, divOpts);
  // the same activity and the same hours for every hypothetical save: both are pinned to those of the real one
  const pinned = { activity: resolved.activity, assumptions: opts.assumptions, assume: opts.assume, profile: { activeHoursPerDay: base.profile.activeHoursPerDay, offlineHoursPerDay: base.profile.offlineHoursPerDay } };
  const sModel = buildStoneModel(game), stones = resolveStones(game, save), sa = assumptionsFromSave(game, save).assumptions;
  const armory = resolveArmory(game, save);
  const ctx = {
    game, save, opts, model, activity: resolved.activity, activityNotes: resolved.notes, purchases, purchaseById: new Map(purchases.map(p => [p.id, p])),
    div, effects, effectById: new Map(effects.map(e => [e.id, e])), divinityById: new Map(div.items.map(d => [d.id, d])), current, divOpts, pinned, base,
    equipment: new Map(equipmentState(game, save).items.map(e => [e.id, e])), soul: soulUpgrades(game, save),
    sModel, stones, sa, uot: upgradeOfTimeValues(game, save, sa), activeUot: new Set(activeUpgradeKeys(sModel, sa)),
    armory, armoryByUid: new Map(armory.items.map(i => [i.uid, i])), loadoutById: new Map(armory.loadouts.map(l => [l.id, l])),
    loadoutType: Object.fromEntries(Object.entries(ACTIVITY_LOADOUTS).map(([purpose, name]) => [purpose, game.all('LoadoutType').find(l => l.m_Name === name) ?? null])),
    evals: new Map(), saves: new Map(), stoneValues: new Map(), catalogue: null,
  };
  if (bySave.size >= 4) bySave.clear();
  bySave.set(key, ctx);
  return ctx;
}

// ───────────────────────────── the hypothetical save ─────────────────────────────

/**
 * A copy of the save with a patch written in. patch: { own: [object ids], levels: { powerId: +n }, soul: { soulUpgradeId:
 * level }, armory: { uid: +n }, equipped: [uids] | null, loadouts: { loadoutTypeId: [uids] } }. The real save is not
 * touched; the copy answers the same questions (indexSave), so every engine can read it.
 * Ownership is written as the game stores it (DESIGN.md): Upgrade and PermanentCraftableItem = 1; AscensionSkill = 1,
 * or 2 when the node has an Astral Lock (income.js readState counts such a node only at 2: this mirrors applyPurchase,
 * which counts a bought node at once, and the item carries a note that the effect starts after the Ultra Ascension).
 */
export function virtualSave(game, save, patch = {}) {
  const int = new Map(save.int), str = new Map(save.str);
  const setNumber = (id, value) => { if (str.has(id) && !int.has(id)) str.set(id, String(value)); else int.set(id, value); };
  for (const id of patch.own ?? []) {
    const o = game.get(id);
    if (!o) continue;
    if (o._class === 'AscensionSkill') int.set(id, o.astralLock ? 2 : Math.max(1, int.get(id) ?? 0));
    else if (o._class === 'Upgrade' || o._class === 'PermanentCraftableItem') int.set(id, 1);
  }
  for (const [id, n] of Object.entries(patch.levels ?? {})) setNumber(id, save.num(id, 0) + n);
  for (const [id, level] of Object.entries(patch.soul ?? {})) int.set(id, level);
  const armoryLevels = patch.armory ?? {}, equipped = patch.equipped ? new Set(patch.equipped) : null;
  if (Object.keys(armoryLevels).length || equipped) {
    for (const key of ['Weapon Inventory', 'Key Items Inventory']) {
      if (!str.has(key)) continue;
      let data;
      try { data = JSON.parse(String(str.get(key))); } catch { continue; }
      if (!Array.isArray(data?.list)) continue;
      data.list = data.list.map(raw => {
        let it = raw;
        if (key === 'Weapon Inventory' && armoryLevels[raw.uid]) it = { ...it, currentLevel: (it.currentLevel || 0) + armoryLevels[raw.uid] };
        // slot -1 = equipped; any other value is the bag position (0 when the item was equipped before)
        if (equipped) it = { ...it, slot: equipped.has(raw.uid) ? -1 : raw.slot === -1 ? 0 : raw.slot };
        return it;
      });
      str.set(key, JSON.stringify(data));
    }
  }
  // auto loadouts are stored under the LoadoutType id as "flag#uid,uid,..."; the flag (auto-equip on) is kept
  for (const [typeId, uids] of Object.entries(patch.loadouts ?? {})) {
    const old = String(str.get(typeId) ?? ''), k = old.indexOf('#');
    str.set(typeId, `${k < 0 ? '1' : old.slice(0, k)}#${uids.join(',')}`);
  }
  const rows = m => [...m].map(([Key, Value]) => ({ Key, Value }));
  return indexSave({ IntData: rows(int), StringData: rows(str), FloatData: rows(save.float) });
}

/** The patches of several items as one patch. */
function mergePatches(items) {
  const patch = { own: [], levels: {}, soul: {}, armory: {}, equipped: null, loadouts: {} };
  for (const it of items) {
    const p = it.patch;
    if (!p) continue;
    patch.own.push(...(p.own ?? []));
    for (const [id, n] of Object.entries(p.levels ?? {})) patch.levels[id] = (patch.levels[id] ?? 0) + n;
    Object.assign(patch.soul, p.soul ?? {});
    for (const [uid, n] of Object.entries(p.armory ?? {})) patch.armory[uid] = (patch.armory[uid] ?? 0) + n;
    if (p.equipped) patch.equipped = p.equipped;
    Object.assign(patch.loadouts, p.loadouts ?? {});
  }
  patch.own = [...new Set(patch.own)].sort();
  return patch;
}
const emptyPatch = p => !p.own.length && !Object.keys(p.levels).length && !Object.keys(p.soul).length && !Object.keys(p.armory).length && !p.equipped && !Object.keys(p.loadouts).length;

function savedCopy(ctx, patch) {
  if (emptyPatch(patch)) return ctx.save;
  const key = JSON.stringify(patch);
  let s = ctx.saves.get(key);
  if (!s) { if (ctx.saves.size >= 64) ctx.saves.clear(); ctx.saves.set(key, s = virtualSave(ctx.game, ctx.save, patch)); }
  return s;
}

// ───────────────────────────── one evaluation ─────────────────────────────

/** The Divinity set of a list of items: the set of the save, toggled; a Divinity of a group replaces the active one of that group. */
function divinitySet(ctx, items) {
  const set = new Set(ctx.current), replaced = [];
  for (const it of items) {
    if (it.kind !== 'divinity' || !it.valid) continue;
    if (!it.on) { set.delete(it.id); continue; }
    set.add(it.id);
    const g = ctx.effectById.get(it.id)?.group;
    if (g) for (const o of ctx.effects) if (o.group === g && o.id !== it.id && set.has(o.id) && !items.some(x => x.kind === 'divinity' && x.on && x.id === o.id)) { set.delete(o.id); replaced.push({ by: it.id, id: o.id, name: o.name, cost: o.cost }); }
  }
  return { set, replaced };
}

/**
 * Income with the given items applied (Stones of Time items are ignored here: they have their own model).
 * @returns {{income: object, raw: object, replaced: object[]}}
 */
function evaluate(ctx, items) {
  const used = items.filter(it => it.valid && !STONE_KINDS.has(it.kind));
  const patch = mergePatches(used), { set, replaced } = divinitySet(ctx, used);
  const toggled = set.size !== ctx.current.size || [...set].some(id => !ctx.current.has(id));
  const key = `${JSON.stringify(patch)}|${[...set].sort().join(',')}`;
  let r = ctx.evals.get(key);
  if (!r) {
    const copy = savedCopy(ctx, patch), real = copy === ctx.save;
    const raw = evaluateDivinitySet(ctx.game, copy, set, real ? ctx.divOpts : ctx.pinned);
    // the part of the coin income that scales with purchases, the advisor's coin figure: from the model and the
    // activity the set was valued under (a Divinity can change habits: divinities.js divinitySetModel)
    const under = toggled ? divinitySetModel(ctx.game, copy, set, real ? ctx.divOpts : ctx.pinned) : { model: buildIncomeModel(ctx.game, copy, { assumptions: ctx.opts.assumptions }), activity: ctx.activity };
    const scalable = expectedCoinsPerSecond(under.model, under.activity).scalablePerSecond;
    const b = raw.buckets, t = raw.totals;
    r = { raw, replaced, income: {
      souls: { running: b.activeKills, rage: b.rage, kills: b.activeKills + b.rage, chestHunt: b.chestHunt, ascendingHeights: b.ascendingHeights, grappleRun: b.grappleRun,
        minigames: b.chestHunt + b.ascendingHeights + b.grappleRun, active: t.activeSoulsPerSecond, offline: b.offlineSouls, perDay: t.soulsPerDay },
      coins: { active: b.coins, scalable, offline: b.offlineCoins, perDay: t.coinsPerDay } } };
    if (ctx.evals.size >= 400) ctx.evals.clear();
    ctx.evals.set(key, r);
  }
  return r;
}

/** Relative change of every figure of two incomes (0.05 = +5%; Infinity = from nothing to something; null = no number). */
function compare(before, after) {
  const side = (x, y) => Object.fromEntries(Object.keys(x).map(k => [k, x[k] == null || y[k] == null ? null : clean(rel(y[k], x[k]))]));
  return { souls: side(before.souls, after.souls), coins: side(before.coins, after.coins) };
}

/** Joint value of the Stones of Time model with the stone items of a cart applied (cached per set of items). */
function stonesValue(ctx, items) {
  const used = items.filter(it => it.valid && STONE_KINDS.has(it.kind));
  const key = used.map(it => `${it.key}x${it.n}`).sort().join('|');
  if (ctx.stoneValues.has(key)) return ctx.stoneValues.get(key);
  const ranks = { ...ctx.stones.ranks }, keys = new Set(ctx.activeUot);
  for (const it of used) { if (it.kind === 'stone') ranks[it.id] = (ranks[it.id] ?? 0) + it.n; else keys.add(it.uotKey); }
  const value = jointValue(ctx.sModel, ranks, withUpgradesOfTime(ctx.sModel, ctx.sa, keys));
  ctx.stoneValues.set(key, value);
  return value;
}

// ───────────────────────────── resolving the items of a cart ─────────────────────────────

const cost = (currency, amount, text, extra = {}) => ({ currency, amount, text, ...extra });

/** A cart change resolved against the save: name, price, state, the patch it writes, and what the engines say about it alone. */
function resolveItem(ctx, ch, D) {
  const { game } = ctx;
  const it = { key: changeKey(ch), kind: ch.kind, id: ch.id, n: ch.n ?? 1, on: ch.kind === 'divinity' ? ch.on !== false : null, to: ch.to ?? null, name: String(ch.id), label: CHANGE_LABELS[ch.kind], valid: true, problem: null,
    state: 'available', blockedBy: [], effectText: '', effectKey: null, note: null, costs: [], materials: [], patch: null, indicative: false, confidence: null, unmodelled: null, advisor: null, max: 1 };
  const bad = text => ({ ...it, valid: false, problem: text });
  if (ch.kind === 'purchase') {
    const p = ctx.purchaseById.get(ch.id);
    if (!p || !['upgrade', 'ascension', 'craftable'].includes(p.kind)) return bad('Not something you can buy in this save (already bought, or not known).');
    const ev = evaluatePurchase(ctx.model, p, ctx.activity);
    Object.assign(it, { name: p.name, label: p.kind === 'upgrade' ? 'Upgrade' : p.kind === 'ascension' ? 'Ascension Upgrade' : 'Permanent item (crafted)', purchaseKind: p.kind, refId: p.refId, state: p.state, blockedBy: p.blockedBy ?? [],
      effectText: p.effectText ?? '', effectKey: p.effectKey ?? null, note: p.note ?? null, patch: { own: p.apply?.own ?? [] }, indicative: !!ev.indicative, confidence: ev.confidence,
      advisor: { gainSouls: ev.gainSouls, gainCoins: ev.gainCoins, bucket: ev.bucket, summary: ev.summary }, unmodelled: ev.gainSouls == null && ev.gainCoins == null ? ev.summary : null,
      materials: (p.materials ?? []).map(m => ({ name: m.name, need: m.need, have: m.have ?? null })) });
    it.listCost = p.cost;
    it.costs = p.kind === 'ascension' ? [cost('sp', p.cost, p.name)] : p.cost > 0 ? [cost('coins', p.cost, p.name)] : [];
    return it;
  }
  if (ch.kind === 'equipment') {
    const e = ctx.equipment.get(ch.id);
    if (!e || !(e.baseCost > 0)) return bad('Unknown equipment piece.');
    const n = Math.min(ch.n ?? 1, D.maxEquipmentLevels), p = { id: `equipment:${e.id}:x${n}`, kind: 'equipment', refId: e.id, effectKey: 'benefit_increase_equipment_cps_s', apply: { equipment: { id: e.id, levels: n } } };
    const ev = evaluatePurchase(ctx.model, p, ctx.activity);
    return { ...it, n, max: D.maxEquipmentLevels, name: `${e.name}: ${n} level${n === 1 ? '' : 's'} (${e.level} to ${e.level + n})`, baseName: e.name, level: e.level, state: e.unlocked ? 'available' : 'locked',
      blockedBy: e.unlocked ? [] : [`${e.lockedBehind?.name ?? 'its unlock upgrade'}`], effectText: `+${n} ${e.name} level${n === 1 ? '' : 's'}`, effectKey: p.effectKey, patch: { levels: { [e.id]: n } },
      milestone: e.nextUpgradeLevel && e.nextUpgradeLevel.levelsToGo > 0 ? { levels: e.nextUpgradeLevel.levelsToGo, upgradeId: e.nextUpgradeLevel.upgrade.id, upgradeName: e.nextUpgradeLevel.upgrade.name } : null,
      indicative: !!ev.indicative, confidence: ev.confidence, advisor: { gainSouls: ev.gainSouls, gainCoins: ev.gainCoins, bucket: ev.bucket, summary: ev.summary },
      costs: [cost('coins', equipmentCost(e.baseCost, e.level, n), `${e.name} x${n}`)] };
  }
  if (ch.kind === 'soulUpgrade') {
    const s = ctx.soul.items.find(x => x.id === ch.id);
    if (!s || !s.upgradeOwned || !(s.level >= 1)) return bad('This soul upgrade is not owned, so it cannot be enhanced.');
    const left = s.maxLevel - s.level;
    if (left <= 0) return bad('Already at its highest enhancement.');
    const n = Math.min(ch.n ?? 1, left), per = ctx.purchaseById.get(`soulUpgrade:${s.id}`)?.cost ?? s.enhancementCost ?? 0, rule = s.effect?.key ? EFFECT_RULES[s.effect.key] ?? null : null;
    // the enhanced value is read back from the hypothetical save (progress.js owns the rule), not recomputed here
    const patch = { soul: { [s.id]: s.level + n } }, then = soulUpgrades(game, savedCopy(ctx, mergePatches([{ patch }]))).items.find(x => x.id === s.id), shown = x => (x == null ? '?' : +Number(x).toFixed(4));
    return { ...it, n, max: left, name: `${s.name}: enhancement ${s.level + n} of ${s.maxLevel}`, baseName: s.name, level: s.level, effectText: `${s.effect?.text ?? ''} Its value goes from ${shown(s.effectiveValue)} to ${shown(then?.effectiveValue)}.`,
      effectKey: s.effect?.key ?? null, patch, confidence: rule?.confidence ?? null,
      unmodelled: !rule || (!rule.modelled && rule.bucket === 'unvalued') ? 'No income effect of its own (materials, drops or the Armory).' : null,
      costs: [cost('jewels', per * n, `${s.name} x${n}`)] };
  }
  if (ch.kind === 'divinity') {
    const d = ctx.divinityById.get(ch.id), e = ctx.effectById.get(ch.id);
    if (!d || !e) return bad('Unknown Divinity.');
    if (it.on && d.active) return bad('Already active.');
    if (!it.on && !d.active) return bad('Not active, so there is nothing to switch off.');
    if (!it.on && !d.dark) return bad('A normal Divinity cannot be switched off by itself: only "Reset Divinities" (20 Divinity Points, clears all of them) does that.');
    const ok = d.requirementMet !== false;
    return { ...it, name: `${d.name}: ${it.on ? 'switch on' : 'switch off'}`, baseName: d.name, label: d.dark ? 'Dark Divinity' : 'Divinity', dark: !!d.dark, state: it.on && !ok ? 'locked' : 'available',
      blockedBy: it.on && !ok ? [d.requiredNode && !d.requiredNode.owned ? `Ascension Upgrade "${d.requiredNode.name}"` : d.requiredBoss ? `Boss "${d.requiredBoss.name}"` : 'requirement not met'] : [],
      effectText: d.effect?.text ?? '', effectKey: d.effect?.key ?? null, indicative: e.status === 'partial', confidence: e.status === 'partial' ? 'INF' : 'D',
      note: d.dark ? null : 'Stays active until a Reset of all Divinities.',
      unmodelled: e.status === 'not modelled' || !e.incomeRelevant ? `${e.status === 'not modelled' ? 'No income number' : 'No income effect'}: ${e.reason}` : null,
      costs: [cost('dp', it.on ? d.cost : -d.cost, d.name, { mode: it.on ? 'allocate' : 'free' })] };
  }
  if (ch.kind === 'stone') {
    const st = ctx.stones.stones.find(s => s.key === ch.id);
    if (!st) return bad('Unknown Stone of Time.');
    const n = Math.min(ch.n ?? 1, D.maxStoneRanks);
    return { ...it, n, max: D.maxStoneRanks, name: `${st.name}: ${n} rank${n === 1 ? '' : 's'} (${st.rank} to ${st.rank + n})`, baseName: st.name, level: st.rank, state: st.unlocked ? 'available' : 'locked',
      blockedBy: st.unlocked ? [] : ['the stone is not unlocked'], unlockUot: st.unlock?.kind === 'upgradeOfTime' ? st.unlock.id : null, effectText: `rank ${st.rank} to ${st.rank + n}`, confidence: 'S1',
      costs: [cost('usp', n, `${st.name} x${n}`)] };
  }
  if (ch.kind === 'upgradeOfTime') {
    const u = ctx.uot.find(x => x.id === ch.id);
    if (!u) return bad('Unknown Upgrade of Time.');
    if (u.active) return bad('Already active.');
    return { ...it, name: u.name, uotKey: u.key, state: u.available ? 'available' : 'locked', blockedBy: u.missing ?? [], effectText: u.effect || u.description || '', confidence: u.status === 'manual' ? 'UNK' : 'S1',
      note: 'An Upgrade of Time reserves its Ultra Slayer Points instead of spending them; they still leave what you can put into stones.',
      unmodelled: u.status === 'unvalued' ? `No soul value in the Stones of Time model. ${u.rule ?? ''}`.trim() : null, costs: [cost('usp', u.uspCost, u.name, { mode: 'reserve' })] };
  }
  if (ch.kind === 'armoryLevel') {
    const a = ctx.armoryByUid.get(Number(ch.id));
    if (!a) return bad('This Armory item is not in your inventory.');
    if (a.isKeyItem) return bad('Key item tiers are not simulated (only levels of regular items).');
    const n = Math.min(ch.n ?? 1, D.maxArmoryLevels), steps = Array.from({ length: n }, (_, i) => armoryUpgradeStep(a.level + i));
    const where = (a.loadouts ?? []).map(id => ctx.loadoutById.get(id)?.name).filter(Boolean);
    return { ...it, id: a.uid, n, max: D.maxArmoryLevels, name: `${a.name}: +${a.level} to +${a.level + n}`, baseName: a.name, level: a.level, effectText: `Armory item, ${a.slot ?? 'no slot'}; used in: ${where.join(', ') || 'no loadout'}`,
      patch: { armory: { [a.uid]: n } }, confidence: 'D',
      note: where.length ? null : 'This item is in no loadout, so a higher level changes nothing until you equip it.',
      materials: steps.flatMap(s => s.materials).map(text => ({ name: text, need: null, have: null })),
      costs: [cost('dp', sum(steps, s => s.divinityPoints), `${a.name} x${n}`, { mode: 'spend' })] };
  }
  if (ch.kind === 'loadout') {
    const purpose = String(ch.id), lo = ctx.loadoutById.get(String(ch.to));
    if (!(purpose in LOADOUT_PURPOSES)) return bad('Unknown loadout purpose.');
    if (!lo) return bad('Unknown loadout.');
    const type = purpose === 'equipped' ? null : ctx.loadoutType[purpose];
    if (purpose !== 'equipped' && !type) return bad('The game data has no such auto loadout.');
    const uids = lo.items.map(i => i.uid), was = purpose === 'equipped' ? ctx.loadoutById.get('equipped') : ctx.loadoutById.get(`auto_${type.id}`);
    return { ...it, name: `${LOADOUT_PURPOSES[purpose].split(' (')[0]}: use the items of "${lo.name}"`, effectText: `${uids.length} items instead of ${was ? `"${was.name}" (${was.items.length} items)` : 'no loadout'}`,
      patch: purpose === 'equipped' ? { equipped: uids } : { loadouts: { [type.id]: uids } }, confidence: 'INF',
      note: purpose === 'equipped' ? 'Kills and Rage Mode in active play use the equipped set.' : was ? (String(was.flag) === '1' ? null : 'Auto-equip is off for this loadout in the save, so the model keeps using the equipped set for it.') : 'You have no such auto loadout in the save; the model then uses the equipped set.' };
  }
  return bad('Unknown kind of change.');
}

// ───────────────────────────── requirements inside a cart ─────────────────────────────

/**
 * Locked upgrades and ascension nodes of the cart that the rest of the cart unlocks (equipment levels reaching a
 * threshold, a node opening its neighbour): the requirement check of progress.js is run on the hypothetical save.
 */
function unlockedByCart(ctx, items, D) {
  const locked = items.filter(it => it.valid && it.kind === 'purchase' && it.state === 'locked' && it.purchaseKind !== 'craftable');
  const opened = new Map();
  if (!locked.length) return opened;
  let ready = items.filter(it => it.valid && !STONE_KINDS.has(it.kind) && it.kind !== 'divinity' && !locked.includes(it));
  for (let pass = 0; pass < D.unlockPasses; pass++) {
    const copy = savedCopy(ctx, mergePatches(ready));
    const ups = new Map(upgradeState(ctx.game, copy).items.map(u => [u.id, u])), nodes = new Map(ascensionTree(ctx.game, copy).nodes.map(n => [n.id, n]));
    let more = false;
    for (const it of locked) {
      if (opened.get(it.key)?.open) continue;
      const now = it.purchaseKind === 'upgrade' ? ups.get(it.refId) : nodes.get(it.refId);
      const open = !!now && (now.state === 'available' || now.state === 'buyable');
      opened.set(it.key, { open, missing: open ? [] : (now?.missing ?? []).map(m => m.text || m.name).filter(Boolean) });
      if (open) { ready = [...ready, it]; more = true; }
    }
    if (!more) break;
  }
  return opened;
}

// ───────────────────────────── costs ─────────────────────────────

function wallets(ctx) {
  const S = ctx.model.state;
  return { coins: S.coins, sp: S.slayerPoints, usp: ctx.stones.usp?.spendable ?? 0, dp: ctx.div.points.left, jewels: ctx.soul.jewelsOfSoul ?? 0 };
}

/**
 * Totals per currency, with the wallet, whether it is covered now and when it will be (advisor.js timeToAfford).
 * Upgrade prices take the discounts of the cart into account: price reductions in the cart are assumed bought first.
 */
function cartCosts(ctx, items, replaced) {
  const { game } = ctx, valid = items.filter(it => it.valid), notes = [];
  const discounts = valid.filter(it => it.kind === 'purchase' && it.purchaseKind === 'upgrade' && String(EFFECT_RULES[it.effectKey]?.term ?? '').startsWith('costs.'));
  if (discounts.length) {
    const priced = applyPurchase(ctx.model, { apply: { own: discounts.flatMap(d => d.patch.own) } });
    let saved = 0;
    for (const it of valid) {
      if (it.kind !== 'purchase' || it.purchaseKind !== 'upgrade' || discounts.includes(it)) continue;
      const c = upgradeCost(priced, game.get(it.refId)).cost;
      if (c < it.listCost) { saved += it.listCost - c; it.costs = [cost('coins', c, it.name, { discountedByCart: true, listCost: it.listCost })]; }
    }
    if (saved > 0) notes.push(`Prices assume ${discounts.map(d => d.name).join(', ')} is bought first: that lowers the other upgrades in the cart by ${saved.toExponential(2)} Coins.`);
  }
  const lines = valid.flatMap(it => it.costs.map(c => ({ ...c, item: it.key })));
  for (const r of replaced) lines.push(cost('dp', -r.cost, `${r.name} (switched off: replaced)`, { mode: 'free', item: `divinity:${r.by}` }));
  const W = wallets(ctx), S = ctx.model.state, materials = valid.flatMap(it => it.materials.map(m => ({ ...m, item: it.key })));
  const out = [];
  for (const currency of ['coins', 'sp', 'usp', 'dp', 'jewels']) {
    const mine = lines.filter(l => l.currency === currency);
    if (!mine.length) continue;
    const total = sum(mine, l => l.amount), wallet = W[currency], row = { currency, label: CURRENCY_LABELS[currency], total, wallet, affordable: total <= wallet, shortBy: Math.max(0, total - wallet), lines: mine,
      timeToAfford: 0, timeBasis: null, timeIsReliable: true, timeReason: null, note: null };
    if (currency === 'dp') {
      const spent = sum(mine.filter(l => l.mode === 'spend'), l => l.amount), freed = -sum(mine.filter(l => l.mode === 'free'), l => l.amount);
      row.allocated = sum(mine.filter(l => l.mode === 'allocate'), l => l.amount); row.spentForGood = spent; row.freed = freed;
      row.note = [spent > 0 ? `${spent} of these Divinity Points are used up for good (Armory upgrades)` : null, freed > 0 ? `${freed} come back from Divinities that are switched off` : null,
        'points for a Divinity are allocated, not spent'].filter(Boolean).join('; ') + '.';
    }
    if (currency === 'usp' && mine.some(l => l.mode === 'reserve')) row.note = 'Spendable Ultra Slayer Points = your balance minus what active Upgrades of Time reserve; a new Upgrade of Time reserves its cost the same way.';
    if (currency === 'sp' && !row.affordable && total <= wallet + S.unclaimedSP) row.note = 'Covered once you ascend: the pending Slayer Points count.';
    if (!row.affordable) {
      const t = timeToAfford(game, ctx.save, { currency, cost: total, wallet, affordable: false }, { model: ctx.model, activity: ctx.opts.activity, assumptions: ctx.opts.assumptions, observed: ctx.opts.observed });
      Object.assign(row, { timeToAfford: t.time, timeBasis: t.basis, timeIsReliable: t.reliable, timeReason: t.reason });
    }
    out.push(row);
  }
  const missing = materials.filter(m => m.need != null && m.have != null && m.have < m.need);
  return { currencies: out, materials, materialsMissing: missing, notes };
}

// ───────────────────────────── simulate ─────────────────────────────

/**
 * Values a cart of hypothetical changes against the save as it is.
 * @param {object} game indexGame(...)  @param {object} save indexSave(...)
 * @param {object[]} changes  cart items (see listChanges; normalizeCart is applied)
 * @param {{activity?: object, assumptions?: object, profile?: {activeHoursPerDay?: number, offlineHoursPerDay?: number}, assume?: object,
 *          observed?: object, marginals?: boolean, bulkLevels?: number}} [opts]
 *   activity / assumptions / observed: as rankPurchases (the advisor's activity profile, model switches, measured income)
 *   profile / assume: as evaluateDivinitySet (hours per day; habits a Divinity changes)
 * @returns {{
 *   items: object[],        every cart item: { key, kind, id, n, on, name, label, valid, problem, state, blockedBy, unlockedByCart, effectText, note,
 *                             costs, materials, status, statusText, indicative, confidence, advisor, marginal, share, stones }
 *                             status: 'modelled' (it moves the income) | 'nothing' (a modelled effect that changes nothing next to the
 *                             rest of the cart) | 'unmodelled' (no modelled effect: NOT a zero gain) | 'stones' (valued by the Stones
 *                             of Time model: see `stones`) | 'invalid'
 *                             marginal: the cart against the cart without the item (same shape as deltas), null when not computed
 *                             share: its part of what the cart's items add to souls per day (log scale, among the items that raise
 *                             it; null for an item that lowers it)
 *   before: object, after: object,   income { souls: { running, rage, kills, chestHunt, ascendingHeights, grappleRun, minigames, active, offline, perDay },
 *                             coins: { active, scalable, offline, perDay } }: per second while in that mode; perDay under the play profile.
 *                             souls.kills = running + rage (the advisor's gainSouls); coins.scalable = the advisor's gainCoins figure
 *   deltas: object,         relative change of each figure (0.05 = +5%)
 *   headline: { souls: number, coins: number, soulsActive: number, soulsOffline: number },   per day, active play, closed game
 *   stones: object|null,    { gain, valueBefore, valueAfter, items } of the Stones of Time model when the cart has stone items
 *   costs: { currencies: object[], materials: object[], materialsMissing: object[], notes: string[] },
 *   affordable: boolean, timeToAfford: number|null, timeIsReliable: boolean, timeReasons: string[],
 *   profile: object, activity: object, warnings: string[], notes: string[], assumptions: object, unsupported: object[] }}
 */
export function simulate(game, save, changes, opts = {}) {
  const D = { ...WHATIF_DEFAULTS, ...Object.fromEntries(Object.entries(opts).filter(([k]) => k in WHATIF_DEFAULTS)) };
  const ctx = context(game, save, opts), cart = normalizeCart(changes);
  const items = cart.map(ch => resolveItem(ctx, ch, D)), valid = items.filter(it => it.valid);
  const warnings = [], notes = [];

  // income model: the whole cart, then the cart without each item
  const before = ctx.base, full = evaluate(ctx, valid);
  const beforeIncome = evaluate(ctx, []).income, deltas = compare(beforeIncome, full.income);
  const incomeItems = valid.filter(it => !STONE_KINDS.has(it.kind)), stoneItems = valid.filter(it => STONE_KINDS.has(it.kind));
  const withMarginals = D.marginals && incomeItems.length <= D.maxMarginalItems;
  const moved = m => !!m && [...Object.values(m.souls), ...Object.values(m.coins)].some(x => x != null && Math.abs(x) > D.negligible);
  for (const it of incomeItems) it.marginal = !withMarginals ? null : incomeItems.length === 1 ? deltas : compare(evaluate(ctx, valid.filter(x => x !== it)).income, full.income);
  // share of the souls-per-day gain: among the items that raise it, on a log scale (factors multiply); an item that lowers it has none
  const lift = it => { const m = it.marginal?.souls.perDay; return m != null && Number.isFinite(m) && m > -1 ? Math.log1p(m) : null; };
  const raised = sum(incomeItems, it => Math.max(0, lift(it) ?? 0));
  for (const it of incomeItems) {
    const l = lift(it);
    it.share = l == null || l < 0 ? null : raised > 0 ? l / raised : 0;
    it.status = it.marginal ? (moved(it.marginal) ? 'modelled' : it.unmodelled ? 'unmodelled' : 'nothing') : it.unmodelled ? 'unmodelled' : 'modelled';
    it.statusText = it.status === 'unmodelled' ? it.unmodelled : it.status === 'nothing' ? 'A modelled effect that changes nothing next to the rest of this cart.' : it.marginal ? null : 'Part of the total; not valued on its own in a cart this large.';
    if (it.status === 'modelled') it.unmodelled = null;
  }

  // Stones of Time model: its own number, never mixed into the income figures
  let stones = null;
  if (stoneItems.length) {
    const v0 = stonesValue(ctx, []), v1 = stonesValue(ctx, stoneItems), ratio = (a, b) => clean((1 + a) / (1 + b) - 1);
    for (const it of stoneItems) {
      const without = stonesValue(ctx, stoneItems.filter(x => x !== it)), alone = stonesValue(ctx, [it]);
      it.stones = { marginal: ratio(v1, without), alone: ratio(alone, v0) };
      it.marginal = null; it.share = null;
      it.status = it.unmodelled ? 'unmodelled' : 'stones';
      it.statusText = it.unmodelled ?? (Math.abs(it.stones.marginal) <= D.negligible ? 'Adds nothing in the Stones of Time model next to the rest of this cart.' : null);
    }
    stones = { gain: ratio(v1, v0), valueBefore: v0, valueAfter: v1, items: stoneItems.map(it => it.key),
      note: 'Stone ranks and Upgrades of Time are valued by the Stones of Time model with its own play-style shares, as in the advisor. Their gain is comparable with other stone purchases, not with the income figures of this cart, and it is not part of them.' };
  }
  for (const it of items) if (!it.valid) { it.status = 'invalid'; it.statusText = it.problem; it.marginal = null; it.share = null; }

  // requirements
  const opened = unlockedByCart(ctx, items, D);
  for (const it of valid) {
    it.unlockedByCart = false;
    if (it.state !== 'locked') continue;
    const o = opened.get(it.key);
    if (o?.open) { it.unlockedByCart = true; continue; }
    if (o && o.missing.length) it.blockedBy = o.missing;
    if (it.kind === 'stone' && it.unlockUot && stoneItems.some(x => x.kind === 'upgradeOfTime' && x.id === it.unlockUot)) { it.unlockedByCart = true; continue; }
    warnings.push(`${it.name} is locked today${it.blockedBy.length ? `: needs ${it.blockedBy.join('; ')}` : ''}. The numbers assume you have it anyway.`);
  }
  for (const it of items) if (!it.valid) warnings.push(`${it.name}: ${it.problem} It is left out.`);
  for (const r of full.replaced) notes.push(`${ctx.effectById.get(r.by)?.name ?? 'A Divinity'} replaces ${r.name}: only one of that group can be active, so ${r.name} is switched off and its ${r.cost} Divinity Points come back.`);
  for (const v of full.raw.violations ?? []) warnings.push(`Not allowed by the game: ${v}.`);
  const touched = new Set(incomeItems.filter(it => it.kind === 'divinity').map(it => it.id));
  for (const v of full.raw.void ?? []) if (touched.has(v.id)) warnings.push(`${v.name} does nothing with this set: ${v.reason}`);
  notes.push(...(full.raw.habitNotes ?? []));
  if (incomeItems.some(it => it.kind === 'purchase' && /Astral Lock/.test(it.note ?? ''))) notes.push('An Ascension Upgrade with an Astral Lock is counted as active, as the advisor does; in the game its effect starts after the next Ultra Ascension.');
  if (!withMarginals && D.marginals && incomeItems.length > 1) notes.push(`With more than ${D.maxMarginalItems} items the cart is valued as a whole only.`);


  // costs
  const costs = cartCosts(ctx, items, full.replaced);
  const affordable = costs.currencies.every(c => c.affordable) && !costs.materialsMissing.length;
  const waits = costs.currencies.filter(c => !c.affordable), timeReasons = [...new Set(waits.filter(c => c.timeToAfford == null || !c.timeIsReliable).map(c => `${c.label}: ${c.timeReason ?? 'no estimate'}`))];
  if (costs.materialsMissing.length) timeReasons.push(`Materials missing (${costs.materialsMissing.map(m => m.name).join(', ')}); drop rates are not part of the income model.`);
  const known = waits.every(c => c.timeToAfford != null) && !costs.materialsMissing.length;

  const P = before.profile;
  return {
    items: items.map(({ patch, unmodelled, listCost, uotKey, unlockUot, ...rest }) => rest),
    before: beforeIncome, after: full.income, deltas,
    headline: { souls: deltas.souls.perDay, coins: deltas.coins.perDay, soulsActive: deltas.souls.active, soulsOffline: deltas.souls.offline },
    stones, costs, affordable, timeToAfford: affordable ? 0 : known ? Math.max(0, ...waits.map(c => c.timeToAfford)) : null,
    timeIsReliable: affordable || (known && waits.every(c => c.timeIsReliable)), timeReasons,
    profile: { activeHoursPerDay: P.activeHoursPerDay, offlineHoursPerDay: P.offlineHoursPerDay, origin: P.origin }, activity: ctx.activity,
    warnings, notes,
    assumptions: {
      sameHabits: 'Before and after use one activity profile and one split between active play and the closed game: those of your save. A purchase does not change how you play here.',
      hoursPerDay: `${+P.activeHoursPerDay.toFixed(2)} h of active play and ${+P.offlineHoursPerDay.toFixed(2)} h closed per day (${P.origin.activeHoursPerDay === 'save' ? 'lifetime kills at today\'s kill rate: rough' : P.origin.activeHoursPerDay}).`,
      walletsUntouched: 'What you would have left after paying is not part of the "after" income: wallets do not feed the income model.',
      pricesToday: 'Prices are today\'s, except that price reductions in the cart are assumed bought first. Equipment levels follow the game\'s cost rule.',
      divinityHabits: { ...ASSUME, ...(opts.assume ?? {}) },
      stonesApart: 'Stone ranks and Upgrades of Time keep the Stones of Time model and are not written into the income figures.',
      lockedCounted: 'A locked item in the cart is counted as if you had it; the warnings say what it still needs.',
    },
    unsupported: UNSUPPORTED,
  };
}

// ───────────────────────────── what can be added ─────────────────────────────

/**
 * Everything a cart can hold for this save, for a search box.
 * @returns {{key: string, change: object, kind: string, label: string, name: string, detail: string, currency: string|null, cost: number|null,
 *            state: 'available'|'locked', blockedBy: string[], max: number, search: string}[]}
 *   change: what to put into the cart (counts can be raised up to `max`); cost: of one unit, in `currency`
 */
export function listChanges(game, save, opts = {}) {
  const ctx = context(game, save, opts);
  if (ctx.catalogue) return ctx.catalogue;
  const D = WHATIF_DEFAULTS, out = [];
  const add = (change, x) => out.push({ key: changeKey(change), change, kind: change.kind, label: CHANGE_LABELS[change.kind], detail: '', currency: null, cost: null, state: 'available', blockedBy: [], max: 1, ...x });
  const pieces = new Set();
  for (const p of ctx.purchases) {
    if (p.kind === 'upgrade' || p.kind === 'ascension' || p.kind === 'craftable') {
      add({ kind: 'purchase', id: p.id }, { label: p.kind === 'upgrade' ? 'Upgrade' : p.kind === 'ascension' ? 'Ascension Upgrade' : 'Permanent item (crafted)', name: p.name, detail: p.effectText ?? '',
        currency: p.kind === 'ascension' ? 'sp' : 'coins', cost: p.cost, state: p.state, blockedBy: p.blockedBy ?? [] });
    } else if (p.kind === 'equipment' && !pieces.has(p.refId)) {
      pieces.add(p.refId);
      const e = ctx.equipment.get(p.refId);
      add({ kind: 'equipment', id: e.id, n: 1 }, { name: e.name, detail: `level ${e.level}${e.nextUpgradeLevel?.levelsToGo > 0 ? `; ${e.nextUpgradeLevel.upgrade.name} at ${e.nextUpgradeLevel.level}` : ''}`, currency: 'coins',
        cost: equipmentCost(e.baseCost, e.level, 1), max: D.maxEquipmentLevels,
        milestone: e.nextUpgradeLevel?.levelsToGo > 0 ? { levels: e.nextUpgradeLevel.levelsToGo, level: e.nextUpgradeLevel.level, upgradeId: e.nextUpgradeLevel.upgrade.id, upgradeName: e.nextUpgradeLevel.upgrade.name } : null });
    } else if (p.kind === 'divinity') {
      add({ kind: 'divinity', id: p.refId, on: true }, { label: p.dark ? 'Dark Divinity' : 'Divinity', name: `${p.name}: switch on`, detail: p.effectText ?? '', currency: 'dp', cost: p.cost, state: p.state, blockedBy: p.blockedBy ?? [] });
    } else if (p.kind === 'upgradeOfTime') {
      add({ kind: 'upgradeOfTime', id: p.refId }, { name: p.name, detail: p.effectText ?? '', currency: 'usp', cost: p.cost, state: p.state, blockedBy: p.blockedBy ?? [] });
    } else if (p.kind === 'soulUpgrade') {
      const s = ctx.soul.items.find(x => x.id === p.refId);
      add({ kind: 'soulUpgrade', id: p.refId, n: 1 }, { name: s.name, detail: `enhancement ${s.level} of ${s.maxLevel}; ${s.effect?.text ?? ''}`, currency: 'jewels', cost: p.cost, max: s.maxLevel - s.level });
    }
  }
  for (const st of ctx.stones.stones) add({ kind: 'stone', id: st.key, n: 1 }, { name: st.name, detail: `rank ${st.rank}`, currency: 'usp', cost: 1, state: st.unlocked ? 'available' : 'locked', blockedBy: st.unlocked ? [] : ['the stone is not unlocked'], max: D.maxStoneRanks });
  for (const d of ctx.div.items) if (d.active && d.dark) add({ kind: 'divinity', id: d.id, on: false }, { label: 'Dark Divinity', name: `${d.name}: switch off`, detail: d.effect?.text ?? '', currency: 'dp', cost: -d.cost });
  for (const a of ctx.armory.items) {
    if (a.isKeyItem) continue;
    const where = (a.loadouts ?? []).map(id => ctx.loadoutById.get(id)?.name).filter(Boolean);
    add({ kind: 'armoryLevel', id: a.uid, n: 1 }, { name: `${a.name} +${a.level}${a.excellent ? ' Excellent' : ''}`, detail: `${a.slot ?? ''}; in: ${where.join(', ') || 'no loadout'}`, currency: 'dp', cost: armoryUpgradeStep(a.level).divinityPoints, max: D.maxArmoryLevels });
  }
  for (const [purpose, text] of Object.entries(LOADOUT_PURPOSES)) {
    const now = purpose === 'equipped' ? 'equipped' : ctx.loadoutType[purpose] ? `auto_${ctx.loadoutType[purpose].id}` : null;
    if (purpose !== 'equipped' && !ctx.loadoutType[purpose]) continue;
    for (const lo of ctx.armory.loadouts) {
      if (lo.id === now || !lo.items.length || lo.id === 'equipped' && purpose === 'equipped') continue;
      const same = now && ctx.loadoutById.get(now) && [...lo.uids].sort().join() === [...ctx.loadoutById.get(now).uids].sort().join();
      if (same) continue;
      add({ kind: 'loadout', id: purpose, to: lo.id }, { key: `loadout:${purpose}>${lo.id}`, name: `${text.split(' (')[0]}: use "${lo.name}"`, detail: `${lo.items.length} items; ${text}`, cost: 0 });
    }
  }
  for (const x of out) x.search = `${x.name} ${x.label} ${x.detail}`.toLowerCase();
  ctx.catalogue = out;
  return out;
}
