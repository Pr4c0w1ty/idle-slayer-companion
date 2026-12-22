// "What should I buy next": lists everything the player can buy now or soon and values each purchase with the income
// model (engine/income.js). Pure ES module, no dependencies; runs in the browser and in Node.
//
// HOW A PURCHASE IS VALUED
//   The purchase is applied to the model's state and the whole model is evaluated again. The gain is the difference
//   of the two evaluations (expected souls per second and expected coins per second in active play, under one explicit
//   activity profile). There is no per-effect approximation anywhere in this file.
//
// BUCKETS (income_model.md section 5; the bucket of an effect type is data: income.js EFFECT_RULES)
//   valued    the gain follows from the save and the game data alone
//   partial   the gain needs behavioural weights (kill mix, Rage / event uptime) or uncalibrated rates. When the model
//             has the term, an INDICATIVE number is given and flagged; otherwise there is no number
//   unvalued  no income effect of its own (unlock, convenience, materials, armory supply, quests)
//   Only 'valued' purchases are ranked. 'partial' and 'unvalued' are listed apart, never mixed in with invented numbers.
//
// WHAT THE CALIBRATION FACTOR DOES NOT CHANGE
//   The one global souls multiplier (assumptions.calibration) cancels in every relative gain, so rankings are identical
//   for any value. The same holds for every behavioural weight when a purchase acts on the shared chain (souls list,
//   achievements, Soul Reaper, in-game, criticals, CpS): its gain is the same number whatever the activity profile.
//   Purchases that act on one kill method (Bow, Wind Dash, Boost Kill), on Giants, Rage, Boost, spawn rates or Random
//   Events do depend on the profile; those carry a `sensitivity` list and are reported as 'partial'.
//
// SCOPE: gainSouls / gainCoins are gains of ACTIVE-PLAY income from kills (income.js). The closed game and the minigames
// are valued next to them (see "WHAT A PURCHASE IS SCORED ON" below); minions, quests and the Bonus Stage are not in
// the model. A purchase that multiplies the shared souls chain raises every source alike (SoulsBonus is applied to
// offline kills and to minigame souls); in-game, bow, Boost and Wind Dash effects do not apply offline.
//
// TIME TO AFFORD: every entry carries timeToAfford, timeBasis ('model' | 'observed'), timeIsReliable and timeReason.
//   A measured income (opts.observed, from income.js snapshot / incomeFromSnapshots) is preferred. Model-based coin
//   times are marked unreliable when the wallet would take more than 30 days to earn at the modelled rate, or when
//   most of the modelled income comes in lumps (Extreme Coins) and the wait is shorter than a few of those.
//   Coin gains are relative changes of the income that scales with purchases (Extreme Coins pay a share of the coin
//   record, which follows the rest). Ultra Slayer Points: Slayer Points still needed by the game's cost rule.
//   Materials: a time only when all materials are in stock (then only coins are missing); otherwise a reason.
//
// ACTIVITY: opts.activity holds OVERRIDES of the save-derived profile (income.js resolveActivity); origins and notes
//   are always returned. activityFromSnapshots gives recent habits as such overrides.
//
// CACHING: models are memoised per (game, save, assumptions) and rankings per (model, options); whatNext accepts
//   opts.ranking. Results are shared objects: read-only.
//
// STONES OF TIME AND UPGRADES OF TIME are not modelled here: their value comes from engine/stones.js (its own
// play-style shares), and the joint plan from planSpendJoint. Their gains are comparable with each other, not with
// the gains of other currencies. Ranking is always inside one currency.
//
// JEWELS OF SOUL: the enhancements of the soul upgrades (state/progress.js soulUpgrades) are purchases of their own
//   currency, 'jewels'. An enhancement is applied to the model like everything else (income.js applyPurchase,
//   { soulUpgrade }).
//
// WHAT A PURCHASE IS SCORED ON (opts.basis, default 'day'): gainSouls / gainCoins stay what they always were, the change
//   of the income from kills in active play. Many purchases also (or only) act while the game is closed or in a
//   minigame: idle souls, idle CpS, equipment levels through per-level idle bonuses, sword damage through the offline
//   kill share. So every evaluation of rankPurchases also carries gainActiveSouls / gainActiveCoins (kills, Rage and
//   minigames), gainOfflineSouls / gainOfflineCoins and gainSoulsPerDay / gainCoinsPerDay under the play profile of
//   engine/divinities.js (hours of active play and hours closed per day, from the save), and with basis 'day' the score
//   is the per-day gain. This is the figure engine/whatIf.js leads with, from the same compositions. dependsOnSplit
//   marks a per-day gain that moves with those hours. basis 'active' restores the score on active-play kills.
//   The per-part calibration (income.js assumptions.calibrationByPart, calibrationFromHistory below) changes the weight
//   of each kind of play in that mix; it does not change gainSouls of a shared-chain purchase.

import { upgrades, equipment, ascensionTree, divinities, crafting, soulUpgrades } from '../state/progress.js';
import { resolveStones, buildStoneModel, assumptionsFromSave, nextRankGains, upgradeOfTimeValues, planSpendJoint, uspCost } from './stones.js';
import {
  buildIncomeModel, computeModel, applyPurchase, withAssumptions, expectedSoulsPerSecond, expectedCoinsPerSecond, defaultActivity, expectedMinigameIncome, expectedOfflineSoulsPerSecond, expectedOfflineCoinsPerSecond,
  EFFECT_RULES, effectKey, resolveActivity, equipmentCost, upgradeCost, soulsForSlayerPoints, termFactor, termSum, worstConfidence, movement,
} from './income.js';
import { divinityToggle, divinityEffects, playProfile } from './divinities.js';
import { loungeGuide } from './mechanics.js';

/** Currencies a purchase can cost. 'materials' = crafted items (materials, often plus coins); 'jewels' = Jewels of Soul. */
export const CURRENCIES = ['coins', 'sp', 'usp', 'dp', 'materials', 'jewels'];
export const CURRENCY_LABELS = { coins: 'Coins', sp: 'Slayer Points', usp: 'Ultra Slayer Points', dp: 'Divinity Points', materials: 'Materials', jewels: 'Jewels of Soul' };

/** Advisor settings that are choices, not facts. A view can show and change them. */
export const ADVISOR_DEFAULTS = Object.freeze({
  coinWeight: 0.25,        // goal 'balanced': score = souls gain + coinWeight x coin gain (coins only help souls through later purchases)
  cheapFraction: 0.05,     // "buy now": affordable, beneficial and at most this share of the wallet
  bulkLevels: 10,          // equipment: also offer this many levels at once
  basis: 'day',            // what a purchase is scored on: 'day' = income per day under the play profile (active play and the closed game by their hours), 'active' = kills in active play only (the rule before 2026-12-22)
});

// ───────────────────────────── listing ─────────────────────────────

const texts = list => (list ?? []).map(m => m.text || m.name).filter(Boolean);

/**
 * Every purchasable thing right now and soon.
 * Coin upgrades (available, and locked ones with their blockers), equipment levels (next level, a bulk step and the
 * levels up to the next milestone upgrade together with that upgrade), ascension nodes, divinities, Stone of Time
 * ranks and Upgrades of Time, permanent crafted items, enhancements of the soul upgrades (Jewels of Soul).
 * @param {object} game indexGame(...)  @param {object} save indexSave(...)
 * @param {{includeLocked?: boolean, model?: object, scene?: object}} [opts]  scene = gamedata.scene (tuning values)
 * @returns {Purchase[]}
 */
