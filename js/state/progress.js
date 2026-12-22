// Player progress: what the player owns, what is missing and what is within reach. Joins the game data pack with the save.
// Pure ES module, no dependencies (runs in the browser and in Node), read-only, no Souls / CpS formulas.
// Every public function takes (game, save) = (indexGame(gamedata), indexSave(rawSave)) and returns plain objects that
// survive JSON.stringify: a view can render them without any further lookups.
//
// What the save values mean (checked against a real save, game version 7.4.4):
//  - Upgrade (IntData): 1 = bought now; 0 = the key exists but the upgrade is not bought in this ascension;
//    no key = never. Correction to the research report: 0 does NOT mean "unlocked and ready to buy". In the save
//    that was studied, 70 of the 72 upgrades with value 0 are locked (66 are rewards of a quest that is not claimed
//    after the reset, 3 wait for an Equipment level, 1 for another upgrade); the 0 key is left over from earlier
//    ascensions (evolved enemies whose upgrade is 0 have millions of kills). So the state is computed from the
//    requirements and from the source of the upgrade; key presence is returned as `known` and only separates
//    locked from never.
//  - An upgrade that is a quest reward can be bought only after the quest is claimed (quest = -1): the studied save
//    has no bought reward with an unclaimed quest, and every cheap unbought upgrade has such a lock.
//  - Upgrade of Time: the state lives under the id of the UpgradeOfTime object (1 = active), not under the Upgrade.
//  - AscensionSkill: 1 = bought, 2 = bought and astral lock removed (only nodes with astralLock).
//  - Quest: -1 = claimed, >= 0 progress; no key = not started, or its bundle / event is not active.
//  - NPC "a#b": b = dialog stage (confirmed: every NPC reward is owned exactly when b >= the required stage).
//  - Divinity "a#b": a = unlocked, b = active. Minion "t#level#x#y": see minions().
//  - Enemy (StringData): kill counter since the start of the game, offline kills included (the sum matches the
//    counters "Enemies Slayed" + "Enemies Slayed While Idle" within 1%).
//  - "Slayer Points" = unspent Slayer Points. "Ultra Slayer Points" = unspent USP, INCLUDING the part reserved by
//    active Upgrades of Time. "Divinity Points" = the whole pool; active Divinities allocate part of it.
//
// Formulas and constants marked "game code" were read from the game's native code and scene files
// (research/reports/code_formulas.md; "read directly" unless a comment says otherwise): upgrade discounts,
// Equipment level cost, Bestiary Mastery tiers, souls per Slayer Point, minion missions, the bag cap, Divinity Point
// costs. `cost` fields stay BASE costs from the data; `effectiveCost` is what the game charges right now.
// Still not modelled here: Souls / CpS income (engine modules) and anything that depends on equipped Armory items.

import { fmt } from '../core/game.js';

/**
 * @typedef {ReturnType<import('../core/game.js').indexGame>} Game
 * @typedef {ReturnType<import('../core/game.js').indexSave>} Save
 *
 * @typedef {Object} RefLite        A reference to a game object, ready to show.
 * @property {string|null} id
 * @property {string} name
 *
 * @typedef {Object} Effect         An effect (BenefitReferences) in readable form.
 * @property {string|null} key      effect type key, e.g. "benefit_increase_souls"; null when the object has no effect
 * @property {string} family        effect family (EFFECT_FAMILIES[].key)
 * @property {number|null} value
 * @property {number|null} value2
 * @property {{kind:string,id:string|null,name:string}|null} target  effect target (equipment, enemy, map...)
 * @property {string} text          description to show (the game's template, or a fallback without localization)
 * @property {boolean} localized    true when the text comes from the game's localization
 *
 * @typedef {Object} Requirement    One condition: a requirement, or the source a thing comes from.
 * @property {string} kind          equipment | upgrade | ascension | bestiary | quest | craft | perfectChest | casino |
 *                                  inMap | boss | npc | paid | story | time | source | material | coins | skin |
 *                                  ultraAscension | parents
 * @property {string|null} id
 * @property {string} name
 * @property {number|null} need
 * @property {number|null} have
 * @property {boolean|null} met     null = cannot be checked from the files (e.g. Mastery thresholds live in game code)
 * @property {string} text          description in English
 *
 * @typedef {'owned'|'available'|'locked'|'never'} UpgradeState
 *   owned     = bought
 *   available = not bought, every requirement and the source are met: can be bought if the currency is there
 *   locked    = not bought, something is missing, but the key is in the save (the player had it before)
 *   never     = not bought, something is missing and the save has no key (never obtained)
 *
 * @typedef {Object} UpgradeInfo
 * @property {string} id
 * @property {string} name
 * @property {number|null} cost             BASE cost from the data
 * @property {number|null} effectiveCost    what the game charges now: base cost with the owned discounts (game code)
 * @property {boolean} costIsExact          true: the effective cost formula was read directly from the game code
 * @property {{source:string,kind:'divide'|'percent',value:number}[]} discounts   what lowers the cost
 * @property {'coins'|'usp'|'none'} currency  usp = Upgrade of Time: its cost is reserved, not spent
 * @property {Effect} effect
 * @property {{paid:boolean,permanent:boolean,storyReward:boolean,disabled:boolean}} flags
 * @property {UpgradeState} state
 * @property {boolean} known                the key is in the save
 * @property {number|null} saveValue
 * @property {Requirement[]} requirements
 * @property {Requirement[]} missing        requirements that are not met or cannot be checked
 * @property {boolean} uncertain            the state hinges on a requirement that cannot be checked
 * @property {boolean} affordable           available and effective cost <= currency that can be spent
 * @property {boolean} costCovered          effective cost <= currency that can be spent, whatever the state
 * @property {{kind:string,id:string|null,name:string}|null} source
 * @property {{level:number,maxLevel:number}|null} soulUpgrade
 *
 * @typedef {Object} UpgradeLite            Short form of an upgrade, embedded in quests, enemies and ascension nodes.
 * @property {string|null} id
 * @property {string} name
 * @property {number|null} cost
 * @property {number|null} effectiveCost
 * @property {'coins'|'usp'|'none'} currency
 * @property {UpgradeState} state
 * @property {boolean} affordable
 * @property {boolean} costCovered
 * @property {boolean} known
 * @property {boolean} uncertain
 * @property {Requirement[]} missing        what still blocks it (empty when owned or available)
 *
 * @typedef {Object} QuestInfo
 * @property {string} id
 * @property {string} name                  the quest's name; daily / weekly quests get a title built from type and target
 * @property {string|null} type             QuestType name from the data, e.g. "Kill Enemies"
 * @property {string} text                  the goal (game template, or a fallback)
 * @property {number} goal
 * @property {number} progress              0..goal (a claimed quest has progress = goal)
 * @property {number} ratio                 0..1
 * @property {'claimed'|'ready'|'active'|'notStarted'|'locked'} state
 * @property {string|null} [lockedBy]       why it is locked (bundle not bought, event not active)
 * @property {{id:string|null,name:string,owned:boolean}|null} [bundle]   quest bundle (Upgrade "Unlock new Quests")
 * @property {{name:string,active:boolean}|null} [event]
 * @property {number} [tier]                eventSet from the data (event quest level: 1..3)
 * @property {UpgradeLite} [reward]
 * @property {{enemy:RefLite|null,enemyType:RefLite|null,map:RefLite|null,character:RefLite|null,
 *   enemyUnlocked:boolean|null,enemyActive:boolean|null}} target
 * @property {{id:string|null,name:string,kind:'dimension'|'bonusStage',unlocked:boolean|null}[]} where
 *   where the target can be found: dimensions / Bonus Stages in which the enemy (or any form of its evolution chain) spawns
 *
 * @typedef {Object} AchievementInfo
 * @property {string} id
 * @property {string} name
 * @property {number} type                  value of the AchievementType enum
 * @property {string} typeName
 * @property {number|null} target           threshold from the data (for bosses it is a boss number, not a count)
 * @property {boolean} earned
 * @property {string} text
 * @property {number|null} counter          value of the save counter (null when the type has none)
 * @property {number|null} counterTarget    the threshold the counter is compared with
 * @property {{value:number,target:number,ratio:number,lowerBound:boolean,source:string}|null} progress
 *   only for unearned ones, and only when the counter of the type passed the consistency check
 *
 * @typedef {Object} EnemyChain             An enemy's evolution chain.
 * @property {string} baseId
 * @property {string} name
 * @property {boolean} giant
 * @property {{id:string,name:string,souls:number,coins:number,hp:number,armoredHp:number,element:string|null,kills:number,
 *   unlockUpgrade:UpgradeLite|null,unlocked:boolean,active:boolean}[]} forms   base values from the data, no multipliers
 * @property {number} activeIndex           -1 = not unlocked yet (a Giant whose upgrade is not bought)
 * @property {number} totalKills
 * @property {{form:string,souls:number,coins:number,upgrade:UpgradeLite}|null} nextEvolution
 * @property {string[]} maps                names of the dimensions and Bonus Stages where the chain spawns
 * @property {RefLite[]} dimensions         only the dimensions (class Map)
 * @property {boolean} inDimension          false for enemies that only live in Bonus Stages or minigames
 *
 * @typedef {Object} AscensionNode
 * @property {string} id
 * @property {string} name
 * @property {number} cost                  Slayer Points
 * @property {Effect} effect
 * @property {{x:number,y:number}} position coordinates from the game data (draw 1:1)
 * @property {'normal'|'ultra'|'astral'} tree
 * @property {{id:string,name:string,owned:boolean}[]} parents
 * @property {'all'|'any'|'none'} parentsMode
 * @property {{legendary:boolean,astral:boolean,astralLock:boolean,ultraRequired:boolean}} flags
 * @property {'owned'|'ownedAstral'|'buyable'|'locked'} state
 * @property {boolean} astralUnlocked       value 2 in the save (astral lock removed)
 * @property {Requirement[]} missing
 * @property {boolean} affordable           buyable and cost <= current Slayer Points
 * @property {boolean} costCovered          cost <= current Slayer Points, whatever the state (false for owned nodes)
 * @property {number} spShort               Slayer Points still missing for the cost (0 when covered or owned)
 * @property {boolean} costCoveredAfterAscension  cost <= current + pending Slayer Points
 * @property {number} spShortAfterAscension
 */

// ------------------------------------------------------------------------------------------------------------------
// Small tools

