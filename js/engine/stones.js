// Stones of Time: rank curves, USP cost, "Total souls %" valuation, optimal allocation, and joint optimisation
// of stone ranks together with Upgrades of Time (both are paid from the same USP pool).
// Pure ES module, no dependencies besides core/game.js and engine/armory.js; runs in the browser and in Node.
// All strings returned for display are English, numbers use a decimal point (shared `fmt`).
//
// SOURCES
//   [GAME]   web/data/gamedata.json: StoneOfTime.benefits (perUSP / decreasePerUSP / minimum / totalMaximum),
//            UpgradeOfTime.uspCost and its Upgrade.newBenefit, AscensionSkill "Stone of X Overcharge"
//            (Increase Stone of Time Effects, 10/10/5/5), the AscensionSkills that unlock stones, game localisation
//            (reset text, "Unspent Ultra Slayer Points").
//   [SHEET]  "Stones of Time Megasheet 2" v1.9.4 (Nesth, cdjblue; game 7.4.0), described in
//            research/reports/stones_report.md and stones_tables.json. The whole VALUATION MODEL (formulas and
//            constants) comes from it.
//   [WIKI]   USP cost 600,000 * 1.23^x (matches the sheet's "USP costs" tab).
//   [CODE]   research/reports/code_formulas.md: formulas read from the game's native code (7.4.4). They settle the
//            USP cost (truncation, single-precision base), the rank formula (minimum from rank 1, cap before
//            Overcharge), the USP accounting (Upgrades of Time reserve their cost inside the unspent balance and
//            are switched off for free), the Ultra Reset price (1 Divinity Point per USP placed) and how each
//            Upgrade of Time enters the bonus lists.
//
// MODES
//   assumptions.compat = true   reproduces the sheet exactly (golden tests, comparisons with the sheet).
//   assumptions.compat = false  (default) corrected mode. Differences from the sheet:
//     (R1) Idle, "Joey" coin term: a misplaced parenthesis makes the sheet apply the 0.928 exponent TWICE
//          (0.928^2 = 0.861) in the "Prioritize player choice" branch; we apply it once, as in every other stone.
//     (R2) Total: the sheet multiplies (1+T) for Activity, Idle, Hope and Rage only ('Stone distribution'!E16) and
//          leaves Random out, although Random takes part in choosing the next stone; we multiply all stones.
//     (R3) Optimisation: the sheet is greedy (greedySequence); we give the exact optimum by dynamic programming
//          (optimalAllocation). Greedy loses up to about 0.39% for N = 68..86.
//     (R4) Unlock cost: the sheet ignores the 8 USP for Stone of Random (an Upgrade of Time); planSpend,
//          distanceFromOptimum and the joint optimiser count it.
//     (R5) Random, coin term: the sheet raises the whole coin multiplier times Joey to the power, not its increase,
//          so rank 0 (hard-coded 0) -> rank 1 contains a constant jump of about +0.16% souls; we use
//          (multiplier - 1), as in the other stones where the coin term vanishes at rank 0.
//     (R6) Rank 1 of a stat: the sheet gives exactly perUSP; the game code applies the minimum from the first rank
//          (increment i = max(minimum, perUSP - decreasePerUSP * i), i = 0, 1, ...). It only matters where
//          minimum > perUSP: Stone of Hope's CpS is 3% per rank in the game, 2% then 3% in the sheet.
//     (R7) USP cost: the sheet rounds 600,000 * 1.23^(n-1); the game truncates and uses the single-precision
//          base 1.2300000190734863 (one unit less at the 5th USP, about 2e-6 relative at 150 USP).
//   Independent of the mode (generalisations that give the same numbers with the sheet's settings):
//     (U1) Overcharge: the sheet has one switch and constants 1.10 / 1.05; in the game these are four separate
//          AscensionSkills worth 10 / 10 / 5 / 5 %, so assumptions.overcharge is a per-stone map and the multiplier
//          is read from the game.
//     (U2) Caps (0.9, 0.9, 0.5, 10) are read from totalMaximum in the game data. The game code applies the cap
//          before the Overcharge multiplier, exactly as the sheet does (Slay offline 0.9 -> 0.945).
//     (U3) crit.extraChance / crit.extraSoulsMultiplier: crit sources the sheet does not know (e.g. Infinity Edge).
//   NOT corrected, because they are the sheet author's heuristics rather than clear bugs: the 0.928 exponent,
//   converting coins to souls through Joey's Amulet, the 0.5 / 0.2 / 1.03 weights of Random.
//
// API (details in the JSDoc of each function)
//   model and curves : buildStoneModel, benefitCurve, benefitValue, stoneStats, parameterDiffs
//   USP cost         : uspCost, uspCumulativeCost, uspAffordable
//   player state     : resolveStones, assumptionsFromSave, formatBenefit, formatPercent
//   playstyle shares : sharesFromIncome, setIncomeAdapter, incomeAdapterFrom, SHEET_DEFAULT_SHARES
//   tables for UI    : SHEET_FLAG_SOURCES, flagSources, ARMORY_INPUTS
//   valuation        : defaultAssumptions, armoryBonus, deriveMultipliers, stoneValue, stoneValueCurve, totalValue
//   stones only      : nextRankGains, greedySequence, balancedMinimums, optimalAllocation, optimalCurve,
//                      planSpend, distanceFromOptimum
//   stones + upgrades: upgradeOfTimeValues, activeUpgradeKeys, withUpgradesOfTime, jointValue, planSpendJoint,
//                      distanceFromOptimumJoint
//   strategy / reset : PLAYSTYLE_PRESETS, applyPlaystyle, strategyComparison, ULTRA_RESET_RULES, ultraResetInfo,
//                      resetAdvice
//
// UNITS: fractions (0.26 = +26%), except the "point" stats (Rage souls / coins, Silver boxes, CpS Random Event
// multiplier), which are in game units. A rank is the number of USP put into a stone (1 USP = 1 rank).
// Every value of a stone, an upgrade or a plan is a multiplier on souls expressed as a fraction: 1.0 = +100%.

import { fmt } from '../core/game.js';
import { resolveArmory, loadoutBonuses, categoryValue } from './armory.js';

/**
 * @typedef {'activity'|'idle'|'hope'|'rage'|'random'} StoneKey
 * @typedef {Record<string, number>} Ranks  ranks per stone key, e.g. { activity: 25, idle: 32, ... }
 *
 * @typedef {Object} BenefitDef
 * @property {string} key        engine key of the stat (e.g. 'enemyCoins')
 * @property {string} benefitId  id of the NewBenefit object
 * @property {string} name       in-game name (from localisation, e.g. "Coins from enemies"); m_Name without it
 * @property {string} dataName   m_Name of the NewBenefit object
 * @property {string|undefined} label  localisation template ("+{0}% Coins from enemies.") when available
 * @property {'percent'|'absolute'} unit
 * @property {'percent'|'absolute'|null} tableUnit  unit from the engine table (null = stat unknown to the engine)
 * @property {number} first      increment of rank 1 (fraction or points)
 * @property {number} dec        decrease of the increment per rank
 * @property {number} min        minimum increment
 * @property {number|null} cap   cap of the total (totalMaximum) or null
 * @property {{perUSP:number, decreasePerUSP:number, minimum:number, totalMaximum:number|null}} raw  game numbers
 *
 * @typedef {Object} StoneDef
 * @property {StoneKey|string} key
 * @property {string} id
 * @property {string} name
 * @property {number} order            sortingOrder from the game (Activity, Idle, Hope, Rage, Random)
 * @property {BenefitDef[]} benefits
 * @property {number} overcharge       total Overcharge bonus as a fraction (0.10); 0 when the stone has none
 * @property {{id:string, name:string, value:number, costSP:number}[]} overchargeSkills
 * @property {{kind:'ascensionSkill', id:string, name:string, costSP:number, uspEquivalent:number}
 *           |{kind:'upgradeOfTime', id:string, name:string, costUSP:number, requires:string[]}|null} unlock
 *           requires = keys of model.features (skills without which the USP unlock cannot be bought)
 * @property {boolean} modelled        whether the engine has a valuation formula for this stone
 *
 * @typedef {Object} UpgradeDef  one Upgrade of Time
 * @property {string} id               id of the UpgradeOfTime object (the save key)
 * @property {string} key              camelCase of the data name, e.g. 'soulChronology'
 * @property {string} name             in-game name
 * @property {number} uspCost
 * @property {string|null} upgradeId   id of the linked Upgrade object
 * @property {string} effect           effect text from the game with the value filled in ('' when unavailable)
 * @property {string} description      description text from the game with the value filled in ('' when unavailable)
 * @property {string|null} benefitId   NewBenefit id of the effect (null: the effect is hard-coded in the game)
 * @property {number|null} benefitValue  value of the effect in game units
 * @property {'stoneUnlock'|'flag'|'factor'} kind  how the engine treats it (see upgradeOfTimeValues)
 * @property {string|null} stone       stone key for kind 'stoneUnlock'
 * @property {string|null} flagPath    assumptions path for kind 'flag' (e.g. 'offlineCps.silentPredator')
 * @property {string[]} requires       keys of model.features needed to buy it
 *
 * @typedef {Object} StoneModel
 * @property {StoneDef[]} stones                     sorted by order
 * @property {Record<string, StoneDef>} byKey
 * @property {UpgradeDef[]} upgradesOfTime
 * @property {Record<string, {id:string, name:string, costSP:number}|null>} features  stonesOfTime, upgradesOfTime
 * @property {string|undefined} gameVersion
 *
 * @typedef {Object} Assumptions  inputs of the sheet's START HERE tab; defaults and cells: defaultAssumptions()
 * @property {boolean} compat                       true = reproduce the sheet including its bugs
 * @property {Record<string, boolean>} unlocked     unlocked stones
 * @property {Record<string, boolean>} overcharge   Overcharge bought, per stone
 * @property {{chestHunt:number, rage:number, offline:number}} shares  shares of SP sources (the rest = bow)
 * @property {{slashTheLife:boolean, hyperCritical:boolean, geodeBeetle:boolean, criticalMushrooms:boolean,
 *             criticalScimitar:boolean, lethalAttack:boolean, necromanticNecklace:number, extraChance:number,
 *             extraSoulsMultiplier:number}} crit
 * @property {boolean} joeysAmulet
 * @property {number} unlockedEquipments
 * @property {{stellarIdleEarrings:boolean, nordicsBlessing:boolean, silentPredator:boolean, lavaScythe:number,
 *             lavaClaw:number, sorcerousPendant:number}} offlineCps
 * @property {'None'|'I'|'II'} coimboShield
 * @property {number} minimumCoimbo
 * @property {{critChanceAdd:number, critSoulsMult:number, bowSoulsMult:number, chestHuntSoulsMult:number,
 *             offlineSoulsMult:number, rageSoulsAdd:number, offlineCpsMult:number, enemyCoinsMult:number,
 *             coinPickupMult:number}} armory      combined effects of the equipped items
 * @property {{balanced:boolean, balancedAmount:number, countDuration:boolean}} rage
 * @property {{balanced:boolean, balancedAmount:number}} random
 * @property {boolean} prioritizeUser
 * @property {{stonesOfTime:boolean, upgradesOfTime:boolean}} [features]  base skills owned (missing = yes)
 * @property {{active:Record<string,boolean>, manual:Record<string,number>, include:string[], exclude:string[]}} [upgradesOfTime]
 *           active = Upgrades of Time switched on now (by key; Stone of Random and Silent Predator are read from
 *           unlocked.random and offlineCps.silentPredator instead); manual = soul value per upgrade key or id
 *           (fraction, 0.05 = +5%); include / exclude = keys or ids the joint optimiser must / must not have active
 *
 * @typedef {Object} Allocation
 * @property {Ranks} ranks
 * @property {number} value    total "Total souls %" as a fraction (1.0 = +100%)
 */

// ---------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------

/** [WIKI + SHEET 'USP costs'!B2] cost of the first USP in SP. Not in the game data (it is in the code). */
export const USP_BASE_COST = 600000;
/** [WIKI + SHEET 'USP costs'!B3] every next USP costs 23% more. */
export const USP_COST_GROWTH = 1.23;
/** [CODE UltraSlayerPoints.CalculateSlayerPointsForUSP] the game's growth factor is the single-precision 1.23f. */
export const USP_COST_GROWTH_GAME = Math.fround(1.23);

/** Stone order of the sheet (the first one wins ties in the greedy algorithm). Same as the game's sortingOrder. */
export const STONE_ORDER = ['activity', 'idle', 'hope', 'rage', 'random'];

// Game object ids (DataObject.id). The names in the comments are m_Name from the data.
const STONE_KEY_BY_ID = {
  syq792dcijos6irxxsxt: 'activity', // Stone of Activity
  k6kp31ajp8fyjp8zqflr: 'idle',     // Stone of Idle
  hhpt5pyux2qnecruroxo: 'hope',     // Stone of Hope
  jw01gelj0vfplvlaa3rj: 'rage',     // Stone of Rage
  xxtetzi0orwdzzzc2ot9: 'random',   // Stone of Random
};

// NewBenefit.id -> stat key and unit. The unit follows from the game's localisation template ("+{0}%" or "+{0}x" /
// "+{0}"); when the data pack has localisation, buildStoneModel checks it itself and this table is the fallback.
const BENEFIT_BY_ID = {
  ssh62i56i0drfgmj1kxq: { key: 'enemyCoins', unit: 'percent' },          // Increase Slay Coin Multiplier
  ff4g6qvzobbdbvpy7hfx: { key: 'inGameSouls', unit: 'percent' },         // Increase Slay Soul Multiplier
  ejld3pae9irlasjzxncx: { key: 'bowSouls', unit: 'percent' },            // Increase Bow Souls Bonus
  '3i75k54zkpf8me93ugxc': { key: 'offlineCps', unit: 'percent' },        // Increase Idle CPS
  w5fhdcoz1utg2hp5jxzy: { key: 'slayOffline', unit: 'percent' },         // Slay While Idle Bonus
  qtvxwo10qd5527qhxnp7: { key: 'critSouls', unit: 'percent' },           // Increase Critical Gather Souls Yield
  gdbj9smuu3mr687ns2aw: { key: 'coinSpawn', unit: 'percent' },           // Increase Coins Spawn Rate
  '9v7fctujxcdyijfhx10z': { key: 'cps', unit: 'percent' },               // Increase CPS
  wjlhhchhsiuk5ipbs7rx: { key: 'souls', unit: 'percent' },               // Increase Souls
  akl74tapatqeyemhxvhb: { key: 'rageSouls', unit: 'absolute' },          // Increase Rage Mode Souls Multiplier (+x)
  '87f06fw7qv3oi21fdf2f': { key: 'rageCoins', unit: 'absolute' },        // Increase Rage Mode Coins Multiplier (+x)
  yq1a2vu90eoytnb4txjl: { key: 'rageDuration', unit: 'percent' },        // Increase Rage Mode Duration
  dhivlow0ys5ydkzj7w9v: { key: 'goldenBoxes', unit: 'percent' },         // Increase Golden Random Boxes Chance
  '6f642k55x2qmgygvi8hd': { key: 'eventDuration', unit: 'percent' },     // Increase Time of Random Events
  v86vcesnfta14cgvsu39: { key: 'silverBoxes', unit: 'absolute' },        // Increase Silver Random Box Amount
  j7clsp80frf8t4zwosjc: { key: 'cpsEventMultiplier', unit: 'absolute' }, // Increase Random Event CpS Multiplier
};

const BENEFIT_ID = {
  overcharge: 'jsxv61ndny8nppxsr77w',     // Increase Stone of Time Effects (needs a stoneOfTime target)
  critChance: 'mabncg9m9pp7ems5q8wt',     // Increase Critical Gather Chance
  critSouls: 'qtvxwo10qd5527qhxnp7',      // Increase Critical Gather Souls Yield
  minCoimbo: 'i5k7mkf1nxdk7a3ijraq',      // Increase Minimum Coimbo Multiplier
  souls: 'wjlhhchhsiuk5ipbs7rx',          // Increase Souls
  cps: '9v7fctujxcdyijfhx10z',            // Increase CPS
};

/**
 * Game objects behind the checkboxes of the sheet's START HERE tab. cls = data class, id = DataObject.id,
 * sheet = the number written in the sheet in percent points (parameterDiffs compares it with the game value),
 * label = fallback name (as in the game); flagSources(game) returns the name from the data pack's localisation.
 * group = section of the sheet; kind: 'flag' = checkbox, 'level' = level 0..5 of a Jewels of Soul upgrade.
 */
export const SHEET_FLAG_SOURCES = {
  'crit.slashTheLife': { cls: 'AscensionSkill', id: 'q8a2lvvtqotrebqas3pn', sheet: 3, cell: 'C29', label: 'Slash The Life', group: 'crit', kind: 'flag' },
  'crit.hyperCritical': { cls: 'Divinity', id: 'kjy7olqrxacav6f8ibh3', sheet: 50, cell: 'C30', label: 'Hyper Critical', group: 'crit', kind: 'flag' },
  'crit.geodeBeetle': { cls: 'Upgrade', id: 'crur8skvwmuj6g4l1sx5', sheet: 30, cell: 'C31', label: 'Geode Beetle', group: 'crit', kind: 'flag' },
  'crit.criticalMushrooms': { cls: 'Upgrade', id: 'xos4t359zzzepawt5kc3', sheet: 30, cell: 'C32', label: 'Critical Mushrooms', group: 'crit', kind: 'flag' },
  'crit.criticalScimitar': { cls: 'Upgrade', id: '2b5vxkcfbsh0j27f2vhj', sheet: 15, cell: 'C33', label: 'Critical Scimitar', group: 'crit', kind: 'flag' },
  'crit.lethalAttack': { cls: 'Upgrade', id: 'tvvi0pct6s3rvvqzpreq', sheet: 35, cell: 'C34', label: 'Lethal Attack', group: 'crit', kind: 'flag' },
  'crit.necromanticNecklace': { cls: 'Upgrade', id: 'zsxkwu6fuwtqqxy2kxoi', sheet: 40, cell: 'C35', soulUpgrade: 'eic9zc5p0z99rqtyxxfy', label: 'Necromantic Necklace', group: 'crit', kind: 'level' },
  joeysAmulet: { cls: 'Upgrade', id: '1ov0o9jvof931xia38qh', sheet: 0.01, cell: 'C37', label: "Joey's Amulet", group: 'coins', kind: 'flag' },
  'offlineCps.stellarIdleEarrings': { cls: 'Divinity', id: 'y6ajylipiysnchv5rtv9', sheet: 15, cell: 'C38', label: 'Stellar Idle Earrings', group: 'offlineCps', kind: 'flag' },
  'offlineCps.nordicsBlessing': { cls: 'Divinity', id: 'nz75klteugdkkxppcv5s', sheet: 30, cell: 'C39', label: 'Nordics Blessing', group: 'offlineCps', kind: 'flag' },
  'offlineCps.silentPredator': { cls: 'UpgradeOfTime', id: '6sdktud2mbkeg59mjpw2', sheet: 95, cell: 'C40', label: 'Silent Predator', group: 'offlineCps', kind: 'flag' },
  'offlineCps.lavaScythe': { cls: 'Upgrade', id: 'uwy2y2y80fn5klwfp4l1', sheet: 15, cell: 'C41', soulUpgrade: '421tckeap4q8288rtb19', label: 'Lava Scythe', group: 'offlineCps', kind: 'level' },
  'offlineCps.lavaClaw': { cls: 'Upgrade', id: 'trpikl9ivoovc3i27z03', sheet: 20, cell: 'C42', soulUpgrade: 'xvblmotr2mgvv9r6u88m', label: 'Lava Claw', group: 'offlineCps', kind: 'level' },
  'offlineCps.sorcerousPendant': { cls: 'Upgrade', id: 'o5aabdvrcb9bx017pgxk', sheet: 30, cell: 'C43', soulUpgrade: 'hoi9n2oiaobfst2doigr', label: 'Sorcerous Pendant', group: 'offlineCps', kind: 'level' },
};
const COIMBO_SHIELD_ITEM_ID = 'pa79sqtjlw9yt5cyoo09'; // KeyWeaponItem "Coimbo Shield I" (upgrades: II, III)
const ULTRA_RESET_SKILL_ID = 'il3k05xobi3mjc516o01';  // AscensionSkill "Ultra Reset"
const CHAIN_LIGHTNING_UOT_ID = 'zesmvo2jg9hgc9dzppnx'; // UpgradeOfTime "Chain Lightning" (effect hard-coded in the game)
// Base skills: without "Stones of Time" there are no stones, without "Upgrades of Time" no Upgrade of Time can be
// bought, which includes unlocking Stone of Random. [GAME: ascension_upgrade_*_description texts]
const FEATURE_SKILLS = {
  stonesOfTime: { id: 'b68jn6acu00oiesllac3', nameKey: 'ascension_upgrade_stones_of_time' },
  upgradesOfTime: { id: 'abkogu7ixwyterbuzjms', nameKey: 'ascension_upgrade_upgrades_of_time' },
};

/**
 * Armory inputs of the model -> bonus category of engine/armory.js (loadoutBonuses). mode 'mult' = product of
 * (1 + bonus), 'add' = sum. They correspond to the sheet cells START HERE F63:H76. label = label for the screen.
 */
export const ARMORY_INPUTS = {
  critChanceAdd: { category: 'critChance', mode: 'add', unit: 'percent', label: 'Critical chance (added)' },
  critSoulsMult: { category: 'critical', mode: 'mult', unit: 'multiplier', label: 'Souls from Criticals (multiplier)' },
  bowSoulsMult: { category: 'bowSouls', mode: 'mult', unit: 'multiplier', label: 'Souls with Bow (multiplier)' },
  chestHuntSoulsMult: { category: 'chSouls', mode: 'mult', unit: 'multiplier', label: 'Chest Hunt Souls (multiplier)' },
  offlineSoulsMult: { category: 'offlineSoul', mode: 'mult', unit: 'multiplier', label: 'Offline Souls (multiplier)' },
  rageSoulsAdd: { category: 'rageSouls', mode: 'add', unit: 'absolute', label: 'Rage Mode Souls (added)' },
  offlineCpsMult: { category: 'offlineCoin', mode: 'mult', unit: 'multiplier', label: 'Offline CpS (multiplier)' },
  enemyCoinsMult: { category: 'coinsFromEnemies', mode: 'mult', unit: 'multiplier', label: 'Coins from enemies (multiplier)' },
  coinPickupMult: { category: 'coinPickup', mode: 'mult', unit: 'multiplier', label: 'Coin pick up value (multiplier)' },
};