export function listPurchases(game, save, opts = {}) {
  const includeLocked = opts.includeLocked !== false;
  const model = opts.model ?? buildIncomeModel(game, save, { scene: opts.scene });
  const out = [];
  const add = p => out.push({ baseCost: p.cost, discounted: false, blockedBy: [], effectKey: null, effectText: '', note: null, ...p });

  // coin upgrades
  const ups = upgrades(game, save), coins = ups.coins;
  for (const u of ups.items) {
    if (u.currency !== 'coins' || !(u.cost > 0) || u.flags.disabled || u.flags.paid) continue;
    if (u.state !== 'available' && !(includeLocked && u.state === 'locked')) continue;
    const price = upgradeCost(model, game.get(u.id));
    add({ id: `upgrade:${u.id}`, kind: 'upgrade', refId: u.id, name: u.name, cost: price.cost, baseCost: price.baseCost, discounted: price.discounted, currency: 'coins', wallet: coins,
      state: u.state, affordable: u.state === 'available' && price.cost <= coins, blockedBy: texts(u.missing), effectKey: u.effect.key, effectText: u.effect.text,
      note: u.uncertain ? 'One requirement cannot be checked from the files; confirm in the game.' : null, apply: { own: [u.id] } });
  }

  // equipment levels
  const B = { ...ADVISOR_DEFAULTS, ...opts };
  for (const e of equipment(game, save).items) {
    if (!e.unlocked || !(e.baseCost > 0)) continue;
    const step = (k, extra = {}) => {
      const cost = equipmentCost(e.baseCost, e.level, k) + (extra.upgradeCost ?? 0);
      add({ id: `equipment:${e.id}:${extra.tag ?? k}`, kind: 'equipment', refId: e.id, name: extra.name ?? `${e.name}: ${k === 1 ? 'next level' : `${k} levels`} (to ${e.level + k})`, cost, currency: 'coins', wallet: coins,
        state: 'available', affordable: cost <= coins, effectKey: 'benefit_increase_equipment_cps_s', effectText: extra.text ?? `+${k} ${e.name} level${k === 1 ? '' : 's'}`,
        levels: k, apply: { equipment: { id: e.id, levels: k }, ...(extra.own ? { own: extra.own } : {}) } });
    };
    step(1);
    if (B.bulkLevels > 1) step(B.bulkLevels);
    const m = e.nextUpgradeLevel;
    if (m && m.levelsToGo > 0) {
      const up = game.get(m.upgrade.id), price = upgradeCost(model, up);
      step(m.levelsToGo, { tag: 'milestone', upgradeCost: price.cost, own: [m.upgrade.id], name: `${e.name}: ${m.levelsToGo} levels to ${m.level} + ${m.upgrade.name}`,
        text: `+${m.levelsToGo} ${e.name} levels and the upgrade ${m.upgrade.name}` });
    }
  }

  // ascension nodes
  const tree = ascensionTree(game, save);
  for (const n of tree.nodes) {
    if (n.state !== 'buyable' && !(includeLocked && n.state === 'locked')) continue;
    add({ id: `ascension:${n.id}`, kind: 'ascension', refId: n.id, name: n.name, cost: n.cost, currency: 'sp', wallet: tree.slayerPoints, state: n.state === 'buyable' ? 'available' : 'locked',
      affordable: !!n.affordable, blockedBy: texts(n.missing), effectKey: n.effect.key, effectText: n.effect.text, coveredAfterAscension: !!n.costCoveredAfterAscension,
      note: n.flags.astralLock ? 'Astral Lock: the effect starts after the next Ultra Ascension.' : null, delayed: !!n.flags.astralLock, apply: { own: [n.id] } });
  }

  // divinities that are not active
  const div = divinities(game, save);
  for (const d of div.items) {
    if (d.active) continue;
    const ok = d.requirementMet !== false;
    if (!ok && !includeLocked) continue;
    // Divinity Points are allocated, not spent: what can still be allocated is the pool minus the cost of the active ones
    add({ id: `divinity:${d.id}`, kind: 'divinity', refId: d.id, name: d.name, cost: d.cost, currency: 'dp', wallet: div.points.left, pool: div.points.total, state: ok ? 'available' : 'locked',
      affordable: ok && d.cost <= div.points.left, blockedBy: ok ? [] : [d.requiredNode && !d.requiredNode.owned ? `Ascension Upgrade "${d.requiredNode.name}"` : d.requiredBoss ? `Boss "${d.requiredBoss.name}"` : 'requirement not met'],
      effectKey: d.effect.key, effectText: d.effect.text, note: d.dark ? 'Dark Divinity: a toggle; switching it off gives its points back. Other Dark Divinities can be switched off to free points for it.' : 'Stays active until a Reset of all Divinities (20 Divinity Points).', dark: !!d.dark, apply: { own: [d.id] } });
  }

  // Stones of Time and Upgrades of Time: valued by engine/stones.js
  const stones = resolveStones(game, save), sModel = buildStoneModel(game), sa = assumptionsFromSave(game, save).assumptions;
  const usp = stones.usp?.unspent ?? 0;
  for (const g of nextRankGains(sModel, stones.ranks, sa)) {
    if (!g.unlocked && !includeLocked) continue;
    add({ id: `stone:${g.key}`, kind: 'stoneRank', refId: sModel.byKey[g.key]?.id ?? g.key, name: `${g.name}: rank ${g.rank + 1}`, cost: 1, currency: 'usp', wallet: usp, state: g.unlocked ? 'available' : 'locked',
      affordable: g.unlocked && usp >= 1, blockedBy: g.unlocked ? [] : ['the stone is not unlocked'], effectText: `rank ${g.rank} -> ${g.rank + 1}`,
      delegated: { engine: 'stones', gain: g.unlocked ? g.gain : null, status: 'model' }, apply: { stoneRanks: { [g.key]: 1 } } });
  }
  for (const u of upgradeOfTimeValues(game, save, sa)) {
    if (u.active) continue;
    if (!u.available && !includeLocked) continue;
    const def = sModel.upgradesOfTime.find(x => x.id === u.id);
    add({ id: `upgradeOfTime:${u.id}`, kind: 'upgradeOfTime', refId: u.id, name: u.name, cost: u.uspCost, currency: 'usp', wallet: usp, state: u.available ? 'available' : 'locked',
      affordable: u.available && usp >= u.uspCost, blockedBy: u.missing ?? [], effectKey: def?.benefitId ? effectKey(game.get(def.benefitId)) : null, effectText: u.effect || u.description || '',
      delegated: { engine: 'stones', gain: u.status === 'unvalued' ? null : u.kind === 'stoneUnlock' ? u.stoneValue : u.value, status: u.status, rule: u.rule }, apply: def?.upgradeId ? { own: [def.upgradeId] } : {} });
  }

  // permanent crafted items
  for (const c of crafting(game, save).permanent) {
    if (c.crafted) continue;
    if (!c.canCraft && !includeLocked) continue;
    add({ id: `craftable:${c.id}`, kind: 'craftable', refId: c.id, name: c.name, cost: c.coins ?? 0, currency: 'materials', wallet: coins, state: c.canCraft ? 'available' : 'locked', affordable: !!c.canCraft,
      blockedBy: texts(c.missing), effectKey: c.effect.key, effectText: c.effect.text, materials: (c.requirements ?? []).filter(r => r.kind === 'material').map(r => ({ name: r.name, need: r.need, have: r.have })),
      note: c.unlocksUpgrade ? `Unlocks the upgrade ${c.unlocksUpgrade.name}.` : null, apply: { own: [c.id] } });
  }

  // enhancements of the soul upgrades the player owns: one level at a time, each for the same number of Jewels of Soul
  // (game code: SoulUpgrade.GetCurrentEnhancedValue, JewelsOfSoulUpgrade.RefreshButtonAppearance; see progress.js)
  const soul = soulUpgrades(game, save), jewels = soul.jewelsOfSoul ?? 0, shown = x => +Number(x).toFixed(4);
  for (const s of soul.items) {
    if (!s.upgradeOwned || !s.upgradeId || !(s.level >= 1) || s.atMaxLevel || !(s.enhancementCost > 0) || s.nextValue == null) continue;
    add({ id: `soulUpgrade:${s.id}`, kind: 'soulUpgrade', refId: s.id, name: `${s.name}: enhancement ${s.level + 1} of ${s.maxLevel}`, cost: s.enhancementCost, currency: 'jewels', wallet: jewels,
      state: 'available', affordable: s.enhancementCost <= jewels, effectKey: s.effect.key, effectText: `${s.effect.text} Its value goes from ${shown(s.effectiveValue)} to ${shown(s.nextValue)}.`,
      level: s.level, maxLevel: s.maxLevel, upgradeId: s.upgradeId, apply: { soulUpgrade: { id: s.upgradeId, level: s.level + 1 } } });
  }
  return out;
}

// ───────────────────────────── valuation ─────────────────────────────

const BASELINES = new WeakMap();
function baseline(model, activity) {
  let byActivity = BASELINES.get(model);
  if (!byActivity) BASELINES.set(model, byActivity = new Map());
  const key = JSON.stringify(activity);
  let b = byActivity.get(key);
  if (!b) byActivity.set(key, b = { souls: expectedSoulsPerSecond(model, activity), coins: expectedCoinsPerSecond(model, activity), soulsAll: expectedSoulsPerSecond(model, activity, { dimension: 'best' }) });
  return b;
}
const rel = (after, before) => (before > 0 ? after / before - 1 : after > 0 ? Infinity : 0);
const clean = x => (Math.abs(x) < 1e-12 ? 0 : x);

function gains(model, after, activity) {
  const b = baseline(model, activity);
  // coins: the part of the income that scales with the purchase. Extreme Coins pay a share of the coin record, which
  // itself grows with everything else, so over time the total moves by the same relative amount.
  return { gainSouls: clean(rel(expectedSoulsPerSecond(after, activity).perSecond, b.souls.perSecond)), gainCoins: clean(rel(expectedCoinsPerSecond(after, activity).scalablePerSecond, b.coins.scalablePerSecond)) };
}

/** Terms and headline numbers that differ between two models, as readable lines. */
function explain(before, after) {
  const raw = [];
  const fmt = (v, digits) => (Math.abs(v) >= 1e6 || (v !== 0 && Math.abs(v) < 1e-3) ? v.toExponential(digits - 1) : String(+v.toPrecision(digits + 1)));
  // both numbers with just enough digits to show the change (null when they are equal to 12 digits)
  const plain = v => !(Math.abs(v) >= 1e6 || (v !== 0 && Math.abs(v) < 1e-3));
  const pair = (a, b) => {
    for (let d = 4; d <= 12; d++) {
      let x = plain(a) ? a.toPrecision(d + 1) : a.toExponential(d - 1), y = plain(b) ? b.toPrecision(d + 1) : b.toExponential(d - 1);
      if (x === y) continue;
      // drop the trailing zeros both numbers share (2.0000 -> 3.0000 reads 2 -> 3; 20.177 -> 20.180 keeps its digits)
      if (plain(a) && plain(b) && x.includes('.') && y.includes('.') && !/e/.test(x + y)) { while (x.endsWith('0') && y.endsWith('0')) { x = x.slice(0, -1); y = y.slice(0, -1); } if (x.endsWith('.') && y.endsWith('.')) { x = x.slice(0, -1); y = y.slice(0, -1); } else { if (x.endsWith('.')) x += '0'; if (y.endsWith('.')) y += '0'; } }
      return [x, y];
    }
    return null;
  };
  const lines = { push(l) { raw.push(l); }, some(f) { return raw.some(f); } };
  for (const id of new Set([...Object.keys(before.terms), ...Object.keys(after.terms)])) {
    const a = before.terms[id], b = after.terms[id];
    if (id.startsWith('world.') || id.startsWith('costs.') || id.startsWith('stones.')) continue;
    const fa = termFactor(a), fb = termFactor(b), sa = a ? a.sum : 0, sb = b ? b.sum : 0;
    if (Math.abs(fb - fa) <= 1e-12 * Math.max(1, Math.abs(fa))) continue;
    const additive = sa !== sb && (a?.product ?? 1) === (b?.product ?? 1);
    lines.push({ term: id, label: (b ?? a).label, from: additive ? termSum(a) : fa, to: additive ? termSum(b) : fb, prefix: additive ? '' : 'x' });
  }
  for (const d of after.dimensions) {
    const d0 = before.dimensions.find(x => x.id === d.id);
    for (const e of [...d.enemies, d.giant].filter(Boolean)) {
      const e0 = [...(d0?.enemies ?? []), d0?.giant].filter(Boolean).find(x => x.baseId === e.baseId);
      if (e0 && e0.id !== e.id && !lines.some(l => l.term === `enemy.${e.baseId}`)) lines.push({ term: `enemy.${e.baseId}`, label: e.name, from: e0.souls, to: e.souls, text: `${e0.name} -> ${e.name}: base souls ${e0.souls} -> ${e.souls}, base coins ${e0.coins} -> ${e.coins}, HP ${e0.hp} -> ${e.hp}` });
      if (e0 && e.giant && e0.unlocked !== e.unlocked && !lines.some(l => l.term === `giant.${e.baseId}`)) lines.push({ term: `giant.${e.baseId}`, label: e.name, from: 0, to: 1, text: `${e.name} starts to spawn in ${d.name}` });
    }
  }
  const A = before.derived, Z = after.derived;
  if (Z.cps !== A.cps) lines.push({ term: 'cps', label: 'CpS', from: A.cps, to: Z.cps, prefix: '' });
  if (Z.boostKill !== A.boostKill) lines.push({ term: 'boostKill', label: 'Boost Kill', from: A.boostKill, to: Z.boostKill, text: `Boost Kill: x${A.boostKill} -> x${Z.boostKill}` });
  // text with enough precision to show the change; lines whose numbers do not differ are dropped
  const out = [];
  for (const l of raw) {
    if (l.text) { out.push({ ...l, change: l.from > 0 ? l.to / l.from - 1 : null }); continue; }
    const shown = pair(l.from, l.to);
    if (!shown) continue;
    const change = l.from > 0 ? l.to / l.from - 1 : null, { prefix, ...rest } = l;
    const pct = change != null && Math.abs(change) < 10 ? ` (${change >= 0 ? '+' : ''}${+(change * 100).toPrecision(3)}%)` : '';
    out.push({ ...rest, change, text: `${l.label}: ${prefix}${shown[0]} -> ${prefix}${shown[1]}${pct}` });
  }
  return out;
}