const DAY = 86400;
const toNum = v => { if (v == null || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const iso = t => (t != null && Number.isFinite(t) && t > 0 ? new Date(t * 1000).toISOString() : null);
const snake = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const fields = s => (s == null || s === '' ? [] : String(s).split('#'));
const sum = (list, f) => list.reduce((a, x) => a + (f(x) || 0), 0);
const byCost = (a, b) => (a.cost ?? 0) - (b.cost ?? 0);
const pick = (list, n) => list.slice(0, n);

/** Strips TextMeshPro tags from game text (<br>, <style=..>, <sprite name=sp>...). */
function cleanText(s) {
  return String(s)
    .replace(/<sprite name=sp>/g, ' SP')
    .replace(/<br\s*\/?>/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
/**
 * Fills a game template "{0} ... {1}".
 * A sentence that lacks an argument (the game computes it live, e.g. "Current bonus: {2}%") is dropped.
 * If nothing would be left, the whole template comes back with "…" in place of the missing values.
 */
function fillTemplate(tpl, args) {
  const has = i => args[+i] != null && args[+i] !== '';
  const fill = (s, dots) => s.replace(/\{(\d+)\}/g, (_, i) => (has(i) ? String(args[+i]) : dots));
  const complete = s => [...s.matchAll(/\{(\d+)\}/g)].every(m => has(m[1]));
  const kept = [];
  for (const seg of String(tpl).split(/(?:<br\s*\/?>)+/)) {
    const sentences = seg.match(/[^.!?]+(?:[.!?]+|$)/g) || [];
    const ok = sentences.filter(complete).join('');
    if (ok.trim()) kept.push(fill(ok, ''));
  }
  return cleanText(kept.length ? kept.join(' ') : fill(String(tpl), '…'));
}
const fmtVal = v => (v == null ? null : fmt(v));
/** Math.Round(double) of .NET: halves go to the even neighbour. */
const roundHalfEven = x => { const f = Math.floor(x), d = x - f; return d > 0.5 ? f + 1 : d < 0.5 ? f : f % 2 === 0 ? f : f + 1; };

/**
 * Constants read from the game code and from the scene files (research/reports/code_formulas.md, gamedata.scene).
 * They are not part of the per-object game data, so they are named here with their source.
 */
export const GAME_CONSTANTS = {
  equipmentCostGrowth: 1.15,            // Power.CalculateCost: baseCost * (1.15^(L+n) - 1.15^L) / 0.15, no rounding, no discount
  soulsPerSlayerPointBase: 12,          // SlayerPoints.CalculateSoulsLeft: next SP costs 12 + 4 * (lifetime + pending) souls
  soulsPerSlayerPointStep: 4,
  masteryKillThresholds: [50000, 100000, 250000],   // scene BestiaryManager: tier 2 / 3 / 4 (tier 1 = one kill)
  masteryGiantDivider: 10,              // BestiaryManager.GetEnemyBestiaryTier: Giants need a tenth of the kills
  minionEvolutionRewardFactor: 1.1,     // Minion.GetRewardForEvolution
  minionEvolutionMaxLevelFactor: 1.2,   // Minion.GetMaxLevelForEvolution (single-precision constant)
  minionEvolutionDurationFactor: 0.9,   // Minion.GetMissionDurationForEvolution (single-precision constant)
  minionSinglePrestigeFactor: 0.8,      // Minion.CalculateSinglePrestigeDP
  resetDivinitiesCost: 20,              // scene DivinitiesManager.resetDivinitiesCost (Divinity Points, consumed)
  ultraResetDivinityPointsPerUsp: 1,    // PopupStonesOfTime.GetResetUSPCost: 1 Divinity Point per USP held by the stones
  armoryUpgradeDivinityPointsBase: 80,  // scene WeaponsManager.divinitiesUpgradeCost
  armoryUpgradeDivinityPointsPerLevel: 20,   // scene WeaponsManager.divinitiesCostIncrementPerLevel: level L -> L+1 costs 80 + 20 * L
  refineryBaseSlots: 1,                 // scene RefineryManager.unlockedSlots: the counter starts at 1, i.e. it includes the first slot
};
const C = GAME_CONSTANTS;
/** Ascension Upgrades the game code refers to by name (asset names from the data). */
const SKILL = { divinities: 'Divinities', blessingOfCronus: 'Blessing of Cronus', originalSin: 'Original Sin', perfectPrestige: 'Perfect Prestige', ultraReset: 'Ultra Reset', upgradesOfTime: 'Upgrades of Time', stonesOfTime: 'Stones Of Time' };

/** The object a reference points to; when the reference has no id (e.g. MapEvent), looks it up by class and asset name. */
function resolve(game, ref) {
  if (!ref) return null;
  const o = game.get(ref);
  if (o) return o;
  if (ref.ref && ref.name) return game.all(ref.ref).find(x => x.m_Name === ref.name) ?? null;
  return null;
}
/**
 * Display name. Exception: the EX boss maps share their localization key with the regular version
 * ("Soul Stone Guardian"), so "EX" is appended (bossType 1 = EX in the BossType enum).
 */
function nameOf(game, o) {
  const n = game.label(o);
  return o._class === 'BossMap' && o.bossType === 1 && !/\bEX\b/.test(n) ? `${n} EX` : n;
}
function refLite(game, ref) {
  if (!ref) return null;
  const o = resolve(game, ref);
  return { id: ref.id ?? o?.id ?? null, name: o ? nameOf(game, o) : String(ref.name ?? ref.id ?? '') };
}
const pluralName = (game, enemy) => (enemy ? game.loc(enemy.pluralName) || game.label(enemy) : '');
/** All forms of an evolution chain, starting from the base enemy. */
function chainForms(game, base) {
  const out = [], seen = new Set();
  for (let e = base; e && !seen.has(e.id); e = e.evolutionForward ? resolve(game, e.evolutionForward) : null) { seen.add(e.id); out.push(e); }
  return out;
}
/** The base enemy of the chain an enemy belongs to. */
function baseOf(game, e) {
  const seen = new Set();
  let x = e;
  while (x.evolutionBackward && !seen.has(x.id)) { seen.add(x.id); x = resolve(game, x.evolutionBackward) ?? x; }
  return x;
}

// ------------------------------------------------------------------------------------------------------------------
// Indexes that depend only on the game data (built once per `game` object)

const GAME_INDEX = new WeakMap();

function gameIndex(game) {
  let gi = GAME_INDEX.get(game);
  if (gi) return gi;
  const push = (map, key, val) => { if (key == null) return; const l = map.get(key); if (l) l.push(val); else map.set(key, [val]); };
  gi = {
    sources: new Map(),          // upgrade id -> [{kind, obj, ...}] : where it comes from
    timeByUpgrade: new Map(),    // upgrade id -> UpgradeOfTime
    soulByUpgrade: new Map(),    // upgrade id -> SoulUpgrade
    questsByBundle: new Map(),   // bundle upgrade id -> [Quest]
    upgradesByPower: new Map(),  // Power id -> [{upgrade, level}]
    achievementsByPower: new Map(),
    mapsByEnemy: new Map(),      // Enemy id -> [{map, kind}] : maps that list exactly this enemy
    chainMaps: new Map(),        // Enemy id -> [{map, kind}] : maps where any form of its evolution chain spawns
    typeMaps: new Map(),         // EnemyType id -> [{map, kind}] : maps with a chain that has a form of that element
    dropEnemies: new Map(),      // Drop id -> [Enemy]
    refinedFrom: new Map(),      // refined Drop id -> raw Drop
    visitByMap: new Map(),       // Map id -> Achievement (VisitPlaces)
  };
  for (const q of game.all('Quest')) {
    if (q.unlocksUpgrade) push(gi.sources, q.unlocksUpgrade.id, { kind: 'quest', obj: q });
    if (q.bundleRequired) push(gi.questsByBundle, q.bundleRequired.id, q);
  }
  for (const c of game.all('PermanentCraftableItem')) if (c.unlocksUpgrade) push(gi.sources, c.unlocksUpgrade.id, { kind: 'craft', obj: c });
  for (const c of game.all('PerfectChestReward')) if (c.upgradeToUnlock) push(gi.sources, c.upgradeToUnlock.id, { kind: 'perfectChest', obj: c });
  for (const c of game.all('CasinoReward')) if (c.upgradeToUnlock) push(gi.sources, c.upgradeToUnlock.id, { kind: 'casino', obj: c });
  for (const c of game.all('UpgradeInMap')) if (c.upgrade) push(gi.sources, c.upgrade.id, { kind: 'inMap', obj: c });
  for (const c of game.all('BossMap')) if (c.upgradeUnlocks) push(gi.sources, c.upgradeUnlocks.id, { kind: 'boss', obj: c });
  for (const n of game.all('NPC')) for (const r of n.upgradeRewards || []) if (r.upgrade) push(gi.sources, r.upgrade.id, { kind: 'npc', obj: n, dialog: r.dialogStateRequired ?? 0 });
  for (const t of game.all('UpgradeOfTime')) if (t.upgrade) { gi.timeByUpgrade.set(t.upgrade.id, t); push(gi.sources, t.upgrade.id, { kind: 'time', obj: t }); }
  for (const s of game.all('SoulUpgrade')) if (s.upgrade) gi.soulByUpgrade.set(s.upgrade.id, s);
  for (const u of game.all('Upgrade')) for (const r of u.powersRequired || []) if (r.power) push(gi.upgradesByPower, r.power.id, { upgrade: u, level: r.level ?? 0 });
  for (const a of game.all('Achievement')) {
    if (a.power) push(gi.achievementsByPower, a.power.id, a);
    if (a.visitPlace?.id) gi.visitByMap.set(a.visitPlace.id, a);
  }
  for (const [cls, kind] of [['Map', 'dimension'], ['BonusMap', 'bonusStage']]) {
    for (const m of game.all(cls)) for (const e of m.enemies || []) push(gi.mapsByEnemy, e.id, { map: m, kind });
  }
  for (const base of game.all('Enemy').filter(e => !e.evolutionBackward)) {
    const forms = chainForms(game, base), maps = [];
    for (const f of forms) for (const x of gi.mapsByEnemy.get(f.id) || []) if (!maps.some(y => y.map === x.map)) maps.push(x);
    for (const f of forms) {
      gi.chainMaps.set(f.id, maps);
      if (f.type?.id) for (const x of maps) { const l = gi.typeMaps.get(f.type.id); if (!l) gi.typeMaps.set(f.type.id, [x]); else if (!l.some(y => y.map === x.map)) l.push(x); }
    }
  }
  for (const e of game.all('Enemy')) if (e.drop) push(gi.dropEnemies, e.drop.id, e);
  for (const d of game.all('Drop')) if (d.refinedTarget) gi.refinedFrom.set(d.refinedTarget.id, d);
  GAME_INDEX.set(game, gi);
  return gi;
}

// ------------------------------------------------------------------------------------------------------------------
// Reading the save (always live: the save may change between calls)

function reader(game, save) {
  const gi = gameIndex(game);
  const iv = id => (id != null && save.int.has(id) ? toNum(save.int.get(id)) : null);
  const sv = id => (id != null && save.str.has(id) ? String(save.str.get(id)) : null);
  const timeOf = id => gi.timeByUpgrade.get(id) ?? null;
  const r = {
    game, save, gi, iv, sv,
    num: (key, fb = 0) => save.num(key, fb),
    text: (key, fb = '') => save.text(key, fb),
    upgradeOwned: id => (timeOf(id) ? iv(timeOf(id).id) === 1 : iv(id) === 1),
    upgradeKnown: id => save.int.has(id) || (timeOf(id) ? save.int.has(timeOf(id).id) : false),
    nodeOwned: id => (iv(id) ?? 0) >= 1,
    crafted: id => iv(id) === 1,
    powerLevel: id => iv(id) ?? 0,
    kills: id => toNum(sv(id)) ?? 0,
    amount: id => toNum(sv(id)) ?? 0,
    /** First field of "count#record" of a boss / minigame map. */
    completions: id => toNum(fields(sv(id))[0]) ?? 0,
    /** A dimension is open when its Ascension Upgrade is owned; dimensions without one are assumed open. */
    mapUnlocked: m => (m.unlockedWith ? (iv(m.unlockedWith.id) ?? 0) >= 1 : true),
    coins: save.num('Coins'),
    slayerPoints: save.num('Slayer Points'),
    ultraSlayerPoints: save.num('Ultra Slayer Points'),
    divinityPoints: save.num('Divinity Points'),
    lastPlayed: toNum(save.text('Last Played Date')),
    _upg: new Map(),
  };
  /** A node takes effect when it is bought; a node with an astral lock only once the lock is removed (AscensionSkill.IsActive). */
  r.nodeActive = id => { const v = iv(id) ?? 0, a = game.get(id); return v >= 1 && !(a?.astralLock && v !== 2); };
  /** State of an Ascension Upgrade the game code names (null when the data has no such node). */
  r.skillActive = name => { const a = game.all('AscensionSkill').find(x => x.m_Name === name); return a ? r.nodeActive(a.id) : null; };
  // Ultra Slayer Points (game code: UltraSlayerPoints.USPAvailable = points - sum of uspCost of active Upgrades of Time).
  // The save holds "points": unspent USP, including the part reserved by active Upgrades of Time.
  r.uspReserved = sum(game.all('UpgradeOfTime').filter(t => iv(t.id) === 1), t => toNum(t.uspCost));
  r.uspSpendable = Math.max(r.ultraSlayerPoints - r.uspReserved, 0);
  // Divinity Points (game code: DivinitiesManager.CalculateDivinityPointsLeft = divinityPoints - sum of cost of active
  // Divinities). The save holds the whole pool; activating a Divinity allocates points, it does not consume them.
  r.dpAllocated = sum(game.all('Divinity').filter(d => fields(sv(d.id))[1] === '1'), d => toNum(d.cost));
  r.dpLeft = r.divinityPoints - r.dpAllocated;
  return r;
}

/**
 * Effects of everything the player owns that the save can show (game code: PlayerInventory.CalculateValues loops 1-7):
 * bought upgrades (Jewels of Soul upgrades with their enhanced value), active Ascension Upgrades, active Divinities
 * (only while "Divinities" or "Blessing of Cronus" is active), crafted permanent items, running temporary items.
 * NOT included: Stones of Time, map events, equipped Armory items, character bonuses (other modules).
 */
function ownedEffects(r) {
  if (r._effects) return r._effects;
  const { game } = r, out = [];
  const add = (o, kind, value) => {
    const nb = o.newBenefit?.benefit ? resolve(game, o.newBenefit.benefit) : null;
    if (nb) out.push({ benefit: nb.m_Name, value: value ?? toNum(o.newBenefit.value) ?? 0, value2: toNum(o.newBenefit.value2), eff: o.newBenefit, source: game.label(o), kind });
  };
  for (const u of game.all('Upgrade')) if (r.upgradeOwned(u.id)) add(u, 'upgrade', soulScaledValue(r, u));
  for (const a of game.all('AscensionSkill')) if (r.nodeActive(a.id)) add(a, 'ascension');
  if (r.skillActive(SKILL.divinities) !== false || r.skillActive(SKILL.blessingOfCronus) === true) {
    for (const d of game.all('Divinity')) if (fields(r.sv(d.id))[1] === '1') add(d, 'divinity');
  }
  for (const c of game.all('PermanentCraftableItem')) if (r.crafted(c.id)) add(c, 'craft');
  for (const c of game.all('TemporaryCraftableItem')) if ((toNum(r.sv(c.id)) ?? 0) > 0) add(c, 'temporary');
  return (r._effects = out);
}
/** Owned sources of one effect type, by the effect's asset name (e.g. "Decrease Upgrades Price"). */
const effectsOf = (r, benefitName) => ownedEffects(r).filter(e => e.benefit === benefitName);
/** True when an equipped Armory item carries an option of this effect type (its value is the armory module's business). */
function armoryHasOption(r, benefitName) {
  const nb = r.game.all('NewBenefit').find(b => b.m_Name === benefitName);
  return !!nb && inventoryList(r, 'Weapon Inventory').some(i => i.slot === -1 && (i.currentBenefits || []).includes(nb.id));
}

/**
 * Bestiary Mastery of an enemy (game code: BestiaryManager.GetEnemyBestiaryTier, read directly).
 * kills = kill counters summed over the whole evolution chain; divider = the enemy's custom divider when it has custom
 * mastery rates, else 10 for a Giant, else 1; tier 4 / 3 / 2 at Ceil(250000 / 100000 / 50000 / divider) kills,
 * tier 1 at the first kill.
 */
function masteryOf(r, enemy) {
  const forms = chainForms(r.game, baseOf(r.game, enemy));
  const kills = sum(forms, f => r.kills(f.id));
  const divider = enemy.bestiaryCustomMasteryRates ? Math.max(toNum(enemy.bestiaryCustomMasteryRatesDivider) ?? 1, 1) : enemy.isGiant ? C.masteryGiantDivider : 1;
  const thresholds = [1, ...C.masteryKillThresholds.map(t => Math.ceil(t / divider))];   // kills needed for tier 1..4
  let tier = 0;
  thresholds.forEach((t, i) => { if (kills >= t) tier = i + 1; });
  const next = tier < thresholds.length ? thresholds[tier] : null;
  return {
    tier, maxTier: thresholds.length, kills, divider, thresholds,
    nextTierAt: next, killsToNextTier: next != null ? next - kills : 0,
    ratioToNextTier: next != null ? Math.min(kills / next, 1) : 1,
  };
}

/**
 * What the game charges for an upgrade right now (game code: Upgrade.GetCost, read directly):
 *   cost / PRODUCT(dividers) * PRODUCT(1 - x / 100), never below 0.
 * Dividers ("Decrease Enemies Upgrade Price Divide") and percentages ("Decrease Enemies Upgrade Price") apply to enemy
 * evolution upgrades; "Decrease Upgrades Price" applies to every upgrade whose base cost is <= value2 of the source.
 * In the 7.4.4 data only Ascension Upgrades carry these effects, so the result is exact for a given save.
 */
function upgradeDiscounts(r, u) {
  const base = toNum(u.cost);
  if (!base) return { cost: base, discounts: [] };
  const nb = u.newBenefit?.benefit ? resolve(r.game, u.newBenefit.benefit) : null;
  const evolution = nb?.m_Name === 'Increase Enemy Level';
  const discounts = [];
  let cost = base;
  if (evolution) for (const e of effectsOf(r, 'Decrease Enemies Upgrade Price Divide')) if (e.value > 0) { cost /= e.value; discounts.push({ source: e.source, kind: 'divide', value: e.value }); }
  if (evolution) for (const e of effectsOf(r, 'Decrease Enemies Upgrade Price')) { cost *= 1 - e.value / 100; discounts.push({ source: e.source, kind: 'percent', value: e.value }); }
  for (const e of effectsOf(r, 'Decrease Upgrades Price')) if (base <= (e.value2 ?? 0)) { cost *= 1 - e.value / 100; discounts.push({ source: e.source, kind: 'percent', value: e.value }); }
  return { cost: Math.max(cost, 0), discounts };
}
/** Where a list of {map, kind} entries can be visited: ready-to-show objects with the unlock state of dimensions. */
const places = (r, list) => (list || []).map(x => ({ id: x.map.id ?? null, name: r.game.label(x.map), kind: x.kind, unlocked: x.kind === 'dimension' ? r.mapUnlocked(x.map) : null }));

// ------------------------------------------------------------------------------------------------------------------
// Effects

/** Effect families: the first match wins (order matters). */
export const EFFECT_FAMILIES = [
  { key: 'enemies', label: 'Enemies: evolutions, Giants, specialists', re: /enemy_level|unlock_giant|enemy_coins_and_souls|enemy_pattern|enemies_spawn|giants_spawn|shiny_rate|elemental_lock|enemies_upgrade_price/ },
  { key: 'quests', label: 'Quests', re: /quests_level|quest_progress|collectables_progress|random_box_quests|dailys_per_day/ },
  { key: 'achievements', label: 'Achievements multiplier', re: /achievement_multiplier/ },
  { key: 'minions', label: 'Minions', re: /minion/ },
  { key: 'cpsAndSouls', label: 'CpS and Souls together', re: /cps_and_souls/ },
  { key: 'souls', label: 'Souls and Slayer Points', re: /souls|slay_soul|offline_sp|critical_gather|slay_while_idle|slay_giants_while_idle/ },
  { key: 'equipmentCps', label: 'Equipment CpS', re: /equipment_cps|cps_bonus_per_(every|one)_equipment|cps_equipment_bonus|unlock_equipment|equipment_level_after/ },
  { key: 'randomBox', label: 'Random Boxes and Random Events', re: /random_box|random_event|question_block/ },
  { key: 'minigames', label: 'Minigames: Chest Hunt, Bonus Stage, Ascending Heights', re: /chest_hunt|bonus_stage|ascending_heights|grapple|mimic|spirit_boost|coimbo/ },
  { key: 'movement', label: 'Boost, Portal, magnet', re: /boost|magnet|portal|pitfall/ },
  { key: 'rage', label: 'Rage Mode', re: /rage_mode/ },
  { key: 'cps', label: 'CpS and Coins', re: /cps|coin|offline_rewards/ },
  { key: 'gems', label: 'Gemstones', re: /ruby|sapphire|emerald|diamond|zynium/ },
  { key: 'combat', label: 'Combat: Sword, Bow, Bosses', re: /bow|arrow|sword|boss|max_hp|instant_kill/ },
  { key: 'armory', label: 'Armory', re: /armory|loadout/ },
  { key: 'crafting', label: 'Materials and crafting', re: /craft|drop_chance|material|bag_capacity|astral_key|supply_box|upgrades_price/ },
  { key: 'unlocks', label: 'Unlocks', re: /unlock|stone_of_time/ },
  { key: 'other', label: 'Other / no effect in the game data', re: /.*/ },
];
const familyOf = key => (key ? EFFECT_FAMILIES.find(f => f.re.test(key)) : EFFECT_FAMILIES[EFFECT_FAMILIES.length - 1]).key;

/** Target fields of BenefitReferences, in the order they go into a template. */
const TARGET_FIELDS = ['equipment', 'minion', 'map', 'enemy', 'enemyType', 'character', 'stoneOfTime', 'npc', 'craftableItem', 'drop', 'loadoutType'];

/**
 * Templates whose arguments do NOT follow the default order [value, target, value2]
 * (order read from the game's en-US texts, e.g. "Increase the Coins and Souls drop of {0} by {1}%.").
 */
const TEMPLATE_ARGS = {
  benefit_increase_enemy_coins_and_souls: c => [c.plural('enemy'), c.v],
  benefit_increase_enemy_level: c => [c.prevEnemy(), c.plural('enemy')],
  benefit_unlock_giant: c => [c.t('enemy'), c.t('map')],
  benefit_increase_effects_of_stone_of_time: c => [c.t('stoneOfTime'), c.v],
  benefit_elemental_lock: c => [c.t('enemyType')],
  benefit_pitfall_covers: c => [c.t('map')],
  benefit_unlock_character: c => [c.t('character') ?? c.t('npc')],
  benefit_unlock_npc_in_village: c => [c.t('npc') ?? c.t('character')],
  benefit_unlock_new_color_variant: c => [c.t('character')],
  benefit_unlock_in_jewels_of_soul_tab: () => [],
  benefit_unlock_loadout: c => [c.t('loadoutType')],
  benefit_unlock_equipment: c => [c.t('equipment'), fmtVal(c.obj('equipment')?.baseCost)],
  benefit_unlock_minion: c => { const m = c.obj('minion'); return [c.t('minion'), fmtVal(m?.cost), m?.maxLevel, fmtVal(m?.baseRewardPerLevel), m?.baseTaskTime != null ? `${fmt(m.baseTaskTime / 3600)} h` : null]; },
  benefit_decrease_upgrades_price: c => [c.v2, c.v],
  benefit_equipment_level_after_ascending: c => [c.t('equipment'), c.v],
  benefit_get_astral_key: c => [c.v],
  // {1}..{3} are computed live by the game (an example minion and its reward); {4} is the spent SP cap (value2)
  benefit_increase_minions_reward_by_spent_sp: c => [c.v, null, null, null, c.v2],
  benefit_increase_cps_per_minion_level: c => [c.v, c.t('minion')],
  benefit_increase_souls_by_lifetime_sp: c => [c.v],
};

/**
 * Readable description of an effect. `owner` is the object that carries it (Upgrade, AscensionSkill, Divinity,
 * craftable): its own description (field `description`) wins over the effect type template, as in the game.
 * @param {Game} game
 * @param {object|null|undefined} eff  BenefitReferences
 * @param {object} [owner]
 * @returns {Effect}
 */
export function describeEffect(game, eff, owner) {
  const nb = eff?.benefit ? resolve(game, eff.benefit) : null;
  const rawKey = nb ? nb.name || nb.description || `benefit_${snake(nb.m_Name)}` : null;
  const normKey = rawKey ? rawKey.replace(/_[sp]$/, '') : null;
  const value = toNum(eff?.value), value2 = toNum(eff?.value2);
  let target = null;
  for (const f of TARGET_FIELDS) {
    if (eff?.[f]) { const l = refLite(game, eff[f]); target = { kind: f, id: l.id, name: l.name }; break; }
  }
  const c = {
    v: fmtVal(value), v2: fmtVal(value2),
    obj: f => (eff?.[f] ? resolve(game, eff[f]) : null),
    t: f => (eff?.[f] ? refLite(game, eff[f]).name : null),
    plural: f => (eff?.[f] ? pluralName(game, resolve(game, eff[f])) || refLite(game, eff[f]).name : null),
    prevEnemy: () => { const e = eff?.enemy ? resolve(game, eff.enemy) : null; const p = e?.evolutionBackward ? resolve(game, e.evolutionBackward) : null; return p ? pluralName(game, p) : null; },
  };
  let text = '', localized = false;
  const own = owner?.description ? game.loc(owner.description) : null;
  if (own) {
    text = fillTemplate(own, [c.v, c.v2]); localized = true;
  } else if (nb) {
    // _s / _p variant: plural Equipment name, or a value above 1
    const plural = eff.equipment ? !!c.obj('equipment')?.isPlural : (value ?? 0) > 1;
    const cands = /_[sp]$/.test(rawKey) ? [normKey + (plural ? '_p' : '_s'), rawKey] : [rawKey, normKey + (plural ? '_p' : '_s'), normKey + '_s'];
    const tpl = cands.map(k => game.loc(k)).find(Boolean);
    if (tpl) {
      const args = TEMPLATE_ARGS[normKey] ? TEMPLATE_ARGS[normKey](c) : [c.v, ...TARGET_FIELDS.filter(f => eff[f]).map(f => c.t(f)), c.v2];
      text = fillTemplate(tpl, args); localized = true;
    }
  }
  if (!text) {
    // no localization: effect type name from the data + value + target
    const val = value != null ? fmtVal(value) + (value2 != null ? ` / ${fmtVal(value2)}` : '') : '';
    const tail = [val, target ? `(${target.name})` : ''].filter(Boolean).join(' ');
    text = nb ? (tail ? `${nb.m_Name}: ${tail}` : nb.m_Name) : val ? `Special effect (value ${val})` : 'No effect description in the game data';
  }
  return { key: rawKey, family: familyOf(normKey), value, value2, target, text, localized };
}

// ------------------------------------------------------------------------------------------------------------------
// 1. overview

/**
 * Slayer Points bookkeeping (game code: SlayerPoints.CalculateSoulsLeft / AddSouls, read directly).
 * The next Slayer Point costs 12 + 4 * (banked + pending) souls, where both count the current Ultra Ascension cycle.
 * Save fields: "Lifetime Slayer Points" = banked by ascensions in this cycle, "Pre Slayer Points" = pending (banked at
 * the next ascension), "Current UA SP" = their sum, "Souls Left" = souls still missing for the next Slayer Point.
 */
function slayerPointProgress(r) {
  const banked = r.num('Lifetime Slayer Points'), pending = r.num('Pre Slayer Points'), unspent = r.slayerPoints;
  const cost = C.soulsPerSlayerPointBase + C.soulsPerSlayerPointStep * (banked + pending);
  const rawLeft = r.save.has('Souls Left') ? r.num('Souls Left') : cost;
  const left = rawLeft > 0 && rawLeft <= cost ? rawLeft : cost;      // the game uses the full cost when the stored value is out of range
  const stored = r.save.has('Current UA SP') ? r.num('Current UA SP') : null;
  return {
    unspent, pending, afterAscension: unspent + pending,
    bankedThisUltraAscension: banked,
    earnedThisUltraAscension: banked + pending,
    spentThisUltraAscension: Math.max(banked - unspent, 0),
    nextSlayerPointCostSouls: cost,
    soulsToNextSlayerPoint: left,
    progressToNextSlayerPoint: cost > 0 ? Math.min(Math.max(1 - left / cost, 0), 1) : 0,
    // the save's own "Current UA SP" must equal banked + pending; false would mean the fields are misread
    consistentWithSave: stored == null ? null : Math.abs(stored - (banked + pending)) <= 1e-9 * Math.max(Math.abs(stored), 1),
    formula: 'next Slayer Point = 12 + 4 x (Slayer Points banked + pending in this Ultra Ascension) souls',
    source: 'game code',
  };
}

/**
 * Currencies, records, ascension counters, play stats, version and last played time.
 * Big numbers from the save (text like "1.5E+30") are returned as numbers.
 * @param {Game} game @param {Save} save
 * @returns {{version:object, time:object, currencies:object, records:object, ascension:object, stats:{key:string,label:string,value:number}[], location:object, character:string|null}}
 */
export function overview(game, save) {
  const r = reader(game, save);
  const n = key => (save.has(key) ? save.num(key, 0) : null);
  const started = toNum(save.text('Started Date'));
  const stat = (key, label) => ({ key, label, value: n(key) });
  const skin = game.get(save.text('Selected Skin'));
  return {
    version: {
      save: save.text('Last Played Version') || null,
      gameData: game.meta?.gameVersion ?? null,
      matches: !!save.text('Last Played Version') && save.text('Last Played Version') === game.meta?.gameVersion,
      platforms: save.text('Platforms Played On') ? save.text('Platforms Played On').split(',') : [],
    },
    time: {
      lastPlayedUnix: r.lastPlayed, lastPlayed: iso(r.lastPlayed),
      startedUnix: started, started: iso(started),
      daysSinceStart: started != null && r.lastPlayed != null ? Math.floor((r.lastPlayed - started) / DAY) : null,
    },
    currencies: {
      coins: n('Coins'),
      slayerPoints: n('Slayer Points'),              // unspent
      pendingSlayerPoints: n('Pre Slayer Points'),   // Slayer Points granted at the next ascension
      soulsLeft: n('Souls Left'),                    // Souls that have not added up to a full Slayer Point yet
      jewelsOfSoul: n('Jewels of Soul'),
      divinityPoints: n('Divinity Points'),          // the whole pool, as stored (active Divinities allocate part of it)
      divinityPointsAllocated: r.dpAllocated,        // cost of the active Divinities
      divinityPointsLeft: r.dpLeft,                  // what can still be allocated or spent
      ultraSlayerPoints: n('Ultra Slayer Points'),   // unspent balance as stored, INCLUDING what active Upgrades of Time reserve
      uspReservedByUpgradesOfTime: r.uspReserved,    // sum of the cost of the active Upgrades of Time
      uspSpendable: r.uspSpendable,                  // what can really go into a Stone of Time or another Upgrade of Time
      silverRandomBoxes: n('Silver Random Boxes Left'),
    },
    slayerPointProgress: slayerPointProgress(r),
    records: {
      lifetimeCoins: n('Lifetime Coins'),
      coinsRecord: n('Coins Record'),
      currentAscensionCoinsRecord: n('Current Ascension Coins Record'),
      lifetimeSlayerPoints: n('Lifetime Slayer Points'),
      currentUltraAscensionSlayerPoints: n('Current UA SP'),
      jewelsOfSoulEarned: n('Jewels of Soul Earned'),
      chestHuntMaxMultiplier: n('Chest Hunt Max Multiplier'),
    },
    ascension: {
      ascensions: n('Ascensions'),
      ultraAscensions: n('Ultra Ascensions'),
      ascensionUpgradesBought: n('Ascension Upgrades Bought'),   // purchases since the start of the game, not the node count
      storyStep: n('Story'),
    },
    stats: [
      stat('Enemies Slayed', 'Enemies slain (in-game)'),
      stat('Enemies Slayed While Idle', 'Enemies slain (while game closed)'),
      stat('Current Ascension Enemies Slayed', 'Enemies slain in this ascension'),
      stat('Giants Slayed', 'Giants slain'),
      stat('Enemies Slayed With Arrows', 'Enemies slain with the Bow'),
      stat('Wind Dash Kills', 'Enemies slain with Wind Dash'),
      stat('Mimics Slayed', 'Mimics slain'),
      stat('Coins Picked Up', 'Coins collected'),
      stat('Rubies Picked Up', 'Rubies collected'),
      stat('Sapphires Picked Up', 'Sapphires collected'),
      stat('Emeralds Picked Up', 'Emeralds collected'),
      stat('Diamonds Picked Up', 'Diamonds collected'),
      stat('Zyniums Picked Up', 'Zyniums collected'),
      stat('Boosts Amount', 'Boosts used'),
      stat('Rage Mode Amount', 'Rage Modes used'),
      stat('Random Boxes', 'Random Boxes'),
      stat('Silver Random Boxes Activated', 'Silver Random Boxes activated'),
      stat('Golden Random Boxes Activated', 'Golden Random Boxes activated'),
      stat('Portals', 'Portals taken'),
      stat('Chest Hunts', 'Chest Hunts played'),
      stat('Perfect Chest Hunts', 'Perfect Chest Hunts'),
      stat('Bonus Stage Completed', 'Bonus Stages completed'),
      stat('Bonus Stage Sections Completed', 'Bonus Stage sections completed'),
      stat('Spirit Boosts', 'Spirit Boosts'),
      stat('Daily Quests Completed', 'Daily Quests completed'),
      stat('Weekly Quests Completed', 'Weekly Quests completed'),
      stat('Minions Quests', 'Minion Missions completed'),
      stat('Temporary Items Crafted', 'Temporary Items crafted'),
      stat('Materials Refined', 'Materials refined'),
      stat('Weapons Found', 'Armory Items found'),
      stat('Weapons Broken', 'Armory Items broken'),
      stat('Loot Boxes Opened', 'Loot boxes opened'),
      stat('Offline Earnings Doubled', 'Offline earnings doubled'),
      stat('Roulette Wins', 'Roulette wins (Slayers Lounge)'),
      stat('Roulette Losses', 'Roulette losses (Slayers Lounge)'),
      stat('Slayers Machine Spins', 'Slayers Machine spins'),
      stat('Slayer Chips Spent', 'Slayer Chips spent'),
    ].filter(s => s.value != null),
    location: {
      currentMap: refLite(game, save.text('Current Map ID') ? { id: save.text('Current Map ID') } : null),
      portalsCycle: fields(save.text('Portals Cycle')).filter(Boolean).map(id => refLite(game, { id })),
    },
    character: skin ? game.label(skin) : null,
  };
}

// ------------------------------------------------------------------------------------------------------------------
// 2. upgrades

const req = (kind, ref, name, need, have, met, text) => ({ kind, id: ref?.id ?? null, name, need: need ?? null, have: have ?? null, met, text });

/** Requirements and source of one upgrade (shared by the upgrade list, quests and the bestiary). */
function upgradeRequirements(r, u) {
  const { game, gi } = r, out = [];
  for (const q of u.powersRequired || []) {
    const name = refLite(game, q.power).name, have = r.powerLevel(q.power.id), need = q.level ?? 0;
    out.push(req('equipment', q.power, name, need, have, have >= need, `${name} level ${fmt(have)}/${fmt(need)}`));
  }
  for (const q of u.upgradesRequired || []) {
    const name = refLite(game, q.upgrade).name, ok = r.upgradeOwned(q.upgrade.id);
    out.push(req('upgrade', q.upgrade, name, 1, ok ? 1 : 0, ok, `Upgrade "${name}"${ok ? '' : ' (not bought)'}`));
  }
  for (const q of u.ascensionSkillsRequired || []) {
    const name = refLite(game, q.ascensionSkill).name, ok = r.nodeOwned(q.ascensionSkill.id);
    out.push(req('ascension', q.ascensionSkill, name, 1, ok ? 1 : 0, ok, `Ascension Upgrade "${name}"${ok ? '' : ' (not bought)'}`));
  }
  for (const q of u.bestiaryRequirement || []) {
    // need / have are kills: the threshold of the required Mastery Level and the kills of the whole evolution chain
    const enemy = resolve(game, q.enemy), name = refLite(game, q.enemy).name;
    const m = enemy ? masteryOf(r, enemy) : null, tier = toNum(q.tier) ?? 0;
    const need = m ? m.thresholds[Math.min(Math.max(tier, 1), m.maxTier) - 1] : null;
    out.push(req('bestiary', q.enemy, name, need, m ? m.kills : null, m ? m.tier >= tier : null,
      m ? `Bestiary: ${name} at Mastery Level ${tier} (kills ${fmt(m.kills)}/${fmt(need)})` : `Bestiary: ${name} at Mastery Level ${tier}`));
  }
  for (const s of gi.sources.get(u.id) || []) {
    const o = s.obj, name = nameOf(game, o);
    if (s.kind === 'quest') {
      const v = r.iv(o.id), ok = v === -1;
      out.push(req('quest', o, name, o.questGoal ?? null, v == null || v < 0 ? (ok ? o.questGoal ?? null : 0) : v, ok, `Quest "${name}": ${ok ? 'claimed' : `not claimed (${fmt(Math.max(v ?? 0, 0))}/${fmt(o.questGoal ?? 0)})`}`));
    } else if (s.kind === 'craft') {
      const ok = r.crafted(o.id);
      out.push(req('craft', o, name, 1, ok ? 1 : 0, ok, `Craftable Item "${name}"${ok ? '' : ' (not crafted)'}`));
    } else if (s.kind === 'perfectChest') {
      const ok = r.iv(o.id) === 1;
      out.push(req('perfectChest', o, name, 1, ok ? 1 : 0, ok, `Perfect Chest Hunt reward${ok ? '' : ' (not obtained yet)'}`));
    } else if (s.kind === 'boss') {
      const n = r.completions(o.id), ok = n >= 1;
      out.push(req('boss', o, name, 1, n, ok, `Boss "${name}"${ok ? '' : ' (not defeated)'}`));
    } else if (s.kind === 'npc') {
      const st = toNum(fields(r.sv(o.id))[1]) ?? 0, ok = st >= s.dialog;
      out.push(req('npc', o, name, s.dialog, st, ok, `NPC ${name}: dialog stage ${st}/${s.dialog}`));
    } else if (s.kind === 'casino') {
      // Slayers Lounge rewards have no key of their own in the save
      out.push(req('casino', o, name, o.slayerChipsNeeded ?? null, null, null, `Slayers Lounge reward${o.slayerChipsNeeded ? ` (${fmt(o.slayerChipsNeeded)} Slayer Chips${o.josNeeded ? `, ${fmt(o.josNeeded)} Jewels of Soul` : ''})` : ''}`));
    } else if (s.kind === 'inMap') {
      out.push(req('inMap', o, name, null, null, null, 'Found on a map (not tracked in the save)'));
    } else if (s.kind === 'time') {
      // game code (UpgradeOfTimeButton.ActivateUpgrade): the only test is spendable USP >= uspCost; activating reserves
      // the cost inside the unspent USP, deactivating is free. The list itself belongs to the "Upgrades of Time" node.
      const gate = r.skillActive(SKILL.upgradesOfTime);
      out.push(req('time', o, name, o.uspCost ?? null, r.uspSpendable, gate !== false,
        gate === false ? `Upgrade of Time: needs the Ascension Upgrade "${SKILL.upgradesOfTime}"`
          : `Upgrade of Time: reserves ${fmt(o.uspCost ?? 0)} Ultra Slayer Points while active (spendable now: ${fmt(r.uspSpendable)})`));
    }
  }
  if (u.paidUpgrade) out.push(req('paid', null, 'Shop', null, null, r.upgradeOwned(u.id), 'Paid upgrade (shop / Jewels of Soul)'));
  if (u.disabled) out.push(req('source', null, 'disabled', null, null, false, 'Disabled in the game data'));
  const hasSource = (gi.sources.get(u.id) || []).length > 0;
  if (u.storyRewardUpgrade && !hasSource) out.push(req('story', null, 'Story', null, null, null, 'Story reward (the condition is not in the game data)'));
  if (!u.cost && !hasSource && !u.storyRewardUpgrade && !u.paidUpgrade) out.push(req('source', null, 'Source', null, null, null, 'No cost and no source in the game data: unknown how it is obtained'));
  // a bought upgrade: a condition we cannot check was evidently met
  if (r.upgradeOwned(u.id)) for (const q of out) if (q.met === null) q.met = true;
  return out;
}

function upgradeInfo(r, u) {
  const cached = r._upg.get(u.id);
  if (cached) return cached;
  const { game, gi } = r;
  const time = gi.timeByUpgrade.get(u.id) ?? null;
  const owned = r.upgradeOwned(u.id), known = r.upgradeKnown(u.id);
  const requirements = upgradeRequirements(r, u);
  const missing = owned ? [] : requirements.filter(q => q.met !== true);
  const uncertain = !owned && missing.length > 0 && missing.every(q => q.met === null);
  const state = owned ? 'owned' : missing.length === 0 ? 'available' : known ? 'locked' : 'never';
  const currency = time ? 'usp' : u.cost ? 'coins' : 'none';
  const cost = time ? time.uspCost ?? null : toNum(u.cost);
  // Coins: base cost with the discounts the player owns. USP: no modifiers; what can be spent excludes reserved USP.
  const disc = currency === 'coins' ? upgradeDiscounts(r, u) : { cost, discounts: [] };
  const wallet = currency === 'usp' ? r.uspSpendable : currency === 'coins' ? r.coins : 0;
  const src = (gi.sources.get(u.id) || [])[0];
  const su = gi.soulByUpgrade.get(u.id);
  const info = {
    id: u.id, name: game.label(u), cost, currency,
    effectiveCost: disc.cost, costIsExact: true, discounts: disc.discounts,
    effect: describeEffect(game, u.newBenefit, u),
    flags: { paid: !!u.paidUpgrade, permanent: !!u.permanentUpgrade, storyReward: !!u.storyRewardUpgrade, disabled: !!u.disabled },
    state, known, saveValue: time ? r.iv(time.id) : r.iv(u.id),
    requirements, missing, uncertain,
    affordable: state === 'available' && (currency === 'none' || (disc.cost ?? 0) <= wallet),
    costCovered: currency === 'none' || (disc.cost ?? 0) <= wallet,   // the wallet covers the effective cost, unlocked or not
    source: src ? { kind: src.kind, id: src.obj.id ?? null, name: nameOf(game, src.obj) } : u.paidUpgrade ? { kind: 'paid', id: null, name: 'Shop' } : u.storyRewardUpgrade ? { kind: 'story', id: null, name: 'Story' } : null,
    soulUpgrade: su ? { level: r.iv(su.id) ?? 0, maxLevel: su.maxLevel ?? 0 } : null,
  };
  r._upg.set(u.id, info);
  return info;
}
/** @returns {UpgradeLite|null} */
const upgradeLite = (r, ref) => {
  const u = resolve(r.game, ref);
  if (!u) return ref ? { id: ref.id ?? null, name: String(ref.name ?? ''), cost: null, effectiveCost: null, currency: 'none', state: 'never', affordable: false, costCovered: false, known: false, uncertain: false, missing: [] } : null;
  const i = upgradeInfo(r, u);
  return { id: i.id, name: i.name, cost: i.cost, effectiveCost: i.effectiveCost, currency: i.currency, state: i.state, affordable: i.affordable, costCovered: i.costCovered, known: i.known, uncertain: i.uncertain, missing: i.missing };
};

/** Counts the states of a list of upgrades. */
function countStates(items) {
  const c = { total: items.length, owned: 0, available: 0, locked: 0, never: 0, affordable: 0, uncertain: 0 };
  for (const i of items) { c[i.state]++; if (i.affordable) c.affordable++; if (i.uncertain) c.uncertain++; }
  return c;
}

/**
 * Groups upgrades (upgrades().items) by effect family.
 * @param {UpgradeInfo[]} items
 * @returns {{key:string,label:string,counts:object,ids:string[]}[]}
 */
export function groupUpgradesByFamily(items) {
  return EFFECT_FAMILIES.map(f => {
    const own = items.filter(i => i.effect.family === f.key);
    return { key: f.key, label: f.label, counts: countStates(own), ids: own.map(i => i.id) };
  }).filter(g => g.counts.total > 0);
}

/**
 * Every upgrade (class Upgrade) with its state, requirements and effect.
 * @param {Game} game @param {Save} save
 * @returns {{items:UpgradeInfo[], counts:object, families:object[], coins:number, notes:string[]}}
 */
export function upgrades(game, save) {
  const r = reader(game, save);
  const items = game.all('Upgrade').map(u => upgradeInfo(r, u));
  return {
    items,
    counts: countStates(items),
    families: groupUpgradesByFamily(items),
    coins: r.coins,
    notes: [
      'Each upgrade shows its base price and the price you pay now. The current price applies the discounts you own: Ascension Upgrades that make enemy evolutions cheaper, and those that cut the price of every upgrade up to a certain base price.',
      'An upgrade counts as ready to buy when every requirement is met and whatever unlocks it (a quest, a boss, a crafted item...) is done. Whether you can pay for it is checked against the current price and your Coins.',
      'Upgrades that need a Bestiary Mastery Level are checked against your kills: Mastery Levels 2, 3 and 4 take 50,000 / 100,000 / 250,000 kills of the enemy and its evolutions, a tenth of that for Giants.',
      'Upgrades of Time are not paid for: each one keeps its cost reserved out of your unspent Ultra Slayer Points while it is active, and switching it off frees the points again.',
    ],
    discountSources: [...new Map(['Decrease Enemies Upgrade Price Divide', 'Decrease Enemies Upgrade Price', 'Decrease Upgrades Price']
      .flatMap(b => effectsOf(r, b).map(e => [e.source, { source: e.source, effect: b, value: e.value, maxBaseCost: b === 'Decrease Upgrades Price' ? e.value2 : null, appliesTo: b === 'Decrease Upgrades Price' ? 'every upgrade up to maxBaseCost' : 'enemy evolution upgrades' }]))).values()],
  };
}

// ------------------------------------------------------------------------------------------------------------------
// 3. equipment

/** Cost of n Equipment levels starting from level L (game code: Power.CalculateCost, read directly). null on overflow. */
function levelsCost(baseCost, level, n) {
  const g = C.equipmentCostGrowth, cost = baseCost * (g ** (level + n) - g ** level) / (g - 1);
  return Number.isFinite(cost) ? cost : null;
}
/** How many Equipment levels the given Coins buy from level L. */
function levelsAffordable(baseCost, level, coins) {
  const g = C.equipmentCostGrowth;
  if (!(baseCost > 0) || !(coins > 0) || !Number.isFinite(g ** level)) return 0;
  let n = Math.max(Math.floor(Math.log(coins * (g - 1) / baseCost + g ** level) / Math.log(g) - level), 0);
  if (!Number.isFinite(n)) return 0;
  // the logarithm can be off by one near a boundary: settle it with the exact cost
  while (n > 0 && !((levelsCost(baseCost, level, n) ?? Infinity) <= coins)) n--;
  while ((levelsCost(baseCost, level, n + 1) ?? Infinity) <= coins) n++;
  return n;
}

/**
 * Equipment (class Power): level, base cost, CpS per level, level costs and the nearest thresholds.
 * @param {Game} game @param {Save} save
 */
export function equipment(game, save) {
  const r = reader(game, save);
  const items = game.all('Power').map(p => {
    const level = r.powerLevel(p.id);
    const ups = (r.gi.upgradesByPower.get(p.id) || []).map(x => ({ level: x.level, info: upgradeInfo(r, x.upgrade) })).sort((a, b) => a.level - b.level);
    const next = ups.find(x => x.info.state !== 'owned' && x.level > level) ?? null;
    const achs = (r.gi.achievementsByPower.get(p.id) || []).filter(a => r.iv(a.id) !== 1).sort((a, b) => (a.target ?? 0) - (b.target ?? 0));
    const lock = p.lockedBehindUpgrade ? upgradeLite(r, p.lockedBehindUpgrade) : null;
    const base = toNum(p.baseCost) ?? 0;
    const buyable = levelsAffordable(base, level, r.coins);
    const toUpgrade = next ? levelsCost(base, level, next.level - level) : null;
    const toAchievement = achs[0] && (achs[0].target ?? 0) > level ? levelsCost(base, level, achs[0].target - level) : null;
    return {
      id: p.id, name: game.label(p), order: toNum(String(p.name ?? '').replace(/\D+/g, '')) ?? 0,
      level, baseCost: toNum(p.baseCost), cpsPerLevel: toNum(p.benefitAmount),
      nextLevelCost: levelsCost(base, level, 1), nextLevelCovered: (levelsCost(base, level, 1) ?? Infinity) <= r.coins,
      levelsAffordable: buyable, levelAfterBuying: level + buyable, costOfAffordableLevels: buyable > 0 ? levelsCost(base, level, buyable) : 0,
      costToNextUpgradeLevel: toUpgrade, nextUpgradeLevelCovered: toUpgrade != null && toUpgrade <= r.coins,
      costToNextAchievement: toAchievement, nextAchievementCovered: toAchievement != null && toAchievement <= r.coins,
      unlocked: !lock || lock.state === 'owned', lockedBehind: lock,
      upgrades: { total: ups.length, owned: ups.filter(x => x.info.state === 'owned').length, waiting: ups.filter(x => x.info.state === 'available').length },
      nextUpgradeLevel: next ? { level: next.level, levelsToGo: next.level - level, upgrade: { id: next.info.id, name: next.info.name, cost: next.info.cost } } : null,
      nextAchievement: achs[0] ? { id: achs[0].id, name: game.label(achs[0]), level: achs[0].target ?? null, levelsToGo: Math.max((achs[0].target ?? 0) - level, 0) } : null,
    };
  }).sort((a, b) => a.order - b.order);
  return {
    items,
    totals: { levels: sum(items, i => i.level), maxLevel: items.reduce((m, i) => Math.max(m, i.level), 0), unlocked: items.filter(i => i.unlocked).length, total: items.length },
    coins: r.coins,
    costGrowth: {
      known: true, growth: C.equipmentCostGrowth,
      formula: 'cost of n levels from level L = baseCost x (1.15^(L+n) - 1.15^L) / 0.15; the next level alone = baseCost x 1.15^L',
      source: 'game code',
      note: 'Each Equipment level costs 15% more than the one before, starting from the base cost. There is no rounding and no discount on Equipment levels. The formula was read from the game code.',
    },
  };
}

// ------------------------------------------------------------------------------------------------------------------
// 4. ascensionTree

/** Which tree a node belongs to: astral (kept after Ultra Ascension), ultra (needs an Ultra Ascension), normal. */
const treeOf = a => (a.isAstral ? 'astral' : a.ultraAscensionsRequired ? 'ultra' : 'normal');

function nodeInfo(r, a, pending) {
  const { game } = r;
  const v = r.iv(a.id), owned = (v ?? 0) >= 1;
  const parents = (a.requirements || []).map(p => ({ id: p.id, name: refLite(game, p).name, owned: r.nodeOwned(p.id) }));
  const mode = parents.length === 0 ? 'none' : a.mandatoryRequirements ? 'all' : 'any';
  const parentsOk = mode === 'none' || (mode === 'all' ? parents.every(p => p.owned) : parents.some(p => p.owned));
  const missing = [];
  if (!parentsOk) {
    const lack = parents.filter(p => !p.owned).map(p => p.name);
    missing.push(req('parents', null, lack.join(', '), mode === 'all' ? parents.length : 1, parents.filter(p => p.owned).length, false,
      mode === 'all' ? `Requires all connected upgrades; missing: ${lack.join(', ')}` : `Requires one of: ${lack.join(', ')}`));
  }
  const requiredUpgrade = a.requiredUpgrade ? upgradeLite(r, a.requiredUpgrade) : null;
  if (requiredUpgrade && requiredUpgrade.state !== 'owned') missing.push(req('upgrade', a.requiredUpgrade, requiredUpgrade.name, 1, 0, false, `Upgrade "${requiredUpgrade.name}" (not bought)`));
  const requiredNode = a.requiredAscensionUpgrade ? { ...refLite(game, a.requiredAscensionUpgrade), owned: r.nodeOwned(a.requiredAscensionUpgrade.id) } : null;
  if (requiredNode && !requiredNode.owned) missing.push(req('ascension', a.requiredAscensionUpgrade, requiredNode.name, 1, 0, false, `Ascension Upgrade "${requiredNode.name}" (not bought)`));
  const requiredCraftables = (a.craftableItemsRequirements || []).map(c => ({ ...refLite(game, c), crafted: r.crafted(c.id) }));
  for (const c of requiredCraftables) if (!c.crafted) missing.push(req('craft', c, c.name, 1, 0, false, `Craftable Item "${c.name}" (not crafted)`));
  if (a.ultraAscensionsRequired && r.num('Ultra Ascensions') < 1) missing.push(req('ultraAscension', null, 'Ultra Ascension', 1, r.num('Ultra Ascensions'), false, 'Requires at least one Ultra Ascension'));
  const cost = toNum(a.cost) ?? 0;
  const state = owned ? (a.astralLock && v === 2 ? 'ownedAstral' : 'owned') : missing.length ? 'locked' : 'buyable';
  const sp = r.slayerPoints, after = sp + pending;
  return {
    id: a.id, name: game.label(a), cost,
    effect: describeEffect(game, a.newBenefit, a),
    position: { x: toNum(a.position?.x) ?? 0, y: toNum(a.position?.y) ?? 0 },
    tree: treeOf(a),
    parents, parentsMode: mode, requiredUpgrade, requiredNode, requiredCraftables,
    flags: { legendary: !!a.isLegendary, astral: !!a.isAstral, astralLock: !!a.astralLock, ultraRequired: !!a.ultraAscensionsRequired },
    state, saveValue: v, astralUnlocked: !!a.astralLock && v === 2,
    // game code (AscensionSkill.IsActive): a bought node with an astral lock has no effect until the lock is removed
    active: r.nodeActive(a.id),
    effectiveCost: cost, costIsExact: true,      // game code (SkillTreeManager.BuyAscensionSkill): no discount on nodes
    // assumption: an astral node without a lock, or with the lock removed, is kept after an Ultra Ascension
    keptAfterUltraAscension: !!a.isAstral && (!a.astralLock || v === 2),
    missing: owned ? [] : missing,
    affordable: state === 'buyable' && cost <= sp,
    // cost against Slayer Points whatever the state (also for locked nodes); always false / 0 for owned nodes
    costCovered: !owned && cost <= sp,
    spShort: owned ? 0 : Math.max(cost - sp, 0),
    costCoveredAfterAscension: !owned && cost <= after,
    spShortAfterAscension: owned ? 0 : Math.max(cost - after, 0),
  };
}

/**
 * Owned nodes whose requirements are NOT met right now. The game allows this: an Ultra Ascension takes the normal
 * nodes away while astral ones stay, so an astral node can be left without its parent. Information, not an error.
 */
function ownedWithUnmetRequirements(r, nodes, raw) {
  const out = [];
  for (const n of nodes) {
    if (n.state !== 'owned' && n.state !== 'ownedAstral') continue;
    const a = raw.get(n.id), lack = [];
    const ok = n.parentsMode === 'none' || (n.parentsMode === 'all' ? n.parents.every(p => p.owned) : n.parents.some(p => p.owned));
    if (!ok) lack.push(...n.parents.filter(p => !p.owned).map(p => `connected upgrade "${p.name}"`));
    if (n.requiredUpgrade && n.requiredUpgrade.state !== 'owned') lack.push(`Upgrade "${n.requiredUpgrade.name}"`);
    if (n.requiredNode && !n.requiredNode.owned) lack.push(`Ascension Upgrade "${n.requiredNode.name}"`);
    for (const c of n.requiredCraftables) if (!c.crafted) lack.push(`Craftable Item "${c.name}"`);
    if (lack.length) out.push({ id: n.id, name: n.name, astral: !!a.isAstral, missing: lack });
  }
  return out;
}

/**
 * The ascension tree: every AscensionSkill node with state, parents, position and totals.
 * @param {Game} game @param {Save} save
 * @returns {{nodes:AscensionNode[], edges:{from:string,to:string}[], bounds:object, totals:object, slayerPoints:number,
 *   pendingSlayerPoints:number, slayerPointsAfterAscension:number, violations:object[], notes:string[]}}
 */
export function ascensionTree(game, save) {
  const r = reader(game, save);
  const pending = r.num('Pre Slayer Points');
  const raw = new Map(game.all('AscensionSkill').map(a => [a.id, a]));
  const nodes = game.all('AscensionSkill').map(a => nodeInfo(r, a, pending));
  const edges = nodes.flatMap(n => n.parents.map(p => ({ from: p.id, to: n.id })));
  const xs = nodes.map(n => n.position.x), ys = nodes.map(n => n.position.y);
  const isOwned = n => n.state === 'owned' || n.state === 'ownedAstral';
  const tot = list => ({
    total: list.length,
    owned: list.filter(isOwned).length,
    astralUnlocked: list.filter(n => n.astralUnlocked).length,
    buyable: list.filter(n => n.state === 'buyable').length,
    affordable: list.filter(n => n.affordable).length,
    affordableAfterAscension: list.filter(n => n.state === 'buyable' && n.costCoveredAfterAscension).length,
    locked: list.filter(n => n.state === 'locked').length,
    lockedCostCovered: list.filter(n => n.state === 'locked' && n.costCovered).length,
    spForMissing: sum(list.filter(n => !isOwned(n)), n => n.cost),
    spForBuyable: sum(list.filter(n => n.state === 'buyable'), n => n.cost),
  });
  const astralKey = game.all('Drop').find(d => d.name === 'drop_astral_key' || d.m_Name === 'Astral Key');
  return {
    nodes, edges,
    bounds: nodes.length ? { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) } : { minX: 0, maxX: 0, minY: 0, maxY: 0 },
    totals: { ...tot(nodes), byTree: { normal: tot(nodes.filter(n => n.tree === 'normal')), ultra: tot(nodes.filter(n => n.tree === 'ultra')), astral: tot(nodes.filter(n => n.tree === 'astral')) } },
    slayerPoints: r.slayerPoints,
    pendingSlayerPoints: pending,                           // "Pre Slayer Points": granted when you ascend now
    slayerPointsAfterAscension: r.slayerPoints + pending,   // what you would hold right after ascending
    astralKeys: astralKey ? r.amount(astralKey.id) : null,
    violations: ownedWithUnmetRequirements(r, nodes, raw),
    notes: [
      'Trees: "astral" nodes stay after an Ultra Ascension (some carry an astral lock), "ultra" nodes need at least one Ultra Ascension, "normal" is everything else.',
      'Nodes with an astral lock are stored as bought, or as bought with the lock removed. A bought node with its lock still on has no effect until the lock is removed. Removing the lock takes Astral Keys; how many is not in the game files.',
      'Ascension Upgrades have no discounts: the cost shown is what the game charges.',
      'Costs are Slayer Points from the game files, compared with your unspent Slayer Points. The "after ascension" figures add the Slayer Points you would receive by ascending right now.',
    ],
  };
}

// ------------------------------------------------------------------------------------------------------------------
// 5. quests

/** Name of what a quest targets (enemy in plural unless the goal is 1, element, or dimension). */
function questTargetName(game, q) {
  const enemy = q.enemyToKill ? resolve(game, q.enemyToKill) : null;
  if (enemy) return (q.questGoal ?? 0) === 1 ? game.label(enemy) : pluralName(game, enemy);
  return q.enemyType ? refLite(game, q.enemyType).name : q.map ? refLite(game, q.map).name : null;
}
function questText(r, q) {
  const { game } = r;
  const type = resolve(game, q.type);
  const targetName = questTargetName(game, q);
  const who = q.characterRequired ? refLite(game, q.characterRequired).name : null;
  const tpl = type ? game.loc(type.description) : null;
  if (tpl) return fillTemplate(tpl, [fmt(q.questGoal ?? 0), targetName ?? 'enemies', who]);
  return `${type ? type.m_Name : 'Quest'}: ${fmt(q.questGoal ?? 0)}${targetName ? ` (${targetName})` : ''}${who ? `, as ${who}` : ''}`;
}
/** Where a quest can be worked on: dimensions / Bonus Stages of the target enemy's chain, of the element, or the map itself. */
function questWhere(r, q) {
  const { game, gi } = r;
  if (q.enemyToKill) return places(r, gi.chainMaps.get(q.enemyToKill.id));
  if (q.map) { const m = resolve(game, q.map); return m ? places(r, [{ map: m, kind: m._class === 'BonusMap' ? 'bonusStage' : 'dimension' }]) : []; }
  if (q.enemyType) return places(r, gi.typeMaps.get(q.enemyType.id));
  return [];
}
/** Whether a specific enemy form is unlocked and whether it is the form that spawns now (from bought upgrades only). */
function formState(r, enemy) {
  const forms = chainForms(r.game, baseOf(r.game, enemy));
  const open = f => !f.upgradeToUnlockIt || r.upgradeOwned(f.upgradeToUnlockIt.id);
  let active = -1;
  for (let i = 0; i < forms.length && open(forms[i]); i++) active = i;
  const idx = forms.findIndex(f => f.id === enemy.id);
  return { unlocked: idx >= 0 && idx <= active, active: idx >= 0 && idx === active };
}

function questBase(r, q) {
  const { game } = r;
  const v = r.iv(q.id), goal = toNum(q.questGoal) ?? 0;
  const claimed = v === -1;
  const progress = claimed ? goal : Math.max(v ?? 0, 0);
  const type = resolve(game, q.type);
  const enemy = q.enemyToKill ? resolve(game, q.enemyToKill) : null;
  const form = enemy ? formState(r, enemy) : null;
  return {
    id: q.id, name: game.label(q), type: type ? type.m_Name : null, text: questText(r, q),
    goal, progress, ratio: goal > 0 ? Math.min(progress / goal, 1) : claimed ? 1 : 0,
    claimed, inSave: v != null, saveValue: v,
    target: {
      enemy: q.enemyToKill ? refLite(game, q.enemyToKill) : null,
      enemyType: q.enemyType ? refLite(game, q.enemyType) : null,
      map: q.map ? refLite(game, q.map) : null,
      character: q.characterRequired ? refLite(game, q.characterRequired) : null,
      enemyUnlocked: form ? form.unlocked : null,   // the exact target form is unlocked by bought upgrades
      enemyActive: form ? form.active : null,       // ...and it is the form of its chain that spawns now
    },
    where: questWhere(r, q),
  };
}

/** An active quest event: the key "Event Quests End <event>" holds a date later than the moment of the save. */
function eventState(r, ev, now) {
  // the save writes 7 digits of fractional seconds (".0000000Z"): cut to 3, not every browser parses more
  const endText = r.text(`Event Quests End ${ev.name}`), end = endText ? Date.parse(endText.replace(/(\.\d{3})\d+/, '$1')) / 1000 : null;
  return {
    name: r.game.label(ev), key: ev.name ?? null, map: ev.map ? refLite(r.game, ev.map) : null,
    endsUnix: Number.isFinite(end) ? end : null, ends: Number.isFinite(end) ? iso(end) : null,
    active: Number.isFinite(end) && now != null ? end > now : false,
    edition: r.save.has(`Event Quests Edition ${ev.name}`) ? r.num(`Event Quests Edition ${ev.name}`) : null,
    medalTier: ev.medal ? r.iv(ev.medal.id) ?? 0 : null,
  };
}

/** Daily or weekly quests: the current set, roll time and assumed next reset. */
function timedQuests(r, cls, tsKey, doneKey, period) {
  const { game, save } = r;
  const rolled = toNum(save.text(tsKey));
  const items = game.all(cls).filter(q => save.int.has(q.id)).map(q => {
    const b = questBase(r, q);
    // every daily / weekly quest is called "Daily Quest" / "Weekly Quest" in the game: build a title from type and target
    const target = questTargetName(game, q);
    const title = `${b.type ?? b.name}${target ? `: ${target}` : ''}`;
    return {
      ...b, name: title, title, genericName: b.name,
      state: b.claimed ? 'claimed' : b.goal > 0 && b.progress >= b.goal ? 'ready' : 'active',
      requires: [...(q.requiredUpgrades || []).map(u => refLite(game, u).name), ...(q.requiredAscensionUpgrades || []).map(u => refLite(game, u).name)],
    };
  });
  return {
    items, poolSize: game.all(cls).length,
    rolledAtUnix: rolled, rolledAt: iso(rolled),
    nextResetUnix: rolled != null ? rolled + period : null, nextReset: rolled != null ? iso(rolled + period) : null,   // assumption: one full period after the roll
    completedTotal: save.has(doneKey) ? r.num(doneKey) : null,
    claimed: items.filter(i => i.state === 'claimed').length, open: items.filter(i => i.state !== 'claimed').length,
  };
}

/**
 * Regular, event, daily and weekly quests.
 * States: claimed, ready (goal reached, not claimed), active (in progress), notStarted (available, no key in the
 * save: zero progress, or the quest has not shown up yet), locked (bundle not bought or event not active).
 * @param {Game} game @param {Save} save
 * @param {{now?:number}} [opts]  now = time in unix seconds; defaults to the moment the save was written
 * @returns {{regular:QuestInfo[], bundles:object[], events:object[], daily:object, weekly:object, counts:object, notes:string[]}}
 */
export function quests(game, save, opts = {}) {
  const r = reader(game, save);
  const now = opts.now ?? r.lastPlayed;
  const events = new Map(game.all('MapEvent').map(ev => [ev.m_Name, eventState(r, ev, now)]));
  const regular = [], eventQuests = [];
  for (const q of game.all('Quest')) {
    const b = questBase(r, q);
    const bundle = q.bundleRequired ? { ...refLite(game, q.bundleRequired), owned: r.upgradeOwned(q.bundleRequired.id) } : null;
    const ev = q.mapEvent ? events.get(q.mapEvent.name) ?? null : null;
    let state, lockedBy = null;
    if (b.claimed) state = 'claimed';
    else if (b.inSave && b.goal > 0 && b.progress >= b.goal) state = 'ready';
    else if (bundle && !bundle.owned) { state = 'locked'; lockedBy = `Quest bundle "${bundle.name}" is not bought`; }
    else if (q.mapEvent && !(ev && ev.active)) { state = 'locked'; lockedBy = `Event "${ev ? ev.name : q.mapEvent.name}" is not active`; }
    else state = b.inSave ? 'active' : 'notStarted';
    const item = {
      ...b, state, lockedBy, bundle,
      event: q.mapEvent ? { name: ev ? ev.name : String(q.mapEvent.name), active: !!ev?.active } : null,
      tier: toNum(q.eventSet) ?? 1,
      reward: upgradeLite(r, q.unlocksUpgrade),
    };
    (q.mapEvent ? eventQuests : regular).push(item);
  }
  const bundles = [...r.gi.questsByBundle].map(([id, list]) => {
    const u = game.get(id), info = u ? upgradeInfo(r, u) : null;
    return {
      id, name: u ? game.label(u) : id, cost: info?.cost ?? null, state: info?.state ?? 'never', affordable: !!info?.affordable,
      quests: list.length, claimed: list.filter(q => r.iv(q.id) === -1).length,
    };
  }).sort(byCost);
  const count = list => ({
    total: list.length,
    claimed: list.filter(q => q.state === 'claimed').length,
    ready: list.filter(q => q.state === 'ready').length,
    active: list.filter(q => q.state === 'active').length,
    notStarted: list.filter(q => q.state === 'notStarted').length,
    locked: list.filter(q => q.state === 'locked').length,
  });
  return {
    regular, bundles,
    events: [...events.values()].map(ev => ({ ...ev, quests: eventQuests.filter(q => q.event.name === ev.name) })),
    daily: timedQuests(r, 'DailyQuest', 'Daily Quests', 'Daily Quests Completed', DAY),
    weekly: timedQuests(r, 'WeeklyQuest', 'Weekly Quests', 'Weekly Quests Completed', 7 * DAY),
    counts: { regular: count(regular), event: count(eventQuests) },
    notes: [
      'Daily and weekly quests: the save only keeps the quests that are currently rolled, so the list is the current set. A quest with zero progress may not be in the save yet and is then missing here.',
      'A regular quest rewards you by unlocking an upgrade, which you still have to buy with Coins.',
      'The "where" list names the dimensions in which the target enemy, or any form of its evolution chain, spawns. Which form you actually meet depends on the evolutions you have bought.',
      'The next reset time assumes a full day / week after the current set was rolled.',
    ],
  };
}

// ------------------------------------------------------------------------------------------------------------------
// 6. achievements

/** Safe read of an Armory item list (levels and flags only; everything else belongs to the armory module). */
function inventoryList(r, key) {
  try { const j = JSON.parse(r.text(key, '') || '{}'); return Array.isArray(j.list) ? j.list : []; } catch { return []; }
}
/** Mastery Level of every Bestiary entry: one per evolution chain that the Bestiary shows. */
const masteryTiers = r => (r._tiers ??= r.game.all('Enemy').filter(e => !e.evolutionBackward && !e.hideInBestiary).map(e => masteryOf(r, e).tier));
const statCounter = (key, kind = 'lifetime') => ({ source: `save: ${key}`, kind, get: r => (r.save.has(key) ? r.num(key) : null) });

/**
 * Achievement types (enum AchievementType from the game metadata): name, description template key, fallback label
 * and counter. A counter exists only where the save has an obvious one. `kind`:
 *   lifetime = counts since the start of the game (exact progress),
 *   current  = present state, while the achievement tracks a record (progress is a lower bound),
 *   derived  = computed from other fields.
 * Every mapping is checked against the save in achievements(): an earned achievement must have target <= counter.
 */
export const ACHIEVEMENT_TYPES = {
  1: { name: 'PickupCoins', loc: 'achievement_type_pick_up_coins', label: 'Coins picked up', ...statCounter('Coins Picked Up') },
  2: { name: 'CoinsAmount', loc: 'achievement_type_coins_amount', label: 'Coins held', source: 'save: Coins Record', kind: 'lifetime', get: r => Math.max(r.num('Coins Record'), r.coins) },
  3: { name: 'CpsAmount', loc: 'achievement_type_cps_amount', label: 'Coins per Second (CpS)' },
  4: { name: 'Boost', loc: 'achievement_type_boost', label: 'Boosts used', ...statCounter('Boosts Amount') },
  5: { name: 'RandomBoxes', loc: 'achievement_type_random_boxes', label: 'Random Boxes triggered', ...statCounter('Random Boxes') },
  6: { name: 'TotalDays', loc: 'achievement_type_days', label: 'Days played', source: 'Last Played Date - Started Date', kind: 'derived',
    get: r => { const s = toNum(r.text('Started Date')); return s != null && r.lastPlayed != null ? Math.floor((r.lastPlayed - s) / DAY) : null; } },
  7: { name: 'PowerLevel', loc: 'achievement_type_equipment_level', label: 'Equipment level', source: 'save: Equipment level', kind: 'current', per: true, get: (r, a) => (a.power ? r.powerLevel(a.power.id) : null) },
  8: { name: 'EnemiesSlayed', loc: 'achievement_type_enemies_slayed', label: 'Enemies slain', ...statCounter('Enemies Slayed') },
  9: { name: 'Ascensions', loc: 'achievement_type_ascensions', label: 'Ascensions', ...statCounter('Ascensions') },
  10: { name: 'TotalSP', loc: 'achievement_type_total_sp', label: 'Lifetime Slayer Points', ...statCounter('Lifetime Slayer Points') },
  11: { name: 'Portals', loc: 'achievement_type_portals', label: 'Portals used', ...statCounter('Portals') },
  13: { name: 'WatchAds', loc: 'achievement_type_watch_ads', label: 'Videos watched', ...statCounter('Ads Watched') },
  14: { name: 'Achievements', loc: 'achievement_type_achievements', label: 'Achievements unlocked', source: 'number of earned achievements', kind: 'derived', get: r => r.game.all('Achievement').filter(a => r.iv(a.id) === 1).length },
  16: { name: 'TotalUpgrades', loc: 'achievement_type_total_upgrades', label: 'Upgrades in one Ascension', source: 'number of bought Upgrades (now)', kind: 'current', get: r => r.game.all('Upgrade').filter(u => r.iv(u.id) === 1).length },
  17: { name: 'TotalQuests', loc: 'achievement_type_total_quests', label: 'Quests claimed', source: 'number of claimed Quests (now)', kind: 'current', get: r => r.game.all('Quest').filter(q => r.iv(q.id) === -1).length },
  18: { name: 'EnemiesSlayedWithArrows', loc: 'achievement_type_enemies_slayed_with_arrows', label: 'Enemies slain with the Bow', ...statCounter('Enemies Slayed With Arrows') },
  19: { name: 'BuyAllUpgrades', loc: 'achievement_type_buy_all_upgrades', label: 'Upgrades bought all at once' },
  20: { name: 'VisitPlaces', loc: 'achievement_type_visit_places', label: 'Place visited' },
  21: { name: 'MinionsLevel', loc: 'achievement_type_minions_level', label: 'Total Minion levels', source: 'sum of Minion levels (now)', kind: 'current', get: r => sum(r.game.all('Minion'), m => toNum(fields(r.sv(m.id))[1])) },
  22: { name: 'MinionsQuest', loc: 'achievement_type_minions_quest', label: 'Minion Missions done', ...statCounter('Minions Quests') },
  23: { name: 'BonusStageSections', loc: 'achievement_type_bonus_stage_sections', label: 'Bonus Stage sections completed', ...statCounter('Bonus Stage Sections Completed') },
  24: { name: 'BonusStageCompleted', loc: 'achievement_type_bonus_stage_completed', label: 'Bonus Stages completed', ...statCounter('Bonus Stage Completed') },
  25: { name: 'MaterialsDiscovered', loc: 'achievement_type_materials_discovered', label: 'Materials discovered', source: 'number of Drops with a key in the save', kind: 'derived', get: r => r.game.all('Drop').filter(d => r.save.str.has(d.id)).length },
  26: { name: 'BuyLevelsAtOnce', loc: 'achievement_type_buy_levels_at_once', label: 'Equipment levels bought all at once' },
  27: { name: 'UltraAscensions', loc: 'achievement_type_ultra_ascensions', label: 'Ultra Ascensions', ...statCounter('Ultra Ascensions') },
  28: { name: 'SelectCharacters', loc: 'achievement_type_select_characters', label: 'Characters selected' },
  29: { name: 'BuyAscensionUpgrades', loc: 'achievement_type_buy_ascension_upgrades', label: 'Ascension Upgrades bought', ...statCounter('Ascension Upgrades Bought') },
  30: { name: 'OpenChestsInARow', loc: 'achievement_type_open_chests_in_a_row', label: 'Chests opened in a row (Chest Hunt)' },
  31: { name: 'CraftTemporaryItems', loc: 'achievement_type_craft_temporary_items', label: 'Temporary Items crafted', ...statCounter('Temporary Items Crafted') },
  32: { name: 'RageMode', loc: 'achievement_type_rage_mode', label: 'Rage Mode uses', ...statCounter('Rage Mode Amount') },
  33: { name: 'DailyQuests', loc: 'achievement_type_daily_quests', label: 'Daily Quests completed', ...statCounter('Daily Quests Completed') },
  34: { name: 'ActiveRandomEvents', loc: 'achievement_type_active_random_events', label: 'Multipliers active at the same time' },
  35: { name: 'ExtendMultiplierMinutes', loc: 'achievement_type_extend_multiplier_minutes', label: 'Multiplier extended (minutes)' },
  36: { name: 'Divinities', loc: 'achievement_type_divinities', label: 'Divinities active', source: 'number of active Divinities (now)', kind: 'current', get: r => r.game.all('Divinity').filter(d => !d.isDark && fields(r.sv(d.id))[1] === '1').length },
  37: { name: 'DarkDivinities', loc: 'achievement_type_dark_divinities', label: 'Dark Divinities active', source: 'number of active Dark Divinities (now)', kind: 'current', get: r => r.game.all('Divinity').filter(d => d.isDark && fields(r.sv(d.id))[1] === '1').length },
  38: { name: 'DoubleOfflineEarnings', loc: 'achievement_type_double_offline_earnings', label: 'Offline earnings doubled', ...statCounter('Offline Earnings Doubled') },
  39: { name: 'SpiritBoosts', loc: 'achievement_type_spirit_boosts', label: 'Spirit Boost spheres picked up', ...statCounter('Spirit Boosts') },
  40: { name: 'BreakArmoryItems', loc: 'achievement_type_break_armory_items', label: 'Armory Items broken', ...statCounter('Weapons Broken') },
  41: { name: 'FindArmoryItems', loc: 'achievement_type_find_armory_items', label: 'Armory Items found', ...statCounter('Weapons Found') },
  42: { name: 'ArmoryItemLevel', loc: 'achievement_type_armory_item_level', label: 'Highest Armory Item level', source: 'Weapon Inventory: highest currentLevel (now)', kind: 'current', get: r => inventoryList(r, 'Weapon Inventory').reduce((m, i) => Math.max(m, toNum(i.currentLevel) ?? 0), 0) },
  43: { name: 'EquipmentLevelRecord', loc: 'achievement_type_equipment_level_record', label: 'Equipment level record', source: 'highest Equipment level (now)', kind: 'current', get: r => r.game.all('Power').reduce((m, p) => Math.max(m, r.powerLevel(p.id)), 0) },
  44: { name: 'ChestHunts', loc: 'achievement_type_chest_hunts', label: 'Chest Hunts played', ...statCounter('Chest Hunts') },
  45: { name: 'PerfectChestHunts', loc: 'achievement_type_perfect_chest_hunts', label: 'Perfect Chest Hunts', ...statCounter('Perfect Chest Hunts') },
  46: { name: 'ChestHuntMultipliers', loc: 'achievement_type_chest_hunt_multiplier', label: 'Chest Hunt multiplier', ...statCounter('Chest Hunt Max Multiplier') },
  47: { name: 'MimicsSlayed', loc: 'achievement_type_mimics_slayed', label: 'Mimics slain', ...statCounter('Mimics Slayed') },
  48: { name: 'WeeklyQuest', loc: 'achievement_type_weekly_quests', label: 'Weekly Quests completed', ...statCounter('Weekly Quests Completed') },
  49: { name: 'BuyAscensionUpgrade', loc: 'achievement_type_buy_ascension_upgrade', label: 'Ascension Upgrade bought', source: 'save: node state', kind: 'current', per: true, flag: true, get: (r, a) => (a.unlockedAfterBuying ? (r.nodeOwned(a.unlockedAfterBuying.id) ? 1 : 0) : null) },
  50: { name: 'KeyArmoryItemsEquipped', loc: 'achievement_type_key_armory_items_equipped', label: 'Key Armory Items equipped' },
  51: { name: 'KillEnemiesWithOneArrow', loc: 'achievement_type_kill_enemies_with_one_arrow', label: 'Enemies slain with one arrow' },
  52: { name: 'WindDashKills', loc: 'achievement_type_kill_enemies_wind_dash', label: 'Enemies slain with Wind Dash', ...statCounter('Wind Dash Kills') },
  53: { name: 'CasinoRouletteWin', loc: 'achievement_type_casino_roulette_win', label: 'Wins at the Slayers Lounge', ...statCounter('Roulette Wins') },
  54: { name: 'CasinoRouletteLose', loc: 'achievement_type_casino_roulette_lose', label: 'Losses at the Slayers Lounge', ...statCounter('Roulette Losses') },
  55: { name: 'SpendSlayerChips', loc: 'achievement_type_casino_spend_chips', label: 'Slayer Chips spent', ...statCounter('Slayer Chips Spent') },
  // for bosses the `target` field is a boss number, not a win count: defeating the boss once is what counts
  56: { name: 'DefeatBoss', loc: 'achievement_type_defeat_boss', label: 'Boss defeated', source: 'save: <boss id> = "wins#record"', kind: 'lifetime', per: true, flag: true, get: (r, a) => (a.boss ? r.completions(a.boss.id) : null) },
  57: { name: 'UnspentSilverRandomBoxes', loc: 'achievement_type_unspent_silver_random_boxes', label: 'Unspent Silver Random Boxes', ...statCounter('Silver Random Boxes Left', 'current') },
  58: { name: 'EquipExcellentArmoryItems', loc: 'achievement_type_equip_excellent_armory_items', label: 'Excellent Armory Items equipped', source: 'Weapon Inventory: equipped (slot -1) and isExcellent (now)', kind: 'current', get: r => inventoryList(r, 'Weapon Inventory').filter(i => i.slot === -1 && i.isExcellent).length },
  59: { name: 'BestiaryEntries', loc: 'achievement_type_bestiary_entries', label: 'Bestiary entries', source: 'number of enemies with a kill counter above 0', kind: 'derived', get: r => r.game.all('Enemy').filter(e => !e.hideInBestiary && r.kills(e.id) > 0).length },
  60: { name: 'BestiaryMastery', loc: 'achievement_type_bestiary_mastery', label: 'Bestiary Mastery Level', source: 'highest Mastery Level of any Bestiary entry (kills of the evolution chain against the thresholds from the game code)', kind: 'lifetime', get: r => masteryTiers(r).reduce((m, t) => Math.max(m, t), 0) },
  61: { name: 'AscendingHeightsCompleted', loc: 'achievement_type_ascending_heights_completed', label: 'Ascending Heights Stages completed', source: 'save: <stage id> = "count#record", summed', kind: 'lifetime', get: r => sum(r.game.all('AscendingHeightsMap'), m => r.completions(m.id)) },
  62: { name: 'BestiaryMasteryTotalGold', loc: 'achievement_type_bestiary_mastery_total_gold', label: 'Bestiary entries at Mastery Level 3', source: 'number of Bestiary entries (evolution chains) at Mastery Level 3 or higher', kind: 'lifetime', get: r => masteryTiers(r).filter(t => t >= 3).length },
  63: { name: 'BestiaryMasteryTotalDiamond', loc: 'achievement_type_bestiary_mastery_total_diamond', label: 'Bestiary entries at Mastery Level 4', source: 'number of Bestiary entries (evolution chains) at Mastery Level 4', kind: 'lifetime', get: r => masteryTiers(r).filter(t => t >= 4).length },
  64: { name: 'KeyArmoryItemsUpgraded', loc: 'achievement_type_key_armory_items_upgraded', label: 'Key Armory Items upgraded', source: 'Key Items Inventory: currentLevel >= 1', kind: 'current', get: r => inventoryList(r, 'Key Items Inventory').filter(i => (toNum(i.currentLevel) ?? 0) >= 1).length },
  65: { name: 'EvolveMinions', loc: 'achievement_type_evolve_minion', label: 'Minion evolutions' },
  66: { name: 'RefineMaterials', loc: 'achievement_type_refine_materials', label: 'Materials refined', ...statCounter('Materials Refined') },
  67: { name: 'GrappleRunsCompleted', loc: 'achievement_type_grapple_runs_completed', label: 'Grapple Runs completed', source: 'save: grapplerun (+ time trial) = "count#record", summed', kind: 'lifetime', get: r => sum(r.game.all('ODMGearMap').filter(m => m.id), m => r.completions(m.id)) },
  68: { name: 'GrappleChambersCompleted', loc: 'achievement_type_grapple_chamber_completed', label: 'Soul Grapple Chambers completed', source: 'save: Chamber Completed (first field)', kind: 'lifetime', get: r => (r.save.has('Chamber Completed') ? toNum(fields(r.text('Chamber Completed'))[0]) : null) },
  69: { name: 'UpgradesOfTimeActive', loc: 'achievement_type_upgrades_of_time_active', label: 'Upgrades of Time active', source: 'number of UpgradeOfTime = 1 (now)', kind: 'current', get: r => r.game.all('UpgradeOfTime').filter(t => r.iv(t.id) === 1).length },
  499: { name: 'PickupRuby', loc: 'achievement_type_pick_up_ruby', label: 'Rubies picked up', ...statCounter('Rubies Picked Up') },
  500: { name: 'PickupSapphire', loc: 'achievement_type_pick_up_sapphire', label: 'Sapphires picked up', ...statCounter('Sapphires Picked Up') },
  501: { name: 'PickupEmerald', loc: 'achievement_type_pick_up_emerald', label: 'Emeralds picked up', ...statCounter('Emeralds Picked Up') },
  502: { name: 'PickupDiamond', loc: 'achievement_type_pick_up_diamond', label: 'Diamonds picked up', ...statCounter('Diamonds Picked Up') },
  503: { name: 'PickupZynium', loc: 'achievement_type_pick_up_zynium', label: 'Zyniums picked up', ...statCounter('Zyniums Picked Up') },
  998: { name: 'SeasonalEvent', loc: null, label: 'Seasonal event' },
  999: { name: 'Misc', loc: null, label: 'Miscellaneous' },
};

function achievementText(game, a, def) {
  const target = a.target != null ? fmt(a.target) : null;
  const place = a.visitPlace ? refLite(game, a.visitPlace).name : null;
  const boss = a.boss ? refLite(game, a.boss).name : null;
  const node = a.unlockedAfterBuying ? refLite(game, a.unlockedAfterBuying).name : null;
  const power = a.power ? resolve(game, a.power) : null;
  const own = a.description ? game.loc(a.description) : null;
  if (own) return fillTemplate(own, [target]);
  if (def?.loc) {
    const tpl = power ? game.loc(`${def.loc}_${power.isPlural ? 'p' : 's'}`) || game.loc(def.loc) : game.loc(def.loc);
    if (tpl) return fillTemplate(tpl, power ? [game.label(power), target] : [place ?? boss ?? node ?? target]);
  }
  const what = power ? game.label(power) : place ?? boss ?? node;
  return `${def?.label ?? 'Achievement'}${what ? `: ${what}` : ''}${target != null ? `${what ? ',' : ':'} ${target}` : ''}`;
}

/**
 * Achievements: earned / total, by type, with progress where the save counter can be trusted.
 *
 * Consistency check of the type -> counter mapping, computed on the given save:
 *  - "lifetime" / "derived" counters (they only grow): every EARNED achievement must have target <= counter.
 *    A single violation gives the type the status "failed" and its progress is not shown.
 *  - "current" counters (present state, e.g. an Equipment level, which an ascension resets): an earned achievement
 *    may have a target above the counter (the record used to be higher), so that is no error: it is counted as
 *    recordAboveCurrent, and progress is a lower bound (lowerBound).
 *  - any kind: an UNEARNED achievement whose counter >= target contradicts the mapping -> "failed".
 * Type statuses: ok (confirmed on this save), unverified (a counter exists but there was nothing to check),
 * failed (the counter contradicts the achievements), unmapped (no counter in the save).
 * @param {Game} game @param {Save} save
 * @returns {{total:number, earned:number, items:AchievementInfo[], byType:object[], mapping:object, notes:string[]}}
 */
export function achievements(game, save) {
  const r = reader(game, save);
  const all = game.all('Achievement');
  const cache = new Map();
  const counterOf = (def, a) => {
    if (!def?.get) return null;
    if (def.per) return toNum(def.get(r, a));
    if (!cache.has(def)) cache.set(def, toNum(def.get(r, a)));
    return cache.get(def);
  };
  const targetOf = (def, a) => (def?.flag ? 1 : toNum(a.target) ?? 1);
  const types = new Map();
  for (const a of all) {
    const t = a.achievementType ?? 0, def = ACHIEVEMENT_TYPES[t];
    let e = types.get(t);
    if (!e) {
      types.set(t, e = {
        type: t, name: def?.name ?? `Type${t}`, label: def?.label ?? `Type ${t}`, total: 0, earned: 0,
        source: def?.get ? def.source : null, kind: def?.get ? def.kind : null, lowerBound: !!def?.get && def.kind === 'current',
        counter: null,                 // value of the counter shared by the type (null when each achievement has its own)
        confirmedByEarned: 0,          // earned, target <= counter
        confirmedByUnearned: 0,        // unearned, counter < target
        strictViolations: 0,           // earned, target > counter (an error only for lifetime / derived)
        recordAboveCurrent: 0,         // the same for "current" counters: the record was above the present state
        reachedButNotEarned: 0,        // unearned although counter >= target
        status: 'unmapped', list: [],
      });
    }
    const earned = r.iv(a.id) === 1;
    e.total++; if (earned) e.earned++;
    const value = counterOf(def, a), target = targetOf(def, a);
    if (value != null) {
      if (!def.per) e.counter = value;
      if (earned) {
        if (value >= target) e.confirmedByEarned++;
        else if (def.kind === 'current') e.recordAboveCurrent++;
        else e.strictViolations++;
      } else if (value >= target) e.reachedButNotEarned++;
      else e.confirmedByUnearned++;
    }
    e.list.push({ a, def, earned, value, target });
  }
  for (const e of types.values()) {
    const def = ACHIEVEMENT_TYPES[e.type];
    e.status = !def?.get ? 'unmapped'
      : e.strictViolations > 0 || e.reachedButNotEarned > 0 ? 'failed'
      : e.confirmedByEarned + e.confirmedByUnearned > 0 ? 'ok' : 'unverified';
  }
  const items = [];
  for (const e of types.values()) {
    const show = e.status === 'ok' || e.status === 'unverified';
    for (const x of e.list) {
      items.push({
        id: x.a.id, name: game.label(x.a), type: e.type, typeName: e.name, target: toNum(x.a.target),
        earned: x.earned, text: achievementText(game, x.a, x.def),
        counter: x.value, counterTarget: x.value != null ? x.target : null,
        progress: !x.earned && show && x.value != null
          ? { value: x.value, target: x.target, ratio: x.target > 0 ? Math.min(x.value / x.target, 1) : 0, lowerBound: e.lowerBound, source: e.source }
          : null,
        equipment: x.a.power ? refLite(game, x.a.power) : null,
        grantsProgressionPoint: !!x.a.grantsProgressionPoint,
      });
    }
  }
  const byType = [...types.values()].sort((a, b) => a.type - b.type).map(({ list, ...e }) => e);
  const names = f => byType.filter(f).map(t => t.name);
  return {
    total: all.length, earned: items.filter(i => i.earned).length,
    items, byType,
    mapping: {
      ok: names(t => t.status === 'ok' && !t.lowerBound),
      okLowerBound: names(t => t.status === 'ok' && t.lowerBound),
      unverified: names(t => t.status === 'unverified'),
      failed: names(t => t.status === 'failed'),
      unmapped: names(t => t.status === 'unmapped'),
    },
    notes: [
      'Progress is shown only for achievement types whose counter in the save agrees with the achievements you already have. For some types the save only holds the present value while the game tracks your record (for example Equipment levels, which reset on ascension): there the real progress may be higher than shown.',
    ],
  };
}

// ------------------------------------------------------------------------------------------------------------------
// 7. materials, crafting

/**
 * Materials bag capacity (game code: Drop.GetMaxAmount, read directly; first derived from a save, where three
 * materials sat exactly at the cap):
 *   cap = Round(base cap * product of (1 + bonus% / 100) over every owned source of "Increase Bag Capacity")
 * A base cap of 0 means unlimited. The bonus of a Jewels of Soul upgrade is its enhanced value:
 * bonus * (1 + enhancementBonusPerLevel% * (level - 1)) (game code: SoulUpgrade.GetCurrentEnhancedValue).
 * In the 7.4.4 data no Armory option gives bag capacity, so the owned sources below are complete.
 * bag.estimateConsistent still tells whether anything in the given save contradicts the result.
 */
const BAG_CAPACITY_BENEFIT = 'Increase Bag Capacity';

/** Effect value of a Jewels of Soul upgrade after its enhancement (game code: SoulUpgrade.GetCurrentEnhancedValue). */
function soulScaledValue(r, u) {
  const base = toNum(u.newBenefit?.value);
  const su = r.gi.soulByUpgrade.get(u.id);
  if (base == null || !su) return base;
  const level = Math.max(r.iv(su.id) ?? 1, 1);
  return base * (1 + ((su.enhancementBonusPerLevel ?? 0) / 100) * (level - 1));
}

function bagModel(r) {
  const { game } = r, sources = [];
  let mult = 1;
  for (const cls of ['PermanentCraftableItem', 'Upgrade']) {
    for (const o of game.all(cls)) {
      const nb = o.newBenefit?.benefit ? resolve(game, o.newBenefit.benefit) : null;
      if (!nb || nb.m_Name !== BAG_CAPACITY_BENEFIT) continue;
      const owned = cls === 'Upgrade' ? r.upgradeOwned(o.id) : r.crafted(o.id);
      const value = cls === 'Upgrade' ? soulScaledValue(r, o) : toNum(o.newBenefit.value);
      if (owned) mult *= 1 + (value ?? 0) / 100;
      sources.push({ id: o.id, name: game.label(o), kind: cls === 'Upgrade' ? 'upgrade' : 'craft', baseValue: toNum(o.newBenefit.value), value, owned });
    }
  }
  return { sources, multiplierEstimate: mult };
}

/**
 * Materials (class Drop): amount, base cap, estimated cap after bag bonuses, where they drop, the Refinery.
 * @param {Game} game @param {Save} save
 */
export function materials(game, save) {
  const r = reader(game, save);
  const bag = bagModel(r);
  const items = game.all('Drop').map(d => {
    const amount = r.amount(d.id), baseCap = toNum(d.maxAmount);
    const capEstimate = baseCap != null ? roundHalfEven(baseCap * bag.multiplierEstimate) : null;
    const from = r.gi.refinedFrom.get(d.id);
    return {
      id: d.id, name: game.label(d), category: d.category ? refLite(game, d.category).name : null,
      amount, discovered: save.str.has(d.id),
      baseCap, capEstimate, cap: capEstimate, unlimited: baseCap == null, overBaseCap: baseCap != null && amount > baseCap,
      atCap: capEstimate != null && amount >= capEstimate, overEstimate: capEstimate != null && amount > capEstimate,
      fromGiants: !!d.isDropFromGiants,
      droppedBy: (r.gi.dropEnemies.get(d.id) || []).map(e => game.label(e)),
      refinesTo: d.refinedTarget ? refLite(game, d.refinedTarget) : null,
      refinedFrom: from ? { id: from.id, name: game.label(from) } : null,
    };
  });
  const capped = items.filter(i => i.baseCap != null);
  const observed = capped.reduce((m, i) => Math.max(m, i.amount / i.baseCap), 0);
  // "Refinery Unlocked Slots" is the number of slots the player can use, the first one included: the scene default
  // of RefineryManager.unlockedSlots is 1 (GAME_CONSTANTS.refineryBaseSlots). The save always holds an entry for every
  // slot the Refinery can have (the game offers "Unlock Slot" for the rest), so the number of entries is the maximum.
  const unlocked = save.has('Refinery Unlocked Slots') ? r.num('Refinery Unlocked Slots') : null;
  const slots = [];
  for (let i = 0; save.has(`Refinery Slot ${i}`); i++) {
    const f = fields(save.text(`Refinery Slot ${i}`));
    const mat = f[0] ? game.get(f[0]) : null;
    slots.push({
      index: i, empty: !f[0], unlocked: unlocked != null ? i < unlocked : null,
      material: mat ? { id: mat.id, name: game.label(mat) } : null,
      produces: mat?.refinedTarget ? refLite(game, mat.refinedTarget) : null,
      amount: toNum(f[1]), seconds: toNum(f[2]), flag: toNum(f[3]),
    });
  }
  return {
    items,
    bag: {
      ...bag,
      observedMinMultiplier: observed,     // highest amount / base cap seen in the save: the real multiplier is at least this
      atCap: capped.filter(i => i.atCap && !i.overEstimate).length,
      overEstimate: capped.filter(i => i.overEstimate).length,
      estimateConsistent: capped.every(i => !i.overEstimate),
      capFormula: 'cap = Round(base cap x product of (1 + bonus% / 100) over your bag capacity bonuses); a material without a base cap is unlimited',
      capSource: 'game code',
      note: 'The cap of each material is its base cap multiplied by every bag capacity bonus you own (formula read from the game code). A material can sit above its cap when the game added it with an overflow allowance; if that happens for several materials at once, a bonus source is missing here.',
    },
    refinery: {
      unlockedSlots: unlocked,                                // the save counter "Refinery Unlocked Slots", unchanged
      usableSlots: unlocked,                                  // its meaning: slots you can use, counting the first one
      totalSlots: slots.length,                               // slot entries in the save = the most slots the Refinery can have
      lockedSlots: unlocked != null ? Math.max(slots.length - unlocked, 0) : null,
      busySlots: slots.filter(s => !s.empty).length,
      // false would mean a slot beyond the count is in use, i.e. the counter does not include the first slot after all
      slotCountConsistent: unlocked == null ? null : slots.every(s => s.empty || s.index < unlocked),
      slots, refinedTotal: save.has('Materials Refined') ? r.num('Materials Refined') : null,
      note: 'Usable slots is the counter stored in the save; the remaining slot entries are slots you can still unlock in the game. Each slot is stored as "material#amount#seconds#flag": the amount and the time are read from the field names, not confirmed in the game (the seconds may be time left or time passed).',
    },
  };
}

function craftRequirements(r, c, { coins }) {
  const { game } = r, out = [];
  for (const q of c.requirements || []) {
    if (!q.material) {
      // e.g. { amount, divinityPoints: true } in buildings; not seen in items, but not assumed away
      if (q.divinityPoints) out.push(req('coins', null, 'Divinity Points', q.amount ?? 0, r.divinityPoints, r.divinityPoints >= (q.amount ?? 0), `Divinity Points: ${fmt(r.divinityPoints)}/${fmt(q.amount ?? 0)}`));
      continue;
    }
    const name = refLite(game, q.material).name, have = r.amount(q.material.id), need = q.amount ?? 0;
    out.push(req('material', q.material, name, need, have, have >= need, `${name}: ${fmt(have)}/${fmt(need)}`));
  }
  if (coins && c.coinsRequired) out.push(req('coins', null, 'Coins', toNum(c.coinsRequired), r.coins, r.coins >= c.coinsRequired, `Coins: ${fmt(r.coins)}/${fmt(c.coinsRequired)}`));
  for (const u of c.upgradesRequired || []) { const name = refLite(game, u).name, ok = r.upgradeOwned(u.id); out.push(req('upgrade', u, name, 1, ok ? 1 : 0, ok, `Upgrade "${name}"${ok ? '' : ' (not bought)'}`)); }
  for (const u of c.craftableItemsRequired || []) { const name = refLite(game, u).name, ok = r.crafted(u.id); out.push(req('craft', u, name, 1, ok ? 1 : 0, ok, `Craftable Item "${name}"${ok ? '' : ' (not crafted)'}`)); }
  for (const u of c.ascensionSkillsRequired || []) { const name = refLite(game, u).name, ok = r.nodeOwned(u.id); out.push(req('ascension', u, name, 1, ok ? 1 : 0, ok, `Ascension Upgrade "${name}"${ok ? '' : ' (not bought)'}`)); }
  for (const s of c.characterSkinRequired || []) { const name = refLite(game, s).name, ok = fields(r.sv(s.id))[0] === '1'; out.push(req('skin', s, name, 1, ok ? 1 : 0, ok, `Character / outfit "${name}"${ok ? '' : ' (not unlocked)'}`)); }
  return out;
}

/**
 * Crafting: permanent and temporary items, requirements, what can be crafted now and what is missing.
 * @param {Game} game @param {Save} save
 */
export function crafting(game, save) {
  const r = reader(game, save);
  const permanent = game.all('PermanentCraftableItem').map(c => {
    const crafted = r.crafted(c.id);
    const requirements = craftRequirements(r, c, { coins: true });
    const missing = crafted ? [] : requirements.filter(q => q.met !== true);
    const effect = describeEffect(game, c.newBenefit, c);
    if (!effect.key && !effect.localized && c.unlocksUpgrade) {
      const u = resolve(game, c.unlocksUpgrade);
      effect.text = `Unlocks the Upgrade "${refLite(game, c.unlocksUpgrade).name}"${u ? `: ${describeEffect(game, u.newBenefit, u).text}` : ''}`;
    }
    return {
      id: c.id, name: game.label(c), crafted,
      coins: toNum(c.coinsRequired), effect,
      requirements, missing, canCraft: !crafted && missing.length === 0,
      onlyMaterialsMissing: !crafted && missing.length > 0 && missing.every(q => q.kind === 'material' || q.kind === 'coins'),
      unlocksUpgrade: c.unlocksUpgrade ? upgradeLite(r, c.unlocksUpgrade) : null,
      unlocksCharacter: c.unlocksCharacter ? refLite(game, c.unlocksCharacter) : null,
      hiddenUntilMaterialsDiscovered: !!c.needAllMaterialsDiscoveredToShow,
    };
  });
  const temporary = game.all('TemporaryCraftableItem').map(c => {
    const requirements = craftRequirements(r, c, { coins: false });
    const missing = requirements.filter(q => q.met !== true);
    const left = toNum(r.sv(c.id));
    return {
      id: c.id, name: game.label(c),
      unlockedInSave: r.iv(c.id) === 1,       // IntData = 1: recipe unlocked (agrees with the non-material requirements)
      durationSec: toNum(c.duration), untilUsed: !!c.unlimitedTime, instant: !c.duration && !c.unlimitedTime,
      secondsLeft: left, active: (left ?? 0) > 0,
      effect: describeEffect(game, c.newBenefit, c),
      opensLootBox: c.lootBoxOpen ? String(c.lootBoxOpen.name ?? '') : null,
      needsFreeArmorySlot: !!c.requiresFreeArmorySpace,
      requirements, missing, canCraft: missing.length === 0,
      onlyMaterialsMissing: missing.length > 0 && missing.every(q => q.kind === 'material'),
    };
  });
  return {
    permanent, temporary,
    counts: {
      permanent: { total: permanent.length, crafted: permanent.filter(p => p.crafted).length, craftableNow: permanent.filter(p => p.canCraft).length },
      temporary: { total: temporary.length, unlocked: temporary.filter(t => t.unlockedInSave).length, craftableNow: temporary.filter(t => t.canCraft).length, active: temporary.filter(t => t.active).length },
    },
    notes: [
      'The Coins cost of permanent items is the base cost from the game files.',
      'Some temporary items need a free slot in the Armory. That condition is not checked here.',
    ],
  };
}

// ------------------------------------------------------------------------------------------------------------------
// 8. minions, divinities, soulUpgrades

/**
 * Minions. Save text: "t#level#x#y".
 *  - level: CONFIRMED (always <= maxLevel).
 *  - t: mission seconds passed since the minion was sent (game code: Minion.currentTaskTime starts at 0.01, counts
 *    up while the mission runs and is clamped to the mission duration; 0 = no mission).
 *  - x (third field): the report guessed "evolution", but in the studied save the only minion with x = 1 is Ninja,
 *    which has no evolution in the data. Meaning unknown: returned raw as flagA.
 *  - y (fourth field): probably the evolution number (0 everywhere, and the achievement "Evolve a Minion once" is
 *    not earned), but unconfirmed: Minion.SaveData was not read from the game code.
 * Mission cost, duration, reward, max level per evolution and prestige Divinity Points follow the game code
 * (Minion.GetCost / GetMissionDurationForEvolution / GetRewardForEvolution / GetMaxLevelForEvolution /
 * CalculateSinglePrestigeDP, all read directly).
 * @param {Game} game @param {Save} save
 */
export function minions(game, save) {
  const r = reader(game, save);
  // accumulators of the minion formulas (game code: PlayerInventory.CalculateValues)
  const timeBonus = sum(effectsOf(r, 'Minion Time Bonus'), e => e.value);                        // percents add up
  const costFactor = effectsOf(r, 'Decrease Minions Cost').reduce((p, e) => p * (1 - e.value / 100), 1);
  const rewardFactor = effectsOf(r, 'Minions Souls Bonus').reduce((p, e) => p * (1 + e.value / 100), 1);
  const spentSp = effectsOf(r, 'Increase Minions Reward By Spent SP');
  const spentMult = sum(spentSp, e => e.value), spentCap = spentSp.reduce((m, e) => Math.max(m, e.value2 ?? 0), 0);
  const extraLevels = Math.trunc(sum(effectsOf(r, 'Minions Extra Levels'), e => e.value));
  const spent = Math.min(Math.max(r.num('Lifetime Slayer Points') - r.slayerPoints, 0), spentCap);   // SP spent in this Ultra Ascension, capped
  const rewardExact = !armoryHasOption(r, 'Minions Souls Bonus');
  const originalSin = r.skillActive(SKILL.originalSin) === true, perfect = r.skillActive(SKILL.perfectPrestige) === true;
  const items = game.all('Minion').map(m => {
    const f = fields(r.sv(m.id));
    const level = toNum(f[1]) ?? 0, maxLevel = toNum(m.maxLevel) ?? 0;
    const evo = toNum(f[3]) ?? 0;
    const elapsed = toNum(f[0]) ?? 0, baseTime = toNum(m.baseTaskTime) ?? 0;
    // game code: Minion.GetMaxLevelForEvolution / GetMissionDurationForEvolution / GetCost / GetRewardForEvolution
    // the game does this arithmetic in single precision (powf, mulss): reproduced with Math.fround so that e.g. 1.2f * 5 is 6, not 6.0000002
    const f32 = Math.fround;
    const maxLevelNow = Math.ceil(f32(f32(f32(C.minionEvolutionMaxLevelFactor) ** evo) * maxLevel));
    const duration = f32(f32(f32(baseTime) * f32(f32(C.minionEvolutionDurationFactor) ** evo)) * f32(1 - f32(timeBonus / 100)));
    const missionState = elapsed <= 0 ? 'idle' : elapsed >= duration ? 'done' : 'running';
    const base = toNum(m.baseRewardPerLevel) ?? 0;
    const extra = spentMult > 0 ? baseTime * spent * spentMult * rewardFactor : 0;
    const rewardSp = m.rewardDrop ? null : Math.floor((level * base * rewardFactor + extra) * C.minionEvolutionRewardFactor ** evo);
    const prestigeAll = Math.max(level - 1, 0) * (originalSin ? 2 : 1);
    const prestigeSingle = (perfect ? Math.max(level - 1, 0) : Math.floor(Math.fround(C.minionSinglePrestigeFactor) * Math.max(level - 1, 0))) * (originalSin ? 2 : 1);
    const missionCost = roundHalfEven((toNum(m.cost) ?? 0) * costFactor);
    const evolutions = (m.evolutions || []).map(e => ({ name: game.loc(e.name) || String(e.name ?? ''), cost: toNum(e.cost) }));
    const unlockNode = m.requiredAscensionUpgrade ? { ...refLite(game, m.requiredAscensionUpgrade), owned: r.nodeOwned(m.requiredAscensionUpgrade.id) } : null;
    return {
      id: m.id, name: game.label(m),
      unlocked: unlockNode ? unlockNode.owned : true, unlockedBy: unlockNode, inSave: f.length > 0,
      level, maxLevel, atMaxLevel: maxLevel > 0 && level >= maxLevel, levelValid: level <= maxLevel,
      missionCost: toNum(m.cost), baseRewardPerLevel: toNum(m.baseRewardPerLevel), baseMissionSeconds: toNum(m.baseTaskTime),
      rewardDrop: m.rewardDrop ? refLite(game, m.rewardDrop) : null,
      missionSeconds: toNum(f[0]),          // time since the minion was sent (game code: currentTaskTime counts up to the duration)
      flagA: toNum(f[2]),                   // meaning unknown
      evolutionIndex: evo,                  // which stored value holds it is unconfirmed
      evolutions, currentEvolution: evo > 0 && evolutions[evo - 1] ? evolutions[evo - 1].name : null,
      fieldCount: f.length,
      // values the game computes (game code); they follow evolutionIndex, so they inherit its uncertainty when it is not 0
      maxLevelNow, atMaxLevelNow: maxLevelNow > 0 && level >= maxLevelNow,
      levelAfterClaim: Math.min(level + 1 + extraLevels, Math.max(maxLevelNow, level)),
      missionCostEffective: missionCost, missionCostCovered: missionCost <= r.slayerPoints,
      missionDurationSeconds: duration, missionState,
      missionSecondsLeft: missionState === 'running' ? duration - elapsed : 0,
      missionRewardSlayerPoints: rewardSp,                 // pending Slayer Points granted when the mission is claimed
      missionRewardDropAmount: m.rewardDrop ? Math.trunc(level + base - 1) : null,
      missionRewardIsExact: rewardExact,                    // false: an equipped Armory item also raises the reward
      nextEvolutionCostAstralKeys: evolutions[evo] ? evolutions[evo].cost : null,
      prestigeDivinityPoints: prestigeAll,                  // prestige all at once (also what an Ultra Ascension gives)
      prestigeDivinityPointsSingle: prestigeSingle,         // prestiging this minion alone
    };
  });
  return {
    items,
    totals: {
      unlocked: items.filter(i => i.unlocked).length, total: items.length,
      levels: sum(items, i => i.level), maxLevels: sum(items, i => i.maxLevel),
      missionsDone: save.has('Minions Quests') ? r.num('Minions Quests') : null,
      dailyBonusAt: iso(toNum(save.text('Daily Minions Bonus'))),
      missionsDoneNow: items.filter(i => i.missionState === 'done').length,
      missionsRunning: items.filter(i => i.missionState === 'running').length,
      prestigeDivinityPoints: sum(items, i => i.prestigeDivinityPoints),
      pendingRewardSlayerPoints: sum(items.filter(i => i.missionState !== 'idle'), i => i.missionRewardSlayerPoints),
    },
    modifiers: {
      missionTimeBonusPct: timeBonus, missionCostFactor: costFactor, rewardFactor, extraLevelsPerClaim: extraLevels,
      spentSlayerPointsCounted: spent, rewardPerSecondPerSpentSp: spentMult, rewardIsExact: rewardExact,
      originalSin, perfectPrestige: perfect,
    },
    uncertain: [
      'The third value stored for each Minion has an unknown meaning.',
      'Evolution: read from the fourth stored value, not confirmed in the game. Max level, mission time and reward follow it.',
    ],
    notes: [
      'Mission cost, duration, reward and the Divinity Points for prestige use the formulas read from the game code, with the bonuses you own now.',
      'A Mission reward is paid as pending Slayer Points when you claim it: (level x reward per level + mission seconds x Slayer Points spent in this Ultra Ascension x your Inner Power rate) x your Minion reward bonuses x 1.1 per evolution.',
      rewardExact ? null : 'An equipped Armory item also raises Minion rewards; that part is not included, so the real reward is higher.',
    ].filter(Boolean),
  };
}

/**
 * Divinities. Save text "a#b": a = unlocked, b = active.
 * Why b = active: in the studied save 51 of 71 entries have b = 1, none of the four mutually exclusive elemental
 * locks, and the active counts agree with the earned achievements "Have N (Dark) Divinities active".
 *
 * "Divinity Points" in the save is the WHOLE pool (game code: DivinitiesManager.CalculateDivinityPointsLeft =
 * divinityPoints - sum of the cost of active Divinities; ActivateDivinity only checks that what is left covers the
 * cost and subtracts nothing). An earlier version of this module read the value as the unspent part: that was wrong.
 * Points leave the pool only through: resetting all Divinities (20), Ultra Reset of the Stones of Time (1 per USP in
 * the stones), Armory item upgrades (80 + 20 x level) and village buildings.
 * @param {Game} game @param {Save} save
 */
export function divinities(game, save) {
  const r = reader(game, save);
  const items = game.all('Divinity').map(d => {
    const f = fields(r.sv(d.id));
    const node = d.ascensionUpgradeRequired ? { ...refLite(game, d.ascensionUpgradeRequired), owned: r.nodeOwned(d.ascensionUpgradeRequired.id) } : null;
    const boss = d.bossDefeatedRequired ? { ...refLite(game, d.bossDefeatedRequired), defeated: r.completions(d.bossDefeatedRequired.id) >= 1 } : null;
    const unlocked = f[0] === '1', active = f[1] === '1';
    const requirementMet = (!node || node.owned) && (!boss || boss.defeated);
    const cost = toNum(d.cost) ?? 0;
    return {
      id: d.id, name: game.label(d), cost, dark: !!d.isDark, elemental: !!d.isElemental,
      inSave: f.length > 0, unlocked, active,
      requiredNode: node, requiredBoss: boss, requirementMet,
      effect: describeEffect(game, d.newBenefit, d),
      canUnlock: !unlocked && requirementMet, affordable: !unlocked && requirementMet && cost <= r.dpLeft,
      effectiveCost: cost, costIsExact: true,                                  // no cost modifiers in the game code
      canActivate: !active && requirementMet && cost <= r.dpLeft,             // enough Divinity Points left to allocate
      activationCovered: active || cost <= r.dpLeft,
    };
  });
  const cnt = list => ({ total: list.length, unlocked: list.filter(i => i.unlocked).length, active: list.filter(i => i.active).length, activeCost: sum(list.filter(i => i.active), i => i.cost) });
  const totals = { ...cnt(items), regular: cnt(items.filter(i => !i.dark)), dark: cnt(items.filter(i => i.dark)) };
  // Ultra Reset price (game code: PopupStonesOfTime.GetResetUSPCost): USP held by the stones that are available now
  const stoneOpen = s => (s.upgradeOfTimeRequired ? r.iv(s.upgradeOfTimeRequired.id) === 1 : !s.unlockedWith || r.nodeActive(s.unlockedWith.id));
  const stonesUsp = sum(game.all('StoneOfTime').filter(stoneOpen), s => toNum(r.sv(s.id)));
  const stonesUspAll = sum(game.all('StoneOfTime'), s => toNum(r.sv(s.id)));
  return {
    items, divinityPoints: r.divinityPoints,
    points: {
      meaning: 'total',
      basis: 'game code: DivinitiesManager.CalculateDivinityPointsLeft = divinityPoints - sum of the cost of active Divinities; activating allocates points and does not consume them',
      total: r.divinityPoints,                            // "Divinity Points" in the save: the whole pool
      allocated: r.dpAllocated,                           // cost of every active Divinity, regular and Dark
      left: r.dpLeft,                                     // what can still be allocated to a Divinity or spent
      unspent: r.dpLeft,                                  // same as left (older field name)
      investedInActive: totals.activeCost,
      investedInActiveRegular: totals.regular.activeCost,
      investedInActiveDark: totals.dark.activeCost,
      unspentPlusInvested: r.dpLeft + totals.activeCost,  // equals total
      // things that really consume Divinity Points (the pool shrinks)
      resetDivinitiesCost: C.resetDivinitiesCost, canResetDivinities: r.divinityPoints >= C.resetDivinitiesCost,
      ultraReset: {
        unlocked: r.skillActive(SKILL.ultraReset),        // null when the data has no such Ascension Upgrade
        cost: stonesUsp * C.ultraResetDivinityPointsPerUsp, uspReturned: stonesUspAll,
        covered: r.dpLeft >= stonesUsp * C.ultraResetDivinityPointsPerUsp,
      },
      armoryItemUpgrade: {
        base: C.armoryUpgradeDivinityPointsBase, perLevel: C.armoryUpgradeDivinityPointsPerLevel,
        formula: 'upgrading an Armory item from +L to +L+1 costs 80 + 20 x L Divinity Points (plus materials from +6)',
        costAtLevel0: C.armoryUpgradeDivinityPointsBase,
      },
      source: 'game code',
      note: 'Divinity Points in the save are your whole pool. Active Divinities keep their cost allocated; the rest is what you have left. Switching a Divinity off frees its points. Resetting all Divinities, resetting the Stones of Time and upgrading Armory items use points up for good.',
    },
    totals,
    notes: [
      'Costs are Divinity Points from the game files; nothing changes them.',
      'A Divinity can be activated when the points you have left cover its cost. Points allocated to active Divinities are not lost.',
      `Resetting all Divinities costs ${fmt(C.resetDivinitiesCost)} Divinity Points. Resetting the Stones of Time costs 1 Divinity Point for every Ultra Slayer Point held by the stones and returns all of them.`,
    ],
  };
}

/**
 * Soul Upgrades: enhancements of Jewels of Soul upgrades. The save value is the level 1..maxLevel (1 = not enhanced).
 * Game code (SoulUpgrade.GetCurrentEnhancedValue, JewelsOfSoulUpgrade.RefreshButtonAppearance, read directly):
 * value(level) = value * (1 + enhancementBonusPerLevel% * (level - 1)); every enhancement costs
 * Round(cost * enhancementCostRatio / 100) Jewels of Soul, the same at each level.
 * @param {Game} game @param {Save} save
 */
export function soulUpgrades(game, save) {
  const r = reader(game, save);
  const items = game.all('SoulUpgrade').map(s => {
    const u = s.upgrade ? resolve(game, s.upgrade) : null;
    const level = r.iv(s.id) ?? 0, maxLevel = toNum(s.maxLevel) ?? 0;
    return {
      id: s.id, name: u ? game.label(u) : s.m_Name, upgradeId: u?.id ?? null, upgradeOwned: u ? r.upgradeOwned(u.id) : false,
      level, maxLevel, atMaxLevel: maxLevel > 0 && level >= maxLevel, levelValid: level <= maxLevel,
      baseCost: toNum(s.cost), bonusPerLevelPct: toNum(s.enhancementBonusPerLevel), costRatioPct: toNum(s.enhancementCostRatio),
      effect: u ? describeEffect(game, u.newBenefit, u) : describeEffect(game, null),
      baseValue: toNum(u?.newBenefit?.value), effectiveValue: u ? soulScaledValue(r, u) : null,
      // game code (JewelsOfSoulUpgrade.RefreshButtonAppearance): every enhancement costs Round(cost * ratio / 100) Jewels of Soul
      enhancementCost: level < maxLevel ? roundHalfEven((toNum(s.cost) ?? 0) * (toNum(s.enhancementCostRatio) ?? 0) / 100) : null,
      enhancementCovered: level >= 1 && level < maxLevel && roundHalfEven((toNum(s.cost) ?? 0) * (toNum(s.enhancementCostRatio) ?? 0) / 100) <= r.num('Jewels of Soul'),
      nextValue: u && level >= 1 && level < maxLevel ? (toNum(u.newBenefit?.value) ?? 0) * (1 + ((toNum(s.enhancementBonusPerLevel) ?? 0) / 100) * level) : null,
    };
  });
  return {
    items, jewelsOfSoul: save.has('Jewels of Soul') ? r.num('Jewels of Soul') : null,
    totals: { total: items.length, owned: items.filter(i => i.upgradeOwned).length, levels: sum(items, i => i.level), maxLevels: sum(items, i => i.maxLevel) },
    notes: ['Each enhancement level adds the same step to the value and costs the same number of Jewels of Soul: half of the base price with the usual game data (formulas read from the game code).'],
  };
}

// ------------------------------------------------------------------------------------------------------------------
// 9. bestiary / dimensions

const ELEMENTAL_LOCK_NOTE = 'The active form of an enemy is worked out from the evolution upgrades you have bought. An Elemental Lock (Dark Divinity) can make the game spawn a different form of the same enemy; that is not taken into account here.';

/** The evolution chain that starts at a base enemy. */
function chainOf(r, base) {
  const { game } = r;
  const forms = chainForms(game, base).map(e => {
    const up = e.upgradeToUnlockIt ? upgradeLite(r, e.upgradeToUnlockIt) : null;
    return {
      id: e.id, name: game.label(e),
      souls: toNum(e.soulsReward) ?? 0, coins: toNum(e.enemySlayReward) ?? 0,
      hp: toNum(e.maxHealth) ?? 0, armoredHp: toNum(e.maxArmoredHealth) ?? 0,
      element: e.type ? refLite(game, e.type).name : null,
      flying: !!e.isFlying, spiritual: !!e.isSpiritual, arrowImmune: !!e.cantBeKilledWithArrows,
      kills: r.kills(e.id),
      unlockUpgrade: up, unlocked: !up || up.state === 'owned', active: false,
      drop: e.drop ? refLite(game, e.drop) : null,
    };
  });
  // the active form is the highest one reached by an unbroken run of bought upgrades
  let active = -1;
  for (let i = 0; i < forms.length && forms[i].unlocked; i++) active = i;
  if (active >= 0) forms[active].active = true;
  const next = forms[active + 1] ?? null;
  const where = r.gi.chainMaps.get(base.id) || [];
  return {
    baseId: base.id, name: game.label(base), giant: !!base.isGiant,
    bestiaryIndex: toNum(base.bestiaryIndex), hidden: !!base.hideInBestiary,
    forms, activeIndex: active, activeForm: active >= 0 ? forms[active].name : null,
    totalKills: sum(forms, f => f.kills),
    nextEvolution: next?.unlockUpgrade ? { form: next.name, souls: next.souls, coins: next.coins, upgrade: next.unlockUpgrade } : null,
    maps: where.map(x => game.label(x.map)),
    dimensions: where.filter(x => x.kind === 'dimension').map(x => ({ id: x.map.id ?? null, name: game.label(x.map) })),
    inDimension: where.some(x => x.kind === 'dimension'),
    // Bestiary Mastery: tier 0..4, kills of the whole chain, kill thresholds of tiers 1..4 and progress to the next one
    mastery: masteryOf(r, base),
  };
}
/** Giant counts with and without the Giants that never spawn in a dimension (King Goblin lives in a Bonus Stage). */
function giantTotals(chains) {
  const giants = chains.filter(c => c.giant), inDim = giants.filter(c => c.inDimension), on = c => c.activeIndex >= 0;
  return {
    giants: giants.length, giantsUnlocked: giants.filter(on).length,
    giantsInDimensions: inDim.length, giantsInDimensionsUnlocked: inDim.filter(on).length,
    giantsOutsideDimensions: giants.filter(c => !c.inDimension).map(c => ({ name: c.name, where: c.maps, unlocked: on(c) })),
  };
}

/** Explains why the Bestiary and the dimensions show different Giant counts (null when they do not differ). */
function outsideGiantsNote(outside) {
  if (!outside.length) return null;
  const list = outside.map(g => `${g.name}${g.where.length ? ` (${g.where.join(', ')})` : ''}`).join(', ');
  return `Giant counts: the dimensions count the Giants that spawn in a dimension. The Bestiary also counts every other enemy the game flags as a Giant: ${list}. That is why its Giant total is higher by ${outside.length}.`;
}

/**
 * Bestiary: every evolution chain once (base enemy -> further forms), with kill counters and the active form.
 * The active form follows from the bought upgrades "Evolve X into Y" / "Unlock the Giant". An Elemental Lock
 * (Dark Divinity) can force a different form in the game: that is not taken into account here.
 * @param {Game} game @param {Save} save
 * @returns {{chains:EnemyChain[], giants:EnemyChain[], totals:object, notes:string[]}}
 */
export function bestiary(game, save) {
  const r = reader(game, save);
  const chains = game.all('Enemy').filter(e => !e.evolutionBackward).map(e => chainOf(r, e))
    .sort((a, b) => (a.bestiaryIndex ?? 1e9) - (b.bestiaryIndex ?? 1e9) || a.name.localeCompare(b.name));
  const visible = chains.filter(c => !c.hidden);
  const forms = visible.flatMap(c => c.forms);
  return {
    chains,
    giants: chains.filter(c => c.giant),     // every enemy flagged as a Giant, including those outside the dimensions
    totals: {
      chains: visible.length, forms: forms.length,
      formsUnlocked: forms.filter(f => f.unlocked).length, formsSeen: forms.filter(f => f.kills > 0).length,
      evolutionsLeft: forms.filter(f => !f.unlocked).length,
      kills: sum(chains, c => c.totalKills),
      ...giantTotals(chains),
      mastery: {
        entries: visible.length,
        byTier: [0, 1, 2, 3, 4].map(t => visible.filter(c => c.mastery.tier === t).length),   // index = Mastery Level
        atMax: visible.filter(c => c.mastery.tier >= c.mastery.maxTier).length,
        tier3OrMore: visible.filter(c => c.mastery.tier >= 3).length,
        closest: visible.filter(c => c.mastery.nextTierAt != null && c.mastery.kills > 0).sort((a, b) => b.mastery.ratioToNextTier - a.mastery.ratioToNextTier).slice(0, 5)
          .map(c => ({ name: c.name, tier: c.mastery.tier, kills: c.mastery.kills, nextTierAt: c.mastery.nextTierAt, killsToNextTier: c.mastery.killsToNextTier, ratio: c.mastery.ratioToNextTier })),
      },
    },
    notes: [
      'Kill counters run since the start of the game and include offline kills.',
      'Mastery Levels count the kills of an enemy together with all its evolutions: Level 1 at the first kill, Levels 2, 3 and 4 at 50,000 / 100,000 / 250,000 kills. Giants need a tenth of that, and a few enemies (Bonus Stage goblins, Mimic, Frozen Spirit) have their own smaller targets. Thresholds were read from the game code.',
      'Souls, Coins and HP are the base values of the enemy from the game files, without any multipliers.',
      ELEMENTAL_LOCK_NOTE,
      outsideGiantsNote(giantTotals(chains).giantsOutsideDimensions),
    ].filter(Boolean),
  };
}

/**
 * Dimensions (class Map): enemies with their evolution chains, Giants separately, events and unlock state.
 * @param {Game} game @param {Save} save
 * @param {{now?:number}} [opts]
 */
export function dimensions(game, save, opts = {}) {
  const r = reader(game, save);
  const now = opts.now ?? r.lastPlayed;
  // maps list base enemies, but that is not assumed
  const chainsFor = m => (m.enemies || []).map(ref => resolve(game, ref)).filter(Boolean).map(e => chainOf(r, baseOf(game, e)));
  const cycle = fields(save.text('Portals Cycle')).filter(Boolean);
  const maps = game.all('Map').map(m => {
    const all = chainsFor(m);
    const node = m.unlockedWith ? { ...refLite(game, m.unlockedWith), owned: r.nodeOwned(m.unlockedWith.id) } : null;
    const visit = r.gi.visitByMap.get(m.id);
    return {
      id: m.id, name: game.label(m),
      unlocked: node ? node.owned : true, unlockedBy: node,
      unlockAssumed: !node,      // no node in the data: the dimension is assumed open from the start / through the story
      visited: visit ? r.iv(visit.id) === 1 : null,
      current: save.text('Current Map ID') === m.id, inPortalCycle: cycle.includes(m.id),
      enemies: all.filter(c => !c.giant), giants: all.filter(c => c.giant),
      events: game.all('MapEvent').filter(ev => ev.map?.id === m.id).map(ev => eventState(r, ev, now)),
    };
  });
  const bonus = game.all('BonusMap').map(m => ({ id: m.id ?? null, name: game.label(m), enemies: chainsFor(m) }));
  const run = (cls, label) => game.all(cls).filter(m => m.id).map(m => {
    const f = fields(r.sv(m.id));
    return { id: m.id, name: nameOf(game, m), kind: label, completions: toNum(f[0]) ?? 0, bestTimeSeconds: toNum(f[1]), played: f.length > 0 || r.save.has(`Boss Played ${m.id}`) };
  });
  const allGiants = giantTotals(game.all('Enemy').filter(e => !e.evolutionBackward).map(e => chainOf(r, e)));
  return {
    maps, bonusStages: bonus,
    bosses: run('BossMap', 'boss'),
    minigames: [...run('AscendingHeightsMap', 'ascendingHeights'), ...run('ODMGearMap', 'grappleRun')],
    totals: {
      maps: maps.length, unlocked: maps.filter(m => m.unlocked).length,
      // Giants that spawn in the dimensions (one per dimension); the Bestiary also lists Giants from Bonus Stages
      giantsUnlocked: maps.flatMap(m => m.giants).filter(g => g.activeIndex >= 0).length, giants: maps.flatMap(m => m.giants).length,
      giantsAll: allGiants.giants, giantsAllUnlocked: allGiants.giantsUnlocked,
      giantsOutsideDimensions: allGiants.giantsOutsideDimensions,
    },
    notes: [
      'Boss and minigame results are stored as "completions#best time". The completion count is confirmed by achievements (bosses defeated, Ascending Heights, Grapple Runs); the best time is an assumption.',
      ELEMENTAL_LOCK_NOTE,
      outsideGiantsNote(allGiants.giantsOutsideDimensions),
    ].filter(Boolean),
  };
}

// ------------------------------------------------------------------------------------------------------------------
// 10. summary

/**
 * A digest for the dashboard: counts, the cheapest things to buy in every currency and the "free value" left on
 * the table. No ranking by benefit: that needs the Souls formulas, which are not here.
 *
 * Flags on every entry of cheapest / freeValue / toCheckInGame:
 *   costCovered = your wallet covers the effective cost (says nothing about whether the thing is unlocked);
 *   cost = base cost from the data, effectiveCost = what the game charges now (discounts applied);
 *   affordable  = it can be bought right now: unlocked for sure AND costCovered.
 * toCheckInGame entries have costCovered = true and affordable = false, because whether they are unlocked cannot be
 * read from the files (availabilityUnknown = true). `withinWallet` is the old name of costCovered and is kept.
 * @param {Game} game @param {Save} save
 * @param {{now?:number, top?:number, nearlyDone?:number}} [opts]  top = entries per list (5), nearlyDone = "nearly done" threshold (0.8)
 */
export function summary(game, save, opts = {}) {
  const top = opts.top ?? 5, near = opts.nearlyDone ?? 0.8;
  const U = upgrades(game, save), T = ascensionTree(game, save), Q = quests(game, save, opts), A = achievements(game, save);
  const C = crafting(game, save), D = divinities(game, save), E = equipment(game, save), O = overview(game, save);
  // what can really be spent: USP without the part reserved by Upgrades of Time, Divinity Points not allocated to Divinities
  const wallet = { coins: O.currencies.coins ?? 0, usp: O.currencies.uspSpendable ?? 0, sp: O.currencies.slayerPoints ?? 0, dp: O.currencies.divinityPointsLeft ?? 0, 'coins+materials': O.currencies.coins ?? 0 };
  const eff = i => i.effectiveCost ?? i.cost ?? 0;
  const byEff = (a, b) => eff(a) - eff(b);
  const entry = (kind, i, currency, extra = {}) => ({
    kind, id: i.id, name: i.name, cost: i.cost ?? null, effectiveCost: i.effectiveCost ?? i.cost ?? null, currency,
    affordable: !!i.affordable, costCovered: eff(i) <= (wallet[currency] ?? 0),
    text: i.effect?.text ?? i.text ?? '', ...extra,
  });
  const availCoins = U.items.filter(i => i.state === 'available' && i.currency === 'coins').sort(byEff);
  const availUsp = U.items.filter(i => i.state === 'available' && i.currency === 'usp').sort(byEff);
  const buyable = T.nodes.filter(n => n.state === 'buyable').sort(byEff);
  const unlockable = D.items.filter(d => d.canUnlock || d.canActivate).sort(byEff);
  const allQuests = [...Q.regular, ...Q.events.flatMap(e => e.quests)];
  const timed = [...Q.daily.items.map(q => ({ ...q, scope: 'daily' })), ...Q.weekly.items.map(q => ({ ...q, scope: 'weekly' }))];
  const ready = [...allQuests.filter(q => q.state === 'ready').map(q => ({ ...q, scope: 'quest' })), ...timed.filter(q => q.state === 'ready')];
  const nearly = [...allQuests.filter(q => q.state === 'active' && q.ratio >= near).map(q => ({ ...q, scope: 'quest' })), ...timed.filter(q => q.state === 'active' && q.ratio >= near)]
    .sort((a, b) => b.ratio - a.ratio);
  const questLite = q => ({ id: q.id, name: q.name, scope: q.scope, text: q.text, progress: q.progress, goal: q.goal, ratio: q.ratio, reward: q.reward ?? null, where: q.where });
  const free = [
    ...availCoins.filter(i => i.affordable).map(i => entry('upgrade', i, 'coins')),
    ...availUsp.filter(i => i.affordable).map(i => entry('upgradeOfTime', i, 'usp', { note: 'Activating it reserves its cost out of your spendable Ultra Slayer Points; switching it off frees them.' })),
    ...buyable.filter(n => n.affordable).map(n => entry('ascension', n, 'sp')),
    ...C.permanent.filter(p => p.canCraft).map(p => entry('craft', { ...p, cost: p.coins, affordable: true }, 'coins+materials')),
    ...unlockable.filter(d => d.affordable).map(d => entry('divinity', d, 'dp')),
    ...ready.map(q => ({ kind: 'questReady', id: q.id, name: q.name, cost: null, effectiveCost: null, currency: 'none', affordable: true, costCovered: true, text: `Quest completed, reward waiting to be claimed: ${q.text}` })),
  ];
  // cheap things whose state cannot be settled from the files (e.g. they need a Bestiary Mastery Level): check in the game
  const toCheck = U.items.filter(i => i.uncertain && i.currency === 'coins' && eff(i) <= U.coins && i.missing.every(m => m.kind === 'bestiary'))
    .sort(byEff).map(i => entry('upgrade', i, 'coins', { availabilityUnknown: true, withinWallet: true, reason: i.missing.map(m => m.text).join('; ') }));
  const ach = A.items.filter(a => a.progress && a.progress.ratio >= near).sort((a, b) => b.progress.ratio - a.progress.ratio);
  const reset = t => ({ rolledAtUnix: t.rolledAtUnix, rolledAt: t.rolledAt, nextResetUnix: t.nextResetUnix, nextReset: t.nextReset, open: t.open, claimed: t.claimed, quests: t.items.length });
  return {
    version: O.version, lastPlayed: O.time.lastPlayed,
    wallet: {
      coins: O.currencies.coins, slayerPoints: O.currencies.slayerPoints, pendingSlayerPoints: O.currencies.pendingSlayerPoints,
      ultraSlayerPoints: O.currencies.ultraSlayerPoints,                       // unspent balance as stored (includes reserved USP)
      uspReservedByUpgradesOfTime: O.currencies.uspReservedByUpgradesOfTime, uspSpendable: O.currencies.uspSpendable,
      divinityPoints: O.currencies.divinityPoints,                             // whole pool as stored
      divinityPointsAllocated: O.currencies.divinityPointsAllocated, divinityPointsLeft: O.currencies.divinityPointsLeft,
      jewelsOfSoul: O.currencies.jewelsOfSoul,
    },
    slayerPointProgress: O.slayerPointProgress,
    counts: {
      upgrades: { ...U.counts, affordableCoins: availCoins.filter(i => i.affordable).length },
      ascension: { total: T.totals.total, owned: T.totals.owned, buyable: T.totals.buyable, affordable: T.totals.affordable, affordableAfterAscension: T.totals.affordableAfterAscension, spForMissing: T.totals.spForMissing },
      quests: { ...Q.counts.regular, nearlyDone: nearly.filter(q => q.scope === 'quest').length, eventReady: Q.counts.event.ready, eventActive: Q.counts.event.active },
      daily: { open: Q.daily.open, claimed: Q.daily.claimed }, weekly: { open: Q.weekly.open, claimed: Q.weekly.claimed },
      achievements: { total: A.total, earned: A.earned, nearlyDone: ach.length },
      crafting: C.counts,
      divinities: { total: D.totals.total, unlocked: D.totals.unlocked, active: D.totals.active },
      equipment: E.totals,
    },
    // reset times of the daily / weekly quests (the next reset assumes one full period after the roll)
    resets: { daily: reset(Q.daily), weekly: reset(Q.weekly) },
    cheapest: {
      coins: pick(availCoins, top).map(i => entry('upgrade', i, 'coins')),
      slayerPoints: pick(buyable, top).map(n => entry('ascension', n, 'sp')),
      ultraSlayerPoints: pick(availUsp, top).map(i => entry('upgradeOfTime', i, 'usp')),
      // Divinities that are not active and whose cost fits into the Divinity Points you have left (Dark ones included:
      // they are a choice, not free value, so they never appear in freeValue)
      divinityPoints: pick(unlockable, top).map(d => entry('divinity', { ...d, affordable: d.affordable || d.canActivate }, 'dp', { dark: d.dark })),
      craft: pick(C.permanent.filter(p => !p.crafted && p.onlyMaterialsMissing).sort((a, b) => a.missing.length - b.missing.length || (a.coins ?? 0) - (b.coins ?? 0)), top)
        .map(p => ({ kind: 'craft', id: p.id, name: p.name, cost: p.coins, effectiveCost: p.coins, currency: 'coins+materials', affordable: false, costCovered: (p.coins ?? 0) <= wallet.coins, text: p.effect.text, missing: p.missing.map(m => m.text) })),
    },
    freeValue: free,
    toCheckInGame: toCheck,
    questsReady: ready.map(questLite),
    questsNearlyDone: pick(nearly, top * 2).map(questLite),
    achievementsNearlyDone: pick(ach, top * 2).map(a => ({ id: a.id, name: a.name, text: a.text, value: a.progress.value, target: a.progress.target, ratio: a.progress.ratio, lowerBound: a.progress.lowerBound })),
    equipmentNext: E.items.filter(i => i.nextUpgradeLevel).sort((a, b) => a.nextUpgradeLevel.levelsToGo - b.nextUpgradeLevel.levelsToGo).slice(0, top)
      .map(i => ({ id: i.id, name: i.name, level: i.level, targetLevel: i.nextUpgradeLevel.level, levelsToGo: i.nextUpgradeLevel.levelsToGo, unlocks: i.nextUpgradeLevel.upgrade.name })),
    notes: [
      'The "cheapest" lists are sorted by the price you pay now, not by how much they help. Ranking by benefit needs the Souls and CpS formulas.',
      'Ultra Slayer Points: the amount you can spend is your unspent points minus what your active Upgrades of Time keep reserved. Divinity Points: the amount left is your pool minus the cost of your active Divinities.',
      'Free value means things you can already pay for with what you hold right now but have not bought, crafted or claimed.',
      'Things listed to check in the game are cheap enough for you, but the files cannot tell whether they are unlocked yet.',
    ],
  };
}