// --- Constants of the valuation model [SHEET]. None of them exists in the game data as a ready number. ---

/** ['Stones of Time stats'!E10 etc.] "diminishing returns" exponent when converting coins to souls. Author's heuristic. */
export const JOEY_DIMINISHING_EXPONENT = 0.928;
/** ['Stones of Time stats'!AC4 = 1.0001^AC3 - 1] +0.01% souls per equipment level; in the game: Joey's Amulet value 0.01. */
export const JOEY_SOULS_PER_EQUIPMENT_LEVEL = 0.0001;
/** ['Stones of Time stats'!AC3] number of unlocked equipments; the game has 18 Power objects. */
export const SHEET_UNLOCKED_EQUIPMENTS = 18;
/** ['Stones of Time stats'!AA7] Rage Mode souls multiplier before stones ("Rage souls before stones"). */
export const RAGE_BASE_SOULS = 170;
/** ['Stones of Time stats'!E10] factor 0.9 on coins from enemies killed offline. */
export const OFFLINE_ENEMY_COIN_FACTOR = 0.9;
/** ['Stones of Time stats'!Z10: W10/2] Rage coins counted at one half. */
export const RAGE_COINS_FACTOR = 0.5;
/** ['Stones of Time stats'!AJ10] constants of the Random formula: golden box base 1.03, weights 0.5 (souls and coins) and 0.2. */
export const RANDOM_GOLDEN_BASE = 1.03;
export const RANDOM_GOLDEN_WEIGHT = 0.5;
export const RANDOM_GOLDEN_COIN_WEIGHT = 0.2;
/** ['Stones of Time stats'!AI10, AJ10] base of the CpS Random Event multiplier (x10) and a 0.1 step per whole point. */
export const RANDOM_CPS_EVENT_BASE = 10;
export const RANDOM_CPS_EVENT_STEP = 0.1;

/** ['START HERE'!F31, B27] base crit chance 32% = 15% + 3 x 4% + 5% (Critical Culling, Practice / Study / Training,
 *  That's a lot of damage: these values ARE in the game data and assumptionsFromSave computes them from the save). */
export const SHEET_BASE_CRIT_CHANCE = 0.32;
/** ['START HERE'!F32] base souls multiplier of a critical hit (x2). */
export const SHEET_BASE_CRIT_MULTIPLIER = 2;
/** ['START HERE'!C29:C43, F32, C106] multipliers of the upgrades the player ticks. */
export const SHEET_UPGRADE_FACTORS = {
  slashTheLife: 0.03, hyperCritical: 1.5, geodeBeetle: 1.3, criticalMushrooms: 1.3, criticalScimitar: 1.15,
  lethalAttack: 1.35, stellarIdleEarrings: 1.15, nordicsBlessing: 1.3, silentPredator: 1.95,
};
/** ['START HERE'!F32, C106] Jewels of Soul upgrades with level L = 1..5: multiplier 1 + (L + 3) * step,
 *  step = base bonus / 4 (in the game: SoulUpgrade.enhancementBonusPerLevel = 25% of the base bonus per level). */
export const SHEET_JEWEL_STEPS = { necromanticNecklace: 0.1, lavaScythe: 0.0375, lavaClaw: 0.05, sorcerousPendant: 0.075 };
/** ['START HERE'!C107] Coimbo Shield: [coin pick-up value, average coimbo multiplier]; multiplied by the minimum coimbo. */
export const SHEET_COIMBO_FACTORS = { None: null, I: [1.25, 1.025], II: [1.28, 1.035] };
/** ['START HERE'!D98:D107] "All Upgrades (except Stones of Time)" products: fixed, unlabelled factors of game upgrades.
 *  Used only when prioritizeUser = false. NOTE: this branch cannot be checked with vectors (the file stores TRUE). */
export const SHEET_ALL_UPGRADES = {
  bowSouls: 2 * 2 * 1.6 * 1.5 * 1.45 * 1.4 * 1.2 * 1.3 * 1.25 * 1.2,
  chestHuntOverBow: 2 * 3.5 * 3.5 * 2.75 * 1.3,
  offlineSouls: 1.3 * 1.35 * 2 * 2 * 2 * 1.5 * 1.25 * 1.1,
  offlineSoulsAfter10Min: 1.25 * 1.25 * 1.25 * 1.5 * 1.3 * 1.2 * 1.35,
  enemyCoins: 1.25 * 3 * 1.5 * 1.25 * 1.25,
  offlineCps: 1.1 ** 14 * 1.5 * 1.25 * 1.12 * 1.08 * 1.1,
  coinPickup: 3 * 2.5 * 2 * 2.5 * 1.15 * 1.1,
};
/** ['START HERE'!F63:H76] Armory coefficients used by the settings stored in the sheet (% per level, normal item). */
export const SHEET_ARMORY_COEFFICIENTS = { kisharHelmetOfflineSouls: 2.2, kisharHelmetCoinPickup: 2.5, boreasBootsCoinPickup: 11.2 };
/** ['START HERE'] an Excellent item = x1.25. */
export const ARMORY_EXCELLENT_FACTOR = 1.25;

/**
 * Parameters of sheet v1.9.4, to compare with the game data (parameterDiffs). They are NOT used to compute curves:
 * curves come from gamedata only. params: [first, dec, min, cap] in sheet units; sheet = name in stones_tables.json.
 */
export const SHEET_REFERENCE = {
  sheetVersion: '1.9.4',
  gameVersion: '7.4.0',
  params: {
    activity: {
      enemyCoins: { sheet: 'coins_from_enemies', p: [0.26, 0.01, 0.02, null] },
      inGameSouls: { sheet: 'ingame_souls_bonus', p: [0.16, 0.004, 0.01, null] },
      bowSouls: { sheet: 'souls_with_bow', p: [0.29, 0.025, 0.02, null] },
    },
    idle: {
      offlineCps: { sheet: 'offline_cps', p: [0.08, 0.028, 0.04, null] },
      slayOffline: { sheet: 'slay_offline', p: [0.1, 0.011, 0.017, 0.9] },
      critSouls: { sheet: 'souls_from_crits', p: [0.31, 0.052, 0.02, null] },
    },
    hope: {
      coinSpawn: { sheet: 'coins_spawn', p: [0.07, 0.003, 0.003, 0.9] },
      cps: { sheet: 'bonus_cps', p: [0.02, 0.001, 0.03, null] },
      souls: { sheet: 'bonus_souls', p: [0.04, 0.0007, 0.03, null] },
    },
    rage: {
      rageSouls: { sheet: 'rage_mode_souls', p: [5, 0.5, 1, null] },
      rageCoins: { sheet: 'rage_mode_coins', p: [16, 0.6, 2, null] },
      rageDuration: { sheet: 'rage_mode_duration', p: [0.03, 0.001, 0.01, null] },
    },
    random: {
      goldenBoxes: { sheet: 'golden_random_boxes', p: [0.025, 0.001, 0.005, 0.5] },
      eventDuration: { sheet: 'random_events_duration', p: [0.02, 0.001, 0.004, null] },
      silverBoxes: { sheet: 'silver_random_boxes', p: [0.3, 0.01, 0.3, null] },
      cpsEventMultiplier: { sheet: 'cps_random_event_multiplier', p: [0.4, 0.1, 0.2, 10] },
    },
  },
  /** ['Stones of Time stats'!B10, H10, P10, V10, AE10] Overcharge multipliers in the sheet. */
  overcharge: { activity: 1.1, idle: 1.05, hope: 1.1, rage: 1.05, random: 1 },
  /** ['START HERE'!B15] "Stone of Random unlocked (costs 8 USP to enable)". */
  randomUnlockUSP: 8,
  /** ['START HERE'!C44] Coimbo Shield tiers the sheet knows. */
  coimboTiers: ['I', 'II'],
};

// ---------------------------------------------------------------------------------------------------------------
// 1. Model from the game data and rank curves
// ---------------------------------------------------------------------------------------------------------------

/** Game percent points -> fraction without binary division error (2.8 -> exactly 0.028, not 0.027999...). */
const fromPercent = x => Math.round(x * 1e10) / 1e12;
const num = (x, fallback = 0) => (typeof x === 'number' && !Number.isNaN(x) ? x : fallback);
const getPath = (o, path) => path.split('.').reduce((x, p) => (x == null ? undefined : x[p]), o);
/** 'DNA Manipulation' -> 'dnaManipulation'. */
const camelKey = name => String(name || '').split(/[^A-Za-z0-9]+/).filter(Boolean)
  .map((w, i) => (i === 0 ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())).join('');

const modelCache = new WeakMap();

/**
 * Builds (and memoises per game object) the stone model from the game data.
 * @param {object} game  result of indexGame(gamedata)
 * @returns {StoneModel}
 */
export function buildStoneModel(game) {
  if (modelCache.has(game)) return modelCache.get(game);
  const overchargeByStone = new Map();
  for (const skill of game.all('AscensionSkill')) {
    const nb = skill.newBenefit;
    if (!nb || !nb.benefit || !nb.stoneOfTime) continue;
    if (nb.benefit.id !== BENEFIT_ID.overcharge && nb.benefit.name !== 'Increase Stone of Time Effects') continue;
    const list = overchargeByStone.get(nb.stoneOfTime.id) || [];
    list.push({ id: skill.id, name: game.label(skill), value: num(nb.value), costSP: num(skill.cost) });
    overchargeByStone.set(nb.stoneOfTime.id, list);
  }
  const features = {};
  for (const [key, def] of Object.entries(FEATURE_SKILLS)) {
    const skill = game.get(def.id) || game.all('AscensionSkill').find(a => a.name === def.nameKey) || null;
    features[key] = skill ? { id: skill.id, name: game.label(skill), costSP: num(skill.cost) } : null;
  }
  const featureKeys = Object.keys(features).filter(k => features[k]);
  const stones = game.all('StoneOfTime').map((s, index) => {
    const key = STONE_KEY_BY_ID[s.id] || String(s.m_Name || s.id).replace(/^Stone of /i, '').toLowerCase();
    const benefits = (s.benefits || []).map(b => {
      const ref = b.newBenefit && b.newBenefit.benefit;
      const known = ref && BENEFIT_BY_ID[ref.id];
      const obj = ref ? game.get(ref) : null;
      // Unit: with localisation the template decides ("+{0}%" = percent); otherwise the BENEFIT_BY_ID table.
      const template = obj ? game.loc(obj.shortDescription) || game.loc(obj.description) : undefined;
      // In-game name: the template without the value field ("+{0}% Coins from enemies." -> "Coins from enemies").
      const title = template ? template.replace(/\+?\{0\}\s*[%x]?/, '').replace(/\s+/g, ' ').replace(/\s*\.\s*$/, '').trim() : '';
      const unit = template ? (/\{0\}\s*%/.test(template) ? 'percent' : 'absolute') : known ? known.unit : 'percent';
      const conv = unit === 'percent' ? fromPercent : x => x;
      const raw = {
        perUSP: num(b.perUSP), decreasePerUSP: num(b.decreasePerUSP), minimum: num(b.minimum),
        totalMaximum: typeof b.totalMaximum === 'number' && b.totalMaximum > 0 ? b.totalMaximum : null,
      };
      return {
        key: known ? known.key : ref ? ref.id : 'unknown', benefitId: ref ? ref.id : '',
        name: title || (ref ? ref.name : ''), dataName: ref ? ref.name : '',
        label: template, unit, tableUnit: known ? known.unit : null,
        first: conv(raw.perUSP), dec: conv(raw.decreasePerUSP), min: conv(raw.minimum),
        cap: raw.totalMaximum == null ? null : conv(raw.totalMaximum), raw,
      };
    });
    const overchargeSkills = overchargeByStone.get(s.id) || [];
    let unlock = null;
    if (s.upgradeOfTimeRequired) {
      const u = game.get(s.upgradeOfTimeRequired);
      const up = u && u.upgrade ? game.get(u.upgrade) : null;
      unlock = {
        kind: 'upgradeOfTime', id: s.upgradeOfTimeRequired.id,
        name: (up && game.label(up)) || (u ? game.label(u) || u.m_Name : s.upgradeOfTimeRequired.name),
        costUSP: u ? num(u.uspCost) : 0, requires: featureKeys,
      };
    } else if (s.unlockedWith) {
      const a = game.get(s.unlockedWith);
      const costSP = a ? num(a.cost) : 0;
      unlock = { kind: 'ascensionSkill', id: s.unlockedWith.id, name: a ? game.label(a) : s.unlockedWith.name, costSP, uspEquivalent: uspAffordable(costSP).count };
    }
    return {
      key, id: s.id, name: game.label(s), order: num(s.sortingOrder, index + 1), benefits,
      // [CODE StoneBenefit.GetCurrentValue] every source is its own factor: value * PRODUCT(1 + m / 100)
      overcharge: overchargeSkills.reduce((p, o) => p * (1 + o.value / 100), 1) - 1, overchargeSkills, unlock,
      modelled: Object.prototype.hasOwnProperty.call(VALUE_FORMULAS, key),
    };
  }).sort((a, b) => a.order - b.order);
  const upgradesOfTime = game.all('UpgradeOfTime').map(u => {
    const up = u.upgrade ? game.get(u.upgrade) : null;
    const nb = up && up.newBenefit ? up.newBenefit : null;
    const stone = stones.find(st => st.unlock && st.unlock.kind === 'upgradeOfTime' && st.unlock.id === u.id) || null;
    const flag = Object.entries(SHEET_FLAG_SOURCES).find(([, src]) => src.cls === 'UpgradeOfTime' && src.id === u.id) || null;
    return {
      id: u.id, key: camelKey(u.m_Name || u.id), name: (up && game.label(up)) || game.label(u) || u.m_Name, uspCost: num(u.uspCost),
      upgradeId: u.upgrade ? u.upgrade.id : null, effect: effectText(game, nb), description: descriptionText(game, up),
      benefitId: nb && nb.benefit ? nb.benefit.id : null, benefitValue: nb && typeof nb.value === 'number' ? nb.value : null,
      kind: stone ? 'stoneUnlock' : flag ? 'flag' : 'factor', stone: stone ? stone.key : null, flagPath: flag ? flag[0] : null,
      requires: featureKeys.filter(k => k === 'upgradesOfTime' || (stone && k === 'stonesOfTime')),
    };
  });
  const model = { stones, byKey: Object.fromEntries(stones.map(s => [s.key, s])), upgradesOfTime, features, gameVersion: game.meta && game.meta.gameVersion };
  modelCache.set(game, model);
  return model;
}

/** Effect text from the game's localisation with the value filled in ("+95% offline CpS."); '' when it cannot be built. */
function effectText(game, nb) {
  const obj = nb && nb.benefit ? game.get(nb.benefit) : null;
  const template = obj ? game.loc(obj.shortDescription) || game.loc(obj.description) : '';
  if (!template || template.includes('{1}')) return '';
  if (!template.includes('{0}')) return template;
  return typeof nb.value === 'number' ? template.replace('{0}', fmt(nb.value)) : '';
}

/** Description of an Upgrade from the game's localisation with {0} replaced by its value; '' when there is none. */
function descriptionText(game, upgrade) {
  const template = upgrade ? game.loc(upgrade.description) : '';
  if (!template || template.includes('{1}')) return '';
  if (!template.includes('{0}')) return template;
  const value = upgrade.newBenefit ? upgrade.newBenefit.value : null;
  return typeof value === 'number' ? template.replace('{0}', fmt(value)) : '';
}

/**
 * The SHEET_FLAG_SOURCES table with in-game names: which assumption field corresponds to which game object.
 * @param {object} game
 * @returns {{path:string, cls:string, id:string, label:string, group:string, kind:'flag'|'level', cell:string,
 *            sheetValue:number, gameValue:number|null, effect:string, soulUpgradeId:string|null, inGame:boolean}[]}
 */
export function flagSources(game) {
  return Object.entries(SHEET_FLAG_SOURCES).map(([path, src]) => {
    const obj = game.get(src.id);
    const effectObj = obj && obj._class === 'UpgradeOfTime' ? game.get(obj.upgrade) : obj;
    const nb = effectObj && effectObj.newBenefit ? effectObj.newBenefit : null;
    return {
      path, cls: src.cls, id: src.id, label: (effectObj && game.label(effectObj)) || (obj && game.label(obj)) || src.label,
      group: src.group, kind: src.kind, cell: src.cell, sheetValue: src.sheet,
      gameValue: nb && typeof nb.value === 'number' ? nb.value : null, effect: effectText(game, nb),
      soulUpgradeId: src.soulUpgrade || null, inGame: !!obj,
    };
  });
}

const curveCache = new WeakMap();

/**
 * Values of a stat for ranks 0..maxRank (without Overcharge).
 * Game rule [CODE StoneOfTime/StoneBenefit.GetCurrentValue, read directly]:
 *   v(n) = sum for i = 0..n-1 of max(min, first - dec * i), then v = min(v, cap) when the stat has a cap.
 * Sheet rule ('Stones rank formula'!W11:W12), used when sheetRule = true (compat mode):
 *   v(1) = first, v(n) = v(n-1) + max(first - dec*(n-1), min), capped from rank 2.
 * The two differ only for a stat whose minimum exceeds its first increment (R6): Stone of Hope's CpS bonus is
 * 3% per rank in the game, 2% and then 3% per rank in the sheet.
 * @param {BenefitDef} benefit
 * @param {number} maxRank
 * @param {boolean} [sheetRule=false]
 * @returns {number[]} array of length >= maxRank + 1 (shared, do not modify)
 */
export function benefitCurve(benefit, maxRank, sheetRule = false) {
  let cache = curveCache.get(benefit);
  if (!cache) { cache = { game: [0], sheet: [0] }; curveCache.set(benefit, cache); }
  const curve = sheetRule ? cache.sheet : cache.game;
  for (let n = curve.length; n <= maxRank; n++) {
    let v;
    if (sheetRule && n === 1) v = benefit.first;
    else {
      v = curve[n - 1] + Math.max(benefit.first - benefit.dec * (n - 1), benefit.min);
      if (benefit.cap != null) v = Math.min(v, benefit.cap);
    }
    curve.push(v);
  }
  return curve;
}

/** Value of a stat at `rank` (without Overcharge); sheetRule as in benefitCurve. */
export function benefitValue(benefit, rank, sheetRule = false) {
  return rank <= 0 ? 0 : benefitCurve(benefit, rank, sheetRule)[rank];
}

/**
 * All stats of a stone at a given rank.
 * Overcharge multiplies the value AFTER the cap, in the sheet and in the game code alike (Slay offline
 * 0.9 -> 0.945).
 * @param {StoneDef} stone
 * @param {number} rank
 * @param {boolean|number} [overcharge=false]  true = full Overcharge from the game; a number = own multiplier (e.g. 1.1)
 * @param {boolean} [sheetRule=false]          true = the sheet's rank-1 rule (see benefitCurve)
 * @returns {Record<string, number>} { statKey: value }
 */
export function stoneStats(stone, rank, overcharge = false, sheetRule = false) {
  const mult = typeof overcharge === 'number' ? overcharge : overcharge ? 1 + stone.overcharge : 1;
  const out = {};
  for (const b of stone.benefits) out[b.key] = benefitValue(b, rank, sheetRule) * mult;
  return out;
}

/**
 * Differences between the game data and the sheet (rank parameters, caps, Overcharge, Random unlock cost, values
 * of the upgrades behind the START HERE checkboxes, crit sources unknown to the sheet, Coimbo Shield tiers).
 * @param {object} game
 * @param {{includeMatches?: boolean, sheet?: typeof SHEET_REFERENCE}} [opts]
 * @returns {{area:string, item:string, field:string, game:any, sheet:any, match:boolean, note?:string, impact?:'none', source?:'code'}[]}
 *          by default only rows with match = false; impact 'none' = a difference that does not change any result;
 *          source 'code' = a rule read from the game code (not a data parameter) that differs from the sheet
 */