/** Alternative activities and assumptions worth showing for a purchase, chosen from the terms it changes. */
function sensitivityVariants(changedTerms, activity) {
  const has = prefix => changedTerms.some(t => t.startsWith(prefix));
  const v = [];
  const share = activity.killShare ?? { sword: 1, bow: 0, windDash: 0 };
  if (has('souls.bow')) v.push({ what: 'bow share of kills 20%', activity: { killShare: { sword: Math.max(0, 0.8 - share.windDash), bow: 0.2, windDash: share.windDash } } }, { what: 'bow share of kills 70%', activity: { killShare: { sword: Math.max(0, 0.3 - share.windDash), bow: 0.7, windDash: Math.min(0.3, share.windDash) } } });
  if (has('souls.windDash')) v.push({ what: 'Wind Dash share of kills doubled', activity: { killShare: { sword: Math.max(0, share.sword - share.windDash), bow: share.bow, windDash: share.windDash * 2 } } });
  if (has('souls.giants') || has('rates.giantSpawn') || has('giant.')) v.push({ what: 'half of the Giants killed', activity: { giantKillFraction: 0.5 } }, { what: 'every Giant killed', activity: { giantKillFraction: 1 } });
  if (has('souls.rage') || has('rates.rage') || has('rates.swordDamage')) v.push({ what: 'no Rage Mode', activity: { rageUse: 0, ragesPerHour: 0 } }, { what: 'Rage Mode on every cooldown', activity: { rageUse: 1, ragesPerHour: null } });
  if (has('events.')) v.push({ what: 'half of the Random Boxes hit', activity: { boxHitFraction: 0.5 } }, { what: 'every Random Box hit', activity: { boxHitFraction: 1 } });
  if (has('boostKill') || has('rates.boost') || has('souls.windDash')) v.push({ what: 'Boost never used', activity: { boostUse: 0, speedFactor: null, killsDuringBoost: null } }, { what: 'Boost on every cooldown', activity: { boostUse: 1, speedFactor: null, killsDuringBoost: null } });
  if (has('boostKill')) v.push({ what: 'Augmented Boost Kill x3 (the wiki reading; the code says x4)', assumptions: { augmentedBoostKillMultiplier: 3 } });
  if (has('souls.location') || has('souls.enemyType') || has('souls.enemy.') || has('enemy.')) v.push({ what: 'staying in the current location', activity: { dimension: 'current' } });
  return v;
}

/**
 * Income by mode, composed exactly as engine/divinities.js evaluateDivinitySet composes its totals: souls in active play
 * = kills, Rage and the three minigames; coins in active play = the part that scales with purchases plus the Ascending
 * Heights and Grapple Run chests; the closed game apart.
 */
function modeIncome(model, activity) {
  const s = expectedSoulsPerSecond(model, activity), c = expectedCoinsPerSecond(model, activity), g = expectedMinigameIncome(model, activity).parts;
  return { activeSouls: s.parts.small + s.parts.giants + s.parts.rage + g.chestHunt.soulsPerSecond + g.ascendingHeights.soulsPerSecond + g.grappleRun.soulsPerSecond,
    activeCoins: c.scalablePerSecond + g.ascendingHeights.coinsPerSecond + g.grappleRun.coinsPerSecond,
    offlineSouls: expectedOfflineSoulsPerSecond(model).perSecond, offlineCoins: expectedOfflineCoinsPerSecond(model).perSecond };
}
function modeBaseline(model, activity) {
  const b = baseline(model, activity);
  return (b.modes ??= modeIncome(model, activity));
}

/**
 * A per-day gain is called dependent on the split between active play and the closed game when the two gains differ
 * by more than this share of the larger one. [choice: below it the per-day number moves by a fraction of a percentage
 * point whatever the split]
 */
export const MIX_DEPENDENT_SPREAD = 0.05;

/**
 * Gains of a purchase beyond the kills of active play: gainActiveSouls (kills, Rage and minigames), gainActiveCoins,
 * gainOfflineSouls / gainOfflineCoins (the closed game), and with a play profile (hours of active play and hours closed
 * per day, engine/divinities.js playProfile) gainSoulsPerDay / gainCoinsPerDay. dependsOnSplit: the purchase does not
 * move active play and the closed game alike, so its per-day gain moves with those hours.
 */
function modeGains(model, after, activity, profile) {
  const b = modeBaseline(model, activity), a = modeIncome(after, activity);
  const g = { gainActiveSouls: clean(rel(a.activeSouls, b.activeSouls)), gainActiveCoins: clean(rel(a.activeCoins, b.activeCoins)), gainOfflineSouls: clean(rel(a.offlineSouls, b.offlineSouls)),
    gainOfflineCoins: clean(rel(a.offlineCoins, b.offlineCoins)), gainSoulsPerDay: null, gainCoinsPerDay: null, dependsOnSplit: false };
  if (profile) {
    const perDay = (x, act, off) => profile.activeHoursPerDay * x[act] + profile.offlineHoursPerDay * x[off];
    g.gainSoulsPerDay = clean(rel(perDay(a, 'activeSouls', 'offlineSouls'), perDay(b, 'activeSouls', 'offlineSouls')));
    g.gainCoinsPerDay = clean(rel(perDay(a, 'activeCoins', 'offlineCoins'), perDay(b, 'activeCoins', 'offlineCoins')));
  }
  const spread = (x, y) => Math.abs(x - y) > MIX_DEPENDENT_SPREAD * Math.max(Math.abs(x), Math.abs(y));
  g.dependsOnSplit = spread(g.gainActiveSouls, g.gainOfflineSouls) || spread(g.gainActiveCoins, g.gainOfflineCoins);
  return g;
}
const NO_MODES = Object.freeze({ gainActiveSouls: null, gainActiveCoins: null, gainOfflineSouls: null, gainOfflineCoins: null, gainSoulsPerDay: null, gainCoinsPerDay: null, dependsOnSplit: false });

/**
 * Value of one purchase: the model with the purchase applied against the model without it.
 * @param {object} model   buildIncomeModel(...)
 * @param {Purchase} purchase  from listPurchases
 * @param {object} [activity]  defaultActivity() / activityFromSave().activity
 * @param {{profile?: {activeHoursPerDay: number, offlineHoursPerDay: number}, modes?: boolean}} [o]
 *   modes (or a profile): also value the purchase in the minigames and in the closed game, and with a profile per day
 *   (gainActiveSouls, gainActiveCoins, gainOfflineSouls, gainOfflineCoins, gainSoulsPerDay, gainCoinsPerDay,
 *   dependsOnSplit; null without it). A purchase the active-play view has no number for gets one when these move
 *   (an effect on the closed game or on a minigame); gainSouls / gainCoins are then 0, their meaning is unchanged.
 * @returns {{gainSouls:number|null, gainCoins:number|null, bucket:'valued'|'partial'|'unvalued', indicative:boolean,
 *            confidence:string, explanation:{term:string,label:string,from:number,to:number,change:number|null,text:string}[], summary:string,
 *            sensitivity:{what:string, gainSouls:number, gainCoins:number}[], local:{dimension:string,name:string,gainSouls:number}|null, delegated:object|null}}
 *   gainSouls / gainCoins: relative gain of expected souls / coins per second (0.05 = +5%); null = no number.
 *   indicative: true when the number rests on behavioural weights (bucket 'partial').
 *   local: for effects tied to a location, an enemy or an element, the largest gain inside one location.
 */
export function evaluatePurchase(model, purchase, activity = defaultActivity(), o = {}) {
  const rule = purchase.effectKey ? EFFECT_RULES[purchase.effectKey] ?? null : null;
  // Stones and Upgrades of Time: the number comes from engine/stones.js
  if (purchase.delegated) {
    const g = purchase.delegated.gain;
    return { gainSouls: g, gainCoins: null, bucket: g == null ? 'unvalued' : 'valued', indicative: false, confidence: purchase.delegated.status === 'manual' ? 'UNK' : 'S1',
      explanation: [], summary: g == null ? 'No soul value in the Stones of Time model.' : `Valued by the Stones of Time model (its play-style shares): ${(g * 100).toFixed(2)}% souls.`,
      sensitivity: [], local: null, delegated: purchase.delegated, ...NO_MODES };
  }
  if (rule && rule.term.startsWith('costs.')) {
    return { ...NO_MODES, gainSouls: null, gainCoins: null, bucket: 'partial', indicative: false, confidence: rule.confidence, explanation: [], summary: 'Lowers the price of other upgrades (income.js upgradeCost applies it once owned); no income effect of its own.', sensitivity: [], local: null, delegated: null };
  }
  const after = applyPurchase(model, purchase);
  const explanation = explain(model, after);
  const g = gains(model, after, activity);
  const changed = explanation.map(l => l.term);
  const wantModes = !!(o.profile || o.modes), modes = wantModes ? modeGains(model, after, activity, o.profile ?? null) : NO_MODES;
  const beyondKills = wantModes && [modes.gainActiveSouls, modes.gainActiveCoins, modes.gainOfflineSouls, modes.gainOfflineCoins].some(x => x !== 0);
  let bucket = purchase.kind === 'equipment' ? 'valued' : rule ? rule.bucket : changed.length ? 'partial' : 'unvalued';
  const modelled = purchase.kind === 'equipment' || (rule ? rule.modelled : changed.length > 0);
  if (bucket !== 'unvalued' && !modelled && !beyondKills) {
    return { ...NO_MODES, gainSouls: null, gainCoins: null, bucket, indicative: false, confidence: rule?.confidence ?? 'UNK', explanation: [], summary: 'The income model has no term for this effect yet (it needs activity or minigame data); no number is given.',
      sensitivity: [], local: null, delegated: null };
  }
  if (bucket === 'unvalued') {
    return { ...NO_MODES, gainSouls: null, gainCoins: null, bucket, indicative: false, confidence: rule?.confidence ?? 'UNK', explanation, summary: 'No income effect of its own (unlock, convenience, materials, armory or quests).', sensitivity: [], local: null, delegated: null };
  }
  // effects of one kill method, Giants, Rage or events inside a "valued" bundle still depend on the activity profile
  const behavioural = changed.some(t => /^(souls\.(bow|windDash|giants|rage|shiny)|rates\.|events\.|giant\.|boostKill|coins\.(pickup|enemy|gems))/.test(t));
  if (bucket === 'valued' && behavioural && purchase.kind !== 'equipment') bucket = 'partial';
  // largest gain inside a single location, for location / enemy / element effects
  let local = null;
  if (changed.some(t => /^(souls\.(location|enemyType|enemy)|enemy\.|giant\.)/.test(t))) {
    const b = baseline(model, activity).soulsAll.byDimension, a = expectedSoulsPerSecond(after, activity, { dimension: 'best' }).byDimension;
    for (const row of a) { const r0 = b.find(x => x.dimension === row.dimension); const gain = r0 ? clean(rel(row.perSecond, r0.perSecond)) : 0; if (!local || gain > local.gainSouls) local = { dimension: row.dimension, name: row.name, gainSouls: gain }; }
  }
  const sensitivity = [];
  for (const v of sensitivityVariants(changed, activity)) {
    const act = v.activity ? { ...activity, ...v.activity } : activity;
    const m0 = v.assumptions ? withAssumptions(model, v.assumptions) : model;
    const m1 = v.assumptions ? applyPurchase(m0, purchase) : after;
    const alt = gains(m0, m1, act);
    if (Math.abs(alt.gainSouls - g.gainSouls) > 1e-9 || Math.abs(alt.gainCoins - g.gainCoins) > 1e-9) sensitivity.push({ what: v.what, gainSouls: alt.gainSouls, gainCoins: alt.gainCoins });
  }
  let confidence = rule?.confidence ?? (purchase.kind === 'equipment' ? 'D' : 'INF');
  for (const t of changed) if (after.terms[t]?.confidence) confidence = worstConfidence(confidence, after.terms[t].confidence);
  if (bucket === 'partial') confidence = worstConfidence(confidence, 'INF');
  const pc = x => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(Math.abs(x) < 0.001 ? 4 : 2)}%`;
  const day = modes.gainSoulsPerDay != null && (modes.dependsOnSplit || beyondKills && g.gainSouls === 0)
    ? ` Per day: souls ${pc(modes.gainSoulsPerDay)}, coins ${pc(modes.gainCoinsPerDay)} (game closed: souls ${pc(modes.gainOfflineSouls)}, coins ${pc(modes.gainOfflineCoins)}); this moves with your split between active play and the closed game.` : '';
  const summary = `${explanation.slice(0, 3).map(l => l.text).join('; ') || 'no model term changes'}. Souls ${pc(g.gainSouls)}, coins ${pc(g.gainCoins)} in active play${bucket === 'partial' ? ' (indicative: depends on how you play)' : ''}${purchase.delayed ? '; active after the next Ultra Ascension' : ''}.${day}`;
  return { ...g, ...modes, bucket, indicative: bucket === 'partial', confidence, explanation, summary, sensitivity, local, delegated: null };
}

// ───────────────────────────── ranking ─────────────────────────────

/** Model-based coin times are not shown as reliable when the wallet itself would take longer than this to earn. */
export const IMPLAUSIBLE_WALLET_SECONDS = 30 * 86400;
/** A lumpy income needs this many lumps before its mean rate says much about a waiting time. */
export const LUMPS_FOR_A_RELIABLE_TIME = 3;

const RANKINGS = new WeakMap();

/**
 * All purchases, valued and ranked inside each currency by gain per cost.
 * @param {object} game  @param {object} save
 * @param {{activity?: object, goal?: 'souls'|'coins'|'balanced', currency?: string, includeLocked?: boolean, limit?: number,
 *          assumptions?: object, coinWeight?: number, scene?: object,
 *          observed?: {soulsPerSecond?: number, coinsPerSecond?: number, seconds?: number}}} [opts]
 *   activity = overrides of the save-derived activity profile (income.js resolveActivity: the other fields keep their
 *     save-derived values and origins; overridden ones are marked 'manual')
 *   observed = measured income (income.js incomeFromSnapshots) used for time-to-afford instead of the model
 *   scene = tuning values; default game.scene
 * @returns {{goal:string, activity:object, activityOrigin:object, activityNotes:string[], income:object,
 *            currencies:Record<string, CurrencyRanking>,
 *            counts:{valued:number, partial:number, unvalued:number, total:number}, coinsToSouls:object, notes:string[]}}
 *   currencies[c] = { currency, label, wallet, ranked: [...], partial: [...], unvalued: [...], plan? }
 *   every entry = the purchase + {
 *     evaluation, score,
 *     efficiency          score per unit of cost (raw; tiny numbers for coins),
 *     relativeEfficiency  efficiency / the best efficiency among affordable valued purchases of the same currency
 *                         (1 = the best thing you can buy now; when nothing is affordable, the best available one),
 *     timeToAfford        seconds (0 = now; null = the model cannot tell, see timeReason),
 *     timeBasis           'observed' | 'model' | null: which income the time rests on,
 *     timeIsReliable      false when the time should not be shown as a promise (see timeReason),
 *     timeReason          why the time is null or unreliable, or what it assumes; null when there is nothing to add,
 *     payback             coin purchases: cost / added coins per second }
 * The result is cached per (model, options) and shared between callers: treat it as read-only.
 */
export function rankPurchases(game, save, opts = {}) {
  const O = { ...ADVISOR_DEFAULTS, goal: 'souls', includeLocked: true, ...opts };
  const model = opts.model ?? buildIncomeModel(game, save, { assumptions: opts.assumptions, scene: opts.scene });
  const cacheKey = JSON.stringify([O.goal, O.currency ?? null, O.includeLocked, O.limit ?? 0, O.coinWeight, O.cheapFraction, O.bulkLevels, opts.activity ?? null, opts.observed ?? null, O.basis, opts.profile ?? null]);
  let cache = RANKINGS.get(model);
  if (!cache) RANKINGS.set(model, cache = new Map());
  if (cache.get(cacheKey)?.save === save) return cache.get(cacheKey).result;

  const resolved = resolveActivity(game, save, opts.activity, { model });
  const activity = resolved.activity, S = model.state;
  const { base, minigames, offlineSouls, offlineCoins, soulsRate, coinsRate, observedCoins, stones, walletSeconds, lumpShare, lumpInterval, soulBasis, timing } = affordBasis(game, save, model, activity, opts);
  const C = base.coins;
  // basis 'day': souls / coins per day under the play profile where the model has that number (Stones of Time keep their
  // own model); basis 'active': kills in active play, as before
  const profile = playProfile(game, save, activity, opts.profile), byDay = O.basis !== 'active';
  const soulsOf = ev => (byDay && ev.gainSoulsPerDay != null ? ev.gainSoulsPerDay : ev.gainSouls), coinsOf = ev => (byDay && ev.gainCoinsPerDay != null ? ev.gainCoinsPerDay : ev.gainCoins);
  const score = ev => (soulsOf(ev) == null && coinsOf(ev) == null ? null : O.goal === 'coins' ? coinsOf(ev) ?? 0 : O.goal === 'balanced' ? (soulsOf(ev) ?? 0) + O.coinWeight * (coinsOf(ev) ?? 0) : soulsOf(ev) ?? 0);

  const entries = listPurchases(game, save, { ...O, model }).filter(p => !O.currency || p.currency === O.currency).map(p => {
    const evaluation = p.kind === 'divinity' ? divinityEvaluation(game, save, p, opts) : evaluatePurchase(model, p, activity, { profile });
    const sc = score(evaluation), t = timing(p);
    const addedCoins = evaluation.gainCoins > 0 ? evaluation.gainCoins * coinsRate : 0;
    return { ...p, evaluation, score: sc, efficiency: sc != null && p.cost > 0 ? sc / p.cost : null, relativeEfficiency: null,
      timeToAfford: t.time, timeBasis: t.basis, timeIsReliable: t.reliable, timeReason: t.reason,
      payback: p.currency === 'coins' && addedCoins > 0 ? p.cost / addedCoins : null };
  });
  const ready = e => (e.state === 'available' ? 0 : 1);
  const byEff = (a, b) => ready(a) - ready(b) || (b.efficiency ?? -Infinity) - (a.efficiency ?? -Infinity) || a.cost - b.cost;
  const currencies = {};
  for (const c of CURRENCIES) {
    const mine = entries.filter(e => e.currency === c);
    if (O.currency && c !== O.currency) continue;
    const ranked = mine.filter(e => e.evaluation.bucket === 'valued' && e.score != null).sort(byEff);
    const partial = mine.filter(e => e.evaluation.bucket === 'partial').sort(byEff);
    const unvalued = mine.filter(e => e.evaluation.bucket === 'unvalued' || (e.evaluation.bucket === 'valued' && e.score == null)).sort((a, b) => a.cost - b.cost);
    // 1 = the best affordable valued purchase of this currency (the best available one when nothing is affordable)
    const best = l => l.reduce((m, e) => (e.efficiency > m ? e.efficiency : m), 0);
    const reference = best(ranked.filter(e => e.affordable)) || best(ranked.filter(e => e.state === 'available')) || best(ranked);
    for (const e of mine) e.relativeEfficiency = e.efficiency != null && reference > 0 ? e.efficiency / reference : null;
    const cut = l => (O.limit > 0 ? l.slice(0, O.limit) : l);
    currencies[c] = { currency: c, label: CURRENCY_LABELS[c], wallet: mine[0]?.wallet ?? walletOf(c, S, stones, game, save), ranked: cut(ranked), partial: cut(partial), unvalued: cut(unvalued),
      counts: { ranked: ranked.length, partial: partial.length, unvalued: unvalued.length }, referenceEfficiency: reference || null };
  }
  if (currencies.jewels) currencies.jewels.profile = { activeHoursPerDay: profile.activeHoursPerDay, offlineHoursPerDay: profile.offlineHoursPerDay, origin: profile.origin };
  if (currencies.usp) {
    const k = stones.usp?.unspent ?? 0;
    if (k > 0) {
      const sa = assumptionsFromSave(game, save).assumptions, plan = planSpendJoint(buildStoneModel(game), stones.ranks, k, sa);
      currencies.usp.plan = { usp: k, feasible: plan.feasible, gain: plan.gain, steps: plan.steps, add: plan.add, upgrades: plan.upgrades.map(u => ({ id: u.id, name: u.name, uspCost: u.uspCost })), notes: plan.notes };
    }
  }
  const counts = { valued: 0, partial: 0, unvalued: 0, total: entries.length };
  for (const e of entries) counts[e.evaluation.bucket === 'valued' && e.score == null ? 'unvalued' : e.evaluation.bucket]++;
  // how coins turn into souls: the coin purchases that raise souls, best first
  const soulBuys = entries.filter(e => e.currency === 'coins' && e.evaluation.gainSouls > 0).sort((a, b) => b.evaluation.gainSouls / b.cost - a.evaluation.gainSouls / a.cost);
  const coinsToSouls = { purchases: soulBuys.length, best: soulBuys[0] ? { id: soulBuys[0].id, name: soulBuys[0].name, cost: soulBuys[0].cost, gainSouls: soulBuys[0].evaluation.gainSouls } : null,
    note: 'Coins raise souls only through what they buy: Souls upgrades and enemy evolutions, and equipment levels through per-level soul bonuses (Joey\'s Amulet, Mystic Fire, Spellbook items) when those are owned. Each coin purchase therefore carries its own souls gain; there is no fixed exchange rate.' };
  const coinsReliable = observedCoins ? !(opts.observed.seconds > 0 && opts.observed.seconds < 300) : walletSeconds <= IMPLAUSIBLE_WALLET_SECONDS && lumpShare <= 0.5;
  const result = {
    goal: O.goal, basis: byDay ? 'day' : 'active', profile: { activeHoursPerDay: profile.activeHoursPerDay, offlineHoursPerDay: profile.offlineHoursPerDay, origin: profile.origin },
    activity, activityOrigin: resolved.origin, activityNotes: resolved.notes,
    income: { soulsPerSecond: base.souls.perSecond, soulsPerSecondLow: base.souls.low, soulsPerSecondHigh: base.souls.high, soulsDimension: base.souls.name, coinsPerSecond: C.perSecond, coinsDimension: C.name, cps: model.derived.cps,
      coinsScalablePerSecond: C.scalablePerSecond,
      coinsParts: { passive: C.passive, pickups: C.pickups, enemies: C.enemies, rage: C.rage, luckyCoins: C.lucky, chestHunt: C.chestHunt, extremeCoins: C.omg },
      coinsWalletSeconds: Number.isFinite(walletSeconds) ? walletSeconds : null, coinsLumpShare: lumpShare, coinsLumpIntervalSeconds: Number.isFinite(lumpInterval) ? lumpInterval : null,
      coinsReliable, soulsReliable: true, coinsActivePerSecond: C.perSecond + (minigames.coinsPerSecond - minigames.parts.chestHunt.coinsPerSecond),
      soulsFromKillsPerSecond: base.souls.perSecond, soulsFromMinigamesPerSecond: minigames.soulsPerSecond, soulsActivePerSecond: base.souls.perSecond + minigames.soulsPerSecond,
      minigames: minigames.parts, coinsFromMinigameChestsPerSecond: minigames.coinsPerSecond - minigames.parts.chestHunt.coinsPerSecond,
      offline: { location: offlineSouls.name, soulsPerSecond: offlineSouls.perSecond, coinsPerSecond: offlineCoins.perSecond, killInterval: offlineSouls.killInterval, soulsPerKill: offlineSouls.soulsPerKill },
      slayerPointsPerHour: (base.souls.perSecond + minigames.soulsPerSecond) * 3600 / model.derived.spCostNext, movement: movement(model, activity),
      usedForTime: { soulsPerSecond: soulsRate, coinsPerSecond: coinsRate, observed: !!opts.observed, soulsBasis: soulBasis, coinsBasis: observedCoins ? 'observed' : 'model' }, confidence: 'INF',
      scope: 'soulsPerSecond: kills while running, Rage and the Souls Bonus event; soulsActivePerSecond adds Chest Hunt soul tokens and Ascending Heights / Grapple Run chests. coinsPerSecond: passive CpS, pick-ups, kill coins, Rage, coin events, Lucky Coins, Extreme Coins and Chest Hunt coin tokens; coinsActivePerSecond adds the minigame chests. All are mean rates. offline: the game closed in the current location. Bonus Stage, Grapple Run tokens, minions, quests and the Jewels of Soul coin purchase are not included' },
    currencies, counts, coinsToSouls,
    notes: [
      'gainSouls / gainCoins are relative changes of expected income from kills in active play under the activity profile shown. Ranking is by gain per cost inside one currency; with basis \'day\' (the default) the gain is income per day under the play profile (hours of active play and hours closed per day), with basis \'active\' it is the active-play gain.',
      'Absolute income (souls per second, time to afford) rests on assumed habits (Boost and Rage use, share of enemies killed) and on mean event rates; offline gains, minigames and minions come on top. Relative gains are far more reliable.',
      'Coin income comes in bursts (Extreme Coins, Chest Hunts and minigames while several events are stacked). The model gives a mean rate; times to afford carry timeIsReliable and timeBasis, and a measured rate (two snapshots) replaces the model when passed as `observed`.',
      'Souls per second for waiting times = kills in active play plus Chest Hunt soul tokens and Ascending Heights / Grapple Run chests at your usual pace (income.minigames); offline income is reported apart (income.offline). Gains of purchases are still gains of the kill income.',
      'Not in any number: the Jewels of Soul coin purchase (10x or 50x your ascension coin record, once per ascension), Bonus Stage rewards, Grapple Run tokens, minions and quests.',
      'Ranked lists show purchases you can make now first, then locked ones; inside each group the order is gain per cost.',
      'Prices include the discounts you own (the game\'s own rule); equipment prices use the 1.15 growth per level.',
      'Stones of Time and Upgrades of Time are valued by the Stones of Time model with its own play-style shares.',
      'Purchases that only act while the game is closed (idle souls, idle CpS, the offline kill interval) have no gain in active play; they are valued per day, which moves with your split between active play and the closed game (profile).',
      ...resolved.notes, ...model.notes,
    ],
  };
  cache.set(cacheKey, { save, result });
  return result;
}

/**
 * The income every waiting time rests on, and the rule that turns a missing amount into a time. One place for
 * rankPurchases and timeToAfford (and through it engine/whatIf.js), so a cart is timed exactly like a single purchase.
 */
function affordBasis(game, save, model, activity, opts = {}) {
  const base = baseline(model, activity), S = model.state;
  const observedSouls = opts.observed?.soulsPerSecond > 0, observedCoins = opts.observed?.coinsPerSecond > 0;
  // souls for waiting times: kills in active play plus the minigame rewards the code rules cover (Chest Hunt soul tokens,
  // Ascending Heights and Grapple Run chests); measured income replaces both
  const minigames = expectedMinigameIncome(model, activity), offlineSouls = expectedOfflineSoulsPerSecond(model), offlineCoins = expectedOfflineCoinsPerSecond(model);
  const soulsRate = observedSouls ? opts.observed.soulsPerSecond : base.souls.perSecond + minigames.soulsPerSecond;
  const coinsRate = observedCoins ? opts.observed.coinsPerSecond : base.coins.perSecond + (minigames.coinsPerSecond - minigames.parts.chestHunt.coinsPerSecond);
  const stones = resolveStones(game, save);

  // ── how far the modelled coin income can be trusted for waiting times ──
  const C = base.coins, E = model.derived.events;
  const walletSeconds = C.perSecond > 0 ? S.coins / C.perSecond : Infinity;
  const lumpShare = C.perSecond > 0 ? C.omg / C.perSecond : 0;
  const lumpRate = E.boxesPerSecond * (activity.boxHitFraction ?? 1) * (E.probabilities.omg ?? 0);
  const lumpInterval = lumpRate > 0 ? 1 / lumpRate : Infinity;
  const hours = s => `${+(s / 3600).toPrecision(2)} h`;
  const coinTime = need => {
    if (observedCoins) {
      const short = opts.observed.seconds > 0 && opts.observed.seconds < 300;
      return { time: need / coinsRate, basis: 'observed', reliable: !short, reason: short ? 'Measured over less than five minutes; coin income comes in bursts, so a longer measurement is needed.' : null };
    }
    if (!(coinsRate > 0)) return { time: null, basis: null, reliable: false, reason: 'No coin income in the model for this state.' };
    const time = need / coinsRate;
    if (walletSeconds > IMPLAUSIBLE_WALLET_SECONDS) return { time, basis: 'model', reliable: false, reason: `The coins you hold would take ${+(walletSeconds / 86400).toPrecision(2)} days to earn at the modelled rate, so the model clearly misses most of your coin income (bursts from stacked events and minigames). Record two saves to measure it.` };
    if (lumpShare > 0.5 && time < LUMPS_FOR_A_RELIABLE_TIME * lumpInterval) return { time, basis: 'model', reliable: false, reason: `Most modelled coin income is Extreme Coins (a share of your coin record about every ${hours(lumpInterval)}); the wait is really "one or two of those", not a steady ${hours(time)}.` };
    return { time, basis: 'model', reliable: true, reason: 'Mean rate of the active-play model; coin income comes in bursts.' };
  };
  const soulBasis = observedSouls ? 'observed' : 'model';
  const soulReason = observedSouls ? null : 'Active play: kills, Rage, Souls Bonus, plus Chest Hunt soul tokens and Ascending Heights chests at your usual pace; offline kills and minions come on top.';
  const timing = p => {
    if (p.currency === 'coins') {
      if (p.cost <= p.wallet) return { time: 0, basis: null, reliable: true, reason: p.affordable ? null : 'You have the coins; a requirement is missing.' };
      return coinTime(p.cost - p.wallet);
    }
    if (p.currency === 'sp') {
      const short = p.cost - (S.slayerPoints + S.unclaimedSP);       // unclaimed points become spendable at the next ascension
      if (short <= 0) return { time: 0, basis: null, reliable: true, reason: p.cost > S.slayerPoints ? 'Covered once you ascend: the unclaimed Slayer Points count.' : null };
      return soulsRate > 0 ? { time: soulsForSlayerPoints(S.totalSP, S.unclaimedSP, short) / soulsRate, basis: soulBasis, reliable: true, reason: soulReason } : { time: null, basis: null, reliable: false, reason: 'No soul income in the model for this state.' };
    }
    if (p.currency === 'usp') {
      const u = stones.usp ?? {}, short = p.cost - p.wallet;
      if (short <= 0) return { time: 0, basis: null, reliable: true, reason: null };
      const pending = u.pending ?? 0, ua = 'Ultra Slayer Points are granted at an Ultra Ascension, which resets your Slayer Points and Stones progress as usual.';
      if (pending >= short) return { time: 0, basis: null, reliable: true, reason: `Already earned: ${pending} Ultra Slayer Point${pending === 1 ? ' is' : 's are'} pending. ${ua}` };
      if (!(soulsRate > 0) || u.spToNext == null) return { time: null, basis: null, reliable: false, reason: 'No soul income in the model for this state.' };
      // Slayer Points for the missing pending USP: the rest of the next one, then the game's cost rule for the following ones
      let sp = u.spToNext;
      for (let j = 2; j <= short - pending; j++) sp += uspCost((u.total ?? 0) + pending + j);
      return { time: soulsForSlayerPoints(S.totalSP, S.unclaimedSP, sp) / soulsRate, basis: soulBasis, reliable: true, reason: `Time to earn the Slayer Points for ${short - pending} more Ultra Slayer Point${short - pending === 1 ? '' : 's'} at today's income. ${ua}` };
    }
    if (p.currency === 'materials') {
      const missing = (p.materials ?? []).filter(m => (m.have ?? 0) < (m.need ?? 0));
      if (missing.length) return { time: null, basis: null, reliable: false, reason: `Needs materials you do not have yet (${missing.map(m => m.name).join(', ')}); drop rates are not part of the income model.` };
      if (p.cost > p.wallet) { const t = coinTime(p.cost - p.wallet); return { ...t, reason: t.reason ?? 'Materials are in stock; only the coin part is missing.' }; }
      return { time: 0, basis: null, reliable: true, reason: p.affordable ? null : 'Materials and coins are in stock; a requirement is missing.' };
    }
    if (p.affordable) return { time: 0, basis: null, reliable: true, reason: null };
    if (p.currency === 'jewels') return { time: null, basis: null, reliable: false, reason: `Needs ${p.cost - p.wallet} more Jewels of Soul; how fast you earn them is not modelled.` };
    return { time: null, basis: null, reliable: false, reason: `Needs ${p.cost - p.wallet} more unallocated Divinity Points: switch off a Dark Divinity to free them, or earn more (minion prestige, breaking Armory items); that income is not modelled.` };
  };
  return { base, minigames, offlineSouls, offlineCoins, soulsRate, coinsRate, observedSouls, observedCoins, stones, walletSeconds, lumpShare, lumpInterval, soulBasis, timing };
}