export function parameterDiffs(game, opts = {}) {
  const sheet = opts.sheet || SHEET_REFERENCE;
  const model = buildStoneModel(game);
  const rows = [];
  const same = (a, b) => (a == null || b == null ? a == null && b == null : Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(a), Math.abs(b)));
  const add = (area, item, field, g, s, note, impact) => rows.push({
    area, item, field, game: g, sheet: s,
    match: typeof g === 'number' || typeof s === 'number' || g == null || s == null ? same(g, s) : g === s,
    ...(note ? { note } : {}), ...(impact ? { impact } : {}),
  });

  for (const stone of model.stones) {
    const ref = sheet.params[stone.key];
    if (!ref) { add('stone', stone.name, 'exists', true, false, 'The stone is in the game but not in the sheet.'); continue; }
    const seen = new Set();
    for (const b of stone.benefits) {
      const r = ref[b.key];
      if (!r) { add('rank', `${stone.key}.${b.key}`, 'exists', true, false, `The stat "${b.name}" is in the game but not in the sheet.`); continue; }
      seen.add(b.key);
      add('rank', `${stone.key}.${b.key}`, 'first', b.first, r.p[0]);
      // A stat with a constant increment (min >= first): "dec" then has no effect on the curve.
      const decIrrelevant = b.min >= b.first && r.p[2] >= r.p[0];
      add('rank', `${stone.key}.${b.key}`, 'dec', b.dec, r.p[1], decIrrelevant ? 'The increment is constant (min >= first), so "dec" does not affect the curve.' : undefined, decIrrelevant ? 'none' : undefined);
      add('rank', `${stone.key}.${b.key}`, 'min', b.min, r.p[2]);
      add('rank', `${stone.key}.${b.key}`, 'cap', b.cap, r.p[3]);
      if (b.tableUnit && b.tableUnit !== b.unit) add('rank', `${stone.key}.${b.key}`, 'unit', b.unit, b.tableUnit, 'The unit from the localisation differs from the engine table.');
      // (R6) the game applies the minimum from the first rank
      if (b.min > b.first) {
        add('rank', `${stone.key}.${b.key}`, 'rank1', b.min, b.first, 'Game code: the minimum applies from rank 1; the sheet gives the first increment unchanged.');
        rows[rows.length - 1].source = 'code';
      }
    }
    for (const k of Object.keys(ref)) if (!seen.has(k)) add('rank', `${stone.key}.${k}`, 'exists', false, true, 'The stat from the sheet does not exist in the game.');
    add('overcharge', stone.key, 'multiplier', 1 + stone.overcharge, sheet.overcharge[stone.key] ?? 1);
    if (stone.unlock && stone.unlock.kind === 'upgradeOfTime' && stone.key === 'random') add('unlock', stone.key, 'costUSP', stone.unlock.costUSP, sheet.randomUnlockUSP);
  }
  for (const key of Object.keys(sheet.params)) if (!model.byKey[key]) add('stone', key, 'exists', false, true, 'The stone from the sheet does not exist in the game.');

  // Values of the upgrades behind the sheet's checkboxes.
  for (const [path, src] of Object.entries(SHEET_FLAG_SOURCES)) {
    const obj = game.get(src.id);
    const effect = obj && obj._class === 'UpgradeOfTime' ? game.get(obj.upgrade) : obj;
    const value = effect && effect.newBenefit ? effect.newBenefit.value : null;
    add('upgrade', path, 'value', value, src.sheet, obj ? undefined : 'The object is not in the game data.');
    rows[rows.length - 1].label = (effect && game.label(effect)) || src.label;
  }
  // Base crit chance: sum of the permanent sources (without Slash The Life and temporary ones).
  const slash = SHEET_FLAG_SOURCES['crit.slashTheLife'].id;
  const chance = benefitSources(game, BENEFIT_ID.critChance).filter(o => o.id !== slash);
  add('crit', 'baseChance', 'sum', chance.reduce((s, o) => s + num(o.newBenefit.value), 0) / 100, SHEET_BASE_CRIT_CHANCE, chance.map(o => `${game.label(o)} ${fmt(o.newBenefit.value)}`).join(', '));
  // "Souls from Criticals" sources missing from the sheet's list.
  const knownCrit = new Set(Object.entries(SHEET_FLAG_SOURCES).filter(([p]) => p.startsWith('crit.')).map(([, s]) => s.id));
  for (const o of benefitSources(game, BENEFIT_ID.critSouls)) {
    if (!knownCrit.has(o.id)) add('crit', game.label(o) || o.m_Name, 'critSouls', num(o.newBenefit.value), null, `${o._class}: a source of Souls from Criticals the sheet does not know.`);
  }
  // (R7) USP cost: truncation and a single-precision base in the game, rounding in the sheet.
  add('usp', 'cost', 'USP 5', uspCost(5), uspCost(5, true), 'Game code: Truncate(600000 x 1.23f^k); the sheet rounds 600000 x 1.23^k.');
  rows[rows.length - 1].source = 'code';
  // Joey's Amulet: number of equipments.
  add('joey', 'unlockedEquipments', 'count', game.all('Power').length, SHEET_UNLOCKED_EQUIPMENTS);
  // Coimbo Shield: tiers and coin pick-up value.
  const coimbo = game.get(COIMBO_SHIELD_ITEM_ID);
  if (coimbo) {
    const tiers = [coimbo, ...(coimbo.upgrades || [])];
    tiers.forEach((t, i) => {
      const name = ['I', 'II', 'III', 'IV', 'V'][i] || String(i + 1);
      const pick = (t.permanentOptions || []).find(o => o.benefit && o.benefit.name === 'Increase Coin Value Pick Up Only');
      const f = SHEET_COIMBO_FACTORS[name];
      add('coimbo', `Coimbo Shield ${name}`, 'coinPickup', pick ? 1 + pick.value / 100 : null, f ? f[0] : null, f ? undefined : 'A tier the sheet does not know.');
    });
  }
  return opts.includeMatches ? rows : rows.filter(r => !r.match);
}