/**
 * When an amount of one currency becomes affordable, by the same rule and on the same income as every row of
 * rankPurchases (measured income first, then the model; the same reliability checks and reasons).
 * @param {object} game  @param {object} save
 * @param {{currency: string, cost: number, wallet?: number, affordable?: boolean, materials?: {name:string, need:number, have:number}[]}} need
 *   wallet defaults to what the save holds of that currency; affordable defaults to cost <= wallet
 * @param {object} [opts] as rankPurchases (activity, assumptions, scene, observed, model)
 * @returns {{time: number|null, basis: 'observed'|'model'|null, reliable: boolean, reason: string|null, wallet: number,
 *            incomeUsed: {soulsPerSecond: number, coinsPerSecond: number, soulsBasis: string, coinsBasis: string}}}
 */
export function timeToAfford(game, save, need, opts = {}) {
  const model = opts.model ?? buildIncomeModel(game, save, { assumptions: opts.assumptions, scene: opts.scene });
  const activity = resolveActivity(game, save, opts.activity, { model }).activity;
  const B = affordBasis(game, save, model, activity, opts);
  const wallet = need.wallet ?? walletOf(need.currency, model.state, B.stones, game, save);
  const t = B.timing({ affordable: need.cost <= wallet, ...need, wallet });
  return { time: t.time, basis: t.basis, reliable: t.reliable, reason: t.reason, wallet,
    incomeUsed: { soulsPerSecond: B.soulsRate, coinsPerSecond: B.coinsRate, soulsBasis: B.soulBasis, coinsBasis: B.observedCoins ? 'observed' : 'model' } };
}