/** Permanent (non-temporary) game objects that give the effect with the given NewBenefit.id. */
function benefitSources(game, benefitId) {
  const out = [];
  for (const cls of ['AscensionSkill', 'Upgrade', 'Divinity', 'PermanentCraftableItem']) {
    for (const o of game.all(cls)) if (o.newBenefit && o.newBenefit.benefit && o.newBenefit.benefit.id === benefitId) out.push(o);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// 2. USP cost
// ---------------------------------------------------------------------------------------------------------------

/**
 * Cost of the n-th USP (n = 1, 2, ...) in SP.
 * Game rule [CODE UltraSlayerPoints.CalculateSlayerPointsForUSP, read directly]:
 *   Truncate(600,000 * g^(n-1)) with g = 1.2300000190734863 (the single-precision constant 1.23f).
 * Sheet rule ['USP costs'!B3], used when sheetFormula = true (compat): Round(600,000 * 1.23^(n-1)).
 * In the game n - 1 is the number of USP already earned in total (in stones + outside them).
 */
export function uspCost(n, sheetFormula = false) {
  if (n < 1) return 0;
  return sheetFormula ? Math.round(USP_BASE_COST * USP_COST_GROWTH ** (n - 1)) : Math.trunc(USP_BASE_COST * USP_COST_GROWTH_GAME ** (n - 1));
}

/** Total cost of USP number from+1 .. n (from the first one by default). ['USP costs'!C3 for the sheet formula] */
export function uspCumulativeCost(n, from = 0, sheetFormula = false) {
  let sum = 0;
  for (let i = Math.max(0, from) + 1; i <= n; i++) sum += uspCost(i, sheetFormula);
  return sum;
}

/**
 * The inverse: how many further USP the amount `sp` pays for when `owned` USP are already held (we pay for
 * numbers owned+1, ...). This is how the game counts the USP pending at an Ultra Ascension
 * [CODE UltraSlayerPoints.RecalculateNeededSPAndPreUSP]: sp = Slayer Points earned in the current ultra ascension,
 * owned = all USP the player has.
 * @returns {{count:number, spent:number, remaining:number, nextCost:number}}
 */
export function uspAffordable(sp, owned = 0, sheetFormula = false) {
  let count = 0, spent = 0, next = uspCost(owned + 1, sheetFormula);
  // The loop always ends: the cost grows geometrically and exceeds the double range (Infinity) after ~3400 USP.
  while (Number.isFinite(next) && spent + next <= sp) { spent += next; count++; next = uspCost(owned + count + 1, sheetFormula); }
  return { count, spent, remaining: sp - spent, nextCost: next };
}

// ---------------------------------------------------------------------------------------------------------------
// 3. Player state
// ---------------------------------------------------------------------------------------------------------------

const ownedInt = (save, id) => save.num(id, 0) >= 1;
/** Divinity in the save: "a#b"; all have a = 1 and b = 0 appears almost only on Dark Divinities (toggles), so b is
 *  read as "active". Inferred from save data, not from the game code. */
function divinityActive(save, id) {
  const [a, b] = save.text(id, '0#0').split('#');
  return a === '1' && b === '1';
}
function isOwned(game, save, obj) {
  if (!obj) return false;
  if (obj._class === 'Divinity') return divinityActive(save, obj.id);
  if (obj._class === 'AscensionSkill') return ownedInt(save, obj.id); // 1 = bought, 2 = bought + astral lock removed
  return save.int.get(obj.id) === 1; // Upgrade, PermanentCraftableItem, UpgradeOfTime: 1 = bought / active
}

// Number to text through the shared fmt (decimal point); floating-point noise below 1e-9 is trimmed.
const tidy = x => Math.round(x * 1e9) / 1e9;
const signedText = (x, digits) => `${x >= 0 ? '+' : ''}${fmt(x, digits)}`;

/** A fraction as a percentage: 0.286 -> "+28.6%" (signed = false: without the plus sign). */
export function formatPercent(fraction, digits = 2, signed = true) {
  const v = tidy(fraction * 100);
  return `${signed ? signedText(v, digits) : fmt(v, digits)}%`;
}

/** Display text of a stat value: "+28.6%" or "+36.75" (one convention: decimal point). */
export function formatBenefit(benefit, value) {
  return benefit.unit === 'percent' ? formatPercent(value) : signedText(tidy(value), 2);
}

/** The in-game sentence with the value filled in ("+385% Coins from enemies."); without a template: value and name. */
function benefitSentence(benefit, value) {
  const shown = fmt(tidy(benefit.unit === 'percent' ? value * 100 : value));
  return benefit.label && benefit.label.includes('{0}') ? benefit.label.replace('{0}', shown) : `${formatBenefit(benefit, value)} ${benefit.name}`;
}

/**
 * The player's stones, Upgrades of Time and USP numbers from the save.
 *
 * USP accounting [CODE, read directly: UltraSlayerPoints.USPAvailable, StoneOfTimeButton.UpgradeStone,
 * UpgradeOfTimeButton.ActivateUpgrade, UpgradeOfTime.Deactivate, CalculateLifetimeUltraSlayerPoints]:
 *   - the game keeps one balance, USP.points: the USP that are NOT placed in stones. Putting x USP into a stone
 *     subtracts x from it. Activating an Upgrade of Time subtracts NOTHING: its cost stays inside the balance and is
 *     only reserved; switching the upgrade off is free and releases the reservation.
 *   - what can be spent is USPAvailable = USP.points - sum(uspCost of the active Upgrades of Time).
 *   - all USP the player owns = USP in stones + USP.points (the reserved part is inside the balance).
 * The save key "Ultra Slayer Points" is that balance (the class has only points / pending / lifetime, and the last
 * two are recomputed, so the balance is the one stored value). Fields of `usp`:
 *   balance    = save "Ultra Slayer Points" = USP.points: USP outside the stones, reserved part included
 *   reserved   = sum of uspCost of the active Upgrades of Time (inUpgrades is the same number, kept for callers)
 *   spendable  = max(0, balance - reserved): what can go into stones or new upgrades right now
 *   unspent    = spendable (kept under the old name: every caller used it as "USP to spend now")
 *   inStones   = sum of the stone ranks
 *   total      = inStones + balance = inStones + reserved + spendable
 *   pending    = new USP an Ultra Ascension would give now: the largest n with
 *                cost(total + 1) + ... + cost(total + n) <= SP earned in this ultra ascension [CODE]
 *   spToNext   = SP still missing for the next pending USP; nextCostSP = cost(total + 1)
 *   pendingAbsolute = the count from zero minus total; NOT what the game does, kept for older callers
 * `reset`: Ultra Reset price and the Divinity Points to pay it with, see ULTRA_RESET_RULES. Divinity Points are
 * allocated to Divinities, not consumed; the reset needs the unallocated part (divinityPointsLeft) to cover the
 * price. A Divinity counts as allocated when the second flag of its save entry is 1 (inferred: with that reading
 * the allocated sum stays below the player's total, with the first flag it would exceed it).
 * @param {object} game  indexGame(...)
 * @param {object} save  indexSave(...)
 */
export function resolveStones(game, save) {
  const model = buildStoneModel(game);
  const ranks = {};
  const stones = model.stones.map(st => {
    const rank = save.num(st.id, 0);
    ranks[st.key] = rank;
    const ownedSkills = st.overchargeSkills.filter(o => ownedInt(save, o.id));
    const overchargeMultiplier = ownedSkills.reduce((p, o) => p * (1 + o.value / 100), 1);
    const unlocked = st.unlock ? (st.unlock.kind === 'upgradeOfTime' ? save.int.get(st.unlock.id) === 1 : ownedInt(save, st.unlock.id)) : true;
    const benefits = st.benefits.map(b => {
      const value = benefitValue(b, rank) * overchargeMultiplier;
      const nextValue = benefitValue(b, rank + 1) * overchargeMultiplier;
      return {
        key: b.key, name: b.name, label: b.label, unit: b.unit, value, nextValue, gain: nextValue - value,
        atCap: b.cap != null && benefitValue(b, rank) >= b.cap, text: formatBenefit(b, value), gainText: formatBenefit(b, nextValue - value),
        sentence: benefitSentence(b, value),
      };
    });
    return {
      key: st.key, id: st.id, name: st.name, rank, unlocked, unlock: st.unlock,
      overcharged: st.overchargeSkills.length > 0 && ownedSkills.length === st.overchargeSkills.length,
      overchargeMultiplier, benefits,
    };
  });
  const upgradesOfTime = model.upgradesOfTime.map(u => ({ ...u, active: save.int.get(u.id) === 1, known: save.int.has(u.id) }));
  const inStones = stones.reduce((s, x) => s + x.rank, 0);
  const reserved = upgradesOfTime.reduce((s, u) => s + (u.active ? u.uspCost : 0), 0);
  const balance = save.num('Ultra Slayer Points', 0);
  const spendable = Math.max(0, balance - reserved);
  const total = inStones + balance;
  const currentUaSP = save.num('Current UA SP', 0);
  const marginal = uspAffordable(currentUaSP, total);
  // Ultra Reset: 1 Divinity Point per USP in the available stones, paid from the unallocated Divinity Points.
  const resetCost = stones.reduce((s, x) => s + (x.unlocked ? x.rank : 0), 0);
  const divinityPoints = save.num('Divinity Points', 0);
  const allocated = game.all('Divinity').reduce((s, d) => s + (save.text(d.id, '').split('#')[1] === '1' ? num(d.cost) : 0), 0);
  const divinityPointsLeft = divinityPoints - allocated;
  return {
    stones, ranks, upgradesOfTime,
    usp: {
      unspent: spendable, spendable, balance, reserved, inStones, inUpgrades: reserved, total,
      ultraAscensions: save.num('Ultra Ascensions', 0),
      currentUaSP,
      nextCostSP: uspCost(total + 1),
      pending: marginal.count,
      pendingAbsolute: Math.max(0, uspAffordable(currentUaSP, 0).count - total),
      spToNext: Math.max(0, marginal.nextCost - marginal.remaining),
    },
    // [CODE PopupStonesOfTime.GetResetUSPCost / ResetUSPPopup] see ULTRA_RESET_RULES.
    reset: {
      available: ownedInt(save, ULTRA_RESET_SKILL_ID), skillId: ULTRA_RESET_SKILL_ID,
      costDivinityPoints: resetCost, divinityPoints, divinityPointsAllocated: allocated, divinityPointsLeft,
      affordable: divinityPointsLeft >= resetCost,
    },
    notes: [
      `USP outside the stones: ${fmt(balance)}. Active Upgrades of Time reserve ${fmt(reserved)} of them, so ${fmt(spendable)} can be spent now (game code: an upgrade's cost is reserved inside the balance, not deducted).`,
      `All USP you own: ${fmt(total)} (${fmt(inStones)} in stones + ${fmt(balance)} outside). The cost of the next USP is counted from this number.`,
      `Resetting the stones costs ${fmt(resetCost)} Divinity Points (1 per USP in your available stones) out of the ${fmt(divinityPointsLeft)} you have unallocated.`,
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// 4. Valuation model (sheet 'Stones of Time stats')
// ---------------------------------------------------------------------------------------------------------------

/** Armory bonus by the sheet's rule: % per level * (level + 1) * (1.25 when Excellent); level -1 = not used. */
export function armoryBonus(normalPercentPerLevel, level, excellent = false) {
  return level < 0 ? 0 : fromPercent(normalPercentPerLevel) * (level + 1) * (excellent ? ARMORY_EXCELLENT_FACTOR : 1);
}

/**
 * Assumptions with default values = the settings stored in the sheet's START HERE tab (cells in brackets).
 * Returns a fresh object that may be modified freely.
 * @returns {Assumptions}
 */
export function defaultAssumptions() {
  const c = SHEET_ARMORY_COEFFICIENTS;
  return {
    /** true = reproduce the sheet down to its bugs (see the file header). */
    compat: false,
    /** (C12, C13, C15) unlocked stones; Activity and Idle are always available in the sheet. */
    unlocked: { activity: true, idle: true, hope: true, rage: true, random: false },
    /** (C14) Overcharge; one switch for all in the sheet, a separate AscensionSkill per stone in the game. */
    overcharge: { activity: true, idle: true, hope: true, rage: true, random: false },
    /** (C19:C21) playstyle: share of each SP source. The rest up to 1 is the bow (C22). Results are very sensitive
     *  to it; assumptionsFromSave replaces it with the player's own mix when an income model is available. */
    shares: { ...SHEET_DEFAULT_SHARES },
    /** (C29:C35) crits. necromanticNecklace: level 0..5. extra*: sources outside the sheet (U3). */
    crit: {
      slashTheLife: true, hyperCritical: true, geodeBeetle: true, criticalMushrooms: true, criticalScimitar: false,
      lethalAttack: false, necromanticNecklace: 0, extraChance: 0, extraSoulsMultiplier: 1,
    },
    /** (C37) Joey's Amulet: switches on the "coins -> souls" terms. */
    joeysAmulet: true,
    /** ('Stones of Time stats'!AC3) number of unlocked equipments. */
    unlockedEquipments: SHEET_UNLOCKED_EQUIPMENTS,
    /** (C38:C43) offline CpS. lavaScythe / lavaClaw / sorcerousPendant: level 0..5. */
    offlineCps: { stellarIdleEarrings: false, nordicsBlessing: false, silentPredator: false, lavaScythe: 0, lavaClaw: 0, sorcerousPendant: 0 },
    /** (C44, E44) Coimbo Shield 'None' | 'I' | 'II' and the minimum coimbo multiplier (1 or 3). */
    coimboShield: 'I',
    minimumCoimbo: 3,
    /**
     * (B48:E75 -> F63:H76) Armory as the combined effects of the equipped items: *Mult = product of (1 + bonus)
     * over the items, *Add = sum. Defaults = the sheet: Helmet 10 Excellent (Kishar: Offline Souls + Coin Pick Up),
     * Boots 10 Excellent (Boreas: Coin Pick Up), nothing else used. assumptionsFromSave reads them from the save.
     */
    armory: {
      critChanceAdd: 0, critSoulsMult: 1, bowSoulsMult: 1, chestHuntSoulsMult: 1,
      offlineSoulsMult: 1 + armoryBonus(c.kisharHelmetOfflineSouls, 10, true),
      rageSoulsAdd: 0, offlineCpsMult: 1, enemyCoinsMult: 1,
      coinPickupMult: (1 + armoryBonus(c.kisharHelmetCoinPickup, 10, true)) * (1 + armoryBonus(c.boreasBootsCoinPickup, 10, true)),
    },
    /** (C79, H79, C86) Rage: "balanced" mode (forced minimum of ranks) and counting Rage duration as a bonus. */
    rage: { balanced: false, balancedAmount: 17, countDuration: false },
    /** (C91, H91) Random: "balanced" mode. */
    random: { balanced: true, balancedAmount: 14 },
    /** (C94) true = only the multipliers chosen by the player enter the formulas; false = also the fixed "All Upgrades". */
    prioritizeUser: true,
    /** Base skills owned (the sheet assumes they are): without them no USP unlock or Upgrade of Time is proposed. */
    features: { stonesOfTime: true, upgradesOfTime: true },
    /**
     * Upgrades of Time for the joint optimiser. active: which ones are on now, by key (Stone of Random and Silent
     * Predator are read from unlocked.random and offlineCps.silentPredator). manual: soul value per key or id as a
     * fraction (0.05 = +5% souls) for upgrades the model cannot price, or to override the model.
     * include / exclude: keys or ids that must / must not be active in the result.
     */
    upgradesOfTime: { active: {}, manual: {}, include: [], exclude: [] },
  };
}

const jewel = (level, step) => (level > 0 ? 1 + (level + 3) * step : 1);

/**
 * Derived multipliers of the sheet's START HERE tab (F31, F32, C98:D107).
 * @param {Assumptions} a
 * @returns {{critChance:number, critMultiplier:number, joey:number, rageSoulsAdd:number,
 *            user:Record<string,number>, all:Record<string,number>, active:Record<string,number>}}
 *          user / all / active: { bowSouls, chestHunt, offlineSouls, enemyCoins, offlineCps, coinPickup }
 */
export function deriveMultipliers(a) {
  const c = a.crit, o = a.offlineCps, A = a.armory, F = SHEET_UPGRADE_FACTORS, J = SHEET_JEWEL_STEPS;
  const critChance = SHEET_BASE_CRIT_CHANCE + (c.slashTheLife ? F.slashTheLife : 0) + A.critChanceAdd + (c.extraChance || 0);
  const critMultiplier = SHEET_BASE_CRIT_MULTIPLIER * (c.hyperCritical ? F.hyperCritical : 1) * (c.geodeBeetle ? F.geodeBeetle : 1)
    * (c.criticalMushrooms ? F.criticalMushrooms : 1) * (c.criticalScimitar ? F.criticalScimitar : 1)
    * (c.lethalAttack ? F.lethalAttack : 1) * jewel(c.necromanticNecklace, J.necromanticNecklace)
    * A.critSoulsMult * (c.extraSoulsMultiplier == null ? 1 : c.extraSoulsMultiplier);
  const coimbo = SHEET_COIMBO_FACTORS[a.coimboShield];
  const user = {
    bowSouls: A.bowSoulsMult,                                                         // C99
    chestHunt: A.chestHuntSoulsMult * A.bowSoulsMult,                                 // C100
    offlineSouls: A.offlineSoulsMult,                                                 // C102
    enemyCoins: A.enemyCoinsMult,                                                     // C105
    offlineCps: (o.stellarIdleEarrings ? F.stellarIdleEarrings : 1) * jewel(o.lavaScythe, J.lavaScythe)
      * jewel(o.lavaClaw, J.lavaClaw) * jewel(o.sorcerousPendant, J.sorcerousPendant)
      * (o.nordicsBlessing ? F.nordicsBlessing : 1) * (o.silentPredator ? F.silentPredator : 1) * A.offlineCpsMult, // C106
    coinPickup: A.coinPickupMult * (coimbo ? coimbo[0] * coimbo[1] * a.minimumCoimbo : 1), // C107
  };
  const U = SHEET_ALL_UPGRADES;
  const bowAll = user.bowSouls * U.bowSouls;                                          // D99
  const all = {
    bowSouls: bowAll,
    chestHunt: bowAll * (user.chestHunt / user.bowSouls) * U.chestHuntOverBow,        // D100
    offlineSouls: user.offlineSouls * U.offlineSouls * U.offlineSoulsAfter10Min,      // D103 (named range OfflineSouls)
    enemyCoins: U.enemyCoins * user.enemyCoins,                                       // D105
    offlineCps: U.offlineCps * user.offlineCps,                                       // D106
    coinPickup: U.coinPickup * user.coinPickup,                                       // D107
  };
  return {
    critChance, critMultiplier,
    joey: (1 + JOEY_SOULS_PER_EQUIPMENT_LEVEL) ** a.unlockedEquipments - 1,           // 'Stones of Time stats'!AC4
    rageSoulsAdd: A.rageSoulsAdd,                                                     // RageRing (F71)
    user, all, active: a.prioritizeUser ? user : all,
  };
}

// "Total souls %" formulas per stone. s = stats after Overcharge, a = assumptions, m = deriveMultipliers(a).
// Notation: ch / rg / of = Chest Hunt / Rage / offline shares, bow = the rest; M = m.active; p = 0.928.
const VALUE_FORMULAS = {
  // 'Stones of Time stats'!E10
  activity(s, a, m) {
    const { chestHunt: ch, rage: rg, offline: of } = a.shares, M = m.active;
    const bow = 1 - rg - of - ch;
    const souls = (1 + s.bowSouls * bow * M.bowSouls + s.bowSouls * (ch * M.chestHunt)) * (1 + s.inGameSouls * (1 - of)) - 1;
    const coins = s.enemyCoins * m.joey * M.enemyCoins * (1 - of) + of * M.offlineCps * OFFLINE_ENEMY_COIN_FACTOR * s.enemyCoins * m.joey * M.enemyCoins;
    return souls + (a.joeysAmulet ? coins ** JOEY_DIMINISHING_EXPONENT : 0);
  },
  // 'Stones of Time stats'!K10, L10, M10
  idle(s, a, m) {
    const { chestHunt: ch, offline: of } = a.shares, M = m.active;
    const k0 = 1 - m.critChance + m.critChance * m.critMultiplier;
    const k = 1 - m.critChance + m.critChance * m.critMultiplier * (1 + s.critSouls);
    const L = of * s.slayOffline;
    const souls = ((k / k0 - 1) * (1 - ch) + 1) * ((1 / (1 - L)) * (M.offlineSouls * L) + 1) - 1 + ch * s.critSouls;
    if (!a.joeysAmulet) return souls;
    const coins = s.offlineCps * M.offlineCps * M.enemyCoins * m.joey * (1 / (1 - L)) * L;
    // (R1) The sheet in the PrioritizeUser branch: IF(..., (x)^0.928, (y))^0.928, i.e. the exponent twice.
    const doubled = a.compat && a.prioritizeUser;
    return souls + (doubled ? (coins ** JOEY_DIMINISHING_EXPONENT) ** JOEY_DIMINISHING_EXPONENT : coins ** JOEY_DIMINISHING_EXPONENT);
  },
  // 'Stones of Time stats'!S10
  hope(s, a, m) {
    const of = a.shares.offline, M = m.active;
    const coins = s.coinSpawn * M.coinPickup * m.joey * (1 - of) + s.cps * m.joey * (1 - of) + s.cps * m.joey * M.offlineCps * of;
    return s.souls + (a.joeysAmulet ? coins ** JOEY_DIMINISHING_EXPONENT : 0);
  },
  // 'Stones of Time stats'!Y10, Z10
  rage(s, a, m) {
    const { chestHunt: ch, rage: rg, offline: of } = a.shares, M = m.active;
    const dur = a.rage.countDuration ? 1 + s.rageDuration : 1;
    const y0 = RAGE_BASE_SOULS + m.rageSoulsAdd;
    const y = (RAGE_BASE_SOULS + s.rageSouls + m.rageSoulsAdd) * dur;
    const coins = s.rageCoins * RAGE_COINS_FACTOR * M.coinPickup * dur * m.joey * (1 - of);
    return (y / y0 - 1) * rg * (1 - ch) + (a.joeysAmulet ? coins ** JOEY_DIMINISHING_EXPONENT : 0);
  },
  // 'Stones of Time stats'!AI10, AJ10. Silver Random Boxes does not enter the souls formula.
  random(s, a, m) {
    const of = a.shares.offline;
    const g = (s.goldenBoxes + RANDOM_GOLDEN_BASE) / RANDOM_GOLDEN_BASE - 1;
    const gold = RANDOM_GOLDEN_WEIGHT * g + 1;
    const souls = gold * (s.eventDuration + 1) - 1;
    if (!a.joeysAmulet) return souls;
    const cpsEvent = RANDOM_CPS_EVENT_STEP * Math.floor(s.cpsEventMultiplier) + 1; // the game rounds the multiplier down
    const coinMult = gold ** 2 * (RANDOM_GOLDEN_COIN_WEIGHT * g + 1) * (s.eventDuration + 1) * cpsEvent;
    // (R5) The sheet takes the whole coin multiplier (>= 1) instead of its increase, so rank 1 already gets a
    // constant joey^0.928 * (1 - offline), about +0.16% souls the stone does not give. We take (multiplier - 1).
    const coins = (a.compat ? coinMult : coinMult - 1) * m.joey;
    return souls + coins ** JOEY_DIMINISHING_EXPONENT * (1 - of);
  },
};

/**
 * "Total souls %" of a stone at a given rank: a fraction, 1.0 = +100% souls compared with not having the stone.
 * @param {StoneDef} stone
 * @param {number} rank
 * @param {Assumptions} a
 * @param {ReturnType<typeof deriveMultipliers>} [m]  ready multipliers (speeds up computing many ranks)
 * @returns {number} 0 for a stone the engine has no formula for (stone.modelled = false)
 */
export function stoneValue(stone, rank, a, m = deriveMultipliers(a)) {
  const formula = VALUE_FORMULAS[stone.key];
  if (!formula || rank <= 0) return 0;
  return formula(stoneStats(stone, rank, !!(a.overcharge && a.overcharge[stone.key]), !!a.compat), a, m);
}

/** stoneValue for ranks 0..maxRank. */
export function stoneValueCurve(stone, maxRank, a) {
  const m = deriveMultipliers(a), out = new Array(maxRank + 1);
  for (let n = 0; n <= maxRank; n++) out[n] = stoneValue(stone, n, a, m);
  return out;
}

/** Whether a stone enters the total product. (R2) the sheet leaves Random out of 'Stone distribution'!E16. */
const countsInTotal = (stone, a) => !(a.compat && stone.key === 'random');
const isUnlocked = (stone, a) => !!(a.unlocked && a.unlocked[stone.key]);
const sumRanks = (model, ranks) => model.stones.reduce((s, st) => s + (ranks[st.key] || 0), 0);

/**
 * Total souls bonus from the stones: product of (1 + T_stone(rank)) - 1. ['Stone distribution'!E16]
 * @param {StoneModel} model
 * @param {Ranks} ranks
 * @param {Assumptions} a
 */
export function totalValue(model, ranks, a) {
  const m = deriveMultipliers(a);
  let v = 1;
  for (const st of model.stones) if (countsInTotal(st, a)) v *= 1 + stoneValue(st, ranks[st.key] || 0, a, m);
  return v - 1;
}

/**
 * Armory inputs of the model from the items of one of the player's loadouts (by default: equipped now), computed by
 * engine/armory.js. Coimbo Shield is left out of coinPickupMult because the model counts it separately
 * (coimboShield). A field keeps the sheet default when the save does not tell which option of an item is rolled
 * (item.ambiguous) or when the loadout has two items in one slot.
 * @returns {{values:Record<string,number>, origin:Record<string,'save'|'default'>, notes:Record<string,string>,
 *            summary:string, info:object}}
 */
function armoryInputsFromSave(game, save, loadoutId) {
  const values = {}, origin = {}, notes = {};
  const fields = Object.keys(ARMORY_INPUTS);
  const allDefault = (why, info = {}) => {
    for (const k of fields) { origin[k] = 'default'; notes[k] = why; }
    return { values, origin, notes, summary: why, info: { loadoutId: null, loadoutName: null, itemCount: 0, coimbo: null, loadouts: [], warnings: [], ...info } };
  };
  // An inventory that is present but is not valid JSON: do not guess, keep the sheet defaults.
  const unreadable = ['Weapon Inventory', 'Key Items Inventory'].filter(key => {
    const text = save.text(key);
    if (!text) return false;
    try { JSON.parse(text); return false; } catch { return true; }
  });
  if (unreadable.length) return allDefault(`Could not read ${unreadable.join(' and ')} from the save; the sheet defaults are kept.`);
  let armory;
  try { armory = resolveArmory(game, save); } catch (e) { return allDefault(`Could not read the Armory from the save (${e.message}); the sheet defaults are kept.`); }
  const loadouts = armory.loadouts.map(l => ({ id: l.id, name: l.name, kind: l.kind, sameAsEquipped: l.sameAsEquipped, itemCount: l.items.length }));
  const wanted = loadoutId || 'equipped';
  const loadout = armory.loadouts.find(l => l.id === wanted) || armory.loadouts.find(l => l.id === 'equipped');
  const coimboItem = armory.items.find(it => it.itemId === COIMBO_SHIELD_ITEM_ID) || null;
  const info = {
    loadoutId: loadout ? loadout.id : null, loadoutName: loadout ? loadout.name : null, itemCount: loadout ? loadout.items.length : 0,
    coimbo: coimboItem ? { tierIndex: coimboItem.tier ? coimboItem.tier.index : 0, name: coimboItem.name, inLoadout: !!loadout && loadout.items.includes(coimboItem), equipped: coimboItem.equipped } : null,
    loadouts, warnings: armory.warnings, sources: {},
  };
  if (!loadout) return allDefault('The save has no Armory loadout to read; the sheet defaults are kept.', info);
  if (loadout.conflicts.length) {
    return allDefault(`Loadout "${loadout.name}" has two items in one slot (${loadout.conflicts.map(c => c.slot).join(', ')}), so it is unclear which one counts; the sheet defaults are kept.`, info);
  }
  const items = loadout.items.filter(it => it.itemId !== COIMBO_SHIELD_ITEM_ID);
  const equipmentLevels = Object.fromEntries(game.all('Power').map(p => [p.m_Name, save.num(p.id, 0)]));
  const bonuses = loadoutBonuses(items, { equipmentLevels });
  // Categories in which the save does not settle the rolled option of one of the loadout's items.
  const unclear = new Map();
  for (const it of items) {
    if (!it.ambiguous) continue;
    for (const line of [...it.options, ...it.possibleOptions]) for (const c of line.categories) unclear.set(c, it.name);
  }
  for (const [field, def] of Object.entries(ARMORY_INPUTS)) {
    if (unclear.has(def.category)) {
      origin[field] = 'default';
      notes[field] = `The save does not tell which option "${unclear.get(def.category)}" has; the sheet default is kept. Check in the game and enter it by hand.`;
      continue;
    }
    values[field] = categoryValue(bonuses, def.category);
    origin[field] = 'save';
    const lines = (bonuses.breakdown && bonuses.breakdown[def.category]) || [];
    info.sources[field] = lines.map(l => ({ uid: l.uid, item: l.item, slot: l.slot, text: l.text }));
    const shown = l => (def.unit === 'absolute' ? signedText(tidy(l.effective), 2) : formatPercent(l.effective));
    notes[field] = lines.length
      ? `Loadout "${loadout.name}": ${lines.map(l => `${l.item} ${shown(l)}`).join('; ')}.`
      : `Loadout "${loadout.name}": no item has such a line.`;
  }
  if (origin.chestHuntSoulsMult === 'save' && !info.sources.chestHuntSoulsMult.length) {
    notes.chestHuntSoulsMult = 'In game 7.4.x items no longer give "Chest Hunt Souls" (Kishar Greatsword gives Chest Hunt Coin Tokens), so the multiplier is 1.';
  }
  if (origin.coinPickupMult === 'save' && info.coimbo && info.coimbo.inLoadout) {
    notes.coinPickupMult += ' Coimbo Shield is counted separately (the Coimbo Shield field), so it is not part of this multiplier.';
  }
  const requested = loadoutId && loadout.id !== loadoutId ? ` (loadout "${loadoutId}" was not found)` : '';
  const summary = `Effects of the items in loadout "${loadout.name}" (${fmt(loadout.items.length)} items)${requested}. This is one loadout, while the model mixes active play, offline, Rage and Chest Hunt, for which the game can switch loadouts.`;
  return { values, origin, notes, summary, info };
}

/** ['START HERE'!C19:C21] the playstyle stored in the sheet: 15% Chest Hunt, 30% Rage, 45% offline, the rest bow. */
export const SHEET_DEFAULT_SHARES = Object.freeze({ chestHunt: 0.15, rage: 0.30, offline: 0.45 });

// The income model lives in engine/income.js and engine/divinities.js, and income.js imports this file, so importing
// them here would create an import cycle. The numbers therefore come in through an adapter: either passed per call
// (opts.income) or registered once by the application (setIncomeAdapter), typically built with incomeAdapterFrom.
let registeredIncomeAdapter = null;

/**
 * Registers the income adapter used by sharesFromIncome and assumptionsFromSave when a call passes none.
 * @param {((game:object, save:object) => {buckets:object, profile:object})|null} adapter  null removes it
 * @returns {Function|null} the adapter that was registered before
 */
export function setIncomeAdapter(adapter) {
  const previous = registeredIncomeAdapter;
  registeredIncomeAdapter = typeof adapter === 'function' ? adapter : null;
  return previous;
}

/**
 * Builds an income adapter from the two functions that hold the numbers, without this file importing them:
 *   import { evaluateDivinitySet } from './engine/divinities.js';
 *   import { divinities } from './state/progress.js';
 *   setIncomeAdapter(incomeAdapterFrom({ evaluateDivinitySet, divinities }));
 * The adapter evaluates the income model with the Divinities that are active in the save.
 * @param {{evaluateDivinitySet: Function, divinities: Function}} fns
 * @returns {(game:object, save:object, options?:object) => {buckets:object, profile:object}}
 */
export function incomeAdapterFrom({ evaluateDivinitySet, divinities }) {
  return (game, save, options = {}) => {
    const active = divinities(game, save).items.filter(item => item.active).map(item => item.id);
    const result = evaluateDivinitySet(game, save, active, options);
    return { buckets: result.buckets, profile: result.profile };
  };
}

/**
 * The playstyle shares of the valuation model, derived from the player's real income mix.
 *
 * Input (through the adapter, see above): souls per second while in each mode and the hours per day in each mode,
 *   buckets = { activeKills, rage, chestHunt, ascendingHeights, grappleRun, offlineSouls }  (evaluateDivinitySet)
 *   profile = { activeHoursPerDay, offlineHoursPerDay }                                     (playProfile)
 * Souls per day by source = bucket x 3600 x hours in its mode (offlineSouls with the closed hours, the others with
 * the active hours). The sheet defines the shares as the part of Slayer Points that comes from each source
 * ('START HERE'!C19:C22), so:
 *   chestHunt = (Chest Hunt + Ascending Heights + Grapple Run) / total
 *       The sheet's label for C19 is "% of SP coming from Chest Hunt, Grapple Run, and Ascending Heights" (changed
 *       in sheet 1.9.4 for game 7.4.0), so the two newer minigames belong to this share by the sheet's own
 *       definition; in the formulas the share scales the soul stats that also apply to minigame rewards.
 *   rage      = Rage Mode kills / total                    (C20 "% of SP coming from Rage Mode")
 *   offline   = kills while the game is closed / total     (C21 "% of SP coming from offline kills (not including
 *               minions)"; the income buckets do not contain minions either)
 *   bow       = the rest = kills in active play outside Rage (sword, bow, Wind Dash)   (C22 = 1 - the others)
 *
 * @param {object} game
 * @param {object} save
 * @param {{income?: object|Function|null, profile?: {activeHoursPerDay?: number, offlineHoursPerDay?: number}, incomeOptions?: object}} [opts]
 *        income: { buckets, profile } or a function (game, save, incomeOptions) returning that; without it the
 *        adapter registered with setIncomeAdapter is used. profile overrides the hours (e.g. from a slider).
 * @returns {{ok:boolean, origin:'save (income model)'|'default', shares:{chestHunt:number, rage:number, offline:number},
 *            bow:number, soulsPerDay:object|null, profile:object|null, reason:string, notes:string[]}}
 *          ok = false: the sheet defaults are returned and `reason` says why (no adapter, an error, no income).
 *          soulsPerDay: { activeKills, rage, chestHunt, ascendingHeights, grappleRun, offline, total }
 */
export function sharesFromIncome(game, save, opts = {}) {
  const sheet = { ...SHEET_DEFAULT_SHARES };
  const fallback = reason => ({
    ok: false, origin: 'default', shares: sheet, bow: tidy(1 - sheet.chestHunt - sheet.rage - sheet.offline), soulsPerDay: null, profile: null, reason,
    notes: [`Playstyle: the sheet's default mix is used. ${reason}`],
  });
  const source = opts.income !== undefined && opts.income !== null ? opts.income : registeredIncomeAdapter;
  if (!source) return fallback('No income model was supplied (pass opts.income or register one with setIncomeAdapter).');
  let data;
  try { data = typeof source === 'function' ? source(game, save, opts.incomeOptions) : source; } catch (e) {
    return fallback(`The income model could not be built (${e && e.message ? e.message : e}).`);
  }
  const b = data && data.buckets;
  if (!b || typeof b !== 'object') return fallback('The income model returned no buckets.');
  const profile = { ...((data && data.profile) || {}), ...(opts.profile || {}) };
  const hours = key => (typeof profile[key] === 'number' && Number.isFinite(profile[key]) && profile[key] >= 0 ? profile[key] : null);
  const activeHours = hours('activeHoursPerDay'), offlineHours = hours('offlineHoursPerDay');
  if (activeHours == null || offlineHours == null) return fallback('The income model returned no play profile (hours active and closed per day).');
  const rate = key => (typeof b[key] === 'number' && Number.isFinite(b[key]) && b[key] > 0 ? b[key] : 0);
  const perDay = {
    activeKills: rate('activeKills') * 3600 * activeHours, rage: rate('rage') * 3600 * activeHours,
    chestHunt: rate('chestHunt') * 3600 * activeHours, ascendingHeights: rate('ascendingHeights') * 3600 * activeHours,
    grappleRun: rate('grappleRun') * 3600 * activeHours, offline: rate('offlineSouls') * 3600 * offlineHours,
  };
  const total = perDay.activeKills + perDay.rage + perDay.chestHunt + perDay.ascendingHeights + perDay.grappleRun + perDay.offline;
  if (!(total > 0) || !Number.isFinite(total)) return fallback('The income model gives no souls for this save.');
  const part = x => Math.min(1, Math.max(0, x / total));
  const shares = { chestHunt: part(perDay.chestHunt + perDay.ascendingHeights + perDay.grappleRun), rage: part(perDay.rage), offline: part(perDay.offline) };
  // Guard against a rounding excess above 1 (the rest, bow, must not be negative).
  const sum = shares.chestHunt + shares.rage + shares.offline;
  if (sum > 1) for (const key of Object.keys(shares)) shares[key] /= sum;
  const bow = Math.max(0, 1 - shares.chestHunt - shares.rage - shares.offline);
  return {
    ok: true, origin: 'save (income model)', shares, bow, soulsPerDay: { ...perDay, total }, profile: { ...profile, activeHoursPerDay: activeHours, offlineHoursPerDay: offlineHours }, reason: '',
    notes: [
      `Playstyle from your income: ${formatPercent(shares.chestHunt, 1, false)} minigames (Chest Hunt, Ascending Heights, Grapple Run), ${formatPercent(shares.rage, 1, false)} Rage Mode, ${formatPercent(shares.offline, 1, false)} offline, ${formatPercent(bow, 1, false)} other kills in active play.`,
      `It assumes ${fmt(activeHours)} h of active play and ${fmt(offlineHours)} h with the game closed per day; change the hours if that is not how you play, the split follows.`,
    ],
  };
}

/**
 * Assumptions filled from the save wherever that can be done with confidence; the rest stays at the defaults.
 * Armory: effects of the items equipped now (or of opts.loadoutId: an id from resolveArmory().loadouts).
 * Playstyle shares: from the income model when one is available (sharesFromIncome; origin 'save (income model)'),
 * otherwise the sheet defaults (origin 'default'); opts.shares sets them directly and skips the income model.
 * @param {object} game
 * @param {object} save
 * @param {{loadoutId?: string, income?: object|Function, profile?: object, shares?: {chestHunt:number, rage:number, offline:number}}} [opts]
 * @returns {{assumptions: Assumptions, origin: Record<string,'save'|'default'|'save (income model)'>, notes: Record<string,string>,
 *            armory: {loadoutId:string|null, loadoutName:string|null, itemCount:number, coimbo:object|null,
 *                     loadouts:{id:string,name:string,kind:string}[], sources?:Record<string,object[]>, warnings:string[]},
 *            income: ReturnType<typeof sharesFromIncome>|null}}
 *          origin and notes are keyed by path, e.g. 'crit.hyperCritical', 'armory.critSoulsMult', 'shares';
 *          a key without a dot ('armory') describes the whole group. income = the result of sharesFromIncome
 *          (null when opts.shares was given).
 */
export function assumptionsFromSave(game, save, opts = {}) {
  const a = defaultAssumptions(), origin = {}, notes = {};
  const model = buildStoneModel(game);
  const state = resolveStones(game, save);
  const setPath = (path, value, note) => {
    const parts = path.split('.');
    let o = a;
    for (const p of parts.slice(0, -1)) o = o[p];
    o[parts[parts.length - 1]] = value;
    origin[path] = 'save';
    if (note) notes[path] = note;
  };
  for (const st of state.stones) {
    setPath(`unlocked.${st.key}`, st.unlocked);
    setPath(`overcharge.${st.key}`, st.overcharged);
  }
  for (const [key, skill] of Object.entries(model.features)) {
    if (skill) setPath(`features.${key}`, ownedInt(save, skill.id), `Skill "${skill.name}".`);
    else { origin[`features.${key}`] = 'default'; notes[`features.${key}`] = 'The skill is not in the game data.'; }
  }
  for (const [path, src] of Object.entries(SHEET_FLAG_SOURCES)) {
    const obj = game.get(src.id);
    if (!obj) { origin[path] = 'default'; notes[path] = 'The object is not in the game data.'; continue; }
    const owned = isOwned(game, save, obj);
    const coinUpgrade = obj._class === 'Upgrade' && !obj.permanentUpgrade && !obj.paidUpgrade;
    const note = coinUpgrade ? 'Coin upgrade: state of the current ascension, it changes during a run.'
      : obj._class === 'Divinity' ? 'Divinity: the second flag in the save is read as "active".' : undefined;
    if (src.soulUpgrade) setPath(path, owned ? Math.max(1, save.num(src.soulUpgrade, 1)) : 0, note);
    else setPath(path, owned, note);
  }
  // Crit chance above the sheet's base (32% + Slash The Life) and the crit souls multiplier from sources outside the sheet.
  const slash = SHEET_FLAG_SOURCES['crit.slashTheLife'].id;
  const baseChance = benefitSources(game, BENEFIT_ID.critChance).filter(o => o.id !== slash && isOwned(game, save, o))
    .reduce((s, o) => s + num(o.newBenefit.value), 0);
  setPath('crit.extraChance', fromPercent(baseChance) - SHEET_BASE_CRIT_CHANCE, 'Sum of the owned permanent crit chance sources minus the 32% of the sheet.');
  const knownCrit = new Set(Object.values(SHEET_FLAG_SOURCES).map(s => s.id));
  const extra = benefitSources(game, BENEFIT_ID.critSouls).filter(o => !knownCrit.has(o.id) && isOwned(game, save, o));
  setPath('crit.extraSoulsMultiplier', extra.reduce((p, o) => p * (1 + num(o.newBenefit.value) / 100), 1),
    `Sources outside the sheet${extra.length ? ': ' + extra.map(o => game.label(o) || o.m_Name).join(', ') : ' (you own none)'}; assumption: they multiply like the others.`);
  // Joey's Amulet counts equipment levels: we take the number of equipments with level > 0.
  setPath('unlockedEquipments', game.all('Power').filter(p => save.num(p.id, 0) > 0).length);

  // Armory: effects of the items of the chosen loadout (engine/armory.js).
  const arm = armoryInputsFromSave(game, save, opts.loadoutId);
  for (const field of Object.keys(ARMORY_INPUTS)) {
    if (arm.origin[field] === 'save') setPath(`armory.${field}`, arm.values[field], arm.notes[field]);
    else { origin[`armory.${field}`] = 'default'; notes[`armory.${field}`] = arm.notes[field]; }
  }
  origin.armory = Object.keys(ARMORY_INPUTS).every(k => arm.origin[k] === 'save') ? 'save' : 'default';
  notes.armory = arm.summary;

  // Coimbo Shield: the owned tier of the key item (currentLevel = tier index: 0 = I, 1 = II, 2 = III).
  // The sheet assumes you wear it while collecting coins; the note says whether it is in the chosen loadout.
  const coimbo = arm.info.coimbo || (() => { const raw = findKeyItem(save, COIMBO_SHIELD_ITEM_ID); return raw ? { tierIndex: raw.currentLevel, inLoadout: raw.slot === -1, equipped: raw.slot === -1 } : null; })();
  if (coimbo) {
    const tier = ['I', 'II', 'III'][coimbo.tierIndex] || 'II';
    const usable = SHEET_REFERENCE.coimboTiers.includes(tier) ? tier : 'II';
    setPath('coimboShield', usable, `You own Coimbo Shield ${tier}${tier !== usable ? ' (the sheet only knows I and II, II is used)' : ''}; ${coimbo.inLoadout ? 'it is in the chosen loadout' : 'it is not in the chosen loadout, while the sheet assumes you wear it when collecting coins'}.`);
  } else setPath('coimboShield', 'None', 'You do not own a Coimbo Shield (Key Items).');
  const minCoimbo = 1 + benefitSources(game, BENEFIT_ID.minCoimbo).filter(o => isOwned(game, save, o)).reduce((s, o) => s + num(o.newBenefit.value), 0);
  setPath('minimumCoimbo', minCoimbo);

  // Upgrades of Time that are switched on now (the joint optimiser treats them as already paid).
  for (const u of state.upgradesOfTime) a.upgradesOfTime.active[u.key] = u.active;
  origin['upgradesOfTime.active'] = 'save';
  for (const path of ['upgradesOfTime.manual', 'upgradesOfTime.include', 'upgradesOfTime.exclude']) origin[path] = 'default';
  notes['upgradesOfTime.manual'] = 'Soul value of upgrades the model cannot price: the player\'s own estimate.';

  for (const path of ['shares', 'rage', 'random', 'prioritizeUser', 'compat']) origin[path] = 'default';
  // notes.shares is set below, together with the shares themselves
  notes.rage = 'Balanced mode and counting Rage duration: the player\'s preference.';
  notes.random = 'Balanced mode: the player\'s preference.';
  // Playstyle: the player's own income mix when an income model is available, else the sheet's stored mix.
  let income = null;
  if (opts.shares) {
    a.shares = { chestHunt: num(opts.shares.chestHunt), rage: num(opts.shares.rage), offline: num(opts.shares.offline) };
    notes.shares = 'Playstyle shares passed by the caller.';
  } else {
    income = sharesFromIncome(game, save, { income: opts.income, profile: opts.profile });
    if (income.ok) {
      a.shares = { ...income.shares };
      origin.shares = income.origin;
      notes.shares = income.notes.join(' ');
    } else {
      notes.shares = `Playstyle (Chest Hunt / Rage / offline / bow shares): the sheet's default mix. ${income.reason}`;
    }
  }
  return { assumptions: a, origin, notes, armory: arm.info, income };
}

function findKeyItem(save, itemId) {
  try {
    const inv = JSON.parse(save.text('Key Items Inventory', '{}'));
    return (inv.list || []).find(it => it.itemID === itemId) || null;
  } catch { return null; }
}

// ---------------------------------------------------------------------------------------------------------------
// 5. Optimisation of stone ranks
// ---------------------------------------------------------------------------------------------------------------

const ratioGain = (next, now) => (1 + next) / (1 + now) - 1;

/**
 * Minimum ranks from the sheet's "balanced" modes for a budget of `total` (Rage first, then Random, as in the sheet).
 * @returns {Ranks}
 */
export function balancedMinimums(a, total = Infinity) {
  const out = {};
  let left = total;
  if (a.unlocked.rage && a.rage.balanced) { out.rage = Math.min(a.rage.balancedAmount, left); left -= out.rage; }
  if (a.unlocked.random && a.random.balanced) out.random = Math.min(a.random.balancedAmount, left);
  return out;
}

/**
 * Gain from the next rank of every stone (the sheet's "% over prev"), descending.
 * @returns {{key:string, name:string, rank:number, unlocked:boolean, gain:number, value:number, nextValue:number}[]}
 */
export function nextRankGains(model, ranks, a) {
  const m = deriveMultipliers(a);
  return model.stones.map((st, i) => {
    const rank = ranks[st.key] || 0, unlocked = isUnlocked(st, a);
    const value = stoneValue(st, rank, a, m), nextValue = stoneValue(st, rank + 1, a, m);
    return { key: st.key, name: st.name, rank, unlocked, value, nextValue, gain: unlocked ? ratioGain(nextValue, value) : 0, i };
  }).sort((x, y) => y.gain - x.gain || x.i - y.i).map(({ i, ...row }) => row);
}

/**
 * The sheet's greedy algorithm ('Stone distribution'!H:S): at every step the stone with the largest gain of its
 * next rank (0 for locked stones; the first one in order wins a tie), with the "balanced mode" overrides:
 * Rage below its minimum -> RAGE, otherwise Random below its minimum -> RANDOM.
 * @param {StoneModel} model
 * @param {Assumptions} a
 * @param {number} steps        number of steps; the result has steps + 1 rows (like the sheet: 0..300)
 * @param {Ranks} [start]       starting ranks (zeros by default)
 * @returns {{total:number, ranks:Ranks, next:string, gain:number}[]}  next = the stone picked in this state
 */
export function greedySequence(model, a, steps, start = {}) {
  const stones = model.stones;
  const cur = stones.map(st => start[st.key] || 0);
  const curves = stones.map((st, i) => stoneValueCurve(st, cur[i] + steps + 1, a));
  const idx = key => stones.findIndex(st => st.key === key);
  const rage = idx('rage'), random = idx('random');
  const rows = [];
  let total = cur.reduce((s, x) => s + x, 0);
  for (let step = 0; step <= steps; step++) {
    const gains = stones.map((st, i) => (isUnlocked(st, a) ? ratioGain(curves[i][cur[i] + 1], curves[i][cur[i]]) : 0));
    let pick = 0;
    for (let i = 1; i < gains.length; i++) if (gains[i] > gains[pick]) pick = i;
    if (rage >= 0 && isUnlocked(stones[rage], a) && a.rage.balanced && cur[rage] < a.rage.balancedAmount) pick = rage;
    else if (random >= 0 && isUnlocked(stones[random], a) && a.random.balanced && cur[random] < a.random.balancedAmount) pick = random;
    rows.push({ total, ranks: Object.fromEntries(stones.map((st, i) => [st.key, cur[i]])), next: stones[pick].key, gain: gains[pick] });
    cur[pick]++; total++;
  }
  return rows;
}

// Dynamic programming over stones, in "extra rank" coordinates: every stone first gets its minimum, and
// best[e] = the largest product of (1+T) when exactly e more ranks are placed. One table therefore answers every
// total from the sum of the minimums up to `total` (optimalCurve and the joint optimiser reuse it for many budgets).
// The product is computed in the same order as totalValue, so the result is >= any other allocation bit for bit.
function runDp(model, a, total, opts = {}) {
  const stones = model.stones;
  const lo = [], span = [];
  let sumLo = 0;
  for (const st of stones) {
    const l = Math.max(0, (opts.min && opts.min[st.key]) || 0);
    let h = isUnlocked(st, a) ? Math.min(total, opts.max && opts.max[st.key] != null ? opts.max[st.key] : total) : l;
    if (h < l) h = l;
    lo.push(l); span.push(h - l);
    sumLo += l;
  }
  const extra = total - sumLo;
  if (extra < 0) return { stones, lo, sumLo, extra: -1, best: null, choices: [] };
  // g[s][k] = 1 + T_s(lo_s + k), only as far as the stone can actually go
  const g = stones.map((st, s) => {
    if (!countsInTotal(st, a)) return null;
    const cap = Math.min(span[s], extra);
    const curve = stoneValueCurve(st, lo[s] + cap, a), out = new Float64Array(cap + 1);
    for (let k = 0; k <= cap; k++) out[k] = 1 + curve[lo[s] + k];
    return out;
  });
  let prev = new Float64Array(extra + 1).fill(-1);
  prev[0] = 1;
  const choices = [];
  for (let s = 0; s < stones.length; s++) {
    const cur = new Float64Array(extra + 1).fill(-1), choice = new Int32Array(extra + 1).fill(-1);
    const gs = g[s], cap = Math.min(span[s], extra);
    for (let e = 0; e <= extra; e++) {
      const kMax = cap < e ? cap : e;
      let bestV = -1, bestK = -1;
      for (let k = 0; k <= kMax; k++) {
        const p = prev[e - k];
        if (p < 0) continue;
        const v = gs ? p * gs[k] : p;
        if (v > bestV) { bestV = v; bestK = k; }
      }
      cur[e] = bestV; choice[e] = bestK;
    }
    choices.push(choice);
    prev = cur;
  }
  return { stones, lo, sumLo, extra, best: prev, choices };
}

function backtrack(dp, total) {
  let e = total - dp.sumLo;
  if (e < 0 || e > dp.extra || dp.best[e] < 0) return null;
  const value = dp.best[e] - 1;
  const ranks = {};
  for (let s = dp.stones.length - 1; s >= 0; s--) { const k = dp.choices[s][e]; ranks[dp.stones[s].key] = dp.lo[s] + k; e -= k; }
  return { ranks, value };
}

/**
 * The exact optimum: the allocation of `total` ranks that maximises totalValue. Locked stones stay at their minimum.
 * In compat mode Random is not part of the objective (R2), so it only gets its minimum.
 * @param {StoneModel} model
 * @param {Assumptions} a
 * @param {number} total
 * @param {{min?: Ranks, max?: Ranks}} [opts]  rank limits per stone (min = ranks already bought)
 * @returns {Allocation|null} null when the limits cannot be met
 */
export function optimalAllocation(model, a, total, opts = {}) {
  return backtrack(runDp(model, a, total, opts), total);
}

/**
 * The optimum for every total number of ranks 0..maxTotal in one pass (for a chart or a comparison with greedy).
 * @returns {(Allocation|null)[]} index = total number of ranks
 */
export function optimalCurve(model, a, maxTotal, opts = {}) {
  const dp = runDp(model, a, maxTotal, opts);
  return Array.from({ length: maxTotal + 1 }, (_, n) => backtrack(dp, n));
}

const stonesWithUspUnlock = model => model.stones.filter(st => st.unlock && st.unlock.kind === 'upgradeOfTime');
const withUnlocked = (a, key, value) => ({ ...a, unlocked: { ...a.unlocked, [key]: value } });
const currentRanks = (model, ranks) => Object.fromEntries(model.stones.map(st => [st.key, ranks[st.key] || 0]));
const zeroRanks = model => Object.fromEntries(model.stones.map(st => [st.key, 0]));

/** Names of the base skills still missing for something that `requires` them (a.features; a missing field = owned). */
function missingFeatures(model, requires, a) {
  const have = a.features || {};
  return (requires || []).filter(key => have[key] === false)
    .map(key => (model.features && model.features[key] ? model.features[key].name : key));
}
const missingPrerequisites = (model, stone, a) => missingFeatures(model, stone.unlock && stone.unlock.requires, a);
const quoteList = names => names.map(n => `"${n}"`).join(' and ');
const skillWord = names => (names.length > 1 ? 'skills' : 'skill');

/** Ranks that must be kept (current ones) plus the "balanced" priority fill out of `budget` extra ranks. */
function minimumsWithBalanced(model, ranks, assume, budget, respectBalanced) {
  const min = currentRanks(model, ranks);
  if (respectBalanced === false) return min;
  let left = budget;
  const bal = balancedMinimums(assume);
  for (const key of ['rage', 'random']) {
    if (bal[key] == null) continue;
    const take = Math.min(Math.max(0, bal[key] - min[key]), left);
    min[key] += take; left -= take;
  }
  return min;
}

/**
 * The practical question: I have `ranks` and `k` USP to spend now, on stones only. Ranks cannot be taken back
 * without a full reset (Ultra Reset for Divinity Points), so the current ranks are a lower bound. The "balanced"
 * modes work as in the sheet: missing Rage ranks, then Random ranks, come first. The variant with unlocking a stone
 * for USP (Stone of Random: the cost of its Upgrade of Time) is checked too when the budget allows it (R4) and the
 * player owns the skills the unlock depends on (a.features: Stones of Time, Upgrades of Time).
 * When no stone can take the USP the result has feasible = false, an empty plan and an explanation in notes.
 * For the trade-off against the other Upgrades of Time use planSpendJoint.
 * @param {StoneModel} model
 * @param {Ranks} ranks
 * @param {number} k
 * @param {Assumptions} a
 * @param {{respectBalanced?: boolean}} [opts]
 * @returns {{before:number, after:number, gain:number, add:Ranks, ranks:Ranks, unlocks:string[], uspUsed:number,
 *            steps:{stone:string, toRank:number, gain:number}[], next:{stone:string, toRank:number, gain:number}|null,
 *            feasible:boolean, notes:string[], assumptions:Assumptions, unlocked:Record<string,boolean>}}
 *          gain = (1+after)/(1+before) - 1; steps = purchase order; next = the best single rank right now;
 *          assumptions / unlocked = the assumptions the plan was computed with (after a possible unlock)
 */
export function planSpend(model, ranks, k, a, opts = {}) {
  const base = sumRanks(model, ranks);
  const before = totalValue(model, ranks, a);
  const notes = [];
  const solve = (assume, budget, unlocks, unlockCost) => {
    const min = minimumsWithBalanced(model, ranks, assume, budget, opts.respectBalanced);
    const alloc = optimalAllocation(model, assume, base + budget, { min });
    return alloc && { ...alloc, assume, unlocks, uspUsed: budget + unlockCost };
  };
  let best = solve(a, k, [], 0);
  for (const st of stonesWithUspUnlock(model)) {
    if (isUnlocked(st, a) || st.unlock.costUSP > k) continue;
    const missing = missingPrerequisites(model, st, a);
    if (missing.length) {
      notes.push(`Unlocking ${st.name} for ${fmt(st.unlock.costUSP)} USP is not proposed: it needs the ${skillWord(missing)} ${quoteList(missing)} first.`);
      continue;
    }
    const alt = solve(withUnlocked(a, st.key, true), k - st.unlock.costUSP, [st.key], st.unlock.costUSP);
    if (alt && (!best || alt.value > best.value)) best = alt;
  }
  const single = nextRankGains(model, ranks, a).find(r => r.unlocked);
  const next = single ? { stone: single.key, toRank: single.rank + 1, gain: single.gain } : null;
  if (!best) {
    // No stone can take these USP: return an empty plan instead of null so the screen can show the reason.
    notes.unshift(model.stones.some(st => isUnlocked(st, a))
      ? `With these assumptions ${fmt(k)} USP cannot be placed.`
      : `No stone is unlocked, so there is nothing to put ${fmt(k)} USP into.`);
    return {
      before, after: before, gain: 0, add: zeroRanks(model), ranks: currentRanks(model, ranks),
      unlocks: [], uspUsed: 0, steps: [], next, feasible: false, notes, assumptions: a, unlocked: { ...a.unlocked },
    };
  }
  // Purchase order within the chosen allocation: always the largest current gain.
  const cur = currentRanks(model, ranks);
  const m = deriveMultipliers(best.assume), steps = [];
  for (;;) {
    let pick = null, gain = -1;
    for (const st of model.stones) {
      if (cur[st.key] >= best.ranks[st.key]) continue;
      const g = ratioGain(stoneValue(st, cur[st.key] + 1, best.assume, m), stoneValue(st, cur[st.key], best.assume, m));
      if (g > gain) { gain = g; pick = st; }
    }
    if (!pick) break;
    cur[pick.key]++;
    steps.push({ stone: pick.key, toRank: cur[pick.key], gain });
  }
  return {
    before, after: best.value, gain: ratioGain(best.value, before),
    add: Object.fromEntries(model.stones.map(st => [st.key, best.ranks[st.key] - (ranks[st.key] || 0)])),
    ranks: best.ranks, unlocks: best.unlocks, uspUsed: best.uspUsed, steps, next,
    feasible: true, notes, assumptions: best.assume, unlocked: { ...best.assume.unlocked },
  };
}

/**
 * How far the current allocation is from the optimum for the same number of USP in stones, and what a full
 * redistribution would look like (it needs a stone reset). Also computes the variants that change the USP unlock of
 * a stone (R4): giving up Random returns its cost to the pool, unlocking it takes the cost (only when the player
 * owns the required skills, a.features). When no variant is feasible (e.g. every stone locked while there are ranks
 * to place) the result has feasible = false, an empty variants list, optimum = the current allocation and the
 * reason in `reason`. For the version that also re-picks the other Upgrades of Time use distanceFromOptimumJoint.
 * @param {StoneModel} model
 * @param {Ranks} ranks
 * @param {Assumptions} a
 * @param {{extraUsp?: number, respectBalanced?: boolean}} [opts]  extraUsp = additional (unspent) USP to place
 * @returns {{current: Allocation, budget:number, optimum: Allocation & {unlocked:Record<string,boolean>, label:string},
 *            loss:number, delta:Ranks, variants:(Allocation & {unlocked:Record<string,boolean>, label:string, gainOverCurrent:number})[],
 *            feasible:boolean, reason:string, notes:string[]}}
 *          loss = (1+optimum)/(1+current) - 1, i.e. how many % souls moving to the optimum gives
 */
export function distanceFromOptimum(model, ranks, a, opts = {}) {
  const budget = sumRanks(model, ranks) + (opts.extraUsp || 0);
  const current = { ranks: currentRanks(model, ranks), value: totalValue(model, ranks, a) };
  const variants = [], notes = [];
  const consider = (assume, total, label) => {
    if (total < 0) return;
    const alloc = optimalAllocation(model, assume, total, { min: opts.respectBalanced === false ? {} : balancedMinimums(assume, total) });
    if (alloc) variants.push({ ...alloc, unlocked: { ...assume.unlocked }, label, gainOverCurrent: ratioGain(alloc.value, current.value) });
  };
  consider(a, budget, 'same unlocks');
  for (const st of stonesWithUspUnlock(model)) {
    const cost = st.unlock.costUSP;
    if (isUnlocked(st, a)) { consider(withUnlocked(a, st.key, false), budget + cost, `without ${st.name} (+${fmt(cost)} USP to place)`); continue; }
    const missing = missingPrerequisites(model, st, a);
    if (missing.length) notes.push(`The variant with ${st.name} is skipped: it needs the ${skillWord(missing)} ${quoteList(missing)} first.`);
    else consider(withUnlocked(a, st.key, true), budget - cost, `with ${st.name} (-${fmt(cost)} USP for the unlock)`);
  }
  if (!variants.length) {
    const reason = budget < 0 ? 'The number of ranks to place is negative.'
      : model.stones.some(st => isUnlocked(st, a)) ? `With these assumptions ${fmt(budget)} ranks cannot be placed.`
        : `No stone is unlocked, so ${fmt(budget)} ranks cannot be placed.`;
    return {
      current, budget, variants, notes, feasible: false, reason, loss: 0,
      optimum: { ...current, unlocked: { ...a.unlocked }, label: 'current allocation', gainOverCurrent: 0 },
      delta: zeroRanks(model),
    };
  }
  const optimum = variants.reduce((b, v) => (v.value > b.value ? v : b), variants[0]);
  return {
    current, budget, optimum, variants, notes, feasible: true, reason: '',
    loss: ratioGain(optimum.value, current.value),
    delta: Object.fromEntries(model.stones.map(st => [st.key, optimum.ranks[st.key] - current.ranks[st.key]])),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// 6. Upgrades of Time: valuation and joint optimisation with stone ranks
// ---------------------------------------------------------------------------------------------------------------
//
// Stones and Upgrades of Time are paid from the same USP pool, so buying an upgrade means fewer stone ranks.
// In the game [CODE UpgradeOfTimeButton.ActivateUpgrade / UpgradeOfTime.Deactivate / UltraSlayerPoints.USPAvailable]
// an active upgrade RESERVES its cost inside the unspent balance: activating needs that many spendable USP,
// switching it off is free and releases them, and Stone of Random cannot be switched off while its stone holds USP.
// For the optimiser this is the same as "pay the cost, get it back on switching off", which is what it does:
// the budget is always the SPENDABLE amount (balance minus reservations), see resolveStones().usp.
// UNIT: the value of an upgrade is the same unit as a stone's "Total souls %": a multiplier on souls as a fraction
// (0.55 = x1.55). The joint value of a state is
//     (1 + totalValue(stones)) * product over active 'factor' upgrades of (1 + value) - 1.
//
// HOW EACH KIND IS VALUED (status says how much to trust the number):
//   kind 'stoneUnlock' (Stone of Random)   status 'model'. The upgrade itself is worth 0; it lets ranks be placed
//       in the stone, whose value comes from the stone model. The optimiser switches assumptions.unlocked[stone].
//       [CODE StoneOfTime.HasRequirements: the stone counts exactly while this upgrade is active.]
//   kind 'flag' (Silent Predator)          status 'model'. [CODE: one more x1.95 entry of the offline-coins list.]
//       It is an input of the sheet ('START HERE'!C106). The optimiser switches
//       assumptions.offlineCps.silentPredator, so its value is the change of the stones' coins -> souls terms and
//       depends on the ranks.
//   kind 'factor', by effect:
//     "Increase Souls" (Soul Chronology)   status 'data', CONFIRMED BY THE GAME CODE. Activating an Upgrade of Time
//       marks its Upgrade as bought, so the effect goes through the normal bonus routine: IncreaseSouls 55 is one
//       more entry of the souls bonus list, and that list is combined by product. value = effect / 100: a x1.55
//       factor on all souls.
//     "Increase CPS" (Accelerated Efficiency)  status 'model'. [CODE: one more x1.45 entry of the CpS bonus list.]
//       Its worth in souls is the sheet's heuristic: the same effect as Stone of Hope's CpS bonus, priced with the
//       coins -> souls term of Hope taken alone:
//       value = (c * J * ((1 - offline) + offline * offlineCpS))^0.928, c = effect / 100, J = Joey's Amulet factor;
//       0 without Joey's Amulet.
//     Chain Lightning                      status 'model', an ESTIMATE (the mechanic was not recovered from the
//       code). A reward chest in the Chest Hunt has a 20% chance to open one more reward chest, taken as +20% Chest
//       Hunt rewards: value = chestHunt share * 20%. It ignores chained bolts and running out of chests, and the
//       share also covers Grapple Run and Ascending Heights.
//     anything else                        status 'unvalued', value 0: no soul effect. [CODE: Enemy Splitter doubles
//       kill-quest progress, DNA Manipulation keeps enemy evolutions across ascensions, Rubies of Ascendants adds
//       60 points of Ruby chance (coins only).] No number is invented; the optimiser never buys such an upgrade
//       unless the player gives it a manual value or forces it.
//   status 'manual': assumptions.upgradesOfTime.manual[key or id] overrides the value of a 'factor' upgrade.
// Every result also says whether the EFFECT is confirmed by the game code (`confirmed`) and where the soul VALUE
// comes from (`source`: 'game code', 'sheet model', 'estimate', 'player' or null).

// What the game code says about the upgrades without a soul value (by UpgradeOfTime id).
const UNVALUED_UPGRADE_EFFECTS = {
  '48o7u52lmscrl0wfna1c': 'Game code: enemies you kill count twice towards kill quests (Enemy Splitter).',
  i4elznfwchcmftu0puje: 'Game code: enemy evolution upgrades stay bought across ascensions (DNA Manipulation).',
  jiqx1ymaxf3lo4b1ach1: 'Game code: +60 points of Ruby chance, added to the other Ruby chance bonuses; coins only (Rubies of Ascendants).',
};

/** Keys (or ids) listed in assumptions.upgradesOfTime[list], as a set of upgrade keys. */
function listedUpgrades(model, a, list) {
  const raw = (a.upgradesOfTime && a.upgradesOfTime[list]) || [];
  return new Set(model.upgradesOfTime.filter(u => raw.includes(u.key) || raw.includes(u.id)).map(u => u.key));
}

function isUpgradeActive(u, a) {
  if (u.kind === 'stoneUnlock') return !!(a.unlocked && a.unlocked[u.stone]);
  if (u.kind === 'flag') return !!getPath(a, u.flagPath);
  return !!(a.upgradesOfTime && a.upgradesOfTime.active && a.upgradesOfTime.active[u.key]);
}

/**
 * Keys of the Upgrades of Time that are active under the given assumptions. Stone of Random follows
 * unlocked.random, Silent Predator follows offlineCps.silentPredator, the others upgradesOfTime.active.
 * @returns {string[]}
 */
export function activeUpgradeKeys(model, a) {
  return model.upgradesOfTime.filter(u => isUpgradeActive(u, a)).map(u => u.key);
}

/**
 * A copy of the assumptions in which exactly the given Upgrades of Time are active (the stone unlock and the sheet
 * flag are switched with them). The input object is not modified.
 * @param {StoneModel} model
 * @param {Assumptions} a
 * @param {Iterable<string>} keys  upgrade keys (or ids)
 * @returns {Assumptions}
 */
export function withUpgradesOfTime(model, a, keys) {
  const wanted = new Set(keys);
  const out = { ...a, unlocked: { ...a.unlocked }, upgradesOfTime: { manual: {}, include: [], exclude: [], ...(a.upgradesOfTime || {}), active: {} } };
  for (const u of model.upgradesOfTime) {
    const on = wanted.has(u.key) || wanted.has(u.id);
    out.upgradesOfTime.active[u.key] = on;
    if (u.kind === 'stoneUnlock') out.unlocked[u.stone] = on;
    else if (u.kind === 'flag') {
      const [group, field] = u.flagPath.split('.');
      out[group] = { ...out[group], [field]: on };
    }
  }
  return out;
}

/** Value, status and rule of one upgrade taken alone (see the block comment above). value null = depends on ranks. */
function upgradeFactor(u, a, m) {
  if (u.kind === 'stoneUnlock') {
    return { value: 0, status: 'model', confirmed: true, source: 'sheet model', rule: 'Unlocks the stone (game code: the stone only counts while this upgrade is active). Worth nothing by itself: its value is the value of the ranks placed in the stone (stone model).' };
  }
  if (u.kind === 'flag') {
    const factor = fmt(SHEET_UPGRADE_FACTORS[u.flagPath.split('.')[1]] ?? 1);
    return { value: null, status: 'model', confirmed: true, source: 'sheet model', rule: `Game code: a x${factor} factor on offline coins. It only reaches souls through the coins -> souls terms of the stones (sheet input "${SHEET_FLAG_SOURCES[u.flagPath].label}", Joey's Amulet), so the value depends on the stone ranks.` };
  }
  const manual = a.upgradesOfTime && a.upgradesOfTime.manual ? a.upgradesOfTime.manual[u.key] ?? a.upgradesOfTime.manual[u.id] : undefined;
  if (typeof manual === 'number' && Number.isFinite(manual)) {
    return { value: manual, status: 'manual', confirmed: false, source: 'player', rule: 'Manual value set by the player (fraction of souls), applied as its own multiplier.' };
  }
  if (u.benefitId === BENEFIT_ID.souls && u.benefitValue != null) {
    return { value: u.benefitValue / 100, status: 'data', confirmed: true, source: 'game code', rule: `+${fmt(u.benefitValue)}% Souls from the game data; confirmed in the game code: it is one more entry of the souls bonus list, which is combined by product, so it is a x${fmt(1 + u.benefitValue / 100)} factor on all souls.` };
  }
  if (u.benefitId === BENEFIT_ID.cps && u.benefitValue != null) {
    const c = u.benefitValue / 100, of = a.shares.offline;
    const coins = c * m.joey * (1 - of) + c * m.joey * m.active.offlineCps * of;
    return { value: a.joeysAmulet ? coins ** JOEY_DIMINISHING_EXPONENT : 0, status: 'model', confirmed: true, source: 'sheet model', rule: `Game code: a x${fmt(1 + c)} factor on CpS. Its worth in souls is the sheet's heuristic, the coins -> souls term of Stone of Hope's CpS bonus: (c x J x ((1 - offline) + offline x offline CpS))^${JOEY_DIMINISHING_EXPONENT}. Zero without Joey's Amulet.` };
  }
  if (u.id === CHAIN_LIGHTNING_UOT_ID && u.benefitValue != null) {
    return { value: a.shares.chestHunt * u.benefitValue / 100, status: 'model', confirmed: false, source: 'estimate', rule: `Estimate: Chest Hunt share x ${fmt(u.benefitValue)}%. Each reward chest has a ${fmt(u.benefitValue)}% chance to open one more, taken as +${fmt(u.benefitValue)}% Chest Hunt rewards (no chained bolts; the share also covers Grapple Run and Ascending Heights). The mechanic itself was not read from the game code.` };
  }
  const known = UNVALUED_UPGRADE_EFFECTS[u.id];
  return { value: 0, status: 'unvalued', confirmed: !!known, source: null, rule: `${known ? known + ' ' : ''}No soul effect the model can price. It is never bought automatically: set a manual value or force it in the assumptions.` };
}

/**
 * Joint souls value of stone ranks plus the active Upgrades of Time: (1 + totalValue) * product of (1 + value) of
 * the active 'factor' upgrades - 1. Stone unlocks and sheet flags act through the stone model itself.
 * With no 'factor' upgrade active this equals totalValue.
 * @param {StoneModel} model
 * @param {Ranks} ranks
 * @param {Assumptions} a  its active set is read with activeUpgradeKeys
 */
export function jointValue(model, ranks, a) {
  const m = deriveMultipliers(a);
  let v = 1 + totalValue(model, ranks, a);
  for (const u of model.upgradesOfTime) if (u.kind === 'factor' && isUpgradeActive(u, a)) v *= 1 + upgradeFactor(u, a, m).value;
  return v - 1;
}

/**
 * Every Upgrade of Time with its soul value under the given assumptions, in the same unit as stones
 * (fraction, 0.55 = +55% souls).
 * @param {object} game
 * @param {object|null} save   when given: `active` / `known` come from the save and rank-dependent values use the
 *                             player's ranks; without it they come from the assumptions and zero ranks
 * @param {Assumptions} a
 * @returns {{id:string, key:string, name:string, uspCost:number, active:boolean, known:boolean, effect:string,
 *            description:string, value:number, valuePerUsp:number, status:'data'|'model'|'manual'|'unvalued',
 *            rule:string, kind:'stoneUnlock'|'flag'|'factor', stone:string|null, stoneValue:number|null,
 *            requires:string[], missing:string[], available:boolean, forced:'include'|'exclude'|null,
 *            excludeNeedsRepick:boolean, confirmed:boolean, source:string|null}[]}
 *          confirmed = the effect itself is settled by the game code; source = where the soul value comes from
 *          ('game code', 'sheet model', 'estimate', 'player', or null for an unvalued upgrade)
 *          value: for kind 'flag' the gain of switching it on at the current ranks; for 'stoneUnlock' 0 (stoneValue
 *          holds what the stone's current ranks are worth); requires / missing = names of the skills it needs /
 *          still lacks; available = can be active (already is, or nothing is missing);
 *          excludeNeedsRepick = it is excluded but active: planSpendJoint only drops it in mode 'repick'
 */
export function upgradeOfTimeValues(game, save, a) {
  const model = buildStoneModel(game);
  const ranks = save ? resolveStones(game, save).ranks : zeroRanks(model);
  const m = deriveMultipliers(a);
  const include = listedUpgrades(model, a, 'include'), exclude = listedUpgrades(model, a, 'exclude');
  const activeKeys = new Set(activeUpgradeKeys(model, a));
  return model.upgradesOfTime.map(u => {
    const f = upgradeFactor(u, a, m);
    let value = f.value, stoneWorth = null;
    if (u.kind === 'flag') {
      const on = new Set(activeKeys), off = new Set(activeKeys);
      on.add(u.key); off.delete(u.key);
      value = ratioGain(totalValue(model, ranks, withUpgradesOfTime(model, a, on)), totalValue(model, ranks, withUpgradesOfTime(model, a, off)));
    }
    if (u.kind === 'stoneUnlock' && model.byKey[u.stone]) stoneWorth = stoneValue(model.byKey[u.stone], ranks[u.stone] || 0, a, m);
    const active = save ? save.int.get(u.id) === 1 : activeKeys.has(u.key);
    const missing = missingFeatures(model, u.requires, a);
    return {
      id: u.id, key: u.key, name: u.name, uspCost: u.uspCost, active, known: save ? save.int.has(u.id) : active,
      effect: u.effect || u.description, description: u.description, value, valuePerUsp: u.uspCost > 0 ? value / u.uspCost : 0,
      status: f.status, rule: f.rule, confirmed: !!f.confirmed, source: f.source ?? null, kind: u.kind, stone: u.stone, stoneValue: stoneWorth,
      requires: u.requires.map(k => (model.features[k] ? model.features[k].name : k)), missing, available: active || !missing.length,
      forced: include.has(u.key) ? 'include' : exclude.has(u.key) ? 'exclude' : null,
      excludeNeedsRepick: active && exclude.has(u.key) && !include.has(u.key),
    };
  });
}

/**
 * Core of the joint optimiser: enumerates sets of active Upgrades of Time (there are only nine) and reads the exact
 * stone optimum for the USP that remain from a shared DP table. One table is built per combination of
 * stone-affecting switches (stone unlock, sheet flag) and minimum ranks, and it holds the optimum for EVERY stone
 * budget up to the largest one, so the upgrade subsets, the "must buy" alternatives and the break-even searches
 * cost one backtrack each. Subsets that do not fit the budget are rejected before any stone work.
 * @param {StoneModel} model
 * @param {Assumptions} a
 * @param {object} cfg
 * @param {Ranks} cfg.ranks              ranks that must be kept (zeros for a full reset)
 * @param {number} cfg.budget            USP to spend on new upgrades and extra ranks, before refunds
 * @param {Set<string>} cfg.paid         upgrade keys whose cost is already paid (dropping one refunds it)
 * @param {boolean} cfg.allowDrop        false = every paid upgrade stays
 * @param {Set<string>} [cfg.mustKeep]   paid upgrades that cannot be dropped (Random with ranks and no reset)
 * @param {boolean} cfg.fromZero         true = ranks are re-placed from zero (balanced minimums only)
 * @param {boolean} [cfg.respectBalanced]
 */
function jointSolver(model, a, cfg) {
  const ups = model.upgradesOfTime;
  const byKey = Object.fromEntries(ups.map(u => [u.key, u]));
  const baseM = deriveMultipliers(a);
  const include = listedUpgrades(model, a, 'include'), exclude = listedUpgrades(model, a, 'exclude');
  for (const key of include) exclude.delete(key); // include wins when an upgrade is in both lists
  const mustKeep = cfg.mustKeep || new Set();
  const base = cfg.fromZero ? 0 : sumRanks(model, cfg.ranks);
  // The largest stone budget any set can have: everything droppable dropped, nothing bought.
  const maxRefund = cfg.allowDrop ? ups.reduce((s, u) => s + (cfg.paid.has(u.key) && !mustKeep.has(u.key) ? u.uspCost : 0), 0) : 0;
  const maxStoneBudget = cfg.budget + maxRefund;
  const switches = ups.filter(u => u.kind !== 'factor');
  const tables = new Map(), candidates = new Map();
  const notes = [];

  /** 'in' = must be active, 'out' = must not be, 'free' = the optimiser decides. */
  function classify(u, extraIn, extraOut) {
    const paid = cfg.paid.has(u.key);
    if (paid && (!cfg.allowDrop || mustKeep.has(u.key))) return 'in';
    if (extraOut === u.key) return 'out';
    const available = paid || !missingFeatures(model, u.requires, a).length;
    if (!available) return 'out';
    if (include.has(u.key) || extraIn === u.key) return 'in';
    if (exclude.has(u.key)) return 'out';
    // A switch that cannot change any value is never worth a subset: the sheet flag only acts through the
    // coins -> souls terms (Joey's Amulet), a stone unlock only through a stone the engine can value.
    if (u.kind === 'flag') return a.joeysAmulet ? 'free' : 'out';
    if (u.kind === 'stoneUnlock') return model.byKey[u.stone] && model.byKey[u.stone].modelled ? 'free' : 'out';
    const f = upgradeFactor(u, a, baseM);
    return f.status !== 'unvalued' && f.value > 0 ? 'free' : 'out';
  }

  /** Stone optimum for a set of switches and a stone budget, from the shared table. */
  function stoneOptimum(assume, switchSig, stoneBudget) {
    const min = cfg.fromZero
      ? (cfg.respectBalanced === false ? {} : balancedMinimums(assume, stoneBudget))
      : minimumsWithBalanced(model, cfg.ranks, assume, stoneBudget, cfg.respectBalanced);
    const key = switchSig + '|' + model.stones.map(st => min[st.key] || 0).join(',');
    let dp = tables.get(key);
    if (!dp) {
      // A stone that holds ranks cannot be locked again without a reset.
      const stranded = !cfg.fromZero && model.stones.some(st => (cfg.ranks[st.key] || 0) > 0 && !isUnlocked(st, assume) && isUnlocked(st, a));
      dp = stranded ? { stranded: true } : runDp(model, assume, base + maxStoneBudget, { min });
      tables.set(key, dp);
    }
    return dp.stranded ? null : backtrack(dp, base + stoneBudget);
  }

  /** Value of one final set T of active upgrades, or null when it does not fit the budget or the stones. */
  function evaluate(T) {
    let costNew = 0, refund = 0, id = '';
    for (const u of ups) {
      const on = T.has(u.key), paid = cfg.paid.has(u.key);
      id += on ? '1' : '0';
      if (on && !paid) costNew += u.uspCost;
      if (!on && paid) refund += u.uspCost;
    }
    const stoneBudget = cfg.budget - costNew + refund;
    if (stoneBudget < 0) return null;
    if (candidates.has(id)) return candidates.get(id);
    const assume = withUpgradesOfTime(model, a, T);
    const alloc = stoneOptimum(assume, switches.map(u => (T.has(u.key) ? 1 : 0)).join(''), stoneBudget);
    let cand = null;
    if (alloc) {
      const m = deriveMultipliers(assume), factors = {};
      let v = 1 + alloc.value;
      for (const u of ups) {
        if (u.kind !== 'factor' || !T.has(u.key)) continue;
        factors[u.key] = upgradeFactor(u, assume, m).value;
        v *= 1 + factors[u.key];
      }
      cand = { keys: ups.filter(u => T.has(u.key)).map(u => u.key), ranks: alloc.ranks, value: v - 1, assume, costNew, refund, stoneBudget, factors };
    }
    candidates.set(id, cand);
    return cand;
  }

  /** Best set; extraIn forces one more upgrade in, extraOut forces one out (alternatives and break-even). */
  function search(extraIn = null, extraOut = null) {
    const fixedIn = [], free = [];
    let fixedCost = 0;
    for (const u of ups) {
      const c = classify(u, extraIn, extraOut);
      if (c === 'in') { fixedIn.push(u.key); if (!cfg.paid.has(u.key)) fixedCost += u.uspCost; }
      else if (c === 'free') free.push(u.key);
    }
    // Free upgrades that are not paid for and can never fit next to the forced ones are dropped up front.
    const usable = free.filter(key => cfg.paid.has(key) || fixedCost + byKey[key].uspCost <= maxStoneBudget);
    // Smaller sets first, so that ties are won by the plan that buys less.
    const masks = Array.from({ length: 1 << usable.length }, (_, i) => i)
      .sort((x, y) => popcount(x) - popcount(y) || x - y);
    let best = null;
    const all = [];
    for (const mask of masks) {
      const T = new Set(fixedIn);
      usable.forEach((key, i) => { if (mask & (1 << i)) T.add(key); });
      const cand = evaluate(T);
      if (!cand) continue;
      all.push(cand);
      if (!best || cand.value > best.value) best = cand;
    }
    return { best, all, fixedIn, free: usable };
  }

  // Forced upgrades that cannot be honoured are reported instead of silently making everything infeasible.
  for (const key of include) {
    const u = byKey[key];
    if (cfg.paid.has(key)) continue;
    const missing = missingFeatures(model, u.requires, a);
    if (missing.length) notes.push(`${u.name} cannot be forced in: it needs the ${skillWord(missing)} ${quoteList(missing)} first.`);
  }
  return { evaluate, search, classify, notes, include, exclude, byKey, mustKeep };
}

const popcount = x => { let n = 0; for (let v = x; v; v >>= 1) n += v & 1; return n; };

/** Short description of an upgrade for plan results. */
function upgradeBrief(u, a, m) {
  const f = upgradeFactor(u, a, m);
  return { id: u.id, key: u.key, name: u.name, uspCost: u.uspCost, kind: u.kind, stone: u.stone, value: f.value, status: f.status };
}

/**
 * Purchase order for a joint plan: at every step the action with the largest soul gain per USP. An upgrade that
 * unlocks a stone is scored together with the ranks planned for that stone (alone it is worth nothing).
 * Upgrades that are dropped come first (they free the USP the rest is bought with).
 * A rank only changes its own stone's factor, so its gain is read from that stone's curve; the full joint value is
 * only recomputed for upgrade steps.
 */
function jointPurchaseOrder(model, ranks, a, before, cand) {
  const byKey = Object.fromEntries(model.upgradesOfTime.map(u => [u.key, u]));
  const steps = [];
  const cur = currentRanks(model, ranks);
  const set = new Set(before);
  let assume, m, memo;
  const refresh = () => { assume = withUpgradesOfTime(model, a, set); m = deriveMultipliers(assume); memo = model.stones.map(() => new Map()); };
  const stoneAt = (i, rank) => {
    let v = memo[i].get(rank);
    if (v === undefined) { const st = model.stones[i]; v = countsInTotal(st, assume) ? stoneValue(st, rank, assume, m) : 0; memo[i].set(rank, v); }
    return v;
  };
  const valueWith = (set2, ranks2) => jointValue(model, ranks2, withUpgradesOfTime(model, a, set2));
  refresh();
  for (const key of before) {
    if (cand.keys.includes(key)) continue;
    const v0 = jointValue(model, cur, assume);
    set.delete(key);
    refresh();
    const u = byKey[key];
    steps.push({ type: 'drop', upgrade: key, id: u.id, name: u.name, usp: -u.uspCost, gain: ratioGain(jointValue(model, cur, assume), v0), gainPerUsp: null });
  }
  const toBuy = cand.keys.filter(key => !before.includes(key));
  for (;;) {
    let pick = null;
    model.stones.forEach((st, i) => {
      if (cur[st.key] >= cand.ranks[st.key] || !isUnlocked(st, assume)) return;
      const gain = ratioGain(stoneAt(i, cur[st.key] + 1), stoneAt(i, cur[st.key]));
      if (!pick || gain > pick.score) pick = { score: gain, step: { type: 'rank', stone: st.key, toRank: cur[st.key] + 1, usp: 1, gain, gainPerUsp: gain } };
    });
    const pending = toBuy.filter(key => !set.has(key));
    if (pending.length) {
      const v0 = jointValue(model, cur, assume);
      for (const key of pending) {
        const u = byKey[key];
        const set2 = new Set(set).add(key);
        const gain = ratioGain(valueWith(set2, cur), v0);
        let score = u.uspCost > 0 ? gain / u.uspCost : gain;
        if (u.kind === 'stoneUnlock') {
          const planned = Math.max(0, cand.ranks[u.stone] - cur[u.stone]);
          score = ratioGain(valueWith(set2, { ...cur, [u.stone]: cand.ranks[u.stone] }), v0) / (u.uspCost + planned);
        }
        if (!pick || score > pick.score) pick = { score, step: { type: 'upgrade', upgrade: key, id: u.id, name: u.name, usp: u.uspCost, gain, gainPerUsp: score } };
      }
    }
    if (!pick) break;
    if (pick.step.type === 'rank') cur[pick.step.stone]++;
    else { set.add(pick.step.upgrade); refresh(); }
    steps.push(pick.step);
  }
  return steps;
}

/**
 * Joint plan: `k` USP to spend now on stone ranks AND Upgrades of Time together. Enumerates the sets of upgrades,
 * runs the exact stone optimisation on the USP that remain and returns the best combination.
 *
 * mode 'keep' (default): upgrades that are active stay active (their USP are sunk); we only buy.
 * mode 'repick': active upgrades may also be switched off for a refund of their USP (the game allows it, except for
 *   Stone of Random while the stone holds ranks). Upgrades without a soul value are then dropped unless forced.
 * Ranks are never lowered (that needs Ultra Reset; see distanceFromOptimumJoint). Forcing: put upgrade keys or ids
 * in assumptions.upgradesOfTime.include / exclude; give unvalued upgrades a value in .manual.
 *
 * @param {StoneModel} model
 * @param {Ranks} ranks
 * @param {number} k
 * @param {Assumptions} a   the active set is read with activeUpgradeKeys(model, a)
 * @param {{mode?: 'keep'|'repick', respectBalanced?: boolean}} [opts]
 * @returns {{mode:string, before:number, after:number, gain:number, ranks:Ranks, add:Ranks,
 *            upgrades:object[], dropped:object[], active:string[], unlocks:string[], uspUsed:number,
 *            uspRefunded:number, steps:object[], alternatives:{stonesOnly:object|null, mustBuy:object[]},
 *            feasible:boolean, notes:string[], assumptions:Assumptions, unlocked:Record<string,boolean>}}
 *   before / after: jointValue now and after the plan; gain = (1+after)/(1+before) - 1
 *   upgrades: upgrades to buy [{id, key, name, uspCost, kind, stone, value, status, breakEven}]; dropped: upgrades to
 *          switch off. breakEven (only for a bought upgrade with a 'data' or 'model' value, else null) = the soul
 *          value below which the upgrade would leave the best plan for this budget: the best plan with it wins while
 *          (1 + its value) > (1 + best value without it) / (1 + best value with it, the upgrade itself not counted).
 *          It is exact (no search), and the matching sentence is added to notes.
 *   active: keys active after the plan; unlocks: stone keys unlocked by the plan
 *   uspUsed: USP spent on new upgrades and ranks (= k + uspRefunded)
 *   steps: purchase order by gain per USP [{type:'drop'|'upgrade'|'rank', usp, gain, gainPerUsp, stone?, toRank?,
 *          upgrade?, id?, name?}]
 *   alternatives.stonesOnly: best plan that buys no upgrade at all; alternatives.mustBuy: for every inactive
 *          upgrade the best plan that buys it [{upgrade, feasible, reason, after, gain, gainVsBest, ranks, add,
 *          upgrades:[keys], dropped:[keys]}]; gainVsBest = (1+after)/(1+best after) - 1 (<= 0: what insisting costs)
 *   assumptions / unlocked: the assumptions after the plan (pass them to jointValue or totalValue)
 */
export function planSpendJoint(model, ranks, k, a, opts = {}) {
  const mode = opts.mode === 'repick' ? 'repick' : 'keep';
  const activeNow = activeUpgradeKeys(model, a);
  const paid = new Set(activeNow);
  const mustKeep = new Set(model.upgradesOfTime.filter(u => u.kind === 'stoneUnlock' && (ranks[u.stone] || 0) > 0).map(u => u.key));
  const solver = jointSolver(model, a, { ranks, budget: k, paid, allowDrop: mode === 'repick', mustKeep, fromZero: false, respectBalanced: opts.respectBalanced });
  const notes = [...solver.notes];
  const before = jointValue(model, ranks, a);
  const baseM = deriveMultipliers(a);
  const single = nextRankGains(model, ranks, a).find(r => r.unlocked);
  const next = single ? { stone: single.key, toRank: single.rank + 1, gain: single.gain } : null;

  const main = solver.search();
  if (!main.best) {
    const forced = [...solver.include].filter(key => !paid.has(key));
    notes.unshift(forced.length
      ? `With ${fmt(k)} USP the forced upgrades (${forced.map(key => solver.byKey[key].name).join(', ')}) cannot be bought.`
      : model.stones.some(st => isUnlocked(st, a)) ? `With these assumptions ${fmt(k)} USP cannot be placed.`
        : `No stone is unlocked, so there is nothing to put ${fmt(k)} USP into.`);
    return {
      mode, before, after: before, gain: 0, ranks: currentRanks(model, ranks), add: zeroRanks(model), upgrades: [], dropped: [],
      active: activeNow, unlocks: [], uspUsed: 0, uspRefunded: 0, steps: [], next, alternatives: { stonesOnly: null, mustBuy: [] },
      feasible: false, notes, assumptions: a, unlocked: { ...a.unlocked },
    };
  }
  const best = main.best;
  const summary = cand => ({
    after: cand.value, gain: ratioGain(cand.value, before), gainVsBest: ratioGain(cand.value, best.value),
    ranks: cand.ranks, add: Object.fromEntries(model.stones.map(st => [st.key, cand.ranks[st.key] - (ranks[st.key] || 0)])),
    upgrades: cand.keys.filter(key => !paid.has(key)), dropped: activeNow.filter(key => !cand.keys.includes(key)),
    uspUsed: cand.costNew + cand.stoneBudget, uspRefunded: cand.refund,
  });

  // Alternatives for the trade-off view.
  const stonesOnlyCand = solver.evaluate(new Set(activeNow));
  const mustBuy = model.upgradesOfTime.filter(u => !paid.has(u.key)).map(u => {
    const brief = upgradeBrief(u, a, baseM);
    const missing = missingFeatures(model, u.requires, a);
    if (missing.length) return { upgrade: brief, feasible: false, reason: `Needs the ${skillWord(missing)} ${quoteList(missing)} first.` };
    const found = main.all.filter(c => c.keys.includes(u.key)).reduce((b, c) => (!b || c.value > b.value ? c : b), null)
      || (solver.exclude.has(u.key) ? null : solver.search(u.key).best);
    if (!found) return { upgrade: brief, feasible: false, reason: solver.exclude.has(u.key) ? 'Excluded in the assumptions.' : `Costs ${fmt(u.uspCost)} USP, more than this budget allows.` };
    return { upgrade: brief, feasible: true, reason: '', ...summary(found) };
  });

  const boughtKeys = best.keys.filter(key => !paid.has(key));
  const droppedKeys = activeNow.filter(key => !best.keys.includes(key));
  // Break-even of every bought upgrade the model itself priced: how low its value may go before the best plan
  // drops it. With-it and without-it optima come from the candidates already evaluated (or one more cached search
  // when the upgrade was forced in).
  const bestM = deriveMultipliers(best.assume);
  const bought = boughtKeys.map(key => {
    const u = solver.byKey[key];
    const brief = { ...upgradeBrief(u, best.assume, bestM), breakEven: null };
    if (u.kind !== 'factor' || (brief.status !== 'data' && brief.status !== 'model')) return brief;
    const withIt = main.all.filter(c => c.keys.includes(key)).reduce((top, c) => Math.max(top, (1 + c.value) / (1 + c.factors[key])), 0);
    let without = main.all.filter(c => !c.keys.includes(key));
    if (!without.length) without = solver.search(null, key).all;
    const withoutIt = without.reduce((top, c) => Math.max(top, 1 + c.value), 0);
    brief.breakEven = withIt > 0 && withoutIt > 0 ? Math.max(0, withoutIt / withIt - 1) : 0;
    notes.push(`${u.name} stays in the best plan as long as it is worth more than ${formatPercent(brief.breakEven, 2, false)} souls (the model values it at ${formatPercent(brief.value, 2, false)}).`);
    return brief;
  });
  // "Never" rules that cannot take effect.
  for (const key of solver.exclude) {
    if (!paid.has(key)) continue;
    const u = solver.byKey[key];
    if (mode === 'keep') notes.push(`${u.name} is active, so excluding it has no effect in 'keep' mode (nothing is switched off); use mode 'repick' to drop it.`);
    else if (solver.mustKeep.has(key)) notes.push(`${u.name} cannot be switched off while its stone holds ranks; that needs a stone reset (Ultra Reset).`);
  }
  const unvaluedDropped = droppedKeys.filter(key => upgradeFactor(solver.byKey[key], a, baseM).status === 'unvalued');
  if (unvaluedDropped.length) {
    notes.push(`Switched off because the model cannot give them a soul value: ${unvaluedDropped.map(key => solver.byKey[key].name).join(', ')}. That does not mean they are useless: force-include them or set a manual value to keep them.`);
  }
  const skipped = model.upgradesOfTime.filter(u => !paid.has(u.key) && !solver.include.has(u.key) && u.kind === 'factor' && upgradeFactor(u, a, baseM).status === 'unvalued');
  if (skipped.length) notes.push(`Not considered (no soul value in the model): ${skipped.map(u => u.name).join(', ')}.`);
  if (a.features && a.features.upgradesOfTime === false) notes.push(`Upgrades of Time cannot be bought without the skill "${model.features.upgradesOfTime ? model.features.upgradesOfTime.name : 'Upgrades of Time'}".`);

  return {
    mode, before, ...summary(best),
    upgrades: bought,
    dropped: droppedKeys.map(key => upgradeBrief(solver.byKey[key], a, baseM)),
    active: best.keys,
    unlocks: model.stones.filter(st => isUnlocked(st, best.assume) && !isUnlocked(st, a)).map(st => st.key),
    steps: jointPurchaseOrder(model, ranks, a, activeNow, best), next,
    alternatives: { stonesOnly: stonesOnlyCand ? summary(stonesOnlyCand) : null, mustBuy },
    feasible: true, notes, assumptions: best.assume, unlocked: { ...best.assume.unlocked },
  };
}

/**
 * Full-reset comparison for stones and Upgrades of Time together: all USP in stones and in active upgrades (plus
 * opts.extraUsp) are re-distributed from zero. Needs Ultra Reset for the stones; upgrades can simply be switched.
 * Variants:
 *   'same Upgrades of Time'                  the active set stays, only stone ranks are re-placed;
 *   'best Upgrades of Time'                  free choice of the set (unvalued upgrades are dropped unless forced);
 *   'best set, keeping unvalued upgrades'    free choice, but the active upgrades the model cannot price stay.
 * @param {StoneModel} model
 * @param {Ranks} ranks
 * @param {Assumptions} a
 * @param {{extraUsp?: number, respectBalanced?: boolean}} [opts]
 * @returns {{current:{ranks:Ranks, value:number, upgrades:string[]}, budget:number, optimum:object, variants:object[],
 *            loss:number, delta:Ranks, upgradesToAdd:string[], upgradesToDrop:string[], feasible:boolean,
 *            reason:string, notes:string[]}}
 *   variant: {label, ranks, value, upgrades:[keys], upgradeNames, added:[keys], dropped:[keys], uspInUpgrades,
 *             uspInStones, unlocked, assumptions, gainOverCurrent}; loss = (1+optimum)/(1+current) - 1
 */
export function distanceFromOptimumJoint(model, ranks, a, opts = {}) {
  const activeNow = activeUpgradeKeys(model, a);
  const byKey = Object.fromEntries(model.upgradesOfTime.map(u => [u.key, u]));
  const inUpgrades = activeNow.reduce((s, key) => s + byKey[key].uspCost, 0);
  const budget = sumRanks(model, ranks) + inUpgrades + (opts.extraUsp || 0);
  const current = { ranks: currentRanks(model, ranks), value: jointValue(model, ranks, a), upgrades: activeNow };
  const baseM = deriveMultipliers(a);
  const cfg = { ranks: zeroRanks(model), budget, paid: new Set(), allowDrop: true, fromZero: true, respectBalanced: opts.respectBalanced };
  const solver = jointSolver(model, a, cfg);
  const notes = [...solver.notes];
  const variants = [];
  const push = (cand, label) => {
    if (!cand) return;
    const sig = cand.keys.join(',') + '|' + model.stones.map(st => cand.ranks[st.key]).join(',');
    if (variants.some(v => v.sig === sig)) return;
    variants.push({
      sig, label, ranks: cand.ranks, value: cand.value, upgrades: cand.keys, upgradeNames: cand.keys.map(key => byKey[key].name),
      added: cand.keys.filter(key => !activeNow.includes(key)), dropped: activeNow.filter(key => !cand.keys.includes(key)),
      uspInUpgrades: cand.costNew, uspInStones: cand.stoneBudget, unlocked: { ...cand.assume.unlocked }, assumptions: cand.assume,
      gainOverCurrent: ratioGain(cand.value, current.value),
    });
  };
  if (budget >= 0) {
    push(solver.evaluate(new Set(activeNow)), 'same Upgrades of Time');
    push(solver.search().best, 'best Upgrades of Time');
    const unvaluedActive = activeNow.filter(key => byKey[key].kind === 'factor' && upgradeFactor(byKey[key], a, baseM).status === 'unvalued' && !solver.exclude.has(key));
    if (unvaluedActive.length) {
      const keepAssume = { ...a, upgradesOfTime: { ...(a.upgradesOfTime || {}), include: [...((a.upgradesOfTime && a.upgradesOfTime.include) || []), ...unvaluedActive] } };
      push(jointSolver(model, keepAssume, cfg).search().best, 'best set, keeping unvalued upgrades');
      notes.push(`"best Upgrades of Time" switches off upgrades the model cannot give a soul value (${unvaluedActive.map(key => byKey[key].name).join(', ')}); that does not mean they are useless.`);
    }
  }
  for (const v of variants) delete v.sig;
  if (!variants.length) {
    const reason = budget < 0 ? 'The number of USP to place is negative.'
      : model.stones.some(st => isUnlocked(st, a)) ? `With these assumptions ${fmt(budget)} USP cannot be placed.`
        : `No stone is unlocked, so ${fmt(budget)} USP cannot be placed.`;
    return {
      current, budget, variants, notes, feasible: false, reason, loss: 0, delta: zeroRanks(model), upgradesToAdd: [], upgradesToDrop: [],
      optimum: { label: 'current allocation', ranks: current.ranks, value: current.value, upgrades: activeNow, upgradeNames: activeNow.map(key => byKey[key].name), added: [], dropped: [], uspInUpgrades: inUpgrades, uspInStones: sumRanks(model, ranks), unlocked: { ...a.unlocked }, assumptions: a, gainOverCurrent: 0 },
    };
  }
  const optimum = variants.reduce((b, v) => (v.value > b.value ? v : b), variants[0]);
  return {
    current, budget, optimum, variants, notes, feasible: true, reason: '',
    loss: ratioGain(optimum.value, current.value),
    delta: Object.fromEntries(model.stones.map(st => [st.key, optimum.ranks[st.key] - current.ranks[st.key]])),
    upgradesToAdd: optimum.added, upgradesToDrop: optimum.dropped,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// 7. Playstyles, strategy comparison and the "is a reset worth it?" decision
// ---------------------------------------------------------------------------------------------------------------

/**
 * Named playstyles expressed in the model's inputs. THESE ARE OUR OWN PRESETS: they come neither from the sheet
 * (except 'sheetDefault', which is the mix stored in it) nor from the game. A style is the share of souls coming
 * from Chest Hunt + minigames, from Rage Mode and from offline kills; the rest is live play with the bow (the sheet
 * has no separate "plain active" source). A preset may also set rage.* / random.* inputs that belong to the style.
 * Balanced-mode minimums are a preference, not a style, so they stay as the player set them.
 * A custom style is simply the player's current assumptions (id 'current' in the results).
 */
export const PLAYSTYLE_PRESETS = [
  { id: 'sheetDefault', title: 'Sheet default', description: 'The mix stored in the community sheet: mostly offline, a good share of Rage Mode.',
    shares: { chestHunt: 0.15, rage: 0.30, offline: 0.45 } },                                   // bow 0.10
  { id: 'active', title: 'Active', description: 'Mostly live play with the bow and Rage Mode, little offline time.',
    shares: { chestHunt: 0.15, rage: 0.35, offline: 0.10 } },                                   // bow 0.40
  { id: 'rage', title: 'Rage-focused', description: 'Most souls come from Rage Mode; its duration is counted as a bonus.',
    shares: { chestHunt: 0.10, rage: 0.60, offline: 0.15 }, rage: { countDuration: true } },    // bow 0.15
  { id: 'offline', title: 'Offline / idle', description: 'The game mostly earns while it is closed.',
    shares: { chestHunt: 0.05, rage: 0.10, offline: 0.80 } },                                   // bow 0.05
  { id: 'minigames', title: 'Minigames / Chest Hunt', description: 'Chest Hunt, Grapple Run and Ascending Heights bring most souls.',
    shares: { chestHunt: 0.60, rage: 0.15, offline: 0.20 } },                                   // bow 0.05
];

/**
 * The assumptions with a playstyle preset applied: only the style fields (shares, and rage / random inputs the
 * preset names) are overridden; everything derived from the save stays. The input is not modified.
 * @param {Assumptions} a
 * @param {{shares:{chestHunt:number, rage:number, offline:number}, rage?:object, random?:object}} preset
 * @returns {Assumptions}
 */
export function applyPlaystyle(a, preset) {
  return { ...a, shares: { ...preset.shares }, rage: { ...a.rage, ...(preset.rage || {}) }, random: { ...a.random, ...(preset.random || {}) } };
}

/** The player's own style first, then the presets. */
function styleList(a, presets) {
  const withBow = sh => ({ ...sh, bow: tidy(1 - sh.chestHunt - sh.rage - sh.offline) });
  return [
    { id: 'current', title: 'Your assumptions', description: 'The playstyle currently set in the assumptions.', shares: withBow(a.shares), assumptions: a },
    ...(presets || PLAYSTYLE_PRESETS).map(p => ({ id: p.id, title: p.title, description: p.description, shares: withBow(p.shares), assumptions: applyPlaystyle(a, p) })),
  ];
}

/** Active upgrades the model cannot price are forced to stay, so that "optimal" never means "drop what we cannot value". */
function keepUnvaluedUpgrades(model, a) {
  const m = deriveMultipliers(a);
  const keys = model.upgradesOfTime.filter(u => u.kind === 'factor' && isUpgradeActive(u, a) && upgradeFactor(u, a, m).status === 'unvalued').map(u => u.key);
  if (!keys.length) return a;
  const cur = a.upgradesOfTime || {};
  return { ...a, upgradesOfTime: { active: {}, manual: {}, exclude: [], ...cur, include: [...(cur.include || []), ...keys] } };
}

/**
 * How well the current allocation fits each playstyle, what the optimum of each style looks like, and how a build
 * made for one style performs when played in another.
 *
 * For every style (the player's assumptions first, then the presets) the save-derived inputs are kept and only the
 * style fields are replaced. All values are jointValue (stones x active Upgrades of Time), as fractions.
 *   stones: the optimum when only stone ranks are re-placed (Upgrades of Time stay; the Random unlock may change);
 *   joint : the optimum when the set of Upgrades of Time is re-picked too. Active upgrades the model cannot price
 *           are kept by default (opts.keepUnvalued = false lets them go).
 * The budget is the USP now placed in stones and active upgrades plus opts.extraUsp (0 by default, so "loss" is
 * pure misallocation; pass the unspent USP to compare against the optimum for everything the player owns).
 *
 * Cross table (per mode): value[play][build] = value of the optimum built for style `build` when the player
 * actually plays style `play`; relative[play][build] = that value against the play style's own optimum (<= 0).
 * The diagonal is therefore the maximum of every row. robust = the build whose worst relative value over all play
 * styles is the best (max-min); currentAllocation = the same numbers for the allocation the player has now.
 *
 * @param {StoneModel} model
 * @param {Ranks} ranks
 * @param {Assumptions} a
 * @param {{presets?: typeof PLAYSTYLE_PRESETS, extraUsp?: number, respectBalanced?: boolean, joint?: boolean, keepUnvalued?: boolean}} [opts]
 * @returns {{budget:{stones:number, upgrades:number, extra:number, total:number}, styles:object[],
 *            cross:{stones:object, joint:object|null}}}
 *   style: {id, title, description, shares:{chestHunt, rage, offline, bow}, assumptions,
 *           current:{ranks, upgrades, value},
 *           stones:{ranks, upgrades, unlocked, value, loss, delta, label, feasible},
 *           joint:{ranks, upgrades, upgradeNames, unlocked, value, loss, delta, added, dropped, label, feasible}|null}
 *          loss = (1 + optimum) / (1 + current) - 1: what moving to that style's optimum would give
 *   cross: {ids, titles, value:number[][], relative:number[][],
 *           robust:{id, title, worstCase, worstStyle, ranks, upgrades},
 *           currentAllocation:{relative:number[], worstCase, worstStyle}}
 */
export function strategyComparison(model, ranks, a, opts = {}) {
  const extra = opts.extraUsp || 0;
  const activeNow = activeUpgradeKeys(model, a);
  const byKey = Object.fromEntries(model.upgradesOfTime.map(u => [u.key, u]));
  const inUpgrades = activeNow.reduce((s, key) => s + byKey[key].uspCost, 0);
  const cur = currentRanks(model, ranks);
  const withJoint = opts.joint !== false;
  const deltaTo = target => Object.fromEntries(model.stones.map(st => [st.key, target[st.key] - cur[st.key]]));

  const styles = styleList(a, opts.presets).map(style => {
    const as = style.assumptions;
    const current = { ranks: cur, upgrades: activeNow, value: jointValue(model, ranks, as) };
    const d = distanceFromOptimum(model, ranks, as, { extraUsp: extra, respectBalanced: opts.respectBalanced });
    const stoneAssume = { ...as, unlocked: d.optimum.unlocked };
    const stoneValueJoint = d.feasible ? jointValue(model, d.optimum.ranks, stoneAssume) : current.value;
    const stones = {
      ranks: d.optimum.ranks, upgrades: activeUpgradeKeys(model, stoneAssume), unlocked: d.optimum.unlocked, value: stoneValueJoint,
      loss: ratioGain(stoneValueJoint, current.value), delta: deltaTo(d.optimum.ranks), label: d.optimum.label, feasible: d.feasible,
    };
    let joint = null;
    if (withJoint) {
      const j = distanceFromOptimumJoint(model, ranks, opts.keepUnvalued === false ? as : keepUnvaluedUpgrades(model, as), { extraUsp: extra, respectBalanced: opts.respectBalanced });
      const o = j.optimum;
      joint = {
        ranks: o.ranks, upgrades: o.upgrades, upgradeNames: o.upgradeNames, unlocked: o.unlocked, value: o.value,
        loss: ratioGain(o.value, current.value), delta: deltaTo(o.ranks), added: o.added, dropped: o.dropped, label: o.label, feasible: j.feasible,
      };
    }
    return { id: style.id, title: style.title, description: style.description, shares: style.shares, assumptions: as, current, stones, joint };
  });

  const crossFor = mode => {
    const valueOf = (build, play) => (mode === 'stones'
      ? jointValue(model, build.ranks, { ...play.assumptions, unlocked: build.unlocked })
      : jointValue(model, build.ranks, withUpgradesOfTime(model, play.assumptions, build.upgrades)));
    const value = styles.map(play => styles.map(build => valueOf(build[mode], play)));
    const relative = value.map((row, i) => row.map(v => ratioGain(v, row[i])));
    const worst = column => column.reduce((w, v, i) => (v < w.worstCase ? { worstCase: v, worstStyle: styles[i].id } : w), { worstCase: Infinity, worstStyle: null });
    let robust = null;
    styles.forEach((build, b) => {
      const w = worst(relative.map(row => row[b]));
      if (!robust || w.worstCase > robust.worstCase) robust = { id: build.id, title: build.title, ...w, ranks: build[mode].ranks, upgrades: build[mode].upgrades };
    });
    const currentRelative = styles.map((play, i) => ratioGain(play.current.value, value[i][i]));
    return { ids: styles.map(st => st.id), titles: styles.map(st => st.title), value, relative, robust, currentAllocation: { relative: currentRelative, ...worst(currentRelative) } };
  };
  return {
    budget: { stones: sumRanks(model, ranks), upgrades: inUpgrades, extra, total: sumRanks(model, ranks) + inUpgrades + extra },
    styles, cross: { stones: crossFor('stones'), joint: withJoint ? crossFor('joint') : null },
  };
}

/**
 * What Ultra Reset does.
 * SOURCE 1, the game code (research/reports/code_formulas.md, read directly: PopupStonesOfTime.GetResetUSPCost,
 * ResetUSPPopup, RefreshResetButton; UpgradeOfTime.Deactivate; DivinitiesManager.CalculateDivinityPointsLeft):
 *   price  = 1 Divinity Point per USP placed in the AVAILABLE stones (stones whose requirement is met);
 *   needs  = unallocated Divinity Points (total minus the cost of the active Divinities) >= price;
 *   effect = the price is deducted from the player's Divinity Points for good; every stone goes to rank 0 and all
 *            their USP return to the unspent balance (a full refund);
 *   button = shown only while the ascension skill Ultra Reset is active; no cooldown and no counter in the code.
 *   Upgrades of Time are NOT part of the reset: each is switched off on its own, for free, which releases its
 *   reserved USP; Stone of Random cannot be switched off while its stone holds USP, which a reset fixes.
 * SOURCE 2, the game's localisation (texts in ultraResetInfo): ascension_upgrade_ultra_reset_description,
 *   popup_stones_of_time_reset_description, popup_cannot_disable_upgrade_of_time_1_description.
 */
export const ULTRA_RESET_RULES = {
  skillId: ULTRA_RESET_SKILL_ID,
  resets: 'stones',
  refund: 'all USP placed in Stones of Time',
  upgradesOfTime: 'not reset; each is switched off separately and for free, except Stone of Random while its stone holds USP',
  currency: 'Divinity Points',
  cost: '1 Divinity Point per USP placed in the available stones, deducted permanently',
  costPerUsp: 1,
  requires: 'unallocated Divinity Points (total minus the cost of active Divinities) of at least the price',
  cooldown: null,
  limit: null,
  source: 'game code',
  sources: ['ascension_upgrade_ultra_reset_description', 'popup_stones_of_time_reset_description', 'popup_cannot_disable_upgrade_of_time_1_description'],
  codeSources: ['PopupStonesOfTime.GetResetUSPCost', 'PopupStonesOfTime.ResetUSPPopup', 'PopupStonesOfTime.RefreshResetButton', 'UpgradeOfTime.Deactivate', 'DivinitiesManager.CalculateDivinityPointsLeft'],
};

/** [CODE PopupStonesOfTime.GetResetUSPCost] Divinity Points charged per USP sitting in an available stone. */
export const RESET_DP_PER_USP = 1;
// What else Divinity Points pay for, to put the reset price in proportion (no exchange rate is implied):
/** [CODE DivinitiesManager.ResetDivinities, scene field] resetting all Divinities costs this many Divinity Points. */
export const DIVINITY_RESET_COST_DP = 20;
/** [CODE smithy upgrade] an Armory item upgrade from level L costs 80 + 20 x L Divinity Points (plus materials). */
export const ARMORY_UPGRADE_DP_BASE = 80;
export const ARMORY_UPGRADE_DP_PER_LEVEL = 20;

/**
 * Price of an Ultra Reset in Divinity Points: the USP placed in the stones that are available (unlocked).
 * @param {StoneModel} model
 * @param {Ranks} ranks
 * @param {Assumptions} a
 */
export function ultraResetCost(model, ranks, a) {
  return RESET_DP_PER_USP * model.stones.reduce((s, st) => s + (isUnlocked(st, a) ? ranks[st.key] || 0 : 0), 0);
}

/**
 * ULTRA_RESET_RULES together with the texts as they are in this data pack (rich-text tags removed).
 * @param {object} game
 * @returns {typeof ULTRA_RESET_RULES & {skillName:string, skillCostSP:number|null, texts:Record<string,string>}}
 */
export function ultraResetInfo(game) {
  const skill = game.get(ULTRA_RESET_SKILL_ID);
  const clean = text => String(text || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  return {
    ...ULTRA_RESET_RULES, skillName: skill ? game.label(skill) : 'Ultra Reset', skillCostSP: skill ? num(skill.cost, null) : null,
    texts: Object.fromEntries(ULTRA_RESET_RULES.sources.map(key => [key, clean(game.loc(key))])),
  };
}

// Thresholds of the reset verdict. THEY ARE OUR JUDGEMENT, not game facts: a reset costs Divinity Points, which
// also activate Divinities and pay for Armory upgrades, and the model itself is a heuristic, so small modelled
// gains are not worth acting on.
/** Below this gain (fraction of souls) a reset is not worth it, whatever it costs. */
export const RESET_GAIN_NEGLIGIBLE = 0.01;
/** From this gain on a reset is clearly worth its price. */
export const RESET_GAIN_CLEAR = 0.05;
/** The catch-up search stops after this many additional USP. */
export const RESET_CATCH_UP_LIMIT = 100;

/** Smallest n >= 0 with valueAt(n) >= target (valueAt is non-decreasing); null when it is not reached within the limit. */
function catchUpUsp(valueAt, target, limit) {
  const reached = v => v >= target * (1 - 1e-12) - 1e-15;
  if (reached(valueAt(0))) return 0;
  let lo = 0, hi = 1;
  while (hi <= limit && !reached(valueAt(hi))) { lo = hi; hi *= 2; }
  if (hi > limit) { if (!reached(valueAt(limit))) return null; hi = limit; }
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (reached(valueAt(mid))) hi = mid; else lo = mid; }
  return hi;
}

/**
 * Is resetting the stones worth it? For the player's assumptions and for every playstyle preset this compares
 *   "no reset": the best that can be done by just spending the spendable USP on top of the current ranks, with
 *   "reset"   : Ultra Reset, then placing all stone USP (and the spendable ones) from zero,
 * so `resetGain` is what the reset really adds on top of spending the new points. Both are computed twice:
 *   stones: only stone ranks move (the reset may also give up or take the Random unlock);
 *   joint : Upgrades of Time are re-picked as well. They can be switched without a reset (see ULTRA_RESET_RULES),
 *           so the no-reset side uses planSpendJoint in 'repick' mode; active upgrades the model cannot price are
 *           kept on both sides.
 * catchUpUsp = how many MORE USP, spent the no-reset way, reach the value the reset gives now ("it fixes itself in
 * N more USP"); null when that takes more than RESET_CATCH_UP_LIMIT.
 *
 * Price: by the game code a reset costs 1 Divinity Point per USP in the available stones (ultraResetCost), taken
 * from the unallocated Divinity Points and gone for good. `affordable` compares the price with opts.divinityPoints
 * (the UNALLOCATED amount, resolveStones().reset.divinityPointsLeft); it is null when that is not given.
 * Affordability is reported separately and never changes worthIt.
 *
 * Verdict (basis: joint when computed, else stones; thresholds are the RESET_GAIN_* constants, our judgement):
 *   gain < RESET_GAIN_NEGLIGIBLE   -> worthIt false
 *   Ultra Reset not owned          -> 'depends' (the skill has to be bought first)
 *   gain >= RESET_GAIN_CLEAR       -> true
 *   otherwise                      -> 'depends' (a moderate gain: weigh it against what else the Divinity Points buy)
 * No exchange rate between Divinity Points and souls is assumed; the reasons state the price next to the player's
 * Divinity Points and what else they pay for.
 *
 * @param {StoneModel} model
 * @param {Ranks} ranks
 * @param {Assumptions} a
 * @param {object} [opts]
 * @param {number} [opts.unspent=0]            USP that can be spent now (resolveStones().usp.spendable)
 * @param {number|null} [opts.resetCost]       price in Divinity Points; default ultraResetCost(model, ranks, a)
 * @param {number|null} [opts.divinityPoints]  the player's unallocated Divinity Points
 * @param {boolean} [opts.resetAvailable=true] whether the Ultra Reset skill is owned
 * @param {number|null} [opts.totalUsp]        all USP the player has, to price the catch-up in SP
 * @param {typeof PLAYSTYLE_PRESETS} [opts.presets]  pass [] to get the player's own style only
 * @param {boolean} [opts.joint=true]  @param {boolean} [opts.catchUp=true]  @param {boolean} [opts.respectBalanced]
 * @returns {{rules: typeof ULTRA_RESET_RULES, unspent:number, resetCost:number, divinityPoints:number|null,
 *            affordable:boolean|null, divinityPointsContext:object,
 *            thresholds:{negligible:number, clear:number, catchUpLimit:number}, styles:object[], current:object}}
 *   divinityPointsContext: {price, unallocated, shortfall, costPerUsp, divinityResetCost, armoryUpgradeBase,
 *                           armoryUpgradePerLevel, text}
 *   style: {id, title, description, shares, now, stones: Case, joint: Case|null,
 *           verdict:{worthIt:true|false|'depends', affordable:boolean|null, price:number, basis:'joint'|'stones',
 *                    gain, catchUpUsp, reasons:string[]}}
 *   Case: {noReset:{value, gain, ranks, add, upgrades}, reset:{value, gain, ranks, delta, upgrades, label},
 *          resetGain, catchUpUsp, catchUpSP}; gains of noReset / reset are against `now`
 *   joint.noResetDroppingUnvalued (or null): {value, gain, dropped:[names], bought:[names]} = what switching
 *          upgrades WITHOUT a reset gives when the active upgrades the model cannot price may be switched off too.
 *          It is the free alternative to a reset and is named in the reasons when it beats the kept-as-is plan.
 */
export function resetAdvice(model, ranks, a, opts = {}) {
  const unspent = opts.unspent || 0;
  const finite = x => (typeof x === 'number' && Number.isFinite(x) ? x : null);
  const resetCost = finite(opts.resetCost) ?? ultraResetCost(model, ranks, a);
  const dp = finite(opts.divinityPoints);
  const affordable = dp == null ? null : dp >= resetCost;
  const resetAvailable = opts.resetAvailable !== false;
  const cur = currentRanks(model, ranks);
  const bal = { respectBalanced: opts.respectBalanced };
  const deltaTo = target => Object.fromEntries(model.stones.map(st => [st.key, target[st.key] - cur[st.key]]));
  const catchUpCost = n => (n != null && typeof opts.totalUsp === 'number' ? uspCumulativeCost(opts.totalUsp + n, opts.totalUsp) : null);
  const buildCase = (now, noReset, reset, valueAt) => {
    // After a reset the no-reset allocation can always be rebuilt, so the reset is never worse.
    const best = reset.value >= noReset.value ? reset : { ...reset, value: noReset.value, ranks: noReset.ranks, delta: deltaTo(noReset.ranks), upgrades: noReset.upgrades, label: 'same as without a reset' };
    const n = opts.catchUp === false ? null : catchUpUsp(valueAt, best.value, RESET_CATCH_UP_LIMIT);
    return {
      noReset: { ...noReset, gain: ratioGain(noReset.value, now) }, reset: { ...best, gain: ratioGain(best.value, now) },
      resetGain: ratioGain(best.value, noReset.value), catchUpUsp: n, catchUpSP: catchUpCost(n),
    };
  };
  // The price in words, next to what the player has and what else Divinity Points buy.
  const priceText = `The reset costs ${fmt(resetCost)} Divinity Points (${fmt(RESET_DP_PER_USP)} per USP placed in your stones), deducted for good`
    + (dp == null ? '.' : `; you have ${fmt(dp)} unallocated.`);
  const scaleText = `For scale: Divinity Points otherwise activate Divinities (allocated, not consumed; resetting all Divinities costs ${fmt(DIVINITY_RESET_COST_DP)}) and pay for Armory item upgrades (${fmt(ARMORY_UPGRADE_DP_BASE)} + ${fmt(ARMORY_UPGRADE_DP_PER_LEVEL)} x level each).`;
  const shortText = affordable === false
    ? `You are ${fmt(resetCost - dp)} Divinity Points short: free some by switching Divinities off, or earn more first.` : '';

  const styles = styleList(a, opts.presets).map(style => {
    const as = style.assumptions;
    const now = jointValue(model, ranks, as);
    // stones only
    const stonePlan = k => { const p = planSpend(model, ranks, k, as, bal); return { p, value: jointValue(model, p.ranks, p.assumptions) }; };
    const s0 = stonePlan(unspent);
    const d = distanceFromOptimum(model, ranks, as, { extraUsp: unspent, ...bal });
    const stoneReset = d.feasible ? jointValue(model, d.optimum.ranks, { ...as, unlocked: d.optimum.unlocked }) : now;
    const stones = buildCase(now,
      { value: s0.value, ranks: s0.p.ranks, add: s0.p.add, upgrades: activeUpgradeKeys(model, s0.p.assumptions) },
      { value: stoneReset, ranks: d.optimum.ranks, delta: deltaTo(d.optimum.ranks), upgrades: activeUpgradeKeys(model, { ...as, unlocked: d.optimum.unlocked }), label: d.optimum.label },
      n => stonePlan(unspent + n).value);
    // joint
    let joint = null;
    if (opts.joint !== false) {
      const keep = keepUnvaluedUpgrades(model, as);
      const jointPlan = k => planSpendJoint(model, ranks, k, keep, { mode: 'repick', ...bal });
      const j0 = jointPlan(unspent);
      const dj = distanceFromOptimumJoint(model, ranks, keep, { extraUsp: unspent, ...bal });
      joint = buildCase(now,
        { value: j0.after, ranks: j0.ranks, add: j0.add, upgrades: j0.active },
        { value: dj.optimum.value, ranks: dj.optimum.ranks, delta: deltaTo(dj.optimum.ranks), upgrades: dj.optimum.upgrades, label: dj.optimum.label },
        n => jointPlan(unspent + n).after);
      // The free alternative: switch upgrades without a reset, letting go of the ones the model cannot price.
      joint.noResetDroppingUnvalued = null;
      if (keep !== as) {
        const free = planSpendJoint(model, ranks, unspent, as, { mode: 'repick', ...bal });
        if (free.feasible && free.after > j0.after * (1 + 1e-12)) {
          joint.noResetDroppingUnvalued = { value: free.after, gain: ratioGain(free.after, now), dropped: free.dropped.map(u => u.name), bought: free.upgrades.map(u => u.name) };
        }
      }
    }
    // verdict
    const basis = joint ? 'joint' : 'stones';
    const c = joint || stones;
    const gain = c.resetGain;
    const reasons = [`A reset followed by the best re-spend gives ${formatPercent(gain)} souls on top of simply spending the ${fmt(unspent)} spendable USP.`];
    if (c.catchUpUsp === 0) reasons.push('Spending without a reset already reaches the same value.');
    else if (c.catchUpUsp != null) reasons.push(`Without a reset the same value is reached after ${fmt(c.catchUpUsp)} more USP${c.catchUpSP != null ? ` (${fmt(c.catchUpSP)} SP)` : ''}.`);
    else if (opts.catchUp !== false) reasons.push(`Without a reset the gap does not close within ${fmt(RESET_CATCH_UP_LIMIT)} more USP.`);
    let worthIt;
    if (gain < RESET_GAIN_NEGLIGIBLE) {
      worthIt = false;
      reasons.push(`The gain is below ${formatPercent(RESET_GAIN_NEGLIGIBLE, 2, false)}, too small to spend ${fmt(resetCost)} Divinity Points on.`);
    } else {
      if (!resetAvailable) {
        worthIt = 'depends';
        reasons.push('You do not own the Ultra Reset skill yet, so the stones cannot be reset.');
      } else if (gain >= RESET_GAIN_CLEAR) {
        worthIt = true;
        reasons.push(`The gain is at least ${formatPercent(RESET_GAIN_CLEAR, 2, false)}.`);
      } else {
        worthIt = 'depends';
        reasons.push('A moderate gain: worth it only if you have no better use for the Divinity Points.');
      }
      reasons.push(priceText);
      if (shortText) reasons.push(shortText);
      reasons.push(scaleText);
      const alt = joint && joint.noResetDroppingUnvalued;
      if (alt) {
        reasons.push(`Without any reset: switching off ${alt.dropped.join(' and ')} (no soul value in the model)${alt.bought.length ? ` and activating ${alt.bought.join(' and ')}` : ''} gives ${formatPercent(alt.gain)} souls compared with now; the reset plan gives ${formatPercent(c.reset.gain)} and keeps them.`);
      }
    }
    return { id: style.id, title: style.title, description: style.description, shares: style.shares, now, stones, joint, verdict: { worthIt, affordable, price: resetCost, basis, gain, catchUpUsp: c.catchUpUsp, reasons } };
  });
  return {
    rules: ULTRA_RESET_RULES, unspent, resetCost, divinityPoints: dp, affordable,
    divinityPointsContext: {
      price: resetCost, unallocated: dp, shortfall: dp == null ? null : Math.max(0, resetCost - dp), costPerUsp: RESET_DP_PER_USP,
      divinityResetCost: DIVINITY_RESET_COST_DP, armoryUpgradeBase: ARMORY_UPGRADE_DP_BASE, armoryUpgradePerLevel: ARMORY_UPGRADE_DP_PER_LEVEL,
      text: [priceText, shortText, scaleText].filter(Boolean).join(' '),
    },
    thresholds: { negligible: RESET_GAIN_NEGLIGIBLE, clear: RESET_GAIN_CLEAR, catchUpLimit: RESET_CATCH_UP_LIMIT },
    styles, current: styles[0],
  };
}

// 8. The coin-focused variant ('Stone distribution'!U:AO, "Making the most of your Money") is NOT implemented: the
// sheet computes it with separate marginal formulas (no playstyle weights) and with quirks (Focus only zeroes the
// first rank, the "Hope unlocked" gate only works in the first row, Hope's coin spawn column is computed but
// unused), so it does not fall out of the souls valuation code.