/** What the save holds of a currency: Divinity Points = the unallocated part of the pool, Ultra Slayer Points = the spendable part. */
const walletOf = (c, S, stones, game, save) => (c === 'coins' || c === 'materials' ? S.coins : c === 'sp' ? S.slayerPoints : c === 'usp' ? stones.usp?.unspent ?? S.ultraSlayerPoints
  : c === 'jewels' ? save?.num('Jewels of Soul', 0) ?? 0 : game && save ? divinities(game, save).points.left : S.divinityPoints);

/** Kinds of play of engine/history.js (calibrate(...).byKind) -> the part of income.js assumptions.calibrationByPart they scale. */
export const CALIBRATION_PARTS = Object.freeze({ active: 'kills', rage: 'rage', offline: 'offline', minigames: 'minigames' });
/** Qualities of a measured factor (engine/history.js QUALITY_RULES) that are good enough to be applied. 'weak' (one or two intervals) and 'none' are not. */
export const CALIBRATION_QUALITIES = Object.freeze(['fair', 'good']);

/**
 * The per-part souls calibration a player's history supports: for every kind of play whose measured / modelled souls
 * factor has a quality in CALIBRATION_QUALITIES, that factor for its part. Pass `calibrationByPart` on as
 * assumptions.calibrationByPart (income.js); parts without a usable factor are left out, so they stay at 1.
 * The history engine predicts with the default assumptions, so a factor applied here never feeds back into itself.
 * @param {{byKind: Record<string, {souls: {factor: number|null, quality: string, n: number, seconds: number, low?: number, high?: number}}>}|null} calibration
 *   engine/history.js calibrate(intervals), or analyze(records).calibration
 * @returns {{calibrationByPart: Record<string, number>, applied: {part: string, kind: string, factor: number, quality: string, n: number, seconds: number}[],
 *            notApplied: {part: string, kind: string, factor: number|null, quality: string, n: number}[], any: boolean}}
 */
export function calibrationFromHistory(calibration) {
  const calibrationByPart = {}, applied = [], notApplied = [];
  for (const [kind, part] of Object.entries(CALIBRATION_PARTS)) {
    const s = calibration?.byKind?.[kind]?.souls ?? null, factor = s?.factor ?? null;
    const usable = typeof factor === 'number' && Number.isFinite(factor) && factor > 0 && CALIBRATION_QUALITIES.includes(s.quality);
    if (usable) { calibrationByPart[part] = factor; applied.push({ part, kind, factor, quality: s.quality, n: s.n ?? 0, seconds: s.seconds ?? 0 }); }
    else notApplied.push({ part, kind, factor: typeof factor === 'number' && Number.isFinite(factor) ? factor : null, quality: s?.quality ?? 'none', n: s?.n ?? 0 });
  }
  return { calibrationByPart, applied, notApplied, any: applied.length > 0 };
}

/**
 * Slayers Lounge cashier: the permanent items still to buy with Slayer Chips, in the order of engine/mechanics.js
 * loungeGuide. Null when everything is bought, so a screen shows nothing then. Chips are kept on the game's server
 * and are not in the save: no affordability and no time can be given.
 * @returns {{items: {id:string, name:string, chips:number|null, jewels:number|null, gives:string, requires:string[]}[], reason: string, note: string}|null}
 */
export function loungeNext(game, save) {
  const next = loungeGuide(game, save).nextToBuy ?? [];
  if (!next.length) return null;
  return { items: next.map(x => ({ id: x.id, name: x.name, chips: x.chips ?? null, jewels: x.jewels ?? null, gives: x.gives ?? '', requires: x.requires ?? [] })),
    reason: 'Permanent cashier items keep paying; the Slayers Machine returns far less per chip.',
    note: 'Slayer Chips are kept on the game\'s server, not in the save, so this cannot tell whether you can pay yet.' };
}

/**
 * A Divinity valued by engine/divinities.js: the whole model is evaluated with it switched on (kills, Rage, minigames,
 * coins, and the closed game). gainSouls / gainCoins are the changes in active play, as for every other purchase;
 * gainOfflineSouls and gainSoulsPerDay (under the play profile) come on top. No number when the model has no term.
 */
function divinityEvaluation(game, save, p, opts) {
  const e = divinityEffects(game).find(x => x.id === p.refId), t = e && e.incomeRelevant ? divinityToggle(game, save, p.refId, { activity: opts.activity, assumptions: opts.assumptions }) : null;
  const pc = x => (x == null ? 'n/a' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(Math.abs(x) < 0.001 ? 4 : 2)}%`);
  if (!t) {
    return { gainSouls: null, gainCoins: null, bucket: 'unvalued', indicative: false, confidence: 'D', explanation: [], sensitivity: [], local: null, delegated: { engine: 'divinities', status: e?.status ?? 'not modelled', scopes: e?.scopes ?? [] },
      summary: `${e?.status === 'not modelled' ? 'No income number' : 'No income effect'}: ${e?.reason ?? 'unknown Divinity'}${e?.upside ? ` Upside: ${e.upside}` : ''}${e?.downside && e.downside !== 'None.' ? ` Downside: ${e.downside}` : ''}` };
  }
  const partial = e.status === 'partial';
  return { gainSouls: t.totals.activeSoulsPerSecond ?? 0, gainCoins: t.totals.activeCoinsPerSecond ?? 0, gainOfflineSouls: t.totals.offlineSoulsPerSecond ?? 0, gainOfflineCoins: t.totals.offlineCoinsPerSecond ?? 0,
    gainActiveSouls: t.totals.activeSoulsPerSecond ?? 0, gainActiveCoins: t.totals.activeCoinsPerSecond ?? 0, gainSoulsPerDay: t.totals.soulsPerDay ?? 0, gainCoinsPerDay: t.totals.coinsPerDay ?? 0, bucket: partial ? 'partial' : 'valued', indicative: partial, confidence: partial ? 'INF' : 'D', explanation: [], sensitivity: [], local: null,
    delegated: { engine: 'divinities', status: e.status, scopes: e.scopes, buckets: t.buckets, replaces: t.replaces },
    summary: `Souls in active play ${pc(t.totals.activeSoulsPerSecond)}, game closed ${pc(t.totals.offlineSoulsPerSecond)}, coins ${pc(t.totals.activeCoinsPerSecond)}${partial ? ' (indicative)' : ''}. ${e.reason}${t.habitNotes.length ? ` ${t.habitNotes.join(' ')}` : ''}${t.replaces.length ? ` Replaces ${t.replaces.join(', ')}.` : ''}` };
}

/**
 * The short answer for a dashboard. Per currency:
 *   bestNow   the best valued purchase the player can pay for right now
 *   saveFor   the best valued purchase that is not affordable yet (requirements met), with the time to afford it
 *   buyNow    affordable valued purchases with a positive gain that cost at most cheapFraction of the wallet
 *   partialNow  affordable purchases with an indicative gain (they depend on how the player plays)
 *   lockedBest  the best valued purchase whose requirements are not met
 * Rows carry everything a screen needs (no join with rankPurchases): id, kind, refId, name, currency, wallet, state,
 * cost, discounted, affordable, effectKey, effectText, materials, levels, gainSouls, gainCoins, score, efficiency,
 * relativeEfficiency, bucket, indicative, confidence, timeToAfford, timeBasis, timeIsReliable, timeReason, payback,
 * blockedBy, summary, explanation, sensitivity, local, note.
 * Equipment: the steps of one piece (next level, several levels, to the next milestone) overlap, so each piece
 * appears once, as its best step, with `piece` (the equipment id) and `steps` (all its step rows, best first).
 * A piece with an affordable step is never offered as `saveFor`. rankPurchases keeps the flat list.
 * @param {object} game  @param {object} save
 * @param {object} [opts] as rankPurchases, plus `ranking`: a rankPurchases result for the same save and options
 *   (it is then reused instead of being computed again)
 * @returns {{goal:string, income:object, activity:object, activityOrigin:object, activityNotes:string[],
 *            currencies:Record<string, object>, counts:object, notes:string[]}}
 */
export function whatNext(game, save, opts = {}) {
  const O = { ...ADVISOR_DEFAULTS, ...opts };
  const { ranking, ...rankOpts } = opts;
  const r = ranking ?? rankPurchases(game, save, { ...rankOpts, limit: 0 });
  const brief = e => (e ? { id: e.id, kind: e.kind, refId: e.refId, name: e.name, currency: e.currency, wallet: e.wallet, state: e.state, cost: e.cost, discounted: e.discounted, affordable: e.affordable,
    effectKey: e.effectKey ?? null, effectText: e.effectText ?? '', materials: e.materials ?? null, levels: e.levels ?? null,
    gainSouls: e.evaluation.gainSouls, gainCoins: e.evaluation.gainCoins, score: e.score, efficiency: e.efficiency, relativeEfficiency: e.relativeEfficiency,
    gainActiveSouls: e.evaluation.gainActiveSouls ?? null, gainOfflineSouls: e.evaluation.gainOfflineSouls ?? null, gainOfflineCoins: e.evaluation.gainOfflineCoins ?? null, gainSoulsPerDay: e.evaluation.gainSoulsPerDay ?? null, gainCoinsPerDay: e.evaluation.gainCoinsPerDay ?? null,
    dependsOnSplit: !!e.evaluation.dependsOnSplit,
    bucket: e.evaluation.bucket, indicative: e.evaluation.indicative, confidence: e.evaluation.confidence,
    timeToAfford: e.timeToAfford, timeBasis: e.timeBasis, timeIsReliable: e.timeIsReliable, timeReason: e.timeReason, payback: e.payback, blockedBy: e.blockedBy ?? [],
    summary: e.evaluation.summary, explanation: e.evaluation.explanation, sensitivity: e.evaluation.sensitivity, local: e.evaluation.local, note: e.note } : null);
  // one row per equipment piece: the first step in the list's order, with all steps of the piece attached
  const grouped = (list, stepsOf) => {
    const out = [], seen = new Set();
    for (const e of list) {
      if (e.kind !== 'equipment') { out.push(brief(e)); continue; }
      if (seen.has(e.refId)) continue;
      seen.add(e.refId);
      out.push({ ...brief(e), piece: e.refId, steps: stepsOf(e.refId).map(brief) });
    }
    return out;
  };
  const currencies = {};
  for (const [c, cur] of Object.entries(r.currencies)) {
    const good = cur.ranked.filter(e => e.score > 0);
    const now = good.filter(e => e.affordable);
    const piecesNow = new Set(now.filter(e => e.kind === 'equipment').map(e => e.refId));
    const later = good.filter(e => !e.affordable && e.state === 'available' && !(e.kind === 'equipment' && piecesNow.has(e.refId)));
    // steps of a piece: affordable ones first, then by gain per cost (the order of `ranked`)
    const stepsOf = refId => { const all = cur.ranked.filter(e => e.kind === 'equipment' && e.refId === refId); return [...all.filter(e => e.affordable), ...all.filter(e => !e.affordable)]; };
    const nowRows = grouped(now, stepsOf);
    currencies[c] = {
      currency: c, label: cur.label, wallet: cur.wallet,
      bestNow: nowRows[0] ?? null, saveFor: grouped(later.slice(0, 1), stepsOf)[0] ?? null,
      buyNow: grouped(now.filter(e => e.cost <= O.cheapFraction * cur.wallet), stepsOf),
      partialNow: cur.partial.filter(e => e.affordable && e.score > 0).slice(0, 5).map(brief),
      lockedBest: brief(good.find(e => e.state === 'locked')),
      counts: cur.counts, ...(cur.plan ? { plan: cur.plan } : {}), ...(cur.profile ? { profile: cur.profile } : {}),
    };
  }
  return { goal: r.goal, basis: r.basis, profile: r.profile, income: r.income, activity: r.activity, activityOrigin: r.activityOrigin, activityNotes: r.activityNotes, currencies, counts: r.counts, coinsToSouls: r.coinsToSouls, notes: r.notes };
}

/**
 * @typedef {Object} Purchase
 * @property {string} id            '<kind>:<object id>[:variant]'
 * @property {'upgrade'|'equipment'|'ascension'|'divinity'|'stoneRank'|'upgradeOfTime'|'craftable'|'soulUpgrade'} kind
 * @property {string} refId         id of the game object
 * @property {string} name
 * @property {number} cost          in `currency` (crafted items: the coin part; materials are in `materials`)
 * @property {number} baseCost      price from the game files before discounts
 * @property {boolean} discounted    true when an owned discount lowered the price
 * @property {'coins'|'sp'|'usp'|'dp'|'materials'|'jewels'} currency
 * @property {number} wallet        how much of the currency the player has
 * @property {'available'|'locked'} state   locked = a requirement is missing (see blockedBy)
 * @property {boolean} affordable
 * @property {string[]} blockedBy
 * @property {string|null} effectKey  effect type (key of income.js EFFECT_RULES)
 * @property {string} effectText
 * @property {object} apply         state change for income.js applyPurchase
 * @property {object} [delegated]   Stones of Time / Upgrades of Time: { engine: 'stones', gain, status }
 */

// ───────────────────────────── when to ascend ─────────────────────────────

/** The community rule of thumb ("soul decay"): ascend at 10-20% pending / total Slayer Points, 30-40% early or before a purchase. */
export const COMMUNITY_ASCEND_RULE = Object.freeze({ low: 0.10, high: 0.20, extendedHigh: 0.40 });
/** Defaults of ascensionAdvice that are guesses, each adjustable through opts. */
export const ASCENSION_DEFAULTS = Object.freeze({
  rebuildMinutes: 30,                                     // active minutes until equipment is back to its levels of before [guess; replaced by the time spent in the current ascension when that is shorter]
  sensitivityMinutes: Object.freeze([0, 5, 15, 30, 60, 120, 240]),
});

/**
 * When to ascend, from the game's own rules instead of the "10-20%" rule of thumb.
 *
 * RULES (game code, code_formulas.md): the next Slayer Point costs 12 + 4 x (claimed + pending) souls; Soul Reaper
 * multiplies all souls by 1 + SoulReaper% x CLAIMED points / 100, so pending points are worth nothing until the
 * ascension; an ascension sets coins to 0, every equipment level to its "retained" level and un-buys coin upgrades
 * (a keep-list aside), and keeps the ascension tree, Divinities, Stones, crafted items and the Armory.
 *
 * MODEL: one ascension cycle from N claimed points earns souls at the rate s x ramp(t), where s is the income with
 * the build of the save and ramp rises linearly from `startShare` to 1 over `rebuildMinutes` (the lost time is
 * L = rebuild x (1 - startShare) / 2). Ascending at p pending points multiplies souls by R(N + p) / R(N). The best
 * moment maximises the growth rate per unit of time, ln(R(N + p) / R(N)) / (L + souls(p) / s). With L = 0 that is
 * "as soon as possible"; the longer the rebuild, the later. A Slayer Point purchase that becomes affordable at a later
 * ratio is compared the same way (its gain added to the growth of that cycle).
 *
 * ASSUMED: the build of the save is the full build (s is not still ramping); coin upgrades are re-bought within the
 * first minutes, so `startShare` is the souls income with only the equipment levels reset; time is time at the rate
 * s (active play by default: pass opts.soulsPerSecond for your own blend with offline time); souls income is
 * proportional to the Soul Reaper factor. The Ascend routine was read with gaps (quests reset, map set-up).
 * @param {object} game  @param {object} save
 * @param {{activity?: object, soulsPerSecond?: number, observed?: {soulsPerSecond?: number}, rebuildMinutes?: number, startShare?: number, assumptions?: object}} [opts]
 *   observed: incomeFromSnapshots(...) of the caller, used for the souls rate
 * @returns {object} { now, rules, inputs, optimal, sensitivity, verdict, wouldBuy, target, community, ultra, ultraReason, ultraFacts, assumptions, confidence, notes }
 */
export function ascensionAdvice(game, save, opts = {}) {
  const model = buildIncomeModel(game, save, { assumptions: opts.assumptions }), S = model.state, D = model.derived;
  const resolved = resolveActivity(game, save, opts.activity, { model }), activity = resolved.activity;
  const kills = expectedSoulsPerSecond(model, activity), minigames = expectedMinigameIncome(model, activity), modelRate = kills.perSecond + minigames.soulsPerSecond;
  const s = opts.soulsPerSecond > 0 ? opts.soulsPerSecond : opts.observed?.soulsPerSecond > 0 ? opts.observed.soulsPerSecond : modelRate;
  const rateBasis = opts.soulsPerSecond > 0 ? 'manual' : opts.observed?.soulsPerSecond > 0 ? 'observed' : 'model';
  const N = S.totalSP, pending = S.unclaimedSP, unspent = S.slayerPoints;
  // Soul Reaper: R(n) = 1 + percent x n / 100 (claimed points only)
  const reaperPercent = N > 0 ? (D.soulBonusParts.soulReaper - 1) * 100 / N : (model.terms['souls.soulReaper']?.sources ?? []).reduce((t, x) => t + x.value, 0);
  const R = n => 1 + reaperPercent * n / 100;
  // what the ascension takes away: equipment falls to its retained levels (coin upgrades are assumed re-bought at once)
  const retained = {};
  for (const cls of ['Upgrade', 'AscensionSkill', 'Divinity', 'PermanentCraftableItem']) for (const o of game.all(cls)) {
    if (!S.owned[o.id] || game.get(o.newBenefit?.benefit)?.m_Name !== 'Equipment Level After Ascending' || !o.newBenefit.equipment) continue;
    retained[o.newBenefit.equipment.id] = (retained[o.newBenefit.equipment.id] ?? 0) + (Number(o.newBenefit.value) || 0);
  }
  const resetLevels = Object.fromEntries(Object.entries(S.equipmentLevels).map(([id, lvl]) => [id, Math.min(lvl, retained[id] ?? 0)]));
  const fresh = computeModel(game, { ...S, equipmentLevels: resetLevels, coins: 0 }, model.assumptions, model.constants);
  const freshRate = expectedSoulsPerSecond(fresh, activity).perSecond + expectedMinigameIncome(fresh, activity).soulsPerSecond;
  const modelStartShare = modelRate > 0 ? Math.min(1, freshRate / modelRate) : 1;
  const startShare = Math.min(1, Math.max(0, opts.startShare ?? modelStartShare));
  // time already spent in this ascension, from its kill counter at the kill rate of the model
  const killRate = kills.killsPerSecond + kills.giantsPerSecond, slainNow = save.num('Current Ascension Enemies Slayed', 0);
  const minutesInAscension = killRate > 0 ? slainNow / killRate / 60 : null;
  const rebuildOrigin = opts.rebuildMinutes != null ? 'manual' : minutesInAscension != null && minutesInAscension >= 5 && minutesInAscension < ASCENSION_DEFAULTS.rebuildMinutes ? 'save' : 'default';
  const rebuildMinutes = opts.rebuildMinutes ?? (rebuildOrigin === 'save' ? minutesInAscension : ASCENSION_DEFAULTS.rebuildMinutes);
  const lostSeconds = minutes => Math.max(0, minutes) * 60 * (1 - startShare) / 2;

  // growth rate of one cycle that ascends at p pending points, counted from zero pending
  const cycle = (p, L, extra = 0) => { const seconds = L + (s > 0 ? soulsForSlayerPoints(N, 0, p) / s : Infinity); return { seconds, growth: Math.log(R(N + p) / R(N)) + Math.log1p(extra), rate: seconds > 0 ? (Math.log(R(N + p) / R(N)) + Math.log1p(extra)) / seconds : Infinity }; };
  const best = L => {
    if (!(L > 0) || !(N > 0) || !(s > 0)) return { ratio: 0, pending: 0, seconds: 0, rate: null };
    let top = null;
    for (let i = 0; i <= 800; i++) { const x = 10 ** (-4 + 5 * i / 800), c = cycle(x * N, L); if (!top || c.rate > top.rate) top = { ratio: x, pending: x * N, seconds: c.seconds, rate: c.rate }; }
    return top;
  };
  const L = lostSeconds(rebuildMinutes), optimum = best(L), ratioNow = N > 0 ? pending / N : pending > 0 ? Infinity : 0;
  const secondsTo = p => (p > pending && s > 0 ? soulsForSlayerPoints(N, pending, p - pending) / s : 0);
  const sensitivity = ASCENSION_DEFAULTS.sensitivityMinutes.map(m => { const b = best(lostSeconds(m)); return { rebuildMinutes: m, optimalRatio: b.ratio, cycleHours: b.seconds / 3600 }; });

  // Slayer Point purchases: what the pending points would buy now, and the best one that needs more
  const ranking = rankPurchases(game, save, { currency: 'sp', basis: 'active', activity: opts.activity, assumptions: opts.assumptions, limit: 0 }).currencies.sp;
  const offers = [...ranking.ranked, ...ranking.partial].filter(e => e.state === 'available' && e.evaluation.gainSouls > 0).sort((a, b) => (b.efficiency ?? 0) - (a.efficiency ?? 0));
  const row = e => ({ id: e.id, name: e.name, cost: e.cost, gainSouls: e.evaluation.gainSouls, indicative: e.evaluation.indicative, summary: e.evaluation.summary });
  let budget = unspent + pending, onlyUnspent = unspent;
  const wouldBuy = [];
  for (const e of offers) { if (e.cost <= budget) { budget -= e.cost; const already = e.cost <= onlyUnspent; if (already) onlyUnspent -= e.cost; wouldBuy.push({ ...row(e), affordableWithoutAscending: already }); } }
  const gainNow = wouldBuy.filter(x => !x.affordableWithoutAscending).reduce((p, x) => p * (1 + x.gainSouls), 1) - 1;
  // the best purchase that needs more pending points: is waiting for it better than ascending at the optimum?
  let target = null;
  for (const e of offers) {
    const need = e.cost - unspent;
    if (need <= pending || !(N > 0)) continue;
    const c = cycle(need, L, e.evaluation.gainSouls), worth = L > 0 && optimum.rate != null && c.rate > optimum.rate;
    const t = { ...row(e), pendingNeeded: need, ratioNeeded: need / N, secondsToReach: secondsTo(need), cycleRate: c.rate, optimumRate: optimum.rate, worthWaiting: worth };
    if (!target || (worth && !target.worthWaiting) || (worth === target.worthWaiting && t.ratioNeeded < target.ratioNeeded)) target = t;
  }
  const pc = x => `${+(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`, hours = sec => (sec >= 3600 ? `${+(sec / 3600).toFixed(1)} h` : `${Math.max(1, Math.round(sec / 60))} min`);
  const goFor = target?.worthWaiting && target.ratioNeeded > Math.max(ratioNow, optimum.ratio) ? target : null;
  const untilRatio = goFor ? goFor.ratioNeeded : optimum.ratio;
  const ascendNow = pending > 0 && ratioNow >= untilRatio;
  const verdict = {
    action: pending <= 0 ? 'keep going' : ascendNow ? 'ascend now' : 'keep going', untilRatio: ascendNow ? ratioNow : untilRatio, untilPending: ascendNow ? pending : untilRatio * N,
    secondsToReach: ascendNow ? 0 : secondsTo(untilRatio * N),
    reason: pending <= 0 ? 'No pending Slayer Points yet.'
      : ascendNow ? `Pending is ${pc(ratioNow)} of your claimed Slayer Points; the best moment for a ${Math.round(rebuildMinutes)} min rebuild is about ${pc(optimum.ratio)}. Every further point costs more souls while Soul Reaper only counts claimed points${gainNow > 0 ? `, and the points buy ${wouldBuy.filter(x => !x.affordableWithoutAscending).map(x => x.name).join(', ')} (+${pc(gainNow)} souls)` : ''}.`
        : goFor ? `Keep going to about ${pc(goFor.ratioNeeded)} (${hours(goFor.secondsToReach)} at your souls income): that affords ${goFor.name} (+${pc(goFor.gainSouls)} souls), which beats ascending at ${pc(optimum.ratio)}.`
          : `Keep going to about ${pc(optimum.ratio)} (${hours(secondsTo(optimum.ratio * N))} more at your souls income): with a rebuild of about ${Math.round(rebuildMinutes)} min after each ascension, ascending at ${pc(ratioNow)} would spend too large a share of the time rebuilding.`,
  };
  const C = COMMUNITY_ASCEND_RULE, inBand = optimum.ratio >= C.low && optimum.ratio <= C.high;
  const community = { rule: 'Ascend at 10-20% pending / total Slayer Points (30-40% with few points or before a purchase).', low: C.low, high: C.high, optimalRatio: optimum.ratio, agrees: inBand,
    text: inBand ? `Your optimum (${pc(optimum.ratio)}) is inside the 10-20% band.`
      : optimum.ratio < C.low ? `Your optimum (${pc(optimum.ratio)}) is below the 10-20% band: 1% of your total takes ${hours(N > 0 && s > 0 ? (12 + 4 * (N + pending)) * N * 0.01 / s : 0)} to earn, which is long against a rebuild of about ${Math.round(rebuildMinutes)} min (lost time ${hours(L)}), so short cycles lose little. The band fits players whose rebuild takes a larger share of a cycle.`
        : `Your optimum (${pc(optimum.ratio)}) is above the 10-20% band: the rebuild (lost time ${hours(L)}) is long against the time a point takes, so each ascension should pay for more.` };
  const stones = resolveStones(game, save);
  return {
    now: { claimed: N, pending, unspent, ratio: ratioNow, soulsPerSecond: s, soulsBasis: rateBasis, soulsForNextPoint: 12 + 4 * (N + pending), secondsPerPoint: s > 0 ? (12 + 4 * (N + pending)) / s : null,
      soulReaperFactorNow: R(N), soulReaperFactorAfter: R(N + pending), soulsGainFromAscending: R(N + pending) / R(N) - 1, minutesInThisAscension: minutesInAscension, enemiesSlainThisAscension: slainNow, coinRecordThisAscension: S.ascensionCoinsRecord },
    rules: { pointCost: '12 + 4 x (claimed + pending) souls', soulReaper: `souls x (1 + ${+reaperPercent.toPrecision(4)}% x claimed points / 100): pending points do not count`,
      ascensionResets: 'coins to 0; equipment to its retained levels; coin upgrades un-bought (a keep-list aside)', ascensionKeeps: 'ascension tree, Divinities, Stones of Time, crafted items, Armory, quests progress rules aside' },
    inputs: { rebuildMinutes, rebuildOrigin, startShare, startShareOrigin: opts.startShare != null ? 'manual' : 'model', lostSeconds: L, retainedLevels: retained },
    optimal: { ratio: optimum.ratio, pending: optimum.pending, cycleSeconds: optimum.seconds, secondsFromNow: secondsTo(optimum.pending), growthPerHour: optimum.rate != null ? Math.expm1(optimum.rate * 3600) : null },
    sensitivity, verdict, wouldBuy: wouldBuy.slice(0, 5), gainFromPurchasesNow: gainNow, target, community,
    ultra: null,
    ultraReason: 'Not valued: an Ultra Ascension resets claimed Slayer Points (so Soul Reaper) and the non-astral ascension tree, and how long the climb back takes is not something the income model can say. The Stones of Time screen plans what the Ultra Slayer Points buy.',
    ultraFacts: stones.usp ? { pendingUltraSlayerPoints: stones.usp.pending ?? 0, slayerPointsToNext: stones.usp.spToNext ?? null, nextCostSlayerPoints: stones.usp.nextCostSP ?? null, rule: 'Truncate(600,000 x 1.23^k) Slayer Points of this Ultra Ascension for the next point (k = points earned so far)' } : null,
    assumptions: [
      'The build in the save is your full build: the souls income is not still ramping.',
      `After an ascension the income rises linearly from ${pc(startShare)} of the full income to all of it over ${Math.round(rebuildMinutes)} min (${rebuildOrigin === 'save' ? 'the time you have spent in the current ascension' : rebuildOrigin === 'manual' ? 'your setting' : 'a default'}). ${pc(startShare)} is the model with only the equipment levels reset: coin upgrades are assumed re-bought within the first minutes.`,
      `Time is time at ${s.toExponential(2)} souls per second (${rateBasis === 'model' ? 'kills and minigames in active play; offline hours count as much less' : rateBasis}).`,
      'Souls income is proportional to the Soul Reaper factor, which counts claimed points only.',
    ],
    confidence: { rules: 'D', rebuild: 'INF', overall: 'INF' },
    notes: ['The optimum is flat near its top: a few points of ratio either way cost little.', ...resolved.notes],
  };
}
