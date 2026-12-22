// Income model for active play: souls per kill, souls per second, Slayer Points, CpS, coin value, coins per second,
// equipment and upgrade cost. Pure ES module, no dependencies; runs in the browser and in Node.
//
// SOURCES, in order of authority
//   1. research/reports/code_formulas.md / .json: formulas read from the game's code (7.4.4). "code [D]" = read
//      directly, "code [G]" = read with gaps. Code wins over everything else.
//   2. research/reports/income_model.md / .json: wiki, community sheets, localization (terms, buckets, and the rules
//      the code analysis did not cover).
//   3. gamedata.json `scene`: tuning values of scene components (Rage, random events, run speed...). indexGame() does
//      not expose `scene`, so pass it as buildIncomeModel(game, save, { scene: gamedata.scene }); every value has a
//      named fallback below.
//
// HOW THE MODEL IS BUILT
//   readState(game, save)            what the player owns (ids, levels, ranks, counters), in a plain object
//   computeModel(game, state, a, k)  every multiplier of the formula as a "term" with its contributing sources
//   buildIncomeModel(game, save, o)  = computeModel(game, readState(game, save), assumptions, constants)
//   applyPurchase(model, purchase)   a new model with one purchase applied to the state (engine/advisor.js values a
//                                    purchase as the difference of two evaluations, never per effect)
//
// THE FORMULAS (code_formulas.md section 3 and 6)
//   souls per kill = soulsReward x (5 if shiny) x [bow list: bow kills] x [giants] x [element]
//                    x P(in-game slay list + Boost Kill + Wind Dash list + enemy boost) x [critical: 2 x P(yield list)]
//                    x [Rage sword kill: sum of Rage souls] x SoulsBonus x calibration
//   SoulsBonus     = (1 + Soul Reaper x Total SP / 100) x (event + paid multiplier) x P(souls list)
//                    souls list = generic sources, one factor (1 + v x achievements / 100) PER achievement source,
//                    one factor per equipment piece for "every equipment" sources, per-piece sources, location sources
//   CpS            = sum over pieces of level x benefitAmount x piece multiplier, times P(CpS list); the list also holds
//                    one entry each for achievements (N x sum), days (capped x sum), every minion, every piece, and
//                    the ascension bonus (1 + sum/100) x Total SP
//   coin value     = 1 + flat + CpS x (P(1 + q/100) - 1)
//   next Slayer Point costs 12 + 4 x (Total SP + pending SP) souls
//   equipment: n levels from level L cost baseCost x (1.15^(L+n) - 1.15^L) / 0.15, no rounding
//   rates: enemy patterns every U(60, 90) / (1 + spawn) distance units, Giants every U(250, 450) / (1 + giant spawn),
//          coin patterns every U(25, 35) / (1 + coin spawn); 1 unit = speed x 0.02 per second (base speed 200)
//
// COMBINE RULES ARE DATA: EFFECT_RULES maps every effect type of the game (138 keys) to a model term and a rule.
// To correct a rule, change the table only. Multiplier terms are read with termFactor(): product part x (1 + sum part
// / 100), so switching a key between 'product' and 'sum' changes the result without touching the formulas.
//
// WHAT CHANGED WHEN THE CODE ANALYSIS LANDED (2026-12-22; before that the rules came from the wiki and the sheets)
//   R1  Souls per achievement: every source is its own factor (1 + v_i x N / 100). Was: one factor on the summed values.
//   R2  Augmented Boost Kill makes Boost Kill x4 (two list entries of 100). Was: x3.
//   R3  A Wind Dash sword kill made while the Boost runs gets both multipliers. Was: unknown, default off.
//   R4  Spawn constants are exact (gaps in distance units, above). Was: 0.03 to 0.055 patterns per second, fitted.
//   R5  Giants: own distance counter, mean gap 350 / (1 + bonus). Was: a ratio taken from one save.
//   R6  Random Events are picked by shuffle plus independent rolls (eventProbabilities), not weight / sum of weights.
//   R7  Coin value = 1 + flat + CpS x (product - 1): confirmed (was the default, the alternative switch is gone).
//   R8  "Every equipment" per-level values add into one factor per piece: confirmed (alternative switch gone).
//   R9  CpS per minion level: values of one minion add, one factor (1 + level x sum / 100) per minion. Was: one per source.
//   R10 Kill coins have no Boost Coin term. Was: doubled during Boost.
//   R11 Upgrade prices: dividers first, then one factor (1 - x/100) per discount; the general discount also applies to
//       enemy evolutions at or below its threshold. Was: an estimate that kept the two discount kinds apart.
//   R12 Boost: max extra speed 500 x (1 + bonus/100), decays 50 per second, cooldown 30 x P(1 - x/100). New in the model.
//   R13 Coimbo only exists with the armory skill Coimbo Mode; the default mean multiplier is now 1. Was: 5.
//   R14 Critical chance has no cap in play (above 100 it always crits): same result as the old cap of 100.
// Confirmed unchanged: list = product, scalar = sum; CpS achievements (N x sum, one factor); ascension bonus;
// Soul Reaper on claimed SP only; critical 2 x product; Rage souls = sum, applied with the critical; shiny x5;
// gem rolls rarest first; equipment cost growth 1.15; Slayer Point cost 12 + 4 x (Total + pending).
//
// CALIBRATION: assumptions.calibration is ONE labelled souls-per-kill multiplier, default 1. With the code rules the
// save-delta check of 2026-12-21 (1.42e25 souls per kill measured) lands between 0.27 and 1.09 times the prediction,
// depending on how many of the 20 kills were made while the Boost ran, so no calibration is applied.
//
// COINS (expectedCoinsPerSecond) cover: passive CpS, pick-ups, kill coins, pick-ups in Rage (Rage coin multiplier), the
// CpS / Equipment Bonus / Coin Value events as mean multipliers, Lucky Coins, Frenzy, Extreme Coins ("OMG") and the
// coin tokens of Chest Hunt. All of it is a mean-field estimate: the game pays far more to a player who opens a Chest
// Hunt or enters Rage while several events are stacked, so measured income (snapshot / incomeFromSnapshots) can be
// orders of magnitude above the model, and the advisor marks model-based coin times as unreliable when that shows.
//
// OFFLINE AND MINIGAMES: expectedOfflineSoulsPerSecond / expectedOfflineCoinsPerSecond (the game's idle rule for the
// location the player stands in) and expectedMinigameIncome (Chest Hunt soul tokens, Ascending Heights and Grapple
// Run finish chests, in Frozen Coins / Frozen Souls units).
//
// VALIDATION: predictStats() rebuilds the in-game Stats screen (InfoPanel.UpdateInfoPanel) from the model, formatted
// like the game (abbreviateNumber and friends). tests/stats.validation.test.mjs compares it with screenshots: on the
// 2026-12-22 save every computed row is identical to the display (CpS, coin value, the CpS and souls lists, criticals,
// damage, Rage, offline bonuses, gem and drop chances, token values ...). So the multipliers are right; what stays
// uncertain is behaviour and luck: how often things happen and how well events are stacked.
//
// NOT MODELLED: Bonus Stage rewards, the tokens collected during a Grapple Run and their multiplier, minions, quest
// rewards, the Jewels of Soul coin purchase (10 or 50 times the ascension coin record, once per ascension), map events
// and event skins, Elemental Locks, the pattern-level pool of enemies, bow and sword damage in normal play (only the
// Rage one-hit gate and the offline share). Use snapshot() / incomeFromSnapshots() for a measured total.

import { resolveArmory } from './armory.js';
import { buildStoneModel, benefitValue, resolveStones } from './stones.js';
import { SHEET_PATTERNS } from './sources.js';

// ───────────────────────────── constants ─────────────────────────────

/** Cost growth of one equipment level. Power.CalculateCost: baseCost x (1.15^(L+n) - 1.15^L) / 0.15. [code D] */
export const EQUIPMENT_COST_GROWTH = 1.15;
/** Souls for the next Slayer Point = 12 + 4 x (lifetime + pending). SlayerPoints.AddSouls. [code D] */
export const SP_COST_BASE = 12;
export const SP_COST_STEP = 4;
/** Ascension CpS bonus and Soul Reaper: percent per claimed Slayer Point (the entry is value x lifetime, read as %). [code D] */
export const ASCENSION_CPS_PER_SP = 0.01;
/** criticalGatherYield base. PlayerInventory.CalculateValues. [code D] */
export const CRIT_BASE_MULTIPLIER = 2;
/** EnemyStats.GetSoulsReward: soulsReward x 5 when shiny. [code D] */
export const SHINY_SOULS_MULTIPLIER = 5;
/** Base sword damage and the Rage damage multiplier. CalculateValues base values. [code D] */
export const SWORD_BASE_DAMAGE = 5;
export const RAGE_DAMAGE_MULTIPLIER = 12;
/** Boost Kill adds a list entry of 100 (x2); Augmented Boost Kill adds a second one (x4). PlayerInventory.EnemySlayed. [code D] */
export const BOOST_KILL_ENTRY = 100;
/** Boost: extra speed at activation, decay per second, cooldown (s). CalculateValues base values. [code G] */
export const BOOST_BASE_MAX_SPEED = 500;
export const BOOST_DECAY_PER_SECOND = 50;
export const BOOST_BASE_COOLDOWN = 30;
/** Distance travelled per second = speed x fixedDeltaTime. PlayerMovement.FixedUpdate, TimeManager. [code D] */
export const FIXED_DELTA_TIME = 0.02;
/** Distance between two spawns, uniform between min and max, divided by (1 + bonus). MapController. [code D] */
export const ENEMY_PATTERN_GAP = Object.freeze({ min: 60, max: 90 });
export const GIANT_GAP = Object.freeze({ min: 250, max: 450 });
export const COIN_PATTERN_GAP = Object.freeze({ min: 25, max: 35 });
/** Seconds between two Random Boxes, uniform, divided by (1 + bonus). MapController.CalculateRandomBoxTime. [code D] */
export const RANDOM_BOX_INTERVAL = Object.freeze({ min: 38, max: 120 });
/** Coins in each coin pattern by pattern level 0..4. Source: wiki Patterns (rev 2025-10-13); the data pack only has
 *  the level of each of its 12 patterns (3 / 3 / 2 / 1 / 3), which this table follows. [S1] */
export const COIN_PATTERN_SIZES = Object.freeze([[3, 6, 6], [6, 8, 9], [12, 12], [16], [18, 24, 24]]);
/** Coin values of collectables (fallback; read from Collectable.rewardAmount). Roll order: CollectableRoll.Roll. [code D] */
export const GEM_VALUES = Object.freeze({ Zynium: 100, Diamond: 65, Emerald: 40, Sapphire: 25, Ruby: 15 });
export const GEM_ROLL_ORDER = Object.freeze(['Zynium', 'Diamond', 'Emerald', 'Sapphire', 'Ruby']);
/**
 * Scene tuning values with their fallbacks (gamedata.json `scene`, decoded from the scene level2; the same numbers
 * are quoted in code_formulas.md section 6). `requires` = ascension node that unlocks an event.
 */
export const SCENE_FALLBACKS = Object.freeze({
  baseRunSpeed: 200, rageSpeed: 2100, rageBaseDuration: 6.5, rageBaseCooldown: 600, windDashSpeed: 2000, windDashDuration: 0.38, windDashCooldown: 2.2,
  soulsEventMin: 10, soulsEventMax: 20,
  events: {
    coins: { chance: 100, duration: 0 }, frenzy: { chance: 30, duration: 10 }, horde: { chance: 25, duration: 7 }, cps: { chance: 20, duration: 80 },
    souls: { chance: 12, duration: 25, requires: 'Souls Bonus' }, gemstoneRush: { chance: 12, duration: 90, requires: 'Gemstone Rush' },
    dual: { chance: 10, duration: 0, requires: 'Dual Randomness' }, coinValue: { chance: 5, duration: 15 }, equipment: { chance: 4, duration: 40 }, omg: { chance: 1, duration: 0 },
  },
});
const SCENE_EVENT_COMPONENTS = { coins: 'LuckyCoins', frenzy: 'Frenzy', horde: 'Horde', cps: 'CpSBonus', souls: 'SoulsBonus', gemstoneRush: 'GemstoneRush', dual: 'DualRandomness', coinValue: 'CoinValueBonus', equipment: 'EquipmentBonus', omg: 'ExtremeCoins' };
/** Frenzy spawns one coin per tick (Silver 2, Golden 3). Frenzy.OnEventUpdate. [code D] */
export const FRENZY_TICK_SECONDS = 0.025;
/** Lucky Coins pays the value of ceil(U(20, 70)) rolled collectables; Extreme Coins pays 10 / 15 / 30 % of the current
 *  ascension's coin record (normal / Silver / Golden). LuckyCoins.OnEventStart [code G], ExtremeCoins.OnEventStart [code D]. */
export const LUCKY_COINS_ROLLS = Object.freeze({ min: 20, max: 70 });
export const EXTREME_COINS_PERCENT = Object.freeze({ normal: 10, silver: 15, golden: 30 });
/** CpS Bonus event base multiplier and Equipment Bonus percent per level (CalculateValues base values). [code D] */
export const CPS_EVENT_BASE_MULTIPLIER = 9;
export const EQUIPMENT_EVENT_PERCENT_PER_LEVEL = 4;
/** Coin Value event multiplier range (CoinValueBonus.OnEventStart). [code D] */
export const COIN_VALUE_EVENT = Object.freeze({ min: 10, max: 20 });
/**
 * Chest Hunt (ChestHuntManager.GenerateChests / AddCoinTokens, code [G]): 30 chests, 4 mimics; forced multiplier chests
 * 2 + bonus; of the remaining random chests 1% special, 11% multiplier, 13% both, 25% souls, 50% coins (souls and
 * coins become "both" with Great Loot); a multiplier chest is worth U(2..10) + bonus and the multipliers add up;
 * one coin token = 5 x FrozenCoinsValue, FrozenCoinsValue = 45 x coin value x enemy coin list x (2 with Boost Coin);
 * coin tokens per chest = ceil(1 + sum/100). The key spawns every U(90, 600) s of runner time.
 */
export const CHEST_HUNT = Object.freeze({ chests: 30, mimics: 4, baseForcedMultipliers: 2, multiplierMin: 2, multiplierMax: 10, shareMultiplier: 0.11, shareCoins: 0.5, shareSouls: 0.25, shareBoth: 0.13,
  coinTokenFactor: 5, frozenCoinsReward: 45, keyInterval: Object.freeze({ min: 90, max: 600 }) });
/** Silver and Golden boxes multiply an event's magnitude. SoulsBonus.OnEventStart. [code D] */
export const BOX_TIER_MULTIPLIER = Object.freeze({ silver: 2, golden: 3 });
/** Ascension nodes without a structured effect that the model reads by name (game data m_Name). */
export const SPECIAL_SKILLS = Object.freeze({
  boostKill: 'Boost Kill', augmentedBoostKill: 'Augmented Boost Kill', boostCoin: 'Boost Coin', goldenWind: 'Golden Wind',
  enchantedArrows: 'Enchanted Arrows', bow: 'Sacred Book of Projectiles', rageMode: 'Rage Mode', coinsInTheBox: 'Coins In The Box', greatLoot: 'Great Loot',
});

// ───────────────────────────── values the Stats screen shows that income does not use ─────────────────────────────

/**
 * Activities for which the game equips an auto loadout before it pays, and takes it off afterwards
 * (WeaponsManager.AutoEquipLoadout / RevertEquippedLoadout, code [D]; code_secrets.md section 3): purpose -> LoadoutType name.
 * Kills in active play and Rage use the equipped set.
 */
export const ACTIVITY_LOADOUTS = Object.freeze({ offline: 'Idle Loadout', chestHunt: 'Chest Hunt Loadout', ascendingHeights: 'Ascending Heights Loadout', grappleRun: 'Grapple Run Loadout',
  bonusStage: 'Bonus Stage Loadout', bossFight: 'Boss Fight Loadout' });

const LOADOUT_MODELS = new WeakMap();
/**
 * The model as the game computes values during one activity: with the armory lines of that activity's auto loadout
 * instead of the equipped set (assumption autoLoadouts; when the player has no such loadout, or auto-equip is off, the
 * model itself). One shared helper for every consumer; results are cached per model.
 * @param {object} model buildIncomeModel(...)  @param {keyof ACTIVITY_LOADOUTS} purpose
 * @returns {object} a model; `loadout` on it says which set it uses ({ purpose, name } or null = equipped)
 */
export function loadoutModel(model, purpose) {
  const lo = model.assumptions.autoLoadouts ? model.state.armoryLoadouts?.[purpose] : null;
  if (!lo || lo.sameAsEquipped || model.loadout) return model;
  let byPurpose = LOADOUT_MODELS.get(model);
  if (!byPurpose) LOADOUT_MODELS.set(model, byPurpose = new Map());
  let m = byPurpose.get(purpose);
  if (!m) {
    m = computeModel(model.game, { ...model.state, armory: lo.lines }, model.assumptions, model.constants);
    m.loadout = { purpose, name: lo.name };
    byPurpose.set(purpose, m);
  }
  return m;
}

/** Base values of PlayerInventory fields (PlayerInventory.CalculateValues initialisers, code [D]; code_formulas.md "base values"). */
export const STAT_BASES = Object.freeze({
  offlineKillSeconds: 30, swordDamageBosses: 8, bowDamage: 1, dropChance: 10, giantsDropChance: 10, offlineDropChance: 1,
  armoryChestAscendingHeights: 20, armoryChestGrappleRun: 20,
  armoryOptionChance: 18, armoryExcellentChance: 3,          // WeaponsManager.optionChance / excellentChance (scene; these are the fallbacks)
});
/** Frozen Coins / Frozen Souls: the unit of every minigame reward (ODMGearFinishArea.FrozenCoinsValue / FrozenSouls, code [G]). */
export const FROZEN_UNITS = Object.freeze({ coins: 45, souls: 45, coinTokenFactor: 5, soulTokenUnits: 2 });
/** Minigame item timer (MapController.CalculateSoulClimbingBoots): U(180, 600) s of runner time, shared by Ascending Heights and Grapple Run. */
export const MINIGAME_ITEM_INTERVAL = Object.freeze({ min: 180, max: 600 });
/** Ascending Heights finish chest: coin units U(2500..2999) x 200 and soul units U(800..999), times 1 + SUM(bonus)/100 (code [G]). */
export const ASCENDING_HEIGHTS_CHEST = Object.freeze({ coinUnits: (2500 + 2999) / 2 * 200, soulUnits: (800 + 999) / 2 });
/** Old Grapple Run chest (chamber maps and the time trial; ODMGearFinishArea.OpenChest, code [D]): FrozenCoinsValue x U(500..599), FrozenSouls(U(800..999)). */
export const GRAPPLE_RUN_CHEST = Object.freeze({ coinUnits: (500 + 599) / 2, soulUnits: (800 + 999) / 2 });
/**
 * Grapple Run with the token counter (GrappleRunTokens.Finish / Convert, code [D]; token count on the track [G], an upper
 * estimate): about 41 coin pick-ups x 12 coin tokens and 41 soul tokens on the track, plus the chest (U(10..20) x 12
 * coin tokens, U(10..20) soul tokens), all times a multiplier that depends only on the finish time:
 * reached = 10 + 290 x (exp(1.6 t) - 1) / (exp(1.6) - 1), t = clamp((150 - finish seconds) / 150 / 0.6, 0, 1), rounded
 * down to one of the targets. A run that is not finished pays the collected tokens at x1 without the chest.
 */
export const GRAPPLE_RUN_TOKENS = Object.freeze({ trackCoinTokens: 492, trackSoulTokens: 41, chestCoinTokens: 180, chestSoulTokens: 15, timeLimit: 150, low: 10, high: 300, curve: 1.6, topTargetAt: 0.6,
  targets: Object.freeze([10, 20, 30, 50, 80, 100, 120, 150, 200, 250, 300]) });
/** The Grapple Run multiplier for a finish time in seconds (0 when the run is not finished in time). */
export function grappleRunMultiplier(finishSeconds, G = GRAPPLE_RUN_TOKENS) {
  if (!(finishSeconds <= G.timeLimit)) return 0;
  const t = Math.min(1, Math.max(0, (G.timeLimit - finishSeconds) / G.timeLimit / G.topTargetAt));
  const reached = G.low + (G.high - G.low) * (Math.exp(G.curve * t) - 1) / (Math.exp(G.curve) - 1);
  return G.targets.reduce((best, x) => (reached + 1e-6 >= x ? x : best), G.targets[0]);
}

/**
 * Effect types that only feed a value of the Stats screen or the minigame model (not the income):
 * key -> one or more { term, rule }. Same rule names as EFFECT_RULES; every row is from the code report's benefit table
 * (target field and how it is combined), confidence 'D'. The five closed-game types (terms offline.*) were listed here
 * until 2026-12-22; they are income terms now and live in EFFECT_RULES with the same term and rule.
 */
export const STAT_RULES = Object.freeze({
  'benefit_increase_special_random_box_chance': [{ term: 'events.specialBoxChance', rule: 'sum', source: 'PlayerInventory.specialRandomBoxChance: sum' }],
  'benefit_increase_drop_chance': [{ term: 'materials.dropChance+materials.giantsDropChance', rule: 'sum', source: 'PlayerInventory.dropChance AND giantsDropChance: sum (added to both)' }],
  'benefit_increase_giants_drop_chance': [{ term: 'materials.giantsDropChance', rule: 'sum', source: 'PlayerInventory.giantsDropChance: sum' }],
  'benefit_increase_offline_drop_chance': [{ term: 'materials.offlineDropChance', rule: 'sum', source: 'PlayerInventory.offlineDropChance: sum' }],
  'benefit_increase_bow_damage_small_enemies': [{ term: 'rates.bowDamageSmall', rule: 'product', source: 'PlayerInventory.smallEnemiesBowDamageModifier: list_product (base 1)' }],
  'benefit_increase_bow_damage_giants': [{ term: 'rates.bowDamageGiants', rule: 'product', source: 'PlayerInventory.giantsBowDamageModifier: list_product (base 1)' }],
  'benefit_increase_bow_damage_bosses': [{ term: 'rates.bowDamageBosses', rule: 'product', source: 'PlayerInventory.bossBowDamageModifier: list_product (base 1)' }],
  'benefit_increase_sword_damage_bosses': [{ term: 'rates.swordDamageBosses', rule: 'product', source: 'PlayerInventory.swordDamageToBossesModifier: list_product (base 8)' }],
  'benefit_increase_armory_excellent_chance': [{ term: 'armory.excellentChance', rule: 'sum', source: 'PlayerInventory.armoryExcellentModifier: sum' }],
  'benefit_increase_armory_options_chance': [{ term: 'armory.optionChance', rule: 'sum', source: 'PlayerInventory.armoryOptionsModifier: sum' }],
  'benefit_increase_mimic_slay_chance': [{ term: 'minigames.mimicSlayChance', rule: 'sum', source: 'PlayerInventory.mimicSlayChance: sum' }],
  'benefit_increase_chest_hunt_armory_chests': [{ term: 'armory.chestHuntChance', rule: 'sum', source: 'PlayerInventory.increaseChestHuntArmoryChestsChance: sum' }],
  'benefit_increase_bonus_stage_armory_chests': [{ term: 'armory.bonusStageChance', rule: 'sum', source: 'PlayerInventory.increaseBonusStageArmoryChestsChance: sum' }],
  'benefit_increase_armory_chest_chance_from_ascending_heights': [{ term: 'armory.ascendingHeightsChance', rule: 'sum', source: 'PlayerInventory.armoryItemAscendingHeightsChance: sum (base 20)' }],
  'nokey:Increase Armory Chest Chance From Grapple Run': [{ term: 'armory.grappleRunChance', rule: 'sum', source: 'PlayerInventory.armoryItemGrappleRunChance: sum (base 20)' }],
  'benefit_increase_chest_hunt_souls_bonus': [{ term: 'minigames.chestHuntSoulTokens', rule: 'sum', source: 'PlayerInventory.chestHuntSoulsBonus: soul tokens per chest = ceil(1 + SUM(v)/100)' }],
  'benefit_increase_ascending_heights_coins_and_souls': [
    { term: 'minigames.ascendingHeightsBonus', rule: 'sum', source: 'PlayerInventory.increaseAscendingHeightsCoinsAndSouls: the finish chest uses 1 + SUM(v)/100' },
    { term: 'minigames.frozenBoost', rule: 'product', source: 'Enemies.FrozenCoins / FrozenSouls .coinsAndSoulsBoost: FrozenCoinsValue / FrozenSouls use PRODUCT(1 + v/100)' }],
  'benefit_increase_bonus_stage_rewards': [{ term: 'minigames.bonusStageRewards', rule: 'product', source: 'PlayerInventory.bonusStageRewardsModifier: list_product' }],
  'benefit_increase_golden_random_box_chance': [{ term: 'events.goldenBoxChance', rule: 'sum', source: 'PlayerInventory.goldenRandomBoxChance: sum' }],
  'benefit_increase_arrow_shot_speed': [{ term: 'rates.arrowSpeed', rule: 'sum', source: 'PlayerInventory.arrowShootingSpeed: sum; bow fire rate x (1 + sum/100); set to 0 by Dark Projectiles' }],
});

// ───────────────────────────── the game's own number formatting ─────────────────────────────

/** Localization keys of the number symbols in scale order: index i is 10^(3i + 3). [AbbreviationUtility.ReloadSymbols; texts from the data pack] */
export const NUMBER_SYMBOL_KEYS = Object.freeze(['thousand', 'million', 'billion', 'trillion', 'quadrillion', 'quintillion', 'sextillion', 'septillion', 'octillion', 'nonillion', 'decillion',
  'undecillion', 'duodecillion', 'tredecillion', 'quattuordecillion', 'quindecillion', 'sexdecillion', 'septendecillion', 'octodecillion', 'novemdecillion', 'vigintillion', 'unvigintillion',
  'duovigintillion', 'trevigintillion', 'quattuorvigintillion', 'quinvigintillion', 'sexvigintillion', 'septenvigintillion', 'octovigintillion', 'novemvigintillion', 'trigintillion', 'untrigintillion',
  'duotrigintillion', 'tretrigintillion', 'quattuortrigintillion', 'quintrigintillion', 'sextrigintillion', 'septentrigintillion', 'octotrigintillion', 'novemtrigintillion', 'quadragintillion',
  'unquadragintillion', 'duoquadragintillion', 'trequadragintillion', 'quattuorquadragintillion']);
/** English symbols of the 7.4.4 data pack, used when no game index is given. */
export const NUMBER_SYMBOLS_FALLBACK = Object.freeze(['K', 'M', 'B', 'T', 'Qa', 'Qi', 'Sx', 'Sp', 'Oc', 'No', 'De', 'Ud', 'Dd', 'Td', 'Qt', 'Qd', 'Sd', 'St', 'Od', 'Nd', 'Vg', 'Uv', 'Dv', 'Tv', 'Qav', 'Qiv',
  'Sxv', 'Spv', 'Ocv', 'Ndv', 'Tg', 'Utg', 'Dtg', 'Ttg', 'Qat', 'Qit', 'Sxt', 'Spt', 'Ot', 'Nt', 'Qag', 'Uqg', 'Dqg', 'Tqg', 'Qqg']);
/** The number symbols of a game index (its localization), falling back to the English ones. */
export function numberSymbols(game) {
  return NUMBER_SYMBOL_KEYS.map((k, i) => game?.loc?.(`${k}_symbol`) || NUMBER_SYMBOLS_FALLBACK[i]);
}
const group = (v, maxDecimals = 0) => v.toLocaleString('en-US', { maximumFractionDigits: maxDecimals, minimumFractionDigits: 0 });
/** .NET "N0": rounded to an integer (half away from zero), with thousands separators. */
export const formatN0 = v => group(Math.sign(v) * Math.round(Math.abs(v)));
/** .NET "0.##": up to two decimals, no thousands separators. */
export const formatDecimals = (v, decimals = 2) => String(+(Math.sign(v) * Math.round(Math.abs(v) * 10 ** decimals + 1e-9) / 10 ** decimals).toFixed(decimals));
/**
 * The game's abbreviation of big numbers [AbbreviationUtility.AbbreviateNumber, code D]: below `fromValue` the plain
 * number ("N0" above 100, else one decimal); otherwise three significant digits, TRUNCATED, plus the symbol of the
 * largest scale not above the number: 3.5567e75 -> "3.55 Qav", 32.1e60 -> "32.1 Nd", 307e60 -> "307 Nd".
 * @param {number} n  @param {{symbols?: string[], fromValue?: number}} [o] fromValue: 10,000 for coins, 100,000,000 for Slayer Points
 */
export function abbreviateNumber(n, o = {}) {
  const symbols = o.symbols ?? NUMBER_SYMBOLS_FALLBACK, from = o.fromValue ?? 10000;
  if (!Number.isFinite(n)) return String(n);
  let i = Math.min(symbols.length - 1, Math.floor(Math.log10(Math.max(n, 1)) / 3) - 1);
  while (i >= 0 && n < 10 ** (3 * i + 3)) i--;
  while (i + 1 < symbols.length && n >= 10 ** (3 * i + 6)) i++;
  if (n < from || i < 0) return n > 100 && n < from ? formatN0(n) : formatDecimals(n, 1);
  const x = n / 10 ** (3 * i + 3), cut = (v, d) => Math.trunc(v * 10 ** d + 1e-9) / 10 ** d;
  const body = x > 100 && x < 1000 ? group(Math.trunc(x + 1e-9)) : x > 10 ? String(cut(x, 1)) : String(cut(x, 2));
  return `${body} ${symbols[i]}`;
}
/** Inverse of the game's display, for validation: "3.55 Qav" -> 3.55e75, "7,300%" -> 7300, "x207" -> 207, "~5m 45s" -> 345, "1,000m" -> 1000. */
export function parseGameNumber(text, symbols = NUMBER_SYMBOLS_FALLBACK) {
  let s = String(text).trim().replace(/^[~x]/, '').replace(/%$/, '').trim();
  if (/^(\d+[dhms]\s*)+$/.test(s)) return [...s.matchAll(/(\d+)([dhms])/g)].reduce((t, m) => t + Number(m[1]) * { d: 86400, h: 3600, m: 60, s: 1 }[m[2]], 0);
  const m = /^(-?[\d,]*\.?\d+)\s*([A-Za-z]+)?/.exec(s);
  if (!m) return NaN;
  const v = Number(m[1].replace(/,/g, '')), i = m[2] ? symbols.indexOf(m[2]) : -1;
  return m[2] && i < 0 ? (m[2] === 'Dc' ? v * 1e33 : m[2] === 'm' ? v : NaN) : i >= 0 ? v * 10 ** (3 * i + 3) : v;
}
/** Utils.ParseTime of a TimeSpan: whole days, hours, minutes and seconds, zero parts left out ("10m", "5m 45s", "15s"). */
export function formatGameTime(seconds) {
  let s = Math.max(0, Math.floor(seconds + 1e-9));
  const parts = [];
  for (const [unit, size] of [['d', 86400], ['h', 3600], ['m', 60], ['s', 1]]) { const q = Math.floor(s / size); if (q > 0) parts.push(`${q}${unit}`); s -= q * size; }
  return parts.length ? parts.join(' ') : '0s';
}
/** InfoPanel.Every: "~" + ParseTime(max(1, round(seconds))). */
export const formatEvery = seconds => `~${formatGameTime(Math.max(1, Math.round(seconds)))}`;

/**
 * Scene constants for the model: values from gamedata.scene where present, SCENE_FALLBACKS otherwise.
 * @param {object} [scene] gamedata.scene
 */
export function sceneConstants(scene) {
  const first = name => (Array.isArray(scene?.[name]) ? scene[name][0] : scene?.[name]) ?? {};
  const num = (v, fallback) => (Number.isFinite(Number(v)) && v != null ? Number(v) : fallback);
  const F = SCENE_FALLBACKS, events = {};
  for (const [k, ev] of Object.entries(F.events)) {
    const c = first(SCENE_EVENT_COMPONENTS[k]);
    events[k] = { chance: num(c.chance, ev.chance), duration: num(c.duration, ev.duration), ...(ev.requires ? { requires: c.ascensionSkillRequired?.name ?? ev.requires } : {}) };
  }
  const rage = first('RageModeManager'), dash = first('WindDash'), souls = first('SoulsBonus'), weapons = first('WeaponsManager');
  return {
    fromScene: !!scene && Object.keys(scene).length > 0, baseRunSpeed: num(first('PlayerMovement').speed, F.baseRunSpeed), rageSpeed: num(rage.rageModeSpeed, F.rageSpeed),
    rageBaseDuration: num(rage.baseDuration, F.rageBaseDuration), rageBaseCooldown: num(rage.baseCooldown, F.rageBaseCooldown),
    windDashSpeed: num(dash.speed, F.windDashSpeed), windDashDuration: num(dash.duration, F.windDashDuration), windDashCooldown: num(dash.cd, F.windDashCooldown),
    soulsEventMin: num(souls.minSoulsMultiplier, F.soulsEventMin), soulsEventMax: num(souls.maxSoulsMultiplier, F.soulsEventMax), events,
    armoryOptionChance: num(weapons.optionChance, STAT_BASES.armoryOptionChance), armoryExcellentChance: num(weapons.excellentChance, STAT_BASES.armoryExcellentChance),
  };
}

/**
 * Switches the player (or a later measurement) may change. Defaults follow the game code; the alternatives exist to
 * show how much a result depends on them.
 */
export const DEFAULT_ASSUMPTIONS = Object.freeze({
  boostKillMultiplier: 2,              // Boost Kill [code D: one list entry of 100]
  augmentedBoostKillMultiplier: 4,     // Boost Kill with Augmented Boost Kill [code D: two entries]; the wiki reading was 3
  windDashStacksWithBoostKill: true,   // a Wind Dash sword kill during Boost gets both [code D]
  soulReaperCountsUnclaimed: false,    // Soul Reaper uses claimed SP only [code D]
  autoLoadouts: true,                  // minigames and the closed game are priced with their auto loadout (when auto-equip is on) [inferred from the save format]
  calibration: 1,                      // ONE global souls-per-kill multiplier. 1 = none. Set it only from a measurement.
  includeTemporaryItems: true,         // count temporary crafted items whose timer is running
  dayCap: 100,                         // cap of the per-day CpS bonus [code G; localization "100 days maximum"]
  // Measured / modelled souls per kind of play, from the player's own history (engine/history.js calibrate). 1 = none.
  // kills: small enemies and Giants while running; rage: Rage Mode kills; offline: the closed game; minigames: Chest
  // Hunt soul tokens and the Ascending Heights / Grapple Run rewards. Unlike `calibration` these do NOT cancel in
  // relative gains: they change how much each kind of play weighs. A partial object is filled with 1.
  calibrationByPart: Object.freeze({ kills: 1, rage: 1, offline: 1, minigames: 1 }),
});

/** The four per-part souls factors of a model's assumptions, each a positive finite number (anything else counts as 1). */
export function partCalibration(assumptions) {
  const c = assumptions?.calibrationByPart ?? {}, ok = x => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 1);
  return { kills: ok(c.kills), rage: ok(c.rage), offline: ok(c.offline), minigames: ok(c.minigames) };
}

// ───────────────────────────── combine rules: DATA ─────────────────────────────

/**
 * Effect type key -> how it enters the model. Generated from research/reports/code_formulas.json (rule, accumulator,
 * use) and research/reports/income_model.json (term, bucket).
 *   term      model term it feeds ('a+b' = two terms). Rules ending in PerEquipment / PerEnemyType / PerMap / PerEnemy
 *             append the target: 'cps.equipment.<Power id>', 'souls.enemyType.<name>', 'souls.location.<Map id>' ...
 *   rule      'product'               every source is a factor (1 + v/100)
 *             'productDecrease'       every source is a factor (1 - v/100)
 *             'sum'                   values add (native unit of the term, or percent for a multiplier term)
 *             'count'                 +1 per source
 *             'sumPerAchievement'     one factor 1 + sum(v) x achievements / 100
 *             'productPerAchievement' one factor (1 + v x achievements / 100) per source
 *             'perLevelEvery'         values add; one factor (1 + level x sum / 100) per equipment piece
 *             'perLevelOne'           one factor (1 + level of the named piece x v / 100) per source
 *             'sumPerDay'             one factor 1 + sum(v) x min(days, cap) / 100
 *             'sumPerMinionLevel'     values of one minion add; one factor (1 + level x sum / 100) per minion
 *             'sumPerTotalSP'         one factor 1 + sum(v) x Total SP / 100
 *             'replace' / 'flag'      changes the world (enemy evolution, Giant unlock), not a number
 *             'stoneOvercharge'       multiplies the values of one Stone of Time
 *             'discount' / 'discountBelow' / 'divide'   price reductions
 *             'none'                  not part of this model
 *   modelled  false = the engine does not compute it (the advisor reports such purchases without a number).
 *             The five closed-game types (idle souls, idle souls per equipment level, idle CpS, seconds per offline
 *             kill, offline Giant chance) are modelled since 2026-12-22: their terms feed expectedOfflineSoulsPerSecond
 *             / expectedOfflineCoinsPerSecond, which were already validated against the Stats screen. They move no
 *             active-play figure; engine/advisor.js values them on income per day under the play profile.
 *   bucket    'valued' | 'partial' | 'unvalued'  (income_model.md section 5: yes / partial / no)
 *   confidence 'D' code read directly, 'G' code read with gaps, 'C2' two independent sources, 'S1' one source,
 *             'INF' inferred, 'UNK' unknown
 *   basis     'code [D]' | 'code [G]' | 'data' | 'wiki' | 'inferred'
 *   source    accumulator, code rule and use (from code_formulas.json), or the wiki / sheet evidence
 */
export const EFFECT_RULES = Object.freeze({
  'benefit_additional_chest_hunt_multiplier': { term: 'minigames.chestHuntMultiplier', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.additionalChestHuntMultiplier: sum; chest hunt multiplier chests' },
  'benefit_cps_bonus_per_every_equipment_level': { term: 'cps.equipmentLevels', rule: 'perLevelEvery', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.CPSBonusByEquipmentAmount: sum; one cpsBonusList entry PER EQUIPMENT PIECE = piece.level * sum' },
  'benefit_cps_bonus_per_one_equipment_level': { term: 'cps.equipmentLevels', rule: 'perLevelOne', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'Power.cpsBonusPerLevel of ref.equipment: list_product; one cpsBonusList entry per source = piece.level * v' },
  'benefit_dailys_per_day': { term: 'quests', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.dailiesPerDay: sum; daily quests per day (base 3)' },
  'benefit_decrease_arrows_spread': { term: 'rates.bow', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.decreaseArrowsSpread: list_product_dec; arrow spread (consumer not read)' },
  'benefit_decrease_boost_cd': { term: 'rates.boostCooldown', rule: 'productDecrease', modelled: true, bucket: 'partial', confidence: 'G', basis: 'code [G]', source: 'PlayerInventory.boostDecreaseList: list_product_dec; Boost.cd = 30 * PRODUCT(1 - v/100)' },
  'benefit_decrease_boost_cd_when_pick_up_coin': { term: 'rates.speed', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.decreaseBoostCDWhenPickUpCoin: sum; each coin removes cd * sum/100' },
  'benefit_decrease_enemies_upgrade_price': { term: 'costs.evolutions', rule: 'discount', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'Upgrade.discountPercent of every upgrade in Upgrades.IncreaseEnemyLevelUpgrades: list_product_dec; Upgrade.GetCost' },
  'benefit_decrease_enemies_upgrade_price_divide': { term: 'costs.evolutions', rule: 'divide', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'Upgrade.discountDividers of every upgrade in Upgrades.IncreaseEnemyLevelUpgrades: list_divide; Upgrade.GetCost: cost / v for each entry' },
  'benefit_decrease_portal_cd': { term: 'qol', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
  'benefit_decrease_rage_mode_cd': { term: 'rates.rageCooldown', rule: 'productDecrease', modelled: true, bucket: 'partial', confidence: 'G', basis: 'code [G]', source: 'PlayerInventory.decreaseRageModeCD: list_product_dec; Rage cooldown' },
  'benefit_decrease_random_box_coins_chances': { term: 'events.nonCoins', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'G', basis: 'code [G]', source: 'PlayerInventory.decreaseRandomBoxCoinsChances: sum; Lucky Coins event chance' },
  'benefit_decrease_upgrades_price': { term: 'costs.upgrades', rule: 'discountBelow', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'Upgrade.discountPercent of every upgrade with cost <= ref.value2: list_product_dec; Upgrade.GetCost' },
  'benefit_elemental_lock': { term: 'souls.enemyType', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.elementalLock: assign; elemental lock' },
  'benefit_get_offline_rewards': { term: 'offline', rule: 'none', modelled: false, bucket: 'partial', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
  'benefit_increase_achievement_multiplier': { term: 'cps.achievements', rule: 'sumPerAchievement', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.achievementMultiplier: sum; one cpsBonusList entry = achievementsUnlocked * sum' },
  'benefit_increase_armory_chest_chance_from_ascending_heights': { term: 'armory', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.armoryItemAscendingHeightsChance: sum; armory roll (base 20)' },
  'benefit_increase_armory_excellent_chance': { term: 'armory', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.armoryExcellentModifier: sum; Excellent roll: 3 + sum (percentage points)' },
  'benefit_increase_armory_items_minimum_levels': { term: 'armory', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'WeaponsManager.minRandomlevel: sum; armory level roll minimum' },
  'benefit_increase_armory_options_chance': { term: 'armory', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.armoryOptionsModifier: sum; option roll: 18 + sum (percentage points)' },
  'benefit_increase_armory_slots': { term: 'armory', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.additionalArmorySlots: sum; armory slots = 12 + sum' },
  'benefit_increase_arrow_shot_speed': { term: 'rates.bow', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.arrowShootingSpeed: sum; bow shots' },
  'benefit_increase_ascending_heights_coins_and_souls': { term: 'minigames.ascendingHeights', rule: 'none', modelled: false, bucket: 'partial', confidence: 'G', basis: 'code [G]', source: 'PlayerInventory.increaseAscendingHeightsCoinsAndSouls AND Enemies.FrozenCoins / FrozenSouls .coinsAndSoulsBoost: list_mixed; Ascending Heights chest uses 1 + SUM(v)/100; ' },
  'benefit_increase_ascension_cps_bonus': { term: 'cps.ascension', rule: 'sum', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.ascensionCpsMultiplier: sum; one cpsBonusList entry = (1 + sum/100) * SlayerPoints.lifetime' },
  'benefit_increase_bag_capacity': { term: 'materials', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.maxBagCapacity: list_product; material cap = Round(maxAmount * PRODUCT(1 + v/100))' },
  'benefit_increase_bonus_stage_armory_chests': { term: 'armory', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.increaseBonusStageArmoryChestsChance: sum; armory chest roll in bonus stage' },
  'benefit_increase_bonus_stage_gem_chance': { term: 'minigames.bonusStage', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.gemBonusStageAdditionalChance: sum; gem roll in bonus stage' },
  'benefit_increase_bonus_stage_rewards': { term: 'minigames.bonusStage', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.bonusStageRewardsModifier: list_product; bonus stage reward seconds' },
  'benefit_increase_boost_speed': { term: 'rates.boostSpeed', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'G', basis: 'code [G]', source: 'PlayerInventory.boostMaxSpeedBonus: sum; Boost.maxSpeed = 500 * (1 + sum/100)' },
  'benefit_increase_bow_damage_bosses': { term: 'bossFight', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.bossBowDamageModifier: list_product; bow damage to bosses' },
  'benefit_increase_bow_damage_giants': { term: 'rates.damage', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.giantsBowDamageModifier: list_product; bow damage to giants' },
  'benefit_increase_bow_damage_small_enemies': { term: 'rates.damage', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.smallEnemiesBowDamageModifier: list_product; bow damage = 1 * PRODUCT(1 + v/100)' },
  'benefit_increase_bow_souls_bonus': { term: 'souls.bow', rule: 'product', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.soulsBonusBowList: list_product; souls per bow kill (and minigame souls)' },
  'benefit_increase_chest_hunt_armory_chests': { term: 'armory', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.increaseChestHuntArmoryChestsChance: sum; armory chest roll in chest hunt' },
  'benefit_increase_chest_hunt_coin_tokens': { term: 'minigames.chestHuntCoinTokens', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'G', basis: 'code [G]', source: 'PlayerInventory.chestHuntCoinTokensBonus: list_sum; coin tokens per chest = ceil(1 + SUM(v)/100) (the consumer sums this list)' },
  'benefit_increase_chest_hunt_souls_bonus': { term: 'minigames.chestHunt', rule: 'none', modelled: false, bucket: 'partial', confidence: 'G', basis: 'code [G]', source: 'PlayerInventory.chestHuntSoulsBonus: list_sum; soul tokens per chest = ceil(1 + SUM(v)/100) (the consumer sums this list)' },
  'benefit_increase_coimbo_multiplier_step': { term: 'coins.pickup.coimbo', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'CoimboManager.multiplierStepIncrease: sum; coimbo (base 0.01)' },
  'benefit_increase_coin_pattern_level': { term: 'rates.coinPatternLevel', rule: 'count', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.coinPatternLevels: count; coin pattern pool' },
  'benefit_increase_coin_spawn_rate': { term: 'rates.coinSpawn', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.coinSpawnChanceBonus: sum; coin pattern gap / (1 + sum/100)' },
  'benefit_increase_coin_value_by_cps': { term: 'coins.value', rule: 'product', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.coinValueModifierList: list_product; coin value = 1 + increaseCoinValue + CpS * (PRODUCT(1 + v/100) - 1)' },
  'benefit_increase_coins_value': { term: 'coins.flat', rule: 'sum', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.increaseCoinValue: sum; coin value: flat part 1 + sum' },
  'benefit_increase_coins_value_pick_up_only': { term: 'coins.pickup', rule: 'product', modelled: true, bucket: 'partial', confidence: 'G', basis: 'code [G]', source: 'PlayerInventory.increaseCoinValuePickUpOnly: list_product; coin pick-up' },
  'benefit_increase_collectables_progress': { term: 'quests', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.collectablesQuestsProgress: sum; quest progress (base 1)' },
  'benefit_increase_cps': { term: 'cps.multiplier', rule: 'product', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.cpsBonusList: list_product; CpS' },
  'benefit_increase_cps_and_souls': { term: 'cps.multiplier+souls.generic', rule: 'product', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.cpsBonusList AND PlayerInventory.soulsBonusList: list_product; CpS and souls' },
  'benefit_increase_cps_equipment_bonus_per_level': { term: 'events.equipmentPerLevel', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.equipmentCpSBonusModifier: sum; Equipment Bonus event (base 4)' },
  'benefit_increase_cps_per_day_passed': { term: 'cps.days', rule: 'sumPerDay', modelled: true, bucket: 'valued', confidence: 'G', basis: 'code [G]', source: 'PlayerInventory.cpsPercentagePerDay: sum; one cpsBonusList entry = daysPassedSinceStartedCapped * sum' },
  'benefit_increase_cps_per_minion_level': { term: 'cps.minions', rule: 'sumPerMinionLevel', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'Minion.passiveCpS of ref.minion: sum; one cpsBonusList entry per minion = minion.level * passiveCpS' },
  'benefit_increase_craftable_temporary_items_duration': { term: 'materials', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.temporaryCraftableItemsTimeModifier: list_product; temporary item duration' },
  'benefit_increase_critical_gather_chance': { term: 'souls.critChance', rule: 'sum', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.criticalGatherChance: sum; critical roll: chance >= Random.Range(0f, 100f)' },
  'benefit_increase_critical_gather_yield': { term: 'souls.critMultiplier', rule: 'product', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.criticalGatherYieldBonus: list_product; criticalGatherYield = 2 * PRODUCT(1 + v/100)' },
  'benefit_increase_diamond_chance': { term: 'coins.gems.Diamond', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.diamondChance: sum; gem roll' },
  'benefit_increase_double_material_chance': { term: 'materials', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.doubleMaterialsChance: sum; double material roll' },
  'benefit_increase_drop_chance': { term: 'materials', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.dropChance AND PlayerInventory.giantsDropChance: sum; material drop roll' },
  'benefit_increase_effects_of_stone_of_time': { term: 'stones.overcharge', rule: 'stoneOvercharge', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'StoneOfTime.modifiers of ref.stoneOfTime: list_product; every benefit value of that stone * PRODUCT(1 + v/100)' },
  'benefit_increase_emerald_chance': { term: 'coins.gems.Emerald', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.emeraldChance: sum; gem roll' },
  'benefit_increase_enemies_spawn': { term: 'rates.enemySpawn', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.enemySpawnChanceBonus: sum; enemy pattern gap / (1 + sum/100)' },
  'benefit_increase_enemy_coins_and_souls': { term: 'souls.enemy+coins.enemy', rule: 'productPerEnemy', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'Enemy.coinsAndSoulsBoost of ref.enemy and of its whole evolution chain: list_product; coins and souls of that enemy' },
  'benefit_increase_enemy_level': { term: 'world.evolution', rule: 'replace', modelled: true, bucket: 'valued', confidence: 'C2', basis: 'data', source: 'no handler in AddBenefit (checked directly by the game); world state from the game data' },
  'benefit_increase_enemy_pattern_level': { term: 'rates.patternSize', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.enemyPatternLevels: count; enemy pattern pool' },
  'benefit_increase_equipment_cps_s': { term: 'cps.equipment', rule: 'productPerEquipment', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'Power.multiplier of ref.equipment: product_in_place; per-piece CpS factor' },
  'benefit_increase_free_silver_random_box': { term: 'events.silver', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.freeSilverRandomBoxChance: sum; free silver box roll' },
  'benefit_increase_giant_instant_kill_chance': { term: 'rates.damage', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.giantsInstantKillChance: sum; giant instant kill roll' },
  'benefit_increase_giants_drop_chance': { term: 'materials', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.giantsDropChance: sum; material drop roll of giants' },
  'benefit_increase_giants_souls_bonus': { term: 'souls.giants', rule: 'product', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.giantsSoulsBonus: list_product; souls of giants' },
  'benefit_increase_giants_spawn_rate': { term: 'rates.giantSpawn', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.giantsChanceModifier: sum; giant gap / (1 + sum/100)' },
  'benefit_increase_golden_random_box_chance': { term: 'events.golden', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.goldenRandomBoxChance: sum; golden box roll' },
  'benefit_increase_idle_cps': { term: 'offline.cps', rule: 'product', modelled: true, bucket: 'valued', confidence: 'G', basis: 'code [G]', source: 'PlayerInventory.idleCPSMultiplierList: list_product; offline coins = (CpS + kill coins) x PRODUCT (expectedOfflineCoinsPerSecond)' },
  'benefit_increase_idle_souls_bonus': { term: 'offline.souls', rule: 'product', modelled: true, bucket: 'valued', confidence: 'G', basis: 'code [G]', source: 'PlayerInventory.idleSoulsBonus: list_product; souls of a kill made while the game is closed (expectedOfflineSoulsPerSecond)' },
  'benefit_increase_idle_souls_per_an_equipment_level': { term: 'offline.souls', rule: 'perLevelOne', modelled: true, bucket: 'valued', confidence: 'G', basis: 'code [G]', source: 'PlayerInventory.idleSoulsBonus: one entry v * ref.equipment.level; offline souls' },
  'benefit_increase_magnet_radius': { term: 'qol', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.magnetPowerModifier: sum; magnet' },
  'benefit_increase_magnet_strength': { term: 'qol', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.increaseMagnetStrength: list_product; magnetStrength = 14 * PRODUCT(1 + v/100)' },
  'benefit_increase_max_hp_during_boss_fights': { term: 'bossFight', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.playerHeartsAmount: count; boss fights' },
  'benefit_increase_maximum_coimbo_multiplier': { term: 'coins.pickup.coimbo', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'CoimboManager.maxMultiplier: sum; coimbo (base 10)' },
  'benefit_increase_mimic_slay_chance': { term: 'minigames.chestHunt', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.mimicSlayChance: sum; chest hunt mimic roll' },
  'benefit_increase_minimum_chest_hunt_multipliers': { term: 'minigames.chestHuntMinMultipliers', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.minimumChestHuntMultipliers: sum; chest hunt (base 2)' },
  'benefit_increase_minimum_coimbo_multiplier': { term: 'coins.pickup.coimbo', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'CoimboManager.minMultiplier: sum; coimbo (base 1)' },
  'benefit_increase_minion_souls_bonus': { term: 'sp.minions', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.minionsSoulsBonus: list_product; minion mission reward' },
  'benefit_increase_minions_daily_bonus_hours_to_forward': { term: 'sp.minions', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.dailyMinionBonusHoursToForward: sum; daily minion bonus hours (base 3)' },
  'benefit_increase_minions_reward_by_spent_sp': { term: 'sp.minions', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.minionsRewardMultiplierPerSpentSP; innerPowerCap = max(innerPowerCap, ref.value2): sum; minion reward extra term' },
  'benefit_increase_offline_drop_chance': { term: 'materials', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.offlineDropChance: sum; offline material drop (base 1)' },
  'benefit_increase_offline_sp_ad_bonus': { term: 'offline.souls', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.SPAdBonus: list_product; ad bonus on offline Slayer Points (not read)' },
  'benefit_increase_quest_progress_per_kill': { term: 'quests', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.questProgressPerKill: sum; quest progress (base 1)' },
  'benefit_increase_quests_level': { term: 'quests', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization; wiki Quests ("stack additively")' },
  'benefit_increase_rage_mode_coins_multiplier': { term: 'coins.rage', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.rageModeCoinsMultiplier: sum; coin pick-up in Rage: added to the event multiplier' },
  'benefit_increase_rage_mode_duration': { term: 'rates.rageDuration', rule: 'product', modelled: true, bucket: 'partial', confidence: 'G', basis: 'code [G]', source: 'PlayerInventory.increaseRageModeDuration: list_product; Rage duration' },
  'benefit_increase_rage_mode_souls_multiplier': { term: 'souls.rage', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.rageModeSoulsMultiplier: sum; sword kill in Rage: souls * sum (the sum itself is the multiplier, not a percentage)' },
  'benefit_increase_random_box_quests_progress': { term: 'quests', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.randomBoxQuestsProgress: sum; quest progress (base 1)' },
  'benefit_increase_random_event_cps_multiplier': { term: 'events.cpsMultiplier', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.maxCpSMultiplierFromRandomBox: sum; CpS Bonus event multiplier (base = cpsBonus9x.cpsMultiplier, 9)' },
  'benefit_increase_ruby_chance': { term: 'coins.gems.Ruby', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.rubyChance: sum; gem roll, percentage points' },
  'benefit_increase_sapphire_chance': { term: 'coins.gems.Sapphire', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.sapphireChance: sum; gem roll' },
  'benefit_increase_shiny_rate': { term: 'souls.shiny', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.shinyChance: sum; shiny roll' },
  'benefit_increase_silver_random_box_amount': { term: 'events.silver', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.silverRandomBoxesAmount: sum; silver boxes per claim (base 4)' },
  'benefit_increase_slay_soul_multiplier': { term: 'souls.inGame', rule: 'product', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.slaySoulsMultiplierList: list_product; souls per in-game kill' },
  'benefit_increase_slayer_coin_multiplier': { term: 'coins.enemy', rule: 'product', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.enemySlayRewardMultiplierList: list_product; coins per kill' },
  'benefit_increase_souls': { term: 'souls.generic', rule: 'product', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.soulsBonusList: list_product; souls (SlayerPoints.SoulsBonus)' },
  'benefit_increase_souls_achievement_multiplier': { term: 'souls.achievements', rule: 'productPerAchievement', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.soulsBonusList: list_product; souls; EACH source is its own factor (1 + v*N/100)' },
  'benefit_increase_souls_bonus_per_wind_dash_kill': { term: 'souls.windDash', rule: 'product', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.windDashSoulsBonus: list_product; souls of a sword kill made while Wind Dash is active' },
  'benefit_increase_souls_bonus_random_event_duration': { term: 'events.soulsDuration', rule: 'product', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'RandomEventManager.soulsBonus.durationModifier (AddDurationModifier): list_product; Souls Bonus event duration' },
  'benefit_increase_souls_by_lifetime_sp': { term: 'souls.soulReaper', rule: 'sumPerTotalSP', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.soulsBonusMultiplier: sum; SoulsBonus: souls * (1 + sum/100)' },
  'benefit_increase_souls_from_enemy_type': { term: 'souls.enemyType', rule: 'productPerEnemyType', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'EnemyType.soulsMultiplier of ref.enemyType: list_product; souls of enemies of that element' },
  'benefit_increase_souls_in_dimension': { term: 'souls.location', rule: 'productPerMap', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.dimensionSoulsBoost[ref.map]: list_product; entries of the CURRENT map are appended to soulsBonusList (one factor each)' },
  'benefit_increase_spawn_question_block': { term: 'events.boxRate', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.randomBoxChanceBonus: sum; random box timer / (1 + sum/100)' },
  'benefit_increase_special_random_box_chance': { term: 'events.special', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.specialRandomBoxChance: sum; special box roll' },
  'benefit_increase_spirit_boost': { term: 'minigames.bonusStage', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.spiritBoostBonusStageChance: sum; spirit boost roll (base 15)' },
  'benefit_increase_sword_damage_bosses': { term: 'bossFight', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.swordDamageToBossesModifier: list_product; swordDamageToBosses = 8 * PRODUCT(1 + v/100)' },
  'benefit_increase_sword_damage_modifier': { term: 'rates.swordDamage', rule: 'product', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.swordDamageModifier: list_product; swordDamage = 5 * PRODUCT(1 + v/100)' },
  'benefit_increase_time_of_random_events': { term: 'events.duration', rule: 'product', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.randomEventsTimeModifier: list_product; random event duration' },
  'benefit_increase_zynium_chance': { term: 'coins.gems.Zynium', rule: 'sum', modelled: true, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.zyniumChance: sum; gem roll' },
  'benefit_minion_extra_levels_per_claim': { term: 'sp.minions', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.minionsExtraLevels: sum; minion levels per claim' },
  'benefit_minion_time_bonus': { term: 'sp.minions', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.minionsTimeBonus: sum; minion mission duration * (1 - sum/100)' },
  'benefit_passive_silver_random_boxes_after_game_closed': { term: 'events.silver', rule: 'none', modelled: false, bucket: 'partial', confidence: 'UNK', basis: 'inferred', source: 'no handler in AddBenefit; localization only' },
  'benefit_pitfall_covers': { term: 'minigames.bonusStage', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
  'benefit_slay_giants_while_idle': { term: 'offline.giantChance', rule: 'sum', modelled: true, bucket: 'valued', confidence: 'G', basis: 'code [G]', source: 'PlayerInventory.giantsIdleSlayChance: sum; share of offline kills that are giants (percent)' },
  'benefit_slay_while_idle_bonus': { term: 'offline.killInterval', rule: 'productDecrease', modelled: true, bucket: 'valued', confidence: 'G', basis: 'code [G]', source: 'PlayerInventory.slayEnemiesWhileIdleList: list_product_dec; secondsToSlayEnemiesWhileIdle = 30 * PRODUCT(1 - v/100)' },
  'benefit_souls_bonus_per_every_equipment_level': { term: 'souls.equipmentLevels', rule: 'perLevelEvery', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.soulsBonusByEquipmentAmount: sum; one soulsBonusList entry PER EQUIPMENT PIECE = piece.level * sum' },
  'benefit_souls_bonus_per_one_equipment_level': { term: 'souls.equipmentLevels', rule: 'perLevelOne', modelled: true, bucket: 'valued', confidence: 'D', basis: 'code [D]', source: 'Power.soulsBonusPerLevel of ref.equipment: list_product; one soulsBonusList entry per source = piece.level * v' },
  'benefit_unlock_boss_dark_divinity': { term: 'unlock', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
  'benefit_unlock_boss_fight_special_random_box': { term: 'unlock', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.specialBossesChance[ref.map]: sum; special box boss chance' },
  'benefit_unlock_character': { term: 'unlock', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
  'benefit_unlock_equipment': { term: 'cps.equipment', rule: 'none', modelled: false, bucket: 'partial', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; data Power.baseCost / benefitAmount' },
  'benefit_unlock_giant': { term: 'world.giant', rule: 'flag', modelled: true, bucket: 'partial', confidence: 'S1', basis: 'data', source: 'no handler in AddBenefit (checked directly by the game); world state from the game data' },
  'benefit_unlock_in_jewels_of_soul_tab': { term: 'unlock', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
  'benefit_unlock_loadout': { term: 'unlock', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
  'benefit_unlock_minion': { term: 'sp.minions', rule: 'none', modelled: false, bucket: 'partial', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; data Minion; wiki Minions' },
  'benefit_unlock_new_ascension_upgrades': { term: 'unlock', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
  'benefit_unlock_new_color_variant': { term: 'unlock', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
  'benefit_unlock_new_craftable_items': { term: 'unlock', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
  'benefit_unlock_new_dark_divinities': { term: 'unlock', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
  'benefit_unlock_new_divinities': { term: 'unlock', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
  'benefit_unlock_npc_in_village': { term: 'unlock', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
  'benefit_unlock_stone_of_time': { term: 'unlock', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
  'nokey:Decrease Minions Cost': { term: 'sp.minions', rule: 'none', modelled: false, bucket: 'partial', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.minionsCost: list_product_dec; minion mission cost' },
  'nokey:Equipment Level After Ascending': { term: 'qol', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'Power.levelAfterAscend of ref.equipment: sum; equipment level after an ascension' },
  'nokey:Get Astral Key': { term: 'unlock', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
  'nokey:Increase Armory Chest Chance From Grapple Run': { term: 'armory', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'PlayerInventory.armoryItemGrappleRunChance: sum; armory roll (base 20)' },
  'nokey:Remove Requirement From Temporary Craftable Item': { term: 'unlock', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'D', basis: 'code [D]', source: 'materialsRequired of ref.craftableItem: special; crafting' },
  'nokey:Unlock Supply Box': { term: 'unlock', rule: 'none', modelled: false, bucket: 'unvalued', confidence: 'S1', basis: 'wiki', source: 'no handler in AddBenefit; localization' },
});

const CONF_ORDER = ['D', 'G', 'C2', 'S1', 'INF', 'UNK'];
/** The weaker of two confidence tags (D > G > C2 > S1 > INF > UNK). */
export const worstConfidence = (a, b) => (a == null ? b : b == null ? a : CONF_ORDER[Math.max(CONF_ORDER.indexOf(a), CONF_ORDER.indexOf(b))]);

/** Effect type key of a NewBenefit object ('nokey:<name>' for the six types without a localization key). */
export function effectKey(benefit) {
  if (!benefit) return null;
  for (const k of [benefit.description, benefit.name]) if (typeof k === 'string' && k.startsWith('benefit_')) return k;
  return `nokey:${benefit.m_Name ?? ''}`;
}

// ───────────────────────────── indexes over the game data (once per game object) ─────────────────────────────

const SOURCE_CLASSES = ['Upgrade', 'AscensionSkill', 'Divinity', 'PermanentCraftableItem', 'TemporaryCraftableItem'];
const INDEX = new WeakMap();

function gameIndex(game) {
  let ix = INDEX.get(game);
  if (ix) return ix;
  const keyById = new Map(game.all('NewBenefit').map(b => [b.id, effectKey(b)]));
  const enemies = new Map(game.all('Enemy').map(e => [e.id, e]));
  const baseOf = e => { let x = e; const seen = new Set(); while (x.evolutionBackward && !seen.has(x.id)) { seen.add(x.id); const prev = enemies.get(x.evolutionBackward.id); if (!prev) break; x = prev; } return x; };
  const evolutionUpgrade = new Map(), giantUnlock = new Map();
  for (const u of game.all('Upgrade')) {
    const k = keyById.get(u.newBenefit?.benefit?.id);
    if (k === 'benefit_increase_enemy_level' && u.newBenefit.enemy) evolutionUpgrade.set(u.newBenefit.enemy.id, u.id);
    if (k === 'benefit_unlock_giant' && u.newBenefit.enemy) giantUnlock.set(u.newBenefit.enemy.id, u.id);
  }
  const powers = game.all('Power'), powerByName = new Map(powers.map(p => [p.m_Name, p]));
  const skillByName = new Map(game.all('AscensionSkill').map(n => [n.m_Name, n.id]));
  const special = {};
  for (const [flag, name] of Object.entries(SPECIAL_SKILLS)) special[flag] = skillByName.get(name) ?? null;
  // patterns per dimension: composition from the community sheet table kept in engine/sources.js (the data pack has
  // the level and the maps of each pattern but not its enemies). The game picks uniformly among the patterns of the
  // location whose level the player has unlocked [code D]; all levels are assumed unlocked here.
  const patterns = {};
  for (const [family, count, maps, second] of SHEET_PATTERNS) for (const [mapId, flag] of Object.entries(maps)) {
    if (!flag) continue;
    const p = patterns[mapId] ??= { count: 0, perFamily: {} };
    if (!second) p.count++;                      // a two-family pattern is listed once per family: count it once
    p.perFamily[family] = (p.perFamily[family] ?? 0) + count;
  }
  const maps = game.all('Map').map(m => {
    const list = (m.enemies ?? []).map(r => enemies.get(r.id)).filter(Boolean), g = list.find(e => e.isGiant);
    return { id: m.id, name: game.label(m), unlockedWith: m.unlockedWith?.id ?? null, families: list.filter(e => !e.isGiant).map(e => baseOf(e)), giant: g ? baseOf(g) : null, patterns: patterns[m.id] ?? { count: 1, perFamily: {} } };
  });
  const gemValues = { ...GEM_VALUES };
  for (const c of game.all('Collectable')) if (c.m_Name in gemValues && Number(c.rewardAmount) > 0) gemValues[c.m_Name] = Number(c.rewardAmount);
  const soulUpgradeByUpgrade = new Map(game.all('SoulUpgrade').filter(s => s.upgrade).map(s => [s.upgrade.id, s]));
  // every object that carries a structured effect, flattened once
  const carriers = [];
  for (const cls of SOURCE_CLASSES) for (const o of game.all(cls)) {
    const nb = o.newBenefit;
    if (!nb?.benefit) continue;
    const su = cls === 'Upgrade' ? soulUpgradeByUpgrade.get(o.id) : null;
    carriers.push({ cls, id: o.id, temporary: cls === 'TemporaryCraftableItem', soulUpgradeBonus: su ? (Number(su.enhancementBonusPerLevel) || 0) / 100 : 0,
      key: keyById.get(nb.benefit.id) ?? null, value: Number(nb.value) || 0, value2: nb.value2 ?? null, equipment: nb.equipment?.id ?? null, enemy: nb.enemy?.id ?? null,
      enemyType: nb.enemyType?.name ?? null, map: nb.map?.id ?? null, minion: nb.minion?.id ?? null, stone: nb.stoneOfTime?.id ?? null, src: { cls, id: o.id, name: game.label(o) } });
  }
  const divinityByName = new Map(game.all('Divinity').map(d => [d.m_Name, d]));
  // objects whose ownership switches other parts of the state on (readState and applyPurchase)
  const chestKeyId = game.all('Upgrade').find(u => u.m_Name === 'Chest Hunt Key')?.id ?? null;
  const divinitySkills = ['Divinities', 'Blessing of Cronus'].map(n => skillByName.get(n)).filter(Boolean), loadoutSkill = skillByName.get('Armory Loadouts') ?? null;
  ix = { chestKeyId, divinitySkills, loadoutSkill, divinityByName, keyById, enemies, baseOf, evolutionUpgrade, giantUnlock, powers, powerByName, skillByName, special, maps, gemValues, soulUpgradeByUpgrade, carriers, stoneModel: buildStoneModel(game) };
  INDEX.set(game, ix);
  return ix;
}

// ───────────────────────────── state: what the player owns ─────────────────────────────

/**
 * Everything the model needs from the save, as a plain object (survives JSON.stringify; applyPurchase edits a copy).
 * Ownership rules: Upgrade = 1, or its Upgrade of Time is active (the game sets `bought` on the wrapped upgrade);
 * AscensionSkill = 1 or 2, and a node with astralLock counts only at 2; Divinity "a#b" with b = 1;
 * PermanentCraftableItem = 1; TemporaryCraftableItem = time left > 0 (kept apart in `temporary`).
 * @param {object} game indexGame(...)  @param {object} save indexSave(...)
 */
export function readState(game, save) {
  const ix = gameIndex(game);
  const owned = {}, temporary = {}, soulUpgradeLevels = {}, equipmentLevels = {}, stoneRanks = {}, minionLevels = {};
  const uotByUpgrade = new Map(game.all('UpgradeOfTime').filter(t => t.upgrade).map(t => [t.upgrade.id, t]));
  for (const u of game.all('Upgrade')) { const t = uotByUpgrade.get(u.id); if (save.int.get(u.id) === 1 || (t && save.int.get(t.id) === 1)) owned[u.id] = true; }
  for (const n of game.all('AscensionSkill')) { const v = save.int.get(n.id) ?? 0; if (n.astralLock ? v === 2 : v >= 1) owned[n.id] = true; }
  // Divinities count only while the Ascension Upgrade Divinities or Blessing of Cronus is active [code D, Divinities.CheckUnlocked]
  const divinitiesEnabled = ix.divinitySkills.some(id => owned[id]);
  // the Divinities the save has switched on, whether they count right now or not (applyPurchase needs them when a
  // purchase switches the system on)
  const divinitiesInSave = game.all('Divinity').filter(d => String(save.str.get(d.id) ?? '').split('#')[1] === '1').map(d => d.id);
  if (divinitiesEnabled) for (const id of divinitiesInSave) owned[id] = true;
  for (const c of game.all('PermanentCraftableItem')) if (save.int.get(c.id) === 1) owned[c.id] = true;
  for (const c of game.all('TemporaryCraftableItem')) if (Number(save.str.get(c.id) ?? 0) > 0) temporary[c.id] = true;
  for (const s of game.all('SoulUpgrade')) if (s.upgrade) soulUpgradeLevels[s.upgrade.id] = save.int.get(s.id) ?? 1;
  for (const p of ix.powers) equipmentLevels[p.id] = save.num(p.id, 0);
  for (const st of ix.stoneModel.stones) stoneRanks[st.key] = save.num(st.id, 0);
  for (const m of game.all('Minion')) minionLevels[m.id] = Number(String(save.str.get(m.id) ?? '').split('#')[1] ?? 0) || 0;
  const linesOf = items => {
    const out = [];
    for (const item of items) for (const line of item.stats ?? []) {
      if (!line.benefitKey) continue;
      out.push({
        key: line.benefitKey, value: line.roundDigits != null ? line.amount * 100 : line.value,
        equipment: line.perLevelOf || line.equipment ? ix.powerByName.get(line.perLevelOf || line.equipment)?.id ?? null : null,
        enemyType: line.enemyType ?? null, map: line.map ?? null,
        src: { cls: 'Armory', id: String(item.uid), name: `${item.name} +${item.level}${item.excellent ? ' Excellent' : ''}` },
      });
    }
    return out;
  };
  const resolvedArmory = resolveArmory(game, save);
  const armory = linesOf(resolvedArmory.items.filter(item => item.equipped));
  // auto loadouts (ACTIVITY_LOADOUTS): the items the game equips for an activity, when auto-equip is on [inferred:
  // the text before '#' of the stored loadout is the toggle; the loadout replaces the whole equipped set]
  // armoryLoadoutsStored: what the save holds; armoryLoadouts: what counts, i.e. the same once the Ascension Upgrade
  // "Armory Loadouts" is owned (applyPurchase switches it on when that upgrade is bought)
  const armoryLoadoutsStored = {}, loadoutSkill = ix.loadoutSkill;
  for (const [purpose, typeName] of Object.entries(ACTIVITY_LOADOUTS)) {
    const type = game.all('LoadoutType').find(l => l.m_Name === typeName), lo = type && (resolvedArmory.loadouts ?? []).find(l => l.id === `auto_${type.id}`);
    if (!lo || String(lo.flag) !== '1' || !(lo.items?.length)) continue;
    armoryLoadoutsStored[purpose] = { name: lo.name, sameAsEquipped: !!lo.sameAsEquipped, lines: linesOf(lo.items.filter(item => item.meetsRequirement !== false)) };
  }
  const armoryLoadouts = loadoutSkill && save.int.get(loadoutSkill) >= 1 ? armoryLoadoutsStored : {};
  const started = save.num('Started Date', 0), last = save.num('Last Played Date', 0);
  const n = key => save.num(key, 0);
  const state = {
    owned, temporary, soulUpgradeLevels, equipmentLevels, stoneRanks, minionLevels, armory, armoryLoadouts, armoryLoadoutsStored, divinitiesEnabled, divinitiesInSave,
    achievements: game.all('Achievement').filter(a => save.int.get(a.id) === 1).length,
    totalSP: n('Lifetime Slayer Points'), unclaimedSP: n('Pre Slayer Points'), slayerPoints: n('Slayer Points'),
    coins: n('Coins'), divinityPoints: n('Divinity Points'), ultraSlayerPoints: n('Ultra Slayer Points'),
    daysPlayed: started > 0 && last > started ? (last - started) / 86400 : 0, lastPlayed: last,
    currentMap: save.text('Current Map ID') || null, ascensionCoinsRecord: n('Current Ascension Coins Record'), lifetimeCoins: n('Lifetime Coins'), chestHuntKeyOwned: undefined,
    counters: {
      enemiesSlayed: n('Enemies Slayed'), arrowKills: n('Enemies Slayed With Arrows'), windDashKills: n('Wind Dash Kills'), giantsSlayed: n('Giants Slayed'), idleKills: n('Enemies Slayed While Idle'),
      randomBoxes: n('Random Boxes'), silverBoxes: n('Silver Random Boxes Activated'), goldenBoxes: n('Golden Random Boxes Activated'),
      rageModes: n('Rage Mode Amount'), chestHunts: n('Chest Hunts'), bonusStages: n('Bonus Stage Completed'), boosts: n('Boosts Amount'), ascensions: n('Ascensions'), ultraAscensions: n('Ultra Ascensions'),
      ascendingHeights: Number(save.text('ah_1').split('#')[0]) || 0, grappleRuns: Number(save.text('grapplerun').split('#')[0]) || 0,
      collectables: n('Coins Picked Up') + n('Rubies Picked Up') + n('Sapphires Picked Up') + n('Emeralds Picked Up') + n('Diamonds Picked Up') + n('Zyniums Picked Up'),
    },
  };
  state.chestHuntKeyOwned = ix.chestKeyId ? !!owned[ix.chestKeyId] : false;
  return state;
}

// ───────────────────────────── the model ─────────────────────────────

/** Multiplier value of a term: product part x (1 + sum part / 100). 1 for a missing term. */
export const termFactor = t => (t ? t.product * (1 + t.sum / 100) : 1);
/** Native additive value of a term (percent points, "x" units, counts): sum part x product part. 0 for a missing term. */
export const termSum = t => (t ? t.sum * t.product : 0);

const TERM_LABELS = {
  'cps.multiplier': 'CpS bonus (list)', 'cps.achievements': 'CpS per achievement', 'cps.equipmentLevels': 'CpS per equipment level', 'cps.days': 'CpS per day played',
  'cps.minions': 'CpS per minion level', 'cps.ascension': 'Ascension CpS bonus boost', 'cps.equipment': 'Equipment upgrades', 'coins.value': 'Coin value (% of CpS per coin)', 'coins.flat': 'Coin value (flat)',
  'coins.pickup': 'Coin pick up bonus', 'coins.enemy': 'Coins from enemies', 'coins.gems': 'Gem chance', 'souls.generic': 'Souls bonus (list)', 'souls.achievements': 'Souls per achievement',
  'souls.equipmentLevels': 'Souls per equipment level', 'souls.soulReaper': 'Soul Reaper', 'souls.inGame': 'In-game slay souls', 'souls.critChance': 'Critical chance',
  'souls.critMultiplier': 'Souls from criticals', 'souls.giants': 'Souls from Giants', 'souls.bow': 'Souls with the Bow', 'souls.windDash': 'Souls per Wind Dash kill',
  'souls.rage': 'Rage Mode souls multiplier', 'souls.shiny': 'Shiny chance', 'souls.enemyType': 'Souls from an element', 'souls.location': 'Souls in a location', 'souls.enemy': 'Souls of one enemy',
  'rates.enemySpawn': 'Enemy spawn', 'rates.giantSpawn': 'Giant spawn', 'rates.coinSpawn': 'Coin spawn', 'rates.coinPatternLevel': 'Coin pattern level', 'rates.swordDamage': 'Sword damage',
  'rates.rageDuration': 'Rage Mode duration', 'rates.rageCooldown': 'Rage Mode cooldown', 'rates.boostSpeed': 'Boost max speed', 'rates.boostCooldown': 'Boost cooldown',
  'events.cpsMultiplier': 'CpS event multiplier (added to 9)', 'events.equipmentPerLevel': 'Equipment Bonus event, % per level (added to 4)', 'coins.rage': 'Rage Mode coin multiplier',
  'minigames.chestHuntCoinTokens': 'Chest Hunt Coin Tokens', 'minigames.chestHuntMultiplier': 'Chest Hunt multiplier bonus', 'minigames.chestHuntMinMultipliers': 'Chest Hunt extra multiplier chests',
  'offline.killInterval': 'Seconds per offline kill', 'offline.cps': 'Game closed CpS bonus', 'offline.souls': 'Game closed Souls bonus', 'offline.giantChance': 'Offline Giant slay chance',
  'events.specialBoxChance': 'Special Random Box chance', 'events.goldenBoxChance': 'Golden Random Box chance', 'materials.dropChance': 'Drop chance', 'materials.giantsDropChance': 'Giants drop chance',
  'materials.offlineDropChance': 'Offline drop chance', 'rates.bowDamageSmall': 'Bow damage to small enemies', 'rates.bowDamageGiants': 'Bow damage to Giants', 'rates.bowDamageBosses': 'Bow damage to bosses',
  'rates.swordDamageBosses': 'Sword damage to bosses', 'armory.excellentChance': 'Armory Excellent chance', 'armory.optionChance': 'Armory option chance', 'armory.chestHuntChance': 'Armory chest chance (Chest Hunt)',
  'armory.bonusStageChance': 'Armory chest chance (Bonus Stage)', 'armory.ascendingHeightsChance': 'Armory chest chance (Ascending Heights)', 'armory.grappleRunChance': 'Armory chest chance (Grapple Run)',
  'minigames.mimicSlayChance': 'Mimic slay chance', 'minigames.chestHuntSoulTokens': 'Chest Hunt Soul Tokens', 'minigames.ascendingHeightsBonus': 'Ascending Heights coins and souls',
  'rates.arrowSpeed': 'Arrow shot speed',
  'minigames.frozenBoost': 'Token value boost (Frozen Coins / Souls)', 'minigames.bonusStageRewards': 'Bonus Stage rewards',
  'events.boxRate': 'Random Box spawn', 'events.nonCoins': 'Non-Coins event chance', 'events.duration': 'Random Event duration', 'events.soulsDuration': 'Souls Bonus event duration',
  'stones.overcharge': 'Stone of Time Overcharge', 'world.evolution': 'Enemy evolutions', 'world.giant': 'Giants unlocked', 'costs.upgrades': 'Upgrade discounts', 'costs.evolutions': 'Enemy evolution discounts',
};

/**
 * How a term is used by the formulas, so a screen never has to map terms to model.derived by hand.
 *   kind 'factor'   value multiplies income (1.25 = +25%)
 *        'share'    value x CpS is added to the coin value
 *        'chance'   value is a probability 0..1
 *        'sum'      value is added in the unit given (coins, percentage points, tokens ...)
 *        'count'    value is a number of levels / chests
 *        'time'     value in seconds;  'speed' in speed units;  'damage' in hit points
 *        'info'     no number (world changes, price reductions: see sources)
 * @returns {{kind:string, value:number|null, unit:string}}
 */
function termReading(t, D) {
  const id = t.id, f = termFactor(t), sum = termSum(t);
  if (id === 'cps.ascension') return { kind: 'factor', value: D.ascensionCps, unit: 'x CpS (1 + 1% x Total SP x (1 + boosts))' };
  if (id === 'coins.value') return { kind: 'share', value: f - 1, unit: 'x CpS per coin' };
  if (id === 'coins.flat') return { kind: 'sum', value: sum, unit: 'coins per coin' };
  if (id === 'souls.critChance' || id === 'souls.shiny' || id.startsWith('coins.gems.')) return { kind: 'chance', value: Math.min(1, Math.max(0, sum / 100)), unit: 'probability' };
  if (id === 'souls.critMultiplier') return { kind: 'factor', value: CRIT_BASE_MULTIPLIER * f, unit: 'x souls on a critical' };
  if (id === 'souls.rage') return { kind: 'factor', value: sum, unit: 'x souls for sword kills in Rage Mode' };
  if (id === 'coins.rage') return { kind: 'sum', value: sum, unit: 'x coin pick-ups in Rage Mode (added to the Coin Value event)' };
  if (id === 'rates.enemySpawn' || id === 'rates.giantSpawn' || id === 'rates.coinSpawn' || id === 'events.boxRate') return { kind: 'factor', value: 1 + sum / 100, unit: 'x spawn rate' };
  if (id === 'rates.swordDamage') return { kind: 'damage', value: D.swordDamage, unit: 'damage per hit' };
  if (id === 'rates.rageDuration') return { kind: 'time', value: D.rageDuration, unit: 'seconds' };
  if (id === 'rates.rageCooldown') return { kind: 'time', value: D.rageCooldown, unit: 'seconds' };
  if (id === 'rates.boostCooldown') return { kind: 'time', value: D.boost.cooldown, unit: 'seconds' };
  if (id === 'rates.boostSpeed') return { kind: 'speed', value: D.boost.maxSpeed, unit: 'extra speed at activation (base run speed 200)' };
  if (id === 'rates.coinPatternLevel') return { kind: 'count', value: sum, unit: 'coin pattern level' };
  if (id === 'events.nonCoins') return { kind: 'sum', value: sum, unit: 'percentage points off the Coins event chance' };
  if (id === 'events.cpsMultiplier') return { kind: 'sum', value: D.events.cpsMultiplier, unit: 'x CpS during the CpS event (normal box)' };
  if (id === 'events.equipmentPerLevel') return { kind: 'sum', value: D.events.equipmentPercentPerLevel, unit: '% CpS per level during the Equipment Bonus event' };
  if (id === 'minigames.chestHuntCoinTokens') return { kind: 'count', value: D.chestHunt.coinTokensPerChest, unit: 'coin tokens per chest' };
  if (id === 'minigames.chestHuntMultiplier') return { kind: 'sum', value: sum, unit: 'added to every multiplier chest' };
  if (id === 'minigames.chestHuntMinMultipliers') return { kind: 'count', value: sum, unit: 'extra multiplier chests' };
  if (id === 'offline.killInterval') return { kind: 'time', value: STAT_BASES.offlineKillSeconds * f, unit: 'seconds per offline kill' };
  if (id === 'offline.giantChance') return { kind: 'chance', value: Math.min(1, Math.max(0, sum / 100)), unit: 'share of offline kills that are Giants' };
  if (id === 'minigames.chestHuntSoulTokens') return { kind: 'count', value: D.tokens.soulTokensPerChest, unit: 'soul tokens per chest' };
  if (id === 'minigames.ascendingHeightsBonus') return { kind: 'factor', value: 1 + sum / 100, unit: 'x the Ascending Heights chest' };
  if (/^(events\.(specialBoxChance|goldenBoxChance)|materials\.|armory\.|minigames\.mimicSlayChance|rates\.arrowSpeed)/.test(id)) return { kind: 'sum', value: sum, unit: 'percentage points' };
  if (id.startsWith('world.') || id.startsWith('costs.') || id.startsWith('stones.')) return { kind: 'info', value: null, unit: '' };
  return { kind: 'factor', value: f, unit: 'x' };
}

/**
 * Chance of each Random Event for one box. The game shuffles the events and walks the list, taking the first event
 * whose own roll passes (chance >= Random(0, 100)); if none passes it starts over. So
 * P(i) is proportional to p_i x INTEGRAL_0^1 PRODUCT_{j != i} (1 - t p_j) dt, p = chance / 100. [code G:
 * RandomEventManager.SelectRandomEvent / GetRandomEvent; the closed form is derived from the read algorithm]
 * An event whose requirements are not met STAYS in the walk: it can win a pass, which is then thrown away and the
 * whole procedure starts again [code D, CheckEventRequirements; code_secrets.md 7.4]. So every event is listed with its
 * chance and `eligible` says which may be returned: P(i) = P_raw(i) / SUM over eligible of P_raw.
 * @param {Record<string, number>} chances  event -> chance in percent (all events, locked ones too)
 * @param {Record<string, boolean> | ((id: string) => boolean)} [eligible] default: every event
 * @returns {Record<string, number>} probabilities that sum to 1 (0 for an event that is not eligible)
 */
export function eventProbabilities(chances, eligible) {
  const keys = Object.keys(chances), p = keys.map(k => Math.min(1, Math.max(0, (Number(chances[k]) || 0) / 100)));
  const ok = k => (typeof eligible === 'function' ? !!eligible(k) : eligible ? eligible[k] !== false : true);
  // exact: the integrand is a polynomial in t; expand PRODUCT (1 - t p_j) and integrate term by term
  const raw = keys.map((_, i) => {
    if (!(p[i] > 0)) return 0;
    let poly = [1];
    for (let j = 0; j < p.length; j++) {
      if (j === i || !(p[j] > 0)) continue;
      const next = new Array(poly.length + 1).fill(0);
      for (let d = 0; d < poly.length; d++) { next[d] += poly[d]; next[d + 1] -= poly[d] * p[j]; }
      poly = next;
    }
    return p[i] * poly.reduce((sum, c, d) => sum + c / (d + 1), 0);
  });
  const total = keys.reduce((t, k, i) => t + (ok(k) ? raw[i] : 0), 0) || 1;
  return Object.fromEntries(keys.map((k, i) => [k, ok(k) ? raw[i] / total : 0]));
}

/**
 * Computes every term and derived number from a state. This is the single place where EFFECT_RULES is applied.
 * @param {object} game indexGame(...)
 * @param {object} state readState(...) or a modified copy
 * @param {object} [assumptions] overrides of DEFAULT_ASSUMPTIONS
 * @param {object} [constants] sceneConstants(gamedata.scene)
 * @returns {IncomeModel}
 */
export function computeModel(game, state, assumptions = {}, constants = sceneConstants()) {
  const A = { ...DEFAULT_ASSUMPTIONS, ...assumptions }, K = constants;
  A.calibrationByPart = Object.freeze(partCalibration(A));
  const ix = gameIndex(game);
  const notes = [];

  // 1. effect instances of everything owned
  const inst = [];
  for (const c of ix.carriers) {
    if (!(c.temporary ? A.includeTemporaryItems && state.temporary[c.id] : state.owned[c.id])) continue;
    const lvl = c.soulUpgradeBonus ? state.soulUpgradeLevels[c.id] ?? 1 : 1;
    inst.push(lvl > 1 ? { ...c, value: c.value * (1 + c.soulUpgradeBonus * (lvl - 1)) } : c);
  }
  // Stones of Time: each benefit is one more entry of its effect type; Overcharge multiplies the stone's values
  for (const st of ix.stoneModel.stones) {
    const rank = state.stoneRanks[st.key] ?? 0;
    if (!(rank > 0)) continue;
    const oc = inst.filter(i => EFFECT_RULES[i.key]?.rule === 'stoneOvercharge' && i.stone === st.id).reduce((f, i) => f * (1 + i.value / 100), 1);
    for (const b of st.benefits) {
      const v = benefitValue(b, rank) * oc * (b.unit === 'percent' ? 100 : 1);
      if (v) inst.push({ key: ix.keyById.get(b.benefitId) ?? null, value: v, src: { cls: 'StoneOfTime', id: st.id, name: `${st.name} (rank ${rank})` } });
    }
  }
  for (const line of state.armory ?? []) inst.push(line);
  // Divinities with code of their own (code_secrets.md section 4)
  const divinity = name => { const d = ix.divinityByName.get(name); return d && state.owned[d.id] ? d : null; };
  // Dark Projectiles [code D, PlayerInventory.CalculateValues]: its value (60) is appended to soulsBonusBowList (own factor)
  const darkProjectiles = divinity('Dark Projectiles');
  if (darkProjectiles) inst.push({ key: 'benefit_increase_bow_souls_bonus', value: Number(darkProjectiles.newBenefit?.value) || 0, src: { cls: 'Divinity', id: darkProjectiles.id, name: game.label(darkProjectiles) } });
  // Elemental Lock [code D, Enemy.GetCurrentStage]: the newest unlocked form of the locked element is used
  const elementalLock = inst.find(i => i.key === 'benefit_elemental_lock')?.enemyType ?? null;

  // 2. terms
  const terms = {};
  const term = id => (terms[id] ??= { id, label: TERM_LABELS[id] ?? TERM_LABELS[id.split('.').slice(0, 2).join('.')] ?? id, product: 1, sum: 0, confidence: null, sources: [] });
  const groups = new Map();
  const targetOf = (rule, i) => (rule === 'productPerEquipment' ? i.equipment : rule === 'productPerEnemyType' ? i.enemyType : rule === 'productPerMap' ? i.map
    : rule === 'productPerEnemy' ? (ix.enemies.has(i.enemy) ? ix.baseOf(ix.enemies.get(i.enemy)).id : null) : '');
  for (const i of inst) {
    const r0 = EFFECT_RULES[i.key];
    // income rules, or (for effect types the income model does not use) the rules of the Stats / offline / minigame values
    const specs = r0?.modelled ? [r0] : (STAT_RULES[i.key] ?? []).map(x => ({ ...x, confidence: 'D' }));
    for (const r of specs) {
      const tgt = targetOf(r.rule, i);
      if (tgt == null) continue;
      for (const base of r.term.split('+')) {
        const id = tgt ? `${base}.${tgt}` : base, gk = `${id}|${i.key}`;
        let g = groups.get(gk);
        if (!g) groups.set(gk, g = { id, key: i.key, rule: r, list: [] });
        g.list.push(i);
      }
    }
  }
  const SP = state.totalSP + (A.soulReaperCountsUnclaimed ? state.unclaimedSP : 0);
  const days = Math.min(state.daysPlayed, A.dayCap);
  const levelOf = id => state.equipmentLevels[id] ?? 0;
  for (const g of groups.values()) {
    const t = term(g.id), list = g.list, total = list.reduce((s, i) => s + i.value, 0);
    t.confidence = worstConfidence(t.confidence, g.rule.confidence);
    const push = (i, factor, extra) => t.sources.push({ name: i.src.name, cls: i.src.cls, id: i.src.id, key: g.key, rule: g.rule.rule, value: i.value, factor, ...extra });
    switch (g.rule.rule) {
      case 'product': case 'productPerEquipment': case 'productPerEnemyType': case 'productPerMap': case 'productPerEnemy':
        for (const i of list) { const f = 1 + i.value / 100; t.product *= f; push(i, f); }
        break;
      case 'productDecrease':
        for (const i of list) { const f = 1 - i.value / 100; t.product *= f; push(i, f); }
        break;
      case 'sum':
        for (const i of list) { t.sum += i.value; push(i, null); }
        break;
      case 'count':
        for (const i of list) { t.sum += 1; push(i, null); }
        break;
      case 'sumPerAchievement':
        t.product *= 1 + total * state.achievements / 100;
        for (const i of list) push(i, null, { per: 'achievement', count: state.achievements });
        break;
      case 'productPerAchievement':
        for (const i of list) { const f = 1 + i.value * state.achievements / 100; t.product *= f; push(i, f, { per: 'achievement', count: state.achievements }); }
        break;
      case 'perLevelEvery':
        for (const p of ix.powers) t.product *= 1 + levelOf(p.id) * total / 100;
        for (const i of list) push(i, null, { per: 'level of every equipment piece' });
        break;
      case 'perLevelOne':
        for (const i of list) { const f = 1 + levelOf(i.equipment) * i.value / 100; t.product *= f; push(i, f, { per: 'equipment level', count: levelOf(i.equipment) }); }
        break;
      case 'sumPerDay':
        t.product *= 1 + total * days / 100;
        for (const i of list) push(i, null, { per: 'day', count: days });
        break;
      case 'sumPerMinionLevel': {
        const byMinion = new Map();
        for (const i of list) byMinion.set(i.minion, (byMinion.get(i.minion) ?? 0) + i.value);
        for (const [m, v] of byMinion) t.product *= 1 + v * (state.minionLevels[m] ?? 0) / 100;
        for (const i of list) push(i, null, { per: 'minion level', count: state.minionLevels[i.minion] ?? 0 });
        break;
      }
      case 'sumPerTotalSP':
        t.product *= 1 + total * SP / 100;
        for (const i of list) push(i, 1 + i.value * SP / 100, { per: 'Total Slayer Point', count: SP });
        break;
      default:   // 'replace', 'flag', 'stoneOvercharge', discounts: listed for explanations, used below
        for (const i of list) push(i, null, { value2: i.value2 ?? null });
    }
  }
  const F = id => termFactor(terms[id]), S = id => termSum(terms[id]);
  const flag = name => !!(ix.special[name] && state.owned[ix.special[name]]);

  // 3. world: active evolution of every enemy family, Giants, dimensions
  const activeForm = base => {
    let e = base, locked = elementalLock && base.type?.name === elementalLock ? base : null;
    const seen = new Set();
    while (e.evolutionForward && !seen.has(e.id)) {
      seen.add(e.id);
      const next = ix.enemies.get(e.evolutionForward.id), up = next && ix.evolutionUpgrade.get(next.id);
      if (!next || !up || !state.owned[up]) break;
      e = next;
      if (elementalLock && e.type?.name === elementalLock) locked = e;
    }
    return locked ?? e;
  };
  const record = (base, giantUnlocked = true) => {
    const e = activeForm(base);
    return { id: e.id, baseId: base.id, family: base.m_Name, name: game.label(e), souls: Number(e.soulsReward) || 0, coins: Number(e.enemySlayReward) || 0,
      hp: (Number(e.maxHealth) || 0) + (Number(e.maxArmoredHealth) || 0), type: e.type?.name ?? null, giant: !!e.isGiant, flying: !!e.isFlying, spiritual: !!e.isSpiritual,
      arrowImmune: !!e.cantBeKilledWithArrows, cantCrit: !!e.cantBeCritical, cantShiny: !!e.cantBeShiny, unlocked: giantUnlocked };
  };
  const dimensions = ix.maps.map(m => {
    const giantUp = m.giant ? m.giant.upgradeToUnlockIt?.id ?? ix.giantUnlock.get(m.giant.id) ?? null : null;
    return {
      id: m.id, name: m.name, unlocked: !m.unlockedWith || !!state.owned[m.unlockedWith], current: m.id === state.currentMap,
      patternCount: m.patterns.count, enemies: m.families.map(b => ({ ...record(b), perPattern: (m.patterns.perFamily[b.m_Name] ?? 0) / Math.max(1, m.patterns.count) })),
      giant: m.giant ? record(m.giant, !giantUp || !!state.owned[giantUp]) : null,
    };
  });

  // 4. derived numbers
  const cpsPieces = ix.powers.map(p => ({ id: p.id, name: game.label(p), level: levelOf(p.id), perLevel: Number(p.benefitAmount) || 0, multiplier: F(`cps.equipment.${p.id}`),
    cps: levelOf(p.id) * (Number(p.benefitAmount) || 0) * F(`cps.equipment.${p.id}`) }));
  const cpsBase = cpsPieces.reduce((s, p) => s + p.cps, 0);
  const ascensionCps = 1 + ASCENSION_CPS_PER_SP * state.totalSP * F('cps.ascension');
  const cps = cpsBase * F('cps.multiplier') * F('cps.achievements') * F('cps.equipmentLevels') * F('cps.days') * F('cps.minions') * ascensionCps;
  const coinShare = F('coins.value') - 1;
  const coinValue = 1 + S('coins.flat') + cps * coinShare;
  // gems: independent rolls, rarest first; the first that passes wins [code D]
  let rest = 1, gemMean = 0;
  const gemChances = {};
  const noGems = !!divinity('Gemstone Extinction');             // [code D] CollectableRoll.Roll(noGems)
  for (const gem of GEM_ROLL_ORDER) { const p = noGems ? 0 : Math.min(1, Math.max(0, S(`coins.gems.${gem}`) / 100)) * rest; gemChances[gem] = p; gemMean += p * ix.gemValues[gem]; rest -= p; }
  gemMean += rest;
  const coinLevel = Math.min(COIN_PATTERN_SIZES.length - 1, Math.max(0, Math.round(S('rates.coinPatternLevel'))));
  const coinPool = COIN_PATTERN_SIZES.slice(0, coinLevel + 1).flat();
  const coinsPerPattern = coinPool.reduce((a, b) => a + b, 0) / coinPool.length;
  const critChance = Math.min(100, Math.max(0, S('souls.critChance'))) / 100;
  const critMultiplier = CRIT_BASE_MULTIPLIER * F('souls.critMultiplier');
  const boostKill = flag('boostKill') ? (flag('augmentedBoostKill') ? A.augmentedBoostKillMultiplier : A.boostKillMultiplier) : 1;
  // Boost: extra speed maxSpeed at activation, decaying 50 per second; pressed again when the cooldown ends
  const boostMax = S('rates.boostSpeed') > 0 ? BOOST_BASE_MAX_SPEED * (1 + S('rates.boostSpeed') / 100) : 0;
  const boostCd = BOOST_BASE_COOLDOWN * F('rates.boostCooldown'), boostDuration = boostMax / BOOST_DECAY_PER_SECOND;
  const cycle = Math.max(boostCd, 0.5), run = Math.min(cycle, boostDuration);
  const boost = { unlocked: boostMax > 0, maxSpeed: boostMax, cooldown: boostCd, duration: boostDuration,
    meanExtraSpeed: boostMax > 0 ? (boostMax * run - BOOST_DECAY_PER_SECOND * run * run / 2) / cycle : 0, activeShare: boostMax > 0 ? run / cycle : 0 };
  // Random Events
  ix.byName ??= new Map(['Divinity', 'Enemy', 'Upgrade'].flatMap(c => game.all(c).map(o => [`${c}:${o.m_Name}`, o.id])));
  const chances = {};
  const eligible = {};
  for (const [k, ev] of Object.entries(K.events)) { chances[k] = ev.chance; eligible[k] = !ev.requires || !!(ix.skillByName.get(ev.requires) && state.owned[ix.skillByName.get(ev.requires)]); }
  // Horde [code D]: needs the upgrade Enemy Realm, and a flying enemy in the location or the skill Mega Horde
  const here = dimensions.find(d => d.current) ?? null, megaHorde = ix.skillByName.get('Mega Horde');
  eligible.horde = !!(ix.byName.get('Upgrade:Enemy Realm') && state.owned[ix.byName.get('Upgrade:Enemy Realm')]) && (!!(megaHorde && state.owned[megaHorde]) || !here || here.enemies.some(e => e.flying));
  chances.coins = Math.max(0, chances.coins - S('events.nonCoins'));
  const probabilities = eventProbabilities(chances, eligible);
  const boxInterval = (RANDOM_BOX_INTERVAL.min + RANDOM_BOX_INTERVAL.max) / 2 / (1 + S('events.boxRate') / 100);
  const soulsEventDuration = K.events.souls.duration * F('events.duration') * F('events.soulsDuration');
  const durationFactor = F('events.duration'), uptime = k => Math.min(1, (probabilities[k] ?? 0) * K.events[k].duration * durationFactor / boxInterval);
  const leveled = ix.powers.map(p => levelOf(p.id)).filter(l => l > 0);
  const events = { chances, eligible, probabilities, boxInterval, soulsChance: probabilities.souls ?? 0, soulsDuration: soulsEventDuration,
    soulsUptime: Math.min(1, (probabilities.souls ?? 0) * soulsEventDuration / boxInterval), soulsMeanMultiplier: (K.soulsEventMin + K.soulsEventMax) / 2,
    durationFactor, boxesPerSecond: 1 / boxInterval,
    cpsUptime: uptime('cps'), cpsMultiplier: CPS_EVENT_BASE_MULTIPLIER + Math.trunc(S('events.cpsMultiplier')),
    equipmentUptime: uptime('equipment'), equipmentPercentPerLevel: EQUIPMENT_EVENT_PERCENT_PER_LEVEL + S('events.equipmentPerLevel'), meanEquipmentLevel: leveled.length ? leveled.reduce((a, b) => a + b, 0) / leveled.length : 0,
    coinValueUptime: uptime('coinValue'), coinValueMeanMultiplier: (COIN_VALUE_EVENT.min + COIN_VALUE_EVENT.max) / 2,
    frenzyCoins: K.events.frenzy.duration * durationFactor / FRENZY_TICK_SECONDS, luckyRolls: (LUCKY_COINS_ROLLS.min + LUCKY_COINS_ROLLS.max + 1) / 2 };
  // Chest Hunt: expected number of coin-bearing and multiplier chests on a board, and the value of one coin token
  const forced = CHEST_HUNT.baseForcedMultipliers + Math.max(0, Math.round(S('minigames.chestHuntMinMultipliers')));
  const randomChests = Math.max(0, CHEST_HUNT.chests - CHEST_HUNT.mimics - forced);
  const chestHunt = { unlocked: !!state.chestHuntKeyOwned && !divinity('Chest Extinction'), keyInterval: (CHEST_HUNT.keyInterval.min + CHEST_HUNT.keyInterval.max) / 2,
    safeChests: CHEST_HUNT.chests - CHEST_HUNT.mimics, coinTokensPerChest: Math.ceil(Math.round((1 + S('minigames.chestHuntCoinTokens') / 100) * 1e4) / 1e4),
    coinChests: randomChests * (CHEST_HUNT.shareCoins + CHEST_HUNT.shareBoth + (flag('greatLoot') ? CHEST_HUNT.shareSouls : 0)),
    multiplierChests: forced + randomChests * CHEST_HUNT.shareMultiplier, meanMultiplierChest: (CHEST_HUNT.multiplierMin + CHEST_HUNT.multiplierMax) / 2 + Math.trunc(S('minigames.chestHuntMultiplier')) };

  const derived = {
    achievements: state.achievements, totalSP: state.totalSP, unclaimedSP: state.unclaimedSP,
    cpsBase, cpsPieces, ascensionCps, cps, coinValue, coinShareOfCps: coinShare, gemChances, gemMeanValue: gemMean,
    pickupMultiplier: F('coins.pickup'), enemyCoinMultiplier: F('coins.enemy'), coinSpawn: S('rates.coinSpawn') / 100, coinPatternLevel: coinLevel, coinsPerPattern,
    soulBonus: F('souls.generic') * F('souls.achievements') * F('souls.equipmentLevels') * F('souls.soulReaper'),
    soulBonusParts: { list: F('souls.generic'), achievements: F('souls.achievements'), equipmentLevels: F('souls.equipmentLevels'), soulReaper: F('souls.soulReaper') },
    inGame: F('souls.inGame'), critChance, critMultiplier, critMean: 1 - critChance + critChance * critMultiplier,
    giants: F('souls.giants'), bow: F('souls.bow'), windDash: F('souls.windDash'), boostKill, rageMultiplier: S('souls.rage'), shinyChance: Math.min(1, Math.max(0, S('souls.shiny') / 100)),
    enemySpawn: S('rates.enemySpawn') / 100, giantSpawn: S('rates.giantSpawn') / 100, swordDamage: SWORD_BASE_DAMAGE * F('rates.swordDamage'),
    rageDuration: K.rageBaseDuration * F('rates.rageDuration'), rageCooldown: K.rageBaseCooldown * F('rates.rageCooldown'), rageCoinsMultiplier: S('coins.rage'), boost, events, chestHunt,
    ascensionCoinsRecord: state.ascensionCoinsRecord ?? 0,
    flags: { boostKill: flag('boostKill'), augmentedBoostKill: flag('augmentedBoostKill'), boostCoin: flag('boostCoin'), goldenWind: flag('goldenWind'), enchantedArrows: flag('enchantedArrows'), bow: flag('bow'), rageMode: flag('rageMode'),
      coinsInTheBox: flag('coinsInTheBox'), greatLoot: flag('greatLoot') },
    elementalLock,
    spCostNext: slayerPointCost(state.totalSP, state.unclaimedSP),
  };
  // 5. values of the Stats screen and of the offline / minigame models (rules: STAT_RULES; bases: STAT_BASES)
  const ownsNamed = (cls, name) => { const id = ix.byName.get(`${cls}:${name}`); return !!(id && state.owned[id]); };
  const skill = name => { const id = ix.skillByName.get(name); return !!(id && state.owned[id]); };
  const frozenBoost = kind => F('minigames.frozenBoost') * F(`${kind}.enemy.${ix.byName.get(kind === 'coins' ? 'Enemy:Frozen Coins' : 'Enemy:Frozen Souls')}`);
  const locationNow = F(`souls.location.${state.currentMap}`);
  // CommonSoulsBonuses(s) = s * K * bow list * in-game list, K = 3 with Boost Kill + Augmented, 2 with Boost Kill [code G]
  const commonSouls = (flag('boostKill') ? (flag('augmentedBoostKill') ? 3 : 2) : 1) * derived.bow * derived.inGame;
  const frozenCoinsValue = FROZEN_UNITS.coins * coinValue * derived.enemyCoinMultiplier * frozenBoost('coins') * (flag('boostCoin') ? 2 : 1);
  const frozenSoulsUnit = FROZEN_UNITS.souls * critMultiplier * commonSouls * frozenBoost('souls') * derived.soulBonus * locationNow * A.calibration;
  const tokensPer = id => Math.ceil(Math.round((1 + S(id) / 100) * 1e4) / 1e4);
  const soulTokenSouls = FROZEN_UNITS.soulTokenUnits * frozenSoulsUnit;
  const bonusStage = Math.max(1, (skill('Bonus Stage 3') ? 3 : skill('Bonus Stage 2') ? 2 : 1) - (ownsNamed('Divinity', 'Regret') ? 1 : 0));
  const bonusMap = game.all('BonusMap').find(b => b.m_Name === `Bonus Stage ${bonusStage}`);
  const boots = skill('Soul Climbing Boots') && !ownsNamed('Divinity', 'Soul Climbing Boots Extinction');
  const cape = skill('Soul Grapple Cape') && !ownsNamed('Divinity', 'Soul Grapple Cape Extinction');
  const itemInterval = (MINIGAME_ITEM_INTERVAL.min + MINIGAME_ITEM_INTERVAL.max) / 2 * (boots && cape ? 2 : 1);
  const higher = game.all('Divinity').find(d => d.m_Name === 'Higher Altitudes'), ah = game.all('AscendingHeightsMap').find(m => m.id === 'ah_1');
  const ahFinish = Number(ah?.finishAtDistance) || 1000, ahExtra = higher && state.owned[higher.id] ? Number(higher.newBenefit?.value2) || 0 : 0;
  const achievementSources = (terms['cps.achievements']?.sources ?? []).reduce((s, x) => s + x.value, 0);
  derived.currentLocationSouls = locationNow;
  derived.tokens = { frozenCoinsValue, frozenSoulsUnit, coinToken: FROZEN_UNITS.coinTokenFactor * frozenCoinsValue, soulTokenSouls,
    soulTokenSlayerPoints: Math.max(1, slayerPointsFromSouls(state.totalSP, state.unclaimedSP, soulTokenSouls)),
    coinTokensPerChest: chestHunt.coinTokensPerChest, soulTokensPerChest: tokensPer('minigames.chestHuntSoulTokens') };
  chestHunt.soulTokensPerChest = derived.tokens.soulTokensPerChest;
  chestHunt.soulChests = randomChests * (CHEST_HUNT.shareSouls + CHEST_HUNT.shareBoth + (flag('greatLoot') ? CHEST_HUNT.shareCoins : 0));
  derived.offline = { killInterval: STAT_BASES.offlineKillSeconds * F('offline.killInterval'), cpsFactor: F('offline.cps'), soulsFactor: F('offline.souls'),
    giantChance: Math.min(100, Math.max(0, S('offline.giantChance'))) / 100 };
  derived.minigames = {
    ascendingHeights: { unlocked: boots, itemInterval, bonus: 1 + S('minigames.ascendingHeightsBonus') / 100, finishDistance: ahFinish + ahExtra, climbs: (ahFinish + ahExtra) / ahFinish },
    grappleRun: { unlocked: cape, itemInterval }, bonusStage: { stage: bonusStage, rewards: F('minigames.bonusStageRewards') },
  };
  derived.stats = {
    swordDamageBosses: STAT_BASES.swordDamageBosses * F('rates.swordDamageBosses'), rageDamage: derived.swordDamage * RAGE_DAMAGE_MULTIPLIER,
    bowDamageSmall: STAT_BASES.bowDamage * F('rates.bowDamageSmall'), bowDamageGiants: STAT_BASES.bowDamage * F('rates.bowDamageGiants'), bowDamageBosses: STAT_BASES.bowDamage * F('rates.bowDamageBosses'),
    specialBoxChance: S('events.specialBoxChance'), goldenBoxChance: S('events.goldenBoxChance'), arrowSpeed: darkProjectiles ? 0 : S('rates.arrowSpeed'), arrowSpeedSources: S('rates.arrowSpeed'),
    dropChance: STAT_BASES.dropChance + S('materials.dropChance'), giantsDropChance: STAT_BASES.giantsDropChance + S('materials.giantsDropChance'),
    offlineDropChance: STAT_BASES.offlineDropChance + S('materials.offlineDropChance'),
    armoryOptionChance: K.armoryOptionChance + S('armory.optionChance'), armoryExcellentChance: K.armoryExcellentChance + S('armory.excellentChance'),
    mimicSlayChance: S('minigames.mimicSlayChance'), chestHuntArmoryChance: skill('Chest In a Chest') ? Math.min(100, S('armory.chestHuntChance')) : 0,
    bonusStageArmoryChance: Math.min(100, (Number(bonusMap?.armoryItemDropModifier) || 0) + S('armory.bonusStageChance')),
    ascendingHeightsArmoryChance: STAT_BASES.armoryChestAscendingHeights + S('armory.ascendingHeightsChance'),
    grappleRunArmoryChance: STAT_BASES.armoryChestGrappleRun + S('armory.grappleRunChance'),
    achievementsMultiplier: achievementSources,
    cpsBonusList: F('cps.multiplier') * F('cps.achievements') * F('cps.equipmentLevels') * F('cps.days') * F('cps.minions') * ascensionCps,
    soulsBonusList: F('souls.generic') * F('souls.achievements') * F('souls.equipmentLevels') * locationNow,
  };
  // how each term is read: `kind` and the display-ready `value` actually applied by the formulas
  for (const t of Object.values(terms)) Object.assign(t, termReading(t, derived));
  // confidence of the headline chains = the weakest term in them
  const conf = ids => ids.reduce((c, id) => (terms[id] ? worstConfidence(c, terms[id].confidence) : c), 'D');
  derived.confidence = {
    cps: conf(['cps.multiplier', 'cps.achievements', 'cps.equipmentLevels', 'cps.days', 'cps.minions', 'cps.ascension']),
    soulBonus: conf(['souls.generic', 'souls.achievements', 'souls.equipmentLevels', 'souls.soulReaper']),
    soulsPerKill: 'D', coinValue: 'D', soulsPerSecond: 'INF', coinsPerSecond: 'INF',
  };
  if (state.temporary && Object.keys(state.temporary).length && A.includeTemporaryItems) notes.push('Temporary crafted items that were running in the save are counted.');
  notes.push('Not applied: map events and event skins, Elemental Locks, the flat Soul Gatherer souls, running Random Events, Bonus Stage rewards, Grapple Run tokens, minions and quests.');
  if (A.calibration !== 1) notes.push(`Souls per kill are multiplied by the calibration factor ${A.calibration}.`);

  const model = { version: 2, gameVersion: game.meta?.gameVersion ?? null, assumptions: A, constants: K, state, terms, derived, dimensions, notes };
  Object.defineProperty(model, 'game', { value: game, enumerable: false });
  return model;
}

/**
 * The player's current multipliers, term by term.
 * model.terms[id] = { id, label, kind, value, unit, product, sum, confidence, sources: [{name, cls, id, key, rule, value, factor}] }
 * (`kind` and `value` say how the term is applied, see termReading; product / sum are the raw accumulators); model.derived holds the headline numbers
 * (cps, coinValue, soulBonus and its parts, inGame, critChance, critMultiplier, bow, windDash, boostKill,
 * rageMultiplier, enemySpawn, boost, events...); model.dimensions lists every location with the active enemy forms.
 * @param {object} game indexGame(...)  @param {object} save indexSave(...)
 * @param {{assumptions?: object, scene?: object}} [opts]  scene: tuning values; default game.scene (core/game.js), then the
 *   named fallbacks. The result is cached per (game, save, assumptions); treat it as read-only.
 * @returns {IncomeModel}
 */
export function buildIncomeModel(game, save, opts = {}) {
  // memoised per (game, save, assumptions, scene): models are never mutated, so repeated calls share one
  const scene = opts.scene ?? game.scene;
  let bySave = MODEL_CACHE.get(game);
  if (!bySave) MODEL_CACHE.set(game, bySave = new WeakMap());
  let byKey = bySave.get(save);
  if (!byKey) bySave.set(save, byKey = new Map());
  if (scene && typeof scene === 'object' && !SCENE_IDS.has(scene)) SCENE_IDS.set(scene, SCENE_IDS_NEXT++);
  const key = `${JSON.stringify(opts.assumptions ?? {})}|${scene && typeof scene === 'object' ? SCENE_IDS.get(scene) : 'none'}`;
  let model = byKey.get(key);
  if (!model) byKey.set(key, model = computeModel(game, readState(game, save), opts.assumptions, sceneConstants(scene)));
  return model;
}
const SCENE_IDS = new WeakMap();
let SCENE_IDS_NEXT = 1;
const MODEL_CACHE = new WeakMap();

/** The same state under other assumptions (e.g. { augmentedBoostKillMultiplier: 3 }). */
export const withAssumptions = (model, patch) => computeModel(model.game, model.state, { ...model.assumptions, ...patch }, model.constants);

/**
 * A new model with a purchase applied. `purchase.apply` describes the state change:
 *   { own: [ids] }                              upgrades, ascension nodes, divinities, crafted items
 *   { equipment: { id, levels } }               equipment levels (may be combined with own: the milestone upgrade)
 *   { stoneRanks: { activity: 1, ... } }        Stone of Time ranks
 *   { soulUpgrade: { id: upgradeId, level } }   Jewels of Soul item level
 * Buying one of three things switches another part of the state on, exactly as readState derives it from a save with
 * that thing bought: the upgrade Chest Hunt Key (chestHuntKeyOwned), the Ascension Upgrades Divinities / Blessing of
 * Cronus (divinitiesEnabled: the Divinities the save has active start to count) and Armory Loadouts (the stored auto
 * loadouts start to count). Not followed: an Armory item whose equipment-level requirement a purchase newly meets.
 * @param {IncomeModel} model  @param {{apply: object}} purchase  @returns {IncomeModel}
 */
export function applyPurchase(model, purchase) {
  const ap = purchase?.apply ?? {}, s = model.state, ix = gameIndex(model.game);
  const next = { ...s, owned: { ...s.owned }, equipmentLevels: { ...s.equipmentLevels }, stoneRanks: { ...s.stoneRanks }, soulUpgradeLevels: { ...s.soulUpgradeLevels } };
  for (const id of ap.own ?? []) next.owned[id] = true;
  const bought = id => !!id && (ap.own ?? []).includes(id);
  if (bought(ix.chestKeyId)) next.chestHuntKeyOwned = true;
  if (ix.divinitySkills.some(bought) && !s.divinitiesEnabled) { next.divinitiesEnabled = true; for (const id of s.divinitiesInSave ?? []) next.owned[id] = true; }
  if (bought(ix.loadoutSkill) && s.armoryLoadoutsStored) next.armoryLoadouts = s.armoryLoadoutsStored;
  if (ap.equipment) next.equipmentLevels[ap.equipment.id] = (next.equipmentLevels[ap.equipment.id] ?? 0) + (ap.equipment.levels ?? 1);
  for (const [k, n] of Object.entries(ap.stoneRanks ?? {})) next.stoneRanks[k] = (next.stoneRanks[k] ?? 0) + n;
  if (ap.soulUpgrade) next.soulUpgradeLevels[ap.soulUpgrade.id] = ap.soulUpgrade.level;
  return computeModel(model.game, next, model.assumptions, model.constants);
}

// ───────────────────────────── souls ─────────────────────────────

function findEnemy(model, enemy, dimension) {
  if (enemy && typeof enemy === 'object') return { e: enemy, d: model.dimensions.find(x => x.id === dimension) ?? null };
  const dims = dimension ? model.dimensions.filter(d => d.id === dimension) : [...model.dimensions].sort((a, b) => (b.current ? 1 : 0) - (a.current ? 1 : 0));
  for (const d of dims) for (const e of [...d.enemies, d.giant].filter(Boolean)) if (e.id === enemy || e.baseId === enemy || e.name === enemy || e.family === enemy) return { e, d };
  return { e: null, d: null };
}

/**
 * Souls for one kill (PlayerInventory.EnemySlayed + SlayerPoints.SoulsBonus, code [D]).
 * @param {IncomeModel} model
 * @param {{enemy: string|object, dimension?: string, method?: 'sword'|'boost'|'bow'|'windDash'|'windDashBoost'|'rage',
 *          crit?: 'expected'|boolean, rage?: boolean, event?: number|null, shiny?: 'expected'|boolean}} o
 *   enemy: id, family name, display name or an enemy record from model.dimensions; dimension: Map id (default: the
 *   current location if the enemy lives there, else the first location that has it).
 *   method: 'sword' = melee without Boost; 'boost' = melee while the Boost runs (Boost Kill); 'bow' (bow list, no
 *   Boost Kill); 'windDash' = melee during a Wind Dash; 'windDashBoost' = Wind Dash while the Boost runs (both);
 *   'rage' (or rage: true) = sword kill in Rage Mode (no Boost Kill). event: Souls Bonus multiplier running (e.g. 15).
 * @returns {{souls:number, enemy:string|null, dimension:string|null, method:string, factors:object, confidence:string}}
 */
export function soulsPerKill(model, o = {}) {
  const D = model.derived, A = model.assumptions, T = model.terms;
  const { e, d } = findEnemy(model, o.enemy, o.dimension);
  const method = o.rage ? 'rage' : o.method ?? 'sword';
  if (!e) return { souls: 0, enemy: null, dimension: null, method, factors: {}, confidence: 'UNK' };
  const crit = o.crit ?? 'expected', shiny = o.shiny ?? 'expected';
  const f = {
    base: e.souls,
    shiny: e.cantShiny ? 1 : shiny === 'expected' ? 1 + (SHINY_SOULS_MULTIPLIER - 1) * D.shinyChance : shiny ? SHINY_SOULS_MULTIPLIER : 1,
    method: method === 'boost' ? D.boostKill : method === 'bow' ? D.bow : method === 'windDash' ? D.windDash
      : method === 'windDashBoost' ? D.windDash * (A.windDashStacksWithBoostKill ? D.boostKill : 1) : 1,
    giant: e.giant ? D.giants : 1,
    type: e.type ? termFactor(T[`souls.enemyType.${e.type}`]) : 1,
    inGame: D.inGame,
    enemy: termFactor(T[`souls.enemy.${e.baseId}`]),
    crit: e.cantCrit ? 1 : crit === 'expected' ? D.critMean : crit ? D.critMultiplier : 1,
    rage: method === 'rage' ? Math.max(1, D.rageMultiplier) : 1,
    soulBonus: D.soulBonus,
    location: d ? termFactor(T[`souls.location.${d.id}`]) : 1,
    event: typeof o.event === 'number' && o.event > 0 ? o.event : 1,
    calibration: A.calibration,
  };
  const souls = Object.values(f).reduce((p, x) => p * x, 1);
  let confidence = 'D';
  for (const id of ['souls.generic', 'souls.achievements', 'souls.equipmentLevels', 'souls.soulReaper', 'souls.inGame', 'souls.critMultiplier']) if (T[id]) confidence = worstConfidence(confidence, T[id].confidence);
  return { souls, enemy: e.name, dimension: d?.id ?? null, method, factors: f, confidence };
}

// ───────────────────────────── activity profile ─────────────────────────────

/**
 * How the player plays: the behavioural weights the model cannot know. Every field is an assumption with a default;
 * activityFromSave() replaces those the save's counters support. A field left at null is derived from the model.
 */
export function defaultActivity() {
  return {
    dimension: 'best',                 // 'best' (the unlocked location with the most souls), 'current', or a Map id
    killShare: { sword: 0.46, bow: 0.47, windDash: 0.07 },   // share of small-enemy kills by method [one late-game save]
    boostUse: 0.5,                     // share of Boost cooldowns the player actually uses (0 = never, 1 = always) [guess]
    speedFactor: null,                 // mean run speed / base speed; null = from the Boost model and boostUse
    killsDuringBoost: null,            // share of kills (and pick-ups) made while the Boost runs; null = from the Boost model
    killFraction: 0.8,                 // share of spawned small enemies that are actually killed [guess]
    giantKillFraction: 0.8,            // share of spawned Giants that are killed [one late-game save: about 0.8]
    rageUse: 0.5,                      // share of Rage Mode cooldowns used [guess]
    ragesPerHour: null,                // Rage Mode uses per hour; null = rageUse x 3600 / cooldown
    soulsBonusUptime: null,            // share of time a Souls Bonus event runs; null = from the Random Box model
    boxHitFraction: 0.8,               // share of spawned Random Boxes the player hits [guess]
    silverBoxShare: 0, goldenBoxShare: 0,   // share of boxes that are Silver (x2) / Golden (x3)
    coinPickupFraction: 0.7,           // share of spawned coins and gems that are picked up [guess]
    ragePickupFraction: 1,             // share of the coins spawned in Rage that are collected: the magnet reaches them all [inferred]; lower without the magnet
    coimboMean: 1,                     // mean Coimbo multiplier; above 1 only with the armory skill Coimbo Mode [code D]
    chestHuntUse: 0.5,                 // share of Chest Hunt keys the player takes [guess]
    chestHuntsPerHour: null,           // Chest Hunts per hour; null = chestHuntUse x 3600 / mean key interval (345 s)
    chestsOpenedPerHunt: 8,            // safe chests opened before the hunt ends (5.2 with no saver and no luck upgrades) [guess]
    minigameUse: 0.5,                  // share of Soul Climbing Boots / Soul Grapple Cape pick-ups taken and finished [guess]
    ascendingHeightsPerHour: null,     // Ascending Heights runs per hour; null = minigameUse x 3600 / item interval
    grappleRunsPerHour: null,          // Grapple Runs per hour; null = minigameUse x 3600 / item interval
    grappleRunFinishSeconds: 100,      // usual finish time of a Grapple Run (under 105 s = x100, 78 s = x200, 60 s = x300) [guess]
    grappleRunMultiplier: null,        // or the multiplier directly; null = from the finish time
    grappleRunTokenShare: 0.7,         // share of the tokens on the track that are collected [guess]
  };
}

const currentOrFirst = model => model.dimensions.find(d => d.current && d.unlocked) ?? model.dimensions.find(d => d.unlocked) ?? model.dimensions[0];

/** Speed and Boost numbers of an activity: distance units per second and the share of kills made during Boost. */
export function movement(model, activity) {
  const K = model.constants, B = model.derived.boost;
  const use = B.unlocked ? Math.min(1, Math.max(0, activity.boostUse ?? 0)) : 0;
  const speedFactor = activity.speedFactor ?? 1 + use * B.meanExtraSpeed / K.baseRunSpeed;
  const duringBoost = activity.killsDuringBoost ?? (use > 0 ? use * (B.activeShare + B.meanExtraSpeed / K.baseRunSpeed) / (1 + use * B.meanExtraSpeed / K.baseRunSpeed) : 0);
  return { speedFactor, unitsPerSecond: K.baseRunSpeed * FIXED_DELTA_TIME * speedFactor, rageUnitsPerSecond: K.rageSpeed * FIXED_DELTA_TIME, killsDuringBoost: Math.min(1, Math.max(0, duringBoost)) };
}

/** Method mix for one enemy: expected souls per kill under the activity's kill shares (crit, shiny expected). */
function mixedSouls(model, activity, e, d, duringBoost) {
  const F = model.derived.flags;
  let { sword = 0, bow = 0, windDash = 0 } = activity.killShare ?? {};
  if (!F.bow || e.arrowImmune) { sword += bow; bow = 0; }
  if (e.spiritual) {            // spiritual enemies can only be killed with Enchanted Arrows
    if (!(F.bow && F.enchantedArrows)) return { souls: 0, killable: false };
    bow = 1; sword = 0; windDash = 0;
  }
  const tot = sword + bow + windDash || 1, b = duringBoost;
  const k = m => soulsPerKill(model, { enemy: e, dimension: d.id, method: m }).souls;
  const souls = (sword * (b * k('boost') + (1 - b) * k('sword')) + bow * k('bow') + windDash * (b * k('windDashBoost') + (1 - b) * k('windDash'))) / tot;
  return { souls, killable: true };
}

const meanGap = g => (g.min + g.max) / 2;

/** Kill rates and souls per second of one dimension (no events, no Rage mixing). */
function dimensionRates(model, activity, d) {
  const D = model.derived, mv = movement(model, activity);
  const pps = mv.unitsPerSecond * (1 + D.enemySpawn) / meanGap(ENEMY_PATTERN_GAP);
  const ppsRage = mv.rageUnitsPerSecond * (1 + D.enemySpawn) / meanGap(ENEMY_PATTERN_GAP), rageDamage = D.swordDamage * RAGE_DAMAGE_MULTIPLIER;
  let smallKills = 0, smallSouls = 0, rageKills = 0, rageSouls = 0;
  const perEnemy = [];
  for (const e of d.enemies) {
    const mix = mixedSouls(model, activity, e, d, mv.killsDuringBoost);
    const kills = mix.killable ? pps * e.perPattern * (activity.killFraction ?? 1) : 0;
    smallKills += kills; smallSouls += kills * mix.souls;
    const rk = rageDamage >= e.hp ? ppsRage * e.perPattern : 0;      // Rage kills what 12 x sword damage one-shots
    rageKills += rk; rageSouls += rk * soulsPerKill(model, { enemy: e, dimension: d.id, method: 'rage' }).souls;
    perEnemy.push({ name: e.name, killsPerSecond: kills, soulsPerKill: mix.souls });
  }
  let giantKills = 0, giantSouls = 0, rageGiantSouls = 0;
  if (d.giant && d.giant.unlocked) {
    const perUnit = (1 + D.giantSpawn) / meanGap(GIANT_GAP);
    giantKills = mv.unitsPerSecond * perUnit * (activity.giantKillFraction ?? 1);
    giantSouls = giantKills * mixedSouls(model, activity, d.giant, d, mv.killsDuringBoost).souls;
    if (rageDamage >= d.giant.hp) rageGiantSouls = mv.rageUnitsPerSecond * perUnit * soulsPerKill(model, { enemy: d.giant, dimension: d.id, method: 'rage' }).souls;
  }
  const coinsSpawned = mv.unitsPerSecond * (1 + D.coinSpawn) / meanGap(COIN_PATTERN_GAP) * D.coinsPerPattern;
  return { patternsPerSecond: pps, smallKills, smallSouls, giantKills, giantSouls, rageKills, rageSouls, rageGiantSouls, coinsSpawned, perEnemy, movement: mv };
}

/**
 * The activity profile with every field the save's counters support filled in.
 * From the save: kill shares by method (Enemies Slayed With Arrows, Wind Dash Kills), the share of Giants killed
 * (Giants Slayed against the spawn rate of the code), the share of coins picked up (collectables per kill), Rage uses
 * per hour (Rage Mode uses per kill times the model's kill rate), Silver and Golden box shares. Not in the save: time
 * played and Boost use; those stay at the defaults.
 * @returns {{activity: object, origin: Record<string,'save'|'default'|'model'>, notes: string[]}}
 */
export function activityFromSave(game, save, opts = {}) {
  const model = opts.model ?? buildIncomeModel(game, save, opts);
  const a = defaultActivity(), origin = {}, notes = [], c = model.state.counters;
  for (const k of Object.keys(a)) origin[k] = a[k] === null ? 'model' : 'default';
  if (c.enemiesSlayed >= 1000) {
    const giants = Math.min(c.giantsSlayed, c.enemiesSlayed), small = c.enemiesSlayed - giants;
    const bow = Math.min(1, c.arrowKills / c.enemiesSlayed), dash = Math.min(1 - bow, c.windDashKills / c.enemiesSlayed);
    a.killShare = { sword: Math.max(0, 1 - bow - dash), bow, windDash: dash };
    origin.killShare = 'save';
    const r = dimensionRates(model, { ...a, giantKillFraction: 1, killFraction: 1 }, currentOrFirst(model));
    if (r.smallKills > 0 && r.coinsSpawned > 0) {
      // lifetime ratios against the spawn rates of the code, both at today's bonuses (so only rough)
      const perSpawnedKill = a.killFraction;
      if (giants > 0 && r.giantKills > 0) { a.giantKillFraction = Math.min(1, giants / small * (r.smallKills * perSpawnedKill) / r.giantKills); origin.giantKillFraction = 'save'; }
      a.coinPickupFraction = Math.min(1, c.collectables / Math.max(1, small) * (r.smallKills * perSpawnedKill) / r.coinsSpawned);
      origin.coinPickupFraction = 'save';
      notes.push('Giant kill share and coin pick-up share: lifetime counters against the spawn rates at today\'s bonuses, for the assumed share of enemies killed. Rough.');
    }
    // Rage uses per hour: lifetime Rage uses per kill times the model's kill rate (kills made in Rage included).
    // The 600 s cooldown is cut by Fury (Horde), Knight of The Wind and Rage Pills, so real use can exceed 6 per hour.
    const D = model.derived;
    if (D.flags.rageMode && c.rageModes >= 10 && r.smallKills > 0) {
      const perKill = c.rageModes / c.enemiesSlayed, normal = r.smallKills * a.killFraction, x = perKill * D.rageDuration;
      const share = Math.min(0.5, Math.max(0, x * normal / Math.max(1e-9, 1 - x * (r.rageKills - normal))));
      a.ragesPerHour = share * 3600 / D.rageDuration;
      origin.ragesPerHour = 'save';
      notes.push('Rage uses per hour: lifetime Rage Mode uses per kill times the kill rate of the model.');
    }
    if (D.chestHunt.unlocked && c.chestHunts >= 10 && r.smallKills > 0) {
      a.chestHuntsPerHour = c.chestHunts / c.enemiesSlayed * r.smallKills * a.killFraction * 3600;
      origin.chestHuntsPerHour = 'save';
      // Soul Climbing Boots / Soul Grapple Cape: no lifetime ratio is used (the minigames unlock late), the player is
      // assumed to take them as often as Chest Hunt keys
      a.minigameUse = Math.min(1, a.chestHuntsPerHour * D.chestHunt.keyInterval / 3600);
      origin.minigameUse = 'save';
      notes.push('Minigame items (Ascending Heights, Grapple Run) are assumed to be taken as often as Chest Hunt keys.');
    }
    // Boost: lifetime Boosts per kill times the kill rate = Boosts per second; each one runs for the Boost duration
    if (D.boost.unlocked && c.boosts >= 100 && r.smallKills > 0 && D.boost.activeShare > 0) {
      const perSecond = c.boosts / c.enemiesSlayed * r.smallKills * a.killFraction;
      a.boostUse = Math.min(1, perSecond * Math.min(D.boost.duration, Math.max(D.boost.cooldown, 0.5)) / D.boost.activeShare);
      origin.boostUse = 'save';
      notes.push('Boost use: lifetime Boosts per kill times the kill rate of the model.');
    }
    notes.push('Kill shares are lifetime ratios; recent play may differ.');
  }
  if (c.randomBoxes >= 100) {
    a.silverBoxShare = Math.min(1, c.silverBoxes / c.randomBoxes);
    a.goldenBoxShare = Math.min(1 - a.silverBoxShare, c.goldenBoxes / c.randomBoxes);
    origin.silverBoxShare = origin.goldenBoxShare = 'save';
  }
  return { activity: a, origin, notes };
}

/** Fields that replace another field when they are set: [winner, ignored field, what the note says]. */
const ACTIVITY_OVERRIDES = [
  ['ragesPerHour', 'rageUse', 'Rage uses per hour is set, so the share of Rage cooldowns used (rageUse) has no effect.'],
  ['chestHuntsPerHour', 'chestHuntUse', 'Chest Hunts per hour is set, so the share of keys taken (chestHuntUse) has no effect.'],
  ['ascendingHeightsPerHour', 'minigameUse', 'Ascending Heights runs per hour is set, so the share of minigame items taken (minigameUse) has no effect on it.'],
  ['speedFactor', 'boostUse', 'The run speed factor is set by hand, so Boost use no longer changes the speed.'],
  ['soulsBonusUptime', 'boxHitFraction', 'The Souls Bonus uptime is set by hand, so the share of boxes hit no longer changes it.'],
];

/**
 * The activity profile for a player: save-derived values first, then the caller's overrides.
 * origin[field] = 'save' | 'model' (derived from the model while the field is null) | 'default' | 'manual' (overridden).
 * When the caller overrides a field that a save-derived field would silence (rageUse against ragesPerHour from the
 * save, chestHuntUse against chestHuntsPerHour), the save-derived field is reset to null so the override takes effect,
 * and a note says so. When one field still makes another ineffective, a note says that too.
 * @param {object} game  @param {object} save
 * @param {object} [overrides] any subset of defaultActivity() fields
 * @param {{model?: object}} [opts]
 * @returns {{activity: object, origin: Record<string,string>, notes: string[]}}
 */
export function resolveActivity(game, save, overrides = {}, opts = {}) {
  const base = activityFromSave(game, save, opts), activity = { ...base.activity }, origin = { ...base.origin }, notes = [...base.notes];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const manual = new Set();
  for (const [k, v] of Object.entries(overrides ?? {})) {
    if (v === undefined || !(k in activity) || same(v, activity[k])) continue;
    activity[k] = v; origin[k] = 'manual'; manual.add(k);
  }
  for (const [winner, ignored, text] of ACTIVITY_OVERRIDES) {
    if (manual.has(ignored) && !manual.has(winner) && activity[winner] != null) {
      activity[winner] = null; origin[winner] = 'model';
      notes.push(`${ignored} was set by hand, so ${winner} is derived from it instead of from the save.`);
    } else if (activity[winner] != null && origin[winner] !== 'model') notes.push(text);
  }
  return { activity, origin, notes };
}

/** Mean Souls Bonus event factor over time for an activity (1 = the event never runs). */
export function soulsEventFactor(model, activity) {
  const ev = model.derived.events;
  const uptime = Math.min(1, Math.max(0, activity.soulsBonusUptime ?? ev.soulsUptime * (activity.boxHitFraction ?? 1)));
  const tier = 1 + (activity.silverBoxShare ?? 0) * (BOX_TIER_MULTIPLIER.silver - 1) + (activity.goldenBoxShare ?? 0) * (BOX_TIER_MULTIPLIER.golden - 1);
  const mean = ev.soulsMeanMultiplier * tier;
  return { uptime, meanMultiplier: mean, factor: 1 + uptime * (mean - 1) };
}

function pickDimensions(model, activity, dimension) {
  const want = dimension ?? activity.dimension ?? 'best';
  if (want === 'best') return model.dimensions.filter(d => d.unlocked);
  if (want === 'current') return [currentOrFirst(model)];
  return model.dimensions.filter(d => d.id === want);
}

/** Share of time spent in Rage Mode under an activity. */
export function rageTimeShare(model, activity) {
  const D = model.derived;
  if (!(D.flags.rageMode && D.rageMultiplier > 0)) return 0;
  const perHour = activity.ragesPerHour ?? Math.min(1, Math.max(0, activity.rageUse ?? 0)) * 3600 / Math.max(1, D.rageCooldown);
  return Math.min(1, Math.max(0, perHour * D.rageDuration / 3600));
}

/**
 * Expected souls per second from kills in active play (running, Rage and the Souls Bonus event mixed by the activity
 * profile). low / high: the same with the Boost never used / used on every cooldown. Spawn rates are code [D]; the
 * behavioural shares are assumptions, so absolute numbers are [INF]; ratios between two models under one activity
 * are far more reliable. Offline gains, minigames and minions are NOT included.
 * @param {IncomeModel} model  @param {object} [activity] defaultActivity()  @param {{dimension?: string}} [o]
 * @returns {{dimension:string, name:string, perSecond:number, low:number, high:number, killsPerSecond:number,
 *            giantsPerSecond:number, parts:{small:number, giants:number, rage:number}, rageTimeShare:number,
 *            event:{uptime:number, meanMultiplier:number, factor:number}, perEnemy:object[], byDimension:object[], confidence:string}}
 */
export function expectedSoulsPerSecond(model, activity = defaultActivity(), o = {}) {
  const ev = soulsEventFactor(model, activity), r = rageTimeShare(model, activity), cal = partCalibration(model.assumptions);
  const evalDim = (d, act) => {
    const x = dimensionRates(model, act, d);
    const small = (1 - r) * x.smallSouls * ev.factor * cal.kills, giants = (1 - r) * x.giantSouls * ev.factor * cal.kills, rage = r * (x.rageSouls + x.rageGiantSouls) * ev.factor * cal.rage;
    return { x, small, giants, rage, total: small + giants + rage };
  };
  const band = activity.speedFactor == null && model.derived.boost.unlocked;
  const rows = pickDimensions(model, activity, o.dimension).map(d => {
    const mid = evalDim(d, activity);
    return { dimension: d.id, name: d.name, perSecond: mid.total, low: band ? evalDim(d, { ...activity, boostUse: 0 }).total : mid.total, high: band ? evalDim(d, { ...activity, boostUse: 1 }).total : mid.total,
      killsPerSecond: (1 - r) * mid.x.smallKills + r * mid.x.rageKills, giantsPerSecond: (1 - r) * mid.x.giantKills,
      parts: { small: mid.small, giants: mid.giants, rage: mid.rage }, perEnemy: mid.x.perEnemy };
  }).sort((a, b) => b.perSecond - a.perSecond);
  const best = rows[0] ?? { dimension: null, name: '', perSecond: 0, low: 0, high: 0, killsPerSecond: 0, giantsPerSecond: 0, parts: { small: 0, giants: 0, rage: 0 }, perEnemy: [] };
  return { ...best, rageTimeShare: r, event: ev, byDimension: rows.map(({ perEnemy, ...x }) => x), confidence: 'INF' };
}

// ───────────────────────────── Slayer Points ─────────────────────────────

/** Souls for the next Slayer Point: 12 + 4 x (Total SP + pending SP). */
export const slayerPointCost = (totalSP, unclaimedSP = 0) => SP_COST_BASE + SP_COST_STEP * (totalSP + unclaimedSP);
/** Souls needed for the next `n` Slayer Points from a full bar: n x (12 + 4N) + 2n(n - 1), N = Total + pending. [code D] */
export function soulsForSlayerPoints(totalSP, unclaimedSP, n) {
  return n <= 0 ? 0 : SP_COST_BASE * n + SP_COST_STEP * (n * (totalSP + unclaimedSP) + n * (n - 1) / 2);
}
/** Slayer Points (fractional) that `souls` buy, starting from the given Total and pending SP. Inverse of soulsForSlayerPoints. */
export function slayerPointsFromSouls(totalSP, unclaimedSP, souls) {
  if (!(souls > 0)) return 0;
  const a = SP_COST_STEP / 2, b = SP_COST_BASE - a + SP_COST_STEP * (totalSP + unclaimedSP);   // a n^2 + b n = souls
  return 2 * souls / (b + Math.sqrt(b * b + 4 * a * souls));
}

/**
 * Measured income between two saves of the same Ultra Ascension (states from readState, older first): everything the
 * game paid out in that time, whatever the source (kills, offline, minigames, minions).
 * Souls are reconstructed from the Slayer Points earned: the SP of the current Ultra Ascension (Total + pending) only
 * grow, and n points from N cost n x (12 + 4N) + 2n(n - 1) souls. Direct SP grants (minions, Chest Hunt tokens) are
 * counted as if they had been souls.
 * Coins: the growth of the game's "Lifetime Coins" counter when both states have it (coinsBasis 'lifetime': coins
 * earned, whatever was spent, also across ascensions); otherwise the wallet difference inside one ascension
 * (coinsBasis 'wallet': null when the wallet went down, because spending cannot be told from earning).
 * @returns {{seconds:number, comparable:boolean, slayerPoints:number, souls:number, soulsPerSecond:number, slayerPointsPerHour:number,
 *            kills:number, soulsPerKill:number|null, coins:number|null, coinsPerSecond:number|null, coinsBasis:'lifetime'|'wallet'|null,
 *            sameAscension:boolean, counters:object, reason:string|null}}
 */
export function incomeBetweenSaves(before, after) {
  const seconds = (after.lastPlayed ?? 0) - (before.lastPlayed ?? 0);
  const n0 = before.totalSP + before.unclaimedSP, n1 = after.totalSP + after.unclaimedSP;
  const sameUA = (after.counters?.ultraAscensions ?? 0) === (before.counters?.ultraAscensions ?? 0);
  const sameAscension = sameUA && (after.counters?.ascensions ?? 0) === (before.counters?.ascensions ?? 0);
  const diff = {};
  for (const k of Object.keys(after.counters ?? {})) diff[k] = (after.counters[k] ?? 0) - (before.counters?.[k] ?? 0);
  const comparable = seconds > 0 && sameUA && n1 >= n0;
  const sp = comparable ? n1 - n0 : 0, souls = comparable ? soulsForSlayerPoints(n0, 0, sp) : 0;
  const kills = diff.enemiesSlayed ?? 0;
  const lifetime = before.lifetimeCoins > 0 && after.lifetimeCoins >= before.lifetimeCoins;
  const coins = !comparable ? null : lifetime ? after.lifetimeCoins - before.lifetimeCoins : sameAscension ? after.coins - before.coins : null;
  const coinsBasis = coins == null ? null : lifetime ? 'lifetime' : 'wallet';
  return { seconds, comparable, slayerPoints: sp, souls, soulsPerSecond: comparable ? souls / seconds : 0, slayerPointsPerHour: comparable ? sp / seconds * 3600 : 0,
    kills, soulsPerKill: comparable && kills > 0 ? souls / kills : null, coins, coinsPerSecond: coins != null && coins >= 0 ? coins / seconds : null, coinsBasis, sameAscension, counters: diff,
    reason: comparable ? null : !(seconds > 0) ? 'the second save is not newer' : !sameUA ? 'an Ultra Ascension happened in between' : 'Slayer Points went down' };
}

/**
 * A small, serialisable record of the save for measuring income over time. Screens should store these (for example
 * one per changed save, in localStorage) and pass two of them to incomeFromSnapshots. Format (version 1):
 *   { v: 1, time (unix seconds, "Last Played Date"), totalSP (claimed Slayer Points of this Ultra Ascension),
 *     unclaimedSP (pending), slayerPoints (unspent), coins (wallet), lifetimeCoins (the game's Lifetime Coins counter),
 *     map (current location id),
 *     counters: { enemiesSlayed, arrowKills, windDashKills, giantsSlayed, idleKills, randomBoxes, silverBoxes,
 *                 goldenBoxes, rageModes, chestHunts, bonusStages, boosts, ascensions, ultraAscensions,
 *                 ascendingHeights, grappleRuns, collectables } }
 * No private save value is part of it.
 * @param {object} game indexGame(...)  @param {object} save indexSave(...)
 */
export function snapshot(game, save) {
  const s = buildIncomeModel(game, save).state;
  return { v: 1, time: s.lastPlayed, totalSP: s.totalSP, unclaimedSP: s.unclaimedSP, slayerPoints: s.slayerPoints, coins: s.coins, lifetimeCoins: s.lifetimeCoins ?? 0, map: s.currentMap, counters: { ...s.counters } };
}

/**
 * Measured income between two snapshots (older first): same result as incomeBetweenSaves, which also accepts them.
 * Use the result as rankPurchases(..., { observed: { soulsPerSecond, coinsPerSecond } }).
 */
export function incomeFromSnapshots(older, newer) {
  const asState = x => ({ lastPlayed: x.time, totalSP: x.totalSP, unclaimedSP: x.unclaimedSP, coins: x.coins, lifetimeCoins: x.lifetimeCoins, counters: x.counters ?? {} });
  return incomeBetweenSaves(asState(older), asState(newer));
}

/** Shortest window and smallest samples that activityFromSnapshots reads a habit from. */
export const OBSERVED_ACTIVITY_MIN = Object.freeze({ seconds: 300, boxes: 10, kills: 200 });

/**
 * Recent habits measured between two snapshots (older first), as overrides for resolveActivity / rankPurchases:
 * box tiers actually hit (a stock of Silver Boxes makes every box Silver for a while, far from the lifetime share),
 * Rage uses and Chest Hunts per hour, and the kill shares by weapon. Fields without enough data are left out.
 * The window is wall-clock time between the saves, so time spent offline lowers the hourly rates (see `notes`).
 * @returns {{activity: object, seconds: number, notes: string[]}}
 */
export function activityFromSnapshots(older, newer) {
  const seconds = (newer?.time ?? 0) - (older?.time ?? 0), activity = {}, notes = [];
  const a = older?.counters ?? {}, b = newer?.counters ?? {}, d = k => (b[k] ?? 0) - (a[k] ?? 0);
  if (!(seconds >= OBSERVED_ACTIVITY_MIN.seconds) || d('ultraAscensions') !== 0) return { activity, seconds, notes: [seconds > 0 ? 'The snapshots are too close together (or an Ultra Ascension lies between them) to read habits from.' : 'The second snapshot is not newer.'] };
  const boxes = d('randomBoxes');
  if (boxes >= OBSERVED_ACTIVITY_MIN.boxes) {
    const golden = Math.min(1, Math.max(0, d('goldenBoxes') / boxes));
    activity.goldenBoxShare = golden;
    activity.silverBoxShare = Math.min(1 - golden, Math.max(0, d('silverBoxes') / boxes));
  }
  const kills = d('enemiesSlayed');
  if (kills >= OBSERVED_ACTIVITY_MIN.kills) {
    const bow = Math.min(1, Math.max(0, d('arrowKills') / kills)), dash = Math.min(1 - bow, Math.max(0, d('windDashKills') / kills));
    activity.killShare = { sword: Math.max(0, 1 - bow - dash), bow, windDash: dash };
    activity.ragesPerHour = Math.max(0, d('rageModes')) / seconds * 3600;
    if (seconds >= 6 * OBSERVED_ACTIVITY_MIN.seconds) {
      activity.chestHuntsPerHour = Math.max(0, d('chestHunts')) / seconds * 3600;
      if ('ascendingHeights' in b) activity.ascendingHeightsPerHour = Math.max(0, d('ascendingHeights')) / seconds * 3600;
      if ('grappleRuns' in b) activity.grappleRunsPerHour = Math.max(0, d('grappleRuns')) / seconds * 3600;
    }
  }
  if (d('idleKills') > 0) notes.push('Part of this window was spent offline, so the hourly rates (Rage, Chest Hunts) are lower than in active play.');
  if (!Object.keys(activity).length) notes.push('Too few boxes and kills in this window to read habits from.');
  return { activity, seconds, notes };
}

// ───────────────────────────── coins ─────────────────────────────

/** Cost of the next equipment level at `level`: baseCost x 1.15^level. */
export const equipmentLevelCost = (baseCost, level) => baseCost * EQUIPMENT_COST_GROWTH ** level;
/** Cost of `k` levels starting at `level`: baseCost x (1.15^(level + k) - 1.15^level) / 0.15. Power.CalculateCost. [code D] */
export const equipmentCost = (baseCost, level, k = 1) => (k <= 0 ? 0 : baseCost * (EQUIPMENT_COST_GROWTH ** (level + k) - EQUIPMENT_COST_GROWTH ** level) / (EQUIPMENT_COST_GROWTH - 1));

/**
 * Price of a coin upgrade after the discounts the player owns: (cost / product of dividers) x product of (1 - x/100).
 * Dividers and the "enemy evolutions cheaper" discounts apply to enemy evolutions; "upgrades costing v2 or less are x%
 * cheaper" applies to every upgrade (evolutions included) whose base cost is at or below v2. Upgrade.GetCost. [code D]
 * @returns {{cost:number, baseCost:number, discounted:boolean}}
 */
export function upgradeCost(model, upgrade) {
  const base = Number(upgrade?.cost) || 0, ix = gameIndex(model.game);
  let cost = base;
  if (ix.keyById.get(upgrade?.newBenefit?.benefit?.id) === 'benefit_increase_enemy_level') {
    const ev = model.terms['costs.evolutions']?.sources ?? [];
    for (const s of ev) if (s.rule === 'divide') cost /= s.value || 1;
    for (const s of ev) if (s.rule !== 'divide') cost *= 1 - s.value / 100;
  }
  for (const s of model.terms['costs.upgrades']?.sources ?? []) if (base <= (s.value2 ?? Infinity)) cost *= 1 - s.value / 100;
  cost = Math.max(0, cost);
  return { cost, baseCost: base, discounted: cost !== base };
}

/** Mean multiplier of the box tier for an activity: 1 normal, 2 Silver, 3 Golden, weighted by the box shares. */
const boxTier = activity => 1 + (activity.silverBoxShare ?? 0) * (BOX_TIER_MULTIPLIER.silver - 1) + (activity.goldenBoxShare ?? 0) * (BOX_TIER_MULTIPLIER.golden - 1);

/** Chest Hunts per second under an activity (0 when the key is not owned). */
export function chestHuntRate(model, activity) {
  const C = model.derived.chestHunt;
  if (!C.unlocked) return 0;
  const perHour = activity.chestHuntsPerHour ?? Math.min(1, Math.max(0, activity.chestHuntUse ?? 0)) * 3600 / C.keyInterval;
  return Math.max(0, perHour) / 3600;
}

/**
 * Mean event multipliers on coins for an activity.
 *   cps        mean factor on CpS (and so on the coin value): CpS Bonus event (9 + bonus, x tier) and Equipment Bonus
 *              event (1 + level x percent x tier / 100 for the mean level of the owned pieces) [code D / G]
 *   coinValue  mean factor on pick-ups from the Coin Value event (x10..20, x tier) [code D]
 * Mean-field: uptimes are independent averages; deliberate stacking is not represented.
 */
export function coinEventFactors(model, activity) {
  const E = model.derived.events, hit = activity.boxHitFraction ?? 1, tier = boxTier(activity);
  const up = u => Math.min(1, Math.max(0, u * hit));
  const cpsEvent = 1 + up(E.cpsUptime) * (E.cpsMultiplier * tier - 1);
  const equipment = 1 + up(E.equipmentUptime) * (E.meanEquipmentLevel * E.equipmentPercentPerLevel * tier / 100);
  const coinValueUptime = up(E.coinValueUptime), coinValueMultiplier = E.coinValueMeanMultiplier * tier;
  return { tier, hit, cps: cpsEvent * equipment, cpsEvent, equipment, coinValueUptime, coinValueMultiplier, coinValue: 1 + coinValueUptime * (coinValueMultiplier - 1) };
}

/**
 * Expected coins per second in active play. Parts (all proportional to the coin value except `omg`):
 *   passive    CpS x mean event factor
 *   pickups    spawned coins and gems x share picked up x pick-up chain [code G] (Frenzy coins included)
 *   enemies    kill coins [code D: enemySlayReward x coin value x enemy coin lists, no Boost term]
 *   rage       pick-ups and kill coins while in Rage: Rage speed, every coin picked up, multiplier = Coin Value event
 *              + Rage coin multiplier [code G]
 *   lucky      Lucky Coins event: value of about 45 rolled collectables (x5 with Coins In The Box) [code G]
 *   chestHunt  coin tokens: 5 x FrozenCoinsValue x tokens per chest x coin chests opened x summed multipliers [code G];
 *              how many chests a hunt opens is an activity assumption
 *   omg        Extreme Coins: 10 / 15 / 30 % of the current ascension's coin record per event [code D]. It does not
 *              scale with upgrades, so `scalablePerSecond` (everything else) is what purchases are compared on.
 * The value uses mean event multipliers (coinEventFactors). A player who times Chest Hunts and Rage with stacked
 * events earns far more than this mean; offline coins, Bonus Stage and Grapple Run / Ascending Heights rewards are
 * not included.
 * @returns {{dimension:string, name:string, perSecond:number, scalablePerSecond:number, passive:number, pickups:number, enemies:number,
 *            rage:number, lucky:number, chestHunt:number, omg:number, coinValue:number, meanCoinValue:number, events:object, byDimension:object[], confidence:string}}
 */
export function expectedCoinsPerSecond(model, activity = defaultActivity(), o = {}) {
  const D = model.derived, E = D.events, ev = coinEventFactors(model, activity), r = rageTimeShare(model, activity);
  const meanCps = D.cps * ev.cps, meanCoinValue = 1 + (D.coinValue - 1 - D.cps * D.coinShareOfCps) + meanCps * D.coinShareOfCps;
  const boxes = E.boxesPerSecond * ev.hit, coimbo = Math.max(1, activity.coimboMean ?? 1), pickFraction = activity.coinPickupFraction ?? 1;
  const pickChain = meanCoinValue * D.gemMeanValue * D.pickupMultiplier * coimbo;
  // sources that do not depend on the location
  const lucky = boxes * (E.probabilities.coins ?? 0) * E.luckyRolls * D.gemMeanValue * meanCoinValue * (D.flags.coinsInTheBox ? 5 : 1) * ev.tier;
  const omgPercent = EXTREME_COINS_PERCENT.normal * (1 - (activity.silverBoxShare ?? 0) - (activity.goldenBoxShare ?? 0)) + EXTREME_COINS_PERCENT.silver * (activity.silverBoxShare ?? 0) + EXTREME_COINS_PERCENT.golden * (activity.goldenBoxShare ?? 0);
  const omg = boxes * (E.probabilities.omg ?? 0) * omgPercent / 100 * D.ascensionCoinsRecord;
  // Chest Hunt coin tokens are priced with the Chest Hunt loadout (loadoutModel); the token value includes the Frozen Coins boosts
  const CH = chestHuntRate(model, activity) > 0 ? loadoutModel(model, 'chestHunt') : model, C = CH.derived.chestHunt, opened = Math.min(C.safeChests, Math.max(0, activity.chestsOpenedPerHunt ?? 0)) / C.safeChests;
  const multiplier = Math.max(1, opened * C.multiplierChests * C.meanMultiplierChest);
  const tokenValue = CH.derived.tokens.coinToken * coinScaleOf(CH, activity);
  const chestHunt = chestHuntRate(model, activity) * tokenValue * C.coinTokensPerChest * opened * C.coinChests * multiplier;
  const frenzyCoins = boxes * (E.probabilities.frenzy ?? 0) * E.frenzyCoins * ev.tier;        // coins spawned per second by Frenzy
  const rows = pickDimensions(model, activity, o.dimension).map(d => {
    const x = dimensionRates(model, activity, d);
    const boost = 1 + (D.flags.boostCoin ? x.movement.killsDuringBoost : 0);
    const pickups = (1 - r) * (x.coinsSpawned + frenzyCoins) * pickFraction * pickChain * boost * ev.coinValue;
    let kill = 0, rageKill = 0;
    const rageDamage = D.swordDamage * RAGE_DAMAGE_MULTIPLIER, ppsRage = x.movement.rageUnitsPerSecond * (1 + D.enemySpawn) / meanGap(ENEMY_PATTERN_GAP);
    for (const e of d.enemies) {
      const per = e.perPattern * e.coins * termFactor(model.terms[`coins.enemy.${e.baseId}`]);
      kill += x.patternsPerSecond * (activity.killFraction ?? 1) * per;
      if (rageDamage >= e.hp) rageKill += ppsRage * per;
    }
    if (d.giant?.unlocked) kill += x.giantKills * d.giant.coins * termFactor(model.terms[`coins.enemy.${d.giant.baseId}`]);
    const enemies = (1 - r) * kill * meanCoinValue * D.enemyCoinMultiplier;
    // Rage: every spawned coin is picked up (Rage magnet); multiplier = Coin Value event (or 1) + Rage coin multiplier
    const rageCoinsSpawned = x.movement.rageUnitsPerSecond * (1 + D.coinSpawn) / meanGap(COIN_PATTERN_GAP) * D.coinsPerPattern + frenzyCoins;
    const rage = r * (rageCoinsSpawned * Math.min(1, Math.max(0, activity.ragePickupFraction ?? 1)) * pickChain * (ev.coinValue + D.rageCoinsMultiplier) + rageKill * meanCoinValue * D.enemyCoinMultiplier);
    const scalable = meanCps + pickups + enemies + rage + lucky + chestHunt;
    return { dimension: d.id, name: d.name, perSecond: scalable + omg, scalablePerSecond: scalable, passive: meanCps, pickups, enemies, rage, lucky, chestHunt, omg };
  }).sort((a, b) => b.perSecond - a.perSecond);
  const best = rows[0] ?? { dimension: null, name: '', perSecond: meanCps + lucky + chestHunt + omg, scalablePerSecond: meanCps + lucky + chestHunt, passive: meanCps, pickups: 0, enemies: 0, rage: 0, lucky, chestHunt, omg };
  return { ...best, coinValue: D.coinValue, meanCoinValue, events: ev, byDimension: rows, confidence: 'INF' };
}

// ───────────────────────────── offline and minigame income ─────────────────────────────

/**
 * Souls per second while the game is closed [PlayerInventory.CalculateIdleGains, code G]: one kill every
 * 30 s x PRODUCT(1 - x/100); a share giantsIdleSlayChance of the kills are the location's Giant, the rest are spread
 * evenly over its small enemies; an enemy counts by min(1, (sword + bow damage) / health), spiritual ones only with
 * Enchanted Arrows; criticals apply as an exact share; then the element and per-enemy lists, Giants bonus,
 * PRODUCT(idleSoulsBonus) and SoulsBonus (Soul Reaper x the souls list with the entries of the location).
 * The in-game slay list, Bow, Boost Kill, Wind Dash, Rage and Random Events do not apply. Not included: the flat
 * Soul Gatherer souls, shiny enemies, the doubling by a rewarded ad.
 * @param {object} model  @param {{dimension?: string}} [o] dimension: 'current' (default; where the player stands), 'best' or a Map id
 * @returns {{dimension:string|null, name:string, perSecond:number, killsPerSecond:number, killInterval:number, soulsPerKill:number,
 *            giantShare:number, byDimension:object[], confidence:string}}
 */
export function expectedOfflineSoulsPerSecond(base, o = {}) {
  const model = loadoutModel(base, 'offline');                       // the Idle loadout, when the game auto-equips it
  const D = model.derived, T = model.terms, O = D.offline, St = D.stats;
  const crit = e => (e.cantCrit ? 1 : 1 - D.critChance + D.critChance * D.critMultiplier);
  const rows = model.dimensions.filter(d => d.unlocked).map(d => {
    const share = e => (e.spiritual && !D.flags.enchantedArrows ? 0 : Math.min(1, (D.swordDamage + (e.giant ? St.bowDamageGiants : St.bowDamageSmall)) / Math.max(1, e.hp)));
    const per = e => e.souls * crit(e) * (e.giant ? D.giants : 1) * (e.type ? termFactor(T[`souls.enemyType.${e.type}`]) : 1) * termFactor(T[`souls.enemy.${e.baseId}`]) * share(e);
    const g = d.giant?.unlocked ? O.giantChance : 0, small = d.enemies.length ? d.enemies.reduce((s, e) => s + per(e), 0) / d.enemies.length : 0;
    const base = (1 - g) * small + (g > 0 ? g * per(d.giant) : 0);
    const soulsPerKill = base * O.soulsFactor * D.soulBonus * termFactor(T[`souls.location.${d.id}`]) * model.assumptions.calibration * partCalibration(model.assumptions).offline;
    return { dimension: d.id, name: d.name, current: d.current, soulsPerKill, giantShare: g, perSecond: soulsPerKill / O.killInterval };
  });
  const want = o.dimension ?? 'current';
  const pick = want === 'best' ? [...rows].sort((a, b) => b.perSecond - a.perSecond)[0] : rows.find(r => (want === 'current' ? r.current : r.dimension === want)) ?? [...rows].sort((a, b) => b.perSecond - a.perSecond)[0];
  return { dimension: pick?.dimension ?? null, name: pick?.name ?? '', perSecond: pick?.perSecond ?? 0, killsPerSecond: 1 / O.killInterval, killInterval: O.killInterval,
    soulsPerKill: pick?.soulsPerKill ?? 0, giantShare: pick?.giantShare ?? 0, byDimension: rows, loadout: model.loadout ?? null, confidence: 'G' };
}

/**
 * Coins per second while the game is closed [PlayerInventory.SweepIdleRewards, code G]:
 * (CpS + kill coins per second) x PRODUCT(idleCPSMultiplierList), kill coins = enemySlayReward x coin value x the
 * enemy coin lists for the same kills as expectedOfflineSoulsPerSecond. Random Events still running when the game
 * closes are not included.
 */
export function expectedOfflineCoinsPerSecond(base, o = {}) {
  const model = loadoutModel(base, 'offline');
  const D = model.derived, T = model.terms, O = D.offline, St = D.stats;
  const souls = expectedOfflineSoulsPerSecond(model, o), d = model.dimensions.find(x => x.id === souls.dimension);
  let kill = 0;
  if (d) {
    const share = e => (e.spiritual && !D.flags.enchantedArrows ? 0 : Math.min(1, (D.swordDamage + (e.giant ? St.bowDamageGiants : St.bowDamageSmall)) / Math.max(1, e.hp)));
    const per = e => e.coins * termFactor(T[`coins.enemy.${e.baseId}`]) * share(e);
    const g = souls.giantShare, small = d.enemies.length ? d.enemies.reduce((s, e) => s + per(e), 0) / d.enemies.length : 0;
    kill = ((1 - g) * small + (g > 0 ? g * per(d.giant) : 0)) * D.coinValue * D.enemyCoinMultiplier / O.killInterval;
  }
  return { dimension: souls.dimension, name: souls.name, perSecond: (D.cps + kill) * O.cpsFactor, passive: D.cps * O.cpsFactor, enemies: kill * O.cpsFactor, confidence: 'G' };
}

/** Mean coin value of an activity (with the mean event factors) over the coin value now, for one model. */
function coinScaleOf(model, activity) {
  const D = model.derived, ev = coinEventFactors(model, activity);
  return (1 + (D.coinValue - 1 - D.cps * D.coinShareOfCps) + D.cps * ev.cps * D.coinShareOfCps) / D.coinValue;
}

/** Minigame runs per second under an activity: Chest Hunt from chestHuntRate; Ascending Heights / Grapple Run from the item timer. */
function minigameRates(model, activity) {
  const M = model.derived.minigames, use = Math.min(1, Math.max(0, activity.minigameUse ?? 0.5));
  const rate = (m, perHour) => (!m.unlocked ? 0 : perHour != null ? Math.max(0, perHour) / 3600 : use / m.itemInterval);
  return { chestHunt: chestHuntRate(model, activity), ascendingHeights: rate(M.ascendingHeights, activity.ascendingHeightsPerHour), grappleRun: rate(M.grappleRun, activity.grappleRunsPerHour) };
}

/**
 * Expected income from the minigames, per second of active play, as far as the code rules are known.
 *   Chest Hunt        souls chests pay Slayer Points directly: tokens per chest x the soul token value x the summed
 *                     multipliers [code G]; coins as in expectedCoinsPerSecond
 *   Ascending Heights finish chest: about 549,900 x (1 + bonus) x FrozenCoinsValue coins and FrozenSouls(about 900 x
 *                     (1 + bonus)) souls, times the climbs factor [code G]. Assumes the run is finished.
 *   Grapple Run       tokens collected on the track plus the finish chest, times the multiplier of the finish time
 *                     (x10 .. x300, GRAPPLE_RUN_TOKENS) [code D for the arithmetic, G for the token count].
 * Coins use the mean coin value of the activity (coinEventFactors). Souls are "souls with all bonuses"; Slayer Points
 * from Chest Hunt are converted at the current price of a point.
 * @returns {{soulsPerSecond:number, coinsPerSecond:number, slayerPointsPerHour:number, parts:object, notes:string[]}}
 */
export function expectedMinigameIncome(model, activity = defaultActivity(), o = {}) {
  const D = model.derived, r = minigameRates(model, activity);
  // a minigame that is not played needs no loadout pricing (o.priceAll forces it, for per-run comparisons)
  const priced = (purpose, rate) => (rate > 0 || o.priceAll ? loadoutModel(model, purpose) : model);
  // every minigame is priced with its own auto loadout (loadoutModel): tokens, token counts and bonuses come from it
  const CH = priced('chestHunt', r.chestHunt), AH = priced('ascendingHeights', r.ascendingHeights), GR = priced('grappleRun', r.grappleRun);
  const K = CH.derived.tokens, C = CH.derived.chestHunt, Ka = AH.derived.tokens, Kg = GR.derived.tokens, Ma = AH.derived.minigames.ascendingHeights;
  const opened = Math.min(C.safeChests, Math.max(0, activity.chestsOpenedPerHunt ?? 0)) / C.safeChests;
  const multiplier = Math.max(1, opened * C.multiplierChests * C.meanMultiplierChest);
  const chSP = K.soulTokensPerChest * opened * C.soulChests * K.soulTokenSlayerPoints * multiplier;
  const chCoins = K.coinToken * coinScaleOf(CH, activity) * K.coinTokensPerChest * opened * C.coinChests * multiplier;
  const ahBonus = Ma.bonus * Ma.climbs;
  const share = Math.min(1, Math.max(0, activity.grappleRunTokenShare ?? 0.7));
  const grMultiplier = activity.grappleRunMultiplier ?? grappleRunMultiplier(activity.grappleRunFinishSeconds ?? 100);
  const grCoinTokens = GRAPPLE_RUN_TOKENS.trackCoinTokens * share + (grMultiplier > 0 ? GRAPPLE_RUN_TOKENS.chestCoinTokens : 0);
  const grSoulTokens = GRAPPLE_RUN_TOKENS.trackSoulTokens * share + (grMultiplier > 0 ? GRAPPLE_RUN_TOKENS.chestSoulTokens : 0);
  const parts = {
    chestHunt: { perHour: r.chestHunt * 3600, coinsPerRun: chCoins, slayerPointsPerRun: chSP, soulsPerRun: soulsForSlayerPoints(D.totalSP, D.unclaimedSP, chSP), loadout: CH.loadout?.name ?? null, confidence: 'G' },
    ascendingHeights: { perHour: r.ascendingHeights * 3600, coinsPerRun: ASCENDING_HEIGHTS_CHEST.coinUnits * ahBonus * Ka.frozenCoinsValue * coinScaleOf(AH, activity), soulsPerRun: ASCENDING_HEIGHTS_CHEST.soulUnits * ahBonus * Ka.frozenSoulsUnit,
      loadout: AH.loadout?.name ?? null, confidence: 'G' },
    grappleRun: { perHour: r.grappleRun * 3600, multiplier: grMultiplier, coinsPerRun: grCoinTokens * grMultiplier * Kg.coinToken * coinScaleOf(GR, activity),
      soulsPerRun: grSoulTokens * grMultiplier * Kg.soulTokenSouls, loadout: GR.loadout?.name ?? null, confidence: 'G', lowerBound: false },
  };
  // the per-part calibration scales the souls rates only; rewards per run stay what the code rules say
  let souls = 0, coins = 0;
  const cal = partCalibration(model.assumptions).minigames;
  for (const [k, p] of Object.entries(parts)) { p.soulsPerSecond = r[k] * p.soulsPerRun * cal; p.coinsPerSecond = r[k] * p.coinsPerRun; souls += p.soulsPerSecond; coins += p.coinsPerSecond; }
  return { soulsPerSecond: souls, coinsPerSecond: coins, slayerPointsPerHour: slayerPointsFromSouls(D.totalSP, D.unclaimedSP, souls * 3600), parts,
    notes: ['Grapple Run: tokens on the track (an upper estimate of 492 coin and 41 soul tokens, times the share you collect) plus the chest, times the multiplier of your finish time (activity.grappleRunFinishSeconds, default 100 s = x100).', 'Ascending Heights assumes the climb is finished. Bonus Stage rewards are not included.'] };
}

// ───────────────────────────── the Stats screen ─────────────────────────────

/**
 * The model's prediction of the in-game Stats screen (InfoPanel.UpdateInfoPanel, code [D]: every row below names the
 * PlayerInventory field the game prints). Sections and labels come from the game's localization (keys
 * ui_info_stat_*), numbers are formatted the way the game formats them, so `text` can be compared with a screenshot.
 * Rows read straight from the save (counters) have basis 'save'; rows computed by the model have basis 'model' and
 * list the model terms they are built from.
 * @param {object} game  @param {object} save  @param {{assumptions?: object}} [opts]
 * @returns {{sections: {id:string, title:string, rows: StatRow[]}[], rows: Record<string, StatRow>}}
 *   StatRow = { id, section, label, labelKey, value, unit, text, basis: 'model'|'save', terms: string[], field, note? }
 */
export function predictStats(game, save, opts = {}) {
  const model = buildIncomeModel(game, save, opts), D = model.derived, S = model.state, St = D.stats, c = S.counters, T = D.tokens, O = D.offline;
  const symbols = numberSymbols(game), L = key => (game.loc(`ui_info_stat_${key}`) ?? key).replace(/:\s*$/, '');
  const stones = resolveStones(game, save);
  const n = key => save.num(key, 0);
  const sections = [], rows = {};
  let section = null;
  const open = (id, titleKey, title) => sections.push(section = { id, title: title ?? L(titleKey), rows: [] });
  const fmtAs = {
    n0: v => formatN0(v), abbr: v => abbreviateNumber(v, { symbols }), abbrSP: v => abbreviateNumber(v, { symbols, fromValue: 1e8 }),
    pctN0: v => `${formatN0(v)}%`, pct: v => `${formatDecimals(v)}%`, pctAbbr: v => `${abbreviateNumber(v, { symbols })}%`,
    x: v => `x${formatN0(v)}`, xDec: v => `x${formatDecimals(v)}`, time: v => formatGameTime(v), every: v => formatEvery(v), dec: v => formatDecimals(v), tokens: v => group(v, 2),
    meters: v => `${formatN0(v)}${game.loc('meters_symbol') ?? 'm'}`,
  };
  const row = (id, labelKey, value, format, extra = {}) => {
    const r = { id: `${section.id}.${id}`, section: section.id, label: extra.label ?? L(labelKey), labelKey: labelKey ? `ui_info_stat_${labelKey}` : null, value, unit: extra.unit ?? '',
      text: value == null ? null : fmtAs[format](value), basis: extra.terms || extra.model ? 'model' : 'save', terms: extra.terms ?? [], field: extra.field ?? null, ...(extra.note ? { note: extra.note } : {}) };
    section.rows.push(r); rows[r.id] = r;
  };
  const pctOf = product => (product - 1) * 100;                       // InfoPanel.GetMultiplicativeValue: (PRODUCT(1 + x/100) - 1) * 100
  const cpsTerms = ['cps.equipment', 'cps.multiplier', 'cps.achievements', 'cps.equipmentLevels', 'cps.days', 'cps.minions', 'cps.ascension'];

  open('general', 'general_stats');
  row('days', 'days_since_started', S.daysPlayed, 'n0', { field: 'daysPassedSinceStarted', unit: 'days' });
  row('coins', 'coins', S.coins, 'abbr', { field: 'coins' });
  row('cps', 'cps', D.cps, 'abbr', { terms: cpsTerms, field: 'coinsPerSecond', unit: 'coins per second' });
  row('maxCoinsRecord', 'max_coins_record', n('Coins Record'), 'abbr', { field: 'coinsRecord' });
  row('lifetimeCoins', 'lifetime_accumulated_coins', S.lifetimeCoins, 'abbr', { field: 'lifetimeCoins' });
  row('boostsUsed', 'boosts_used', c.boosts, 'n0', { field: 'boostsAmount' });
  row('coinValue', 'coin_value', D.coinValue, 'abbr', { terms: [...cpsTerms, 'coins.value', 'coins.flat'], field: 'GetCoinValue()', unit: 'coins per coin', note: 'Without a running Random Event.' });
  row('coinPickUpBonus', 'coin_pick_up_bonus', pctOf(D.pickupMultiplier), 'pctN0', { terms: ['coins.pickup'], field: 'increaseCoinValuePickUpOnly', unit: '%' });
  row('upgradesPurchased', 'upgrades_purchased', game.all('Upgrade').filter(u => save.int.get(u.id) === 1).length, 'n0', { field: 'GetBoughtUpgradesAmount()' });
  row('achievements', 'achievements_unlocked', S.achievements, 'n0', { field: 'AchievementManager.GetUnlockedAmount()' });
  row('portals', 'portals_taken', n('Portals'), 'n0', { field: 'portals' });

  open('offline', 'offline_progress');
  row('cpsBonus', 'game_closed_cps_bonus', pctOf(O.cpsFactor), 'pctN0', { terms: ['offline.cps'], field: 'idleCPSMultiplierList', unit: '%' });
  row('soulsBonus', 'game_closed_souls_bonus', pctOf(O.soulsFactor), 'pctN0', { terms: ['offline.souls'], field: 'idleSoulsBonus', unit: '%' });
  row('giantSlayChance', 'offline_giant_slay_chance', O.giantChance * 100, 'pct', { terms: ['offline.giantChance'], field: 'giantsIdleSlayChance', unit: '%' });
  row('dropChance', 'offline_drop_chance', St.offlineDropChance, 'pctN0', { terms: ['materials.offlineDropChance'], field: 'offlineDropChance', unit: '%' });
  row('earningsDoubled', 'offline_earnings_doubled', n('Offline Earnings Doubled'), 'n0', { field: 'offlineEarningsDoubled' });
  row('secondsPerKill', 'slay_per_seconds', O.killInterval, 'dec', { terms: ['offline.killInterval'], field: 'secondsToSlayEnemiesWhileIdle', unit: 'seconds', label: 'Seconds per enemy while the game is closed' });

  open('enemies', 'enemies_slayed');
  row('inGame', 'enemies_slayed_ingame', c.enemiesSlayed, 'n0', { field: 'enemiesSlayed' });
  row('whileClosed', 'enemies_slayed_while_game_closed', c.idleKills, 'n0', { field: 'enemiesSlayedWhileIdle' });
  row('giants', 'enemies_slayed_giants', c.giantsSlayed, 'n0', { field: 'giantsSlayed' });
  row('withBow', 'enemies_slayed_with_bow', c.arrowKills, 'n0', { field: 'enemiesSlayedWithArrows' });
  row('withWindDash', 'enemies_slayed_with_wind_dash', c.windDashKills, 'n0', { field: 'windDashKills' });

  open('damage', 'damage');
  const sword = game.loc('equipment_1') ?? 'Sword', bow = game.loc('equipment_10') ?? 'Bow';
  row('swordSmall', 'damage_to_small_enemies', D.swordDamage, 'n0', { terms: ['rates.swordDamage'], field: 'swordDamage', label: `${sword}: ${L('damage_to_small_enemies')}` });
  row('swordGiants', 'damage_to_giants', D.swordDamage, 'n0', { terms: ['rates.swordDamage'], field: 'swordDamage', label: `${sword}: ${L('damage_to_giants')}` });
  row('swordBosses', 'damage_to_bosses', St.swordDamageBosses, 'n0', { terms: ['rates.swordDamageBosses'], field: 'swordDamageToBosses', label: `${sword}: ${L('damage_to_bosses')}` });
  row('swordRage', 'damage_in_rage_mode', St.rageDamage, 'n0', { terms: ['rates.swordDamage'], field: 'rageModeDamage', label: `${sword}: ${L('damage_in_rage_mode')}` });
  row('bowSmall', 'damage_to_small_enemies', St.bowDamageSmall, 'n0', { terms: ['rates.bowDamageSmall'], field: 'smallEnemiesBowDamage', label: `${bow}: ${L('damage_to_small_enemies')}` });
  row('bowGiants', 'damage_to_giants', St.bowDamageGiants, 'n0', { terms: ['rates.bowDamageGiants'], field: 'giantsBowDamage', label: `${bow}: ${L('damage_to_giants')}` });
  row('bowBosses', 'damage_to_bosses', St.bowDamageBosses, 'n0', { terms: ['rates.bowDamageBosses'], field: 'bossBowDamage', label: `${bow}: ${L('damage_to_bosses')}` });

  open('criticals', 'criticals');
  row('chance', 'criticals_chance', D.critChance * 100, 'pctN0', { terms: ['souls.critChance'], field: 'criticalGatherChance', unit: '%' });
  row('soulsBonus', 'criticals_souls_bonus', D.critMultiplier * 100, 'pctN0', { terms: ['souls.critMultiplier'], field: 'criticalGatherYield * 100', unit: '%' });

  open('cpsBonus', 'cps_bonus');
  row('cpsBonus', 'cps_bonus', pctOf(St.cpsBonusList), 'pctAbbr', { terms: cpsTerms.slice(1), field: 'cpsBonusList', unit: '%' });
  row('achievementsMultiplier', 'achievements_multiplier', St.achievementsMultiplier, 'pctN0', { terms: ['cps.achievements'], field: 'achievementMultiplier', unit: '% per achievement' });
  row('totalAchievementsMultiplier', 'total_achievements_multiplier', St.achievementsMultiplier * S.achievements, 'pctN0', { terms: ['cps.achievements'], field: 'achievements * achievementMultiplier', unit: '%' });
  row('ascensionCpsBonus', 'ascension_cps_bonus', pctOf(D.ascensionCps), 'pctAbbr', { terms: ['cps.ascension'], field: 'CalculateAscensionCPSBonus()', unit: '%' });

  open('soulsBonus', 'soul_bonus_multiplier', 'Souls Bonus');
  row('inGame', 'ingame_slay_souls_multiplier', pctOf(D.inGame), 'pctN0', { terms: ['souls.inGame'], field: 'slaySoulsMultiplierList', unit: '%' });
  row('soulReaper', 'soul_reaper_multiplier', pctOf(D.soulBonusParts.soulReaper), 'pctAbbr', { terms: ['souls.soulReaper'], field: 'soulsBonusMultiplier', unit: '%' });
  row('soulBonus', 'soul_bonus_multiplier', pctOf(St.soulsBonusList), 'pctN0', { terms: ['souls.generic', 'souls.achievements', 'souls.equipmentLevels', `souls.location.${S.currentMap}`], field: 'soulsBonusList', unit: '%',
    note: 'The list includes the entries of the location the player stands in.' });
  for (const t of game.all('EnemyType')) {
    const f = termFactor(model.terms[`souls.enemyType.${t.m_Name}`]);
    if (f !== 1) row(`enemyType.${t.m_Name}`, 'enemy_types', pctOf(f), 'pctN0', { terms: [`souls.enemyType.${t.m_Name}`], field: 'EnemyType.soulsMultiplier', unit: '%', label: `${L('enemy_types')}: ${game.label(t)}` });
  }

  open('randomBoxes', 'random_boxes_and_events');
  row('boxes', 'random_boxes', c.randomBoxes, 'n0', { field: 'randomBoxes' });
  row('silver', 'silver_random_boxes_activated', c.silverBoxes, 'n0', { field: 'silverRandomBoxesActivated' });
  row('golden', 'golden_random_boxes_activated', c.goldenBoxes, 'n0', { field: 'goldenRandomBoxesActivated' });
  row('every', 'generic_every', D.events.boxInterval, 'every', { terms: ['events.boxRate'], field: '79 / (1 + randomBoxChanceBonus/100)', unit: 'seconds', label: 'Random Box every' });
  row('specialChance', 'generic_chance', St.specialBoxChance, 'pct', { terms: ['events.specialBoxChance'], field: 'specialRandomBoxChance', unit: '%', label: 'Special Random Box Chance' });

  open('collectables', 'collectables');
  for (const [gem, key] of [['Coin', 'Coins'], ['Ruby', 'Rubies'], ['Sapphire', 'Sapphires'], ['Emerald', 'Emeralds'], ['Diamond', 'Diamonds'], ['Zynium', 'Zyniums']]) row(`total.${gem}`, null, n(`${key} Picked Up`), 'n0', { field: `${key.toLowerCase()}PickedUp`, label: `Total ${key} Collected` });
  for (const gem of ['Ruby', 'Sapphire', 'Emerald', 'Diamond', 'Zynium']) row(`chance.${gem}`, `${gem.toLowerCase()}_chance`, (D.gemChances[gem] ?? 0) * 100, 'pct', { terms: GEM_ROLL_ORDER.map(g => `coins.gems.${g}`), field: 'WriteGemstoneChances', unit: '%' });

  open('bonusStage', 'bonus_stage');
  row('completed', 'bonus_stage_total_completed', c.bonusStages, 'n0', { field: 'bonusStageCompleted' });
  row('sections', 'bonus_stage_sections_completed', n('Bonus Stage Sections Completed'), 'n0', { field: 'bonusStageSectionsCompleted' });
  row('spiritBoosts', 'bonus_stage_spirit_boosts', n('Spirit Boosts'), 'n0', { field: 'spiritBoosts' });
  row('armoryChestChance', 'generic_armory_chest_chance', St.bonusStageArmoryChance, 'pct', { terms: ['armory.bonusStageChance'], field: 'BonusMap.armoryItemDropModifier + increaseBonusStageArmoryChestsChance', unit: '%' });

  open('chestHunt', 'chest_hunt');
  row('keyEvery', 'generic_every', D.chestHunt.keyInterval, 'every', { model: true, field: '345 s (mean of 90..600), or Key Manifest', unit: 'seconds', label: 'Chest Hunt Key every', note: 'Without a running Key Manifest.' });
  row('played', 'chest_hunt_total', c.chestHunts, 'n0', { field: 'chestHunts' });
  row('perfect', 'chest_hunt_perfect', n('Perfect Chest Hunts'), 'n0', { field: 'perfectChestHunts' });
  row('mimicsSlain', 'chest_hunt_mimics_slayed', n('Mimics Slayed'), 'n0', { field: 'mimicsSlayed' });
  row('maxMultiplier', 'chest_hunt_max_multiplier', n('Chest Hunt Max Multiplier'), 'x', { field: 'maxMultiplierFound' });
  row('mimicSlayChance', 'chest_hunt_mimic_slay_chance', St.mimicSlayChance, 'pctN0', { terms: ['minigames.mimicSlayChance'], field: 'mimicSlayChance', unit: '%' });
  row('armoryChestChance', 'generic_armory_chest_chance', St.chestHuntArmoryChance, 'pct', { terms: ['armory.chestHuntChance'], field: 'increaseChestHuntArmoryChestsChance', unit: '%' });
  row('coinTokensPerChest', 'chest_hunt_coin_tokens_per_chest', T.coinTokensPerChest, 'tokens', { terms: ['minigames.chestHuntCoinTokens'], field: 'ChestHuntManager.CoinTokensPerChest' });
  row('soulTokensPerChest', 'chest_hunt_soul_tokens_per_chest', T.soulTokensPerChest, 'tokens', { terms: ['minigames.chestHuntSoulTokens'], field: 'ChestHuntManager.SoulTokensPerChest' });
  row('coinTokenValue', null, T.coinToken, 'abbr', { terms: [...cpsTerms, 'coins.value', 'coins.enemy', 'minigames.frozenBoost'], field: 'ChestHuntTokenConversion.CoinTokensValue(1)', unit: 'coins', label: 'Coin token value' });
  row('soulTokenValue', null, T.soulTokenSlayerPoints, 'abbrSP', { terms: ['souls.critMultiplier', 'souls.bow', 'souls.inGame', 'minigames.frozenBoost', 'souls.generic', 'souls.achievements', 'souls.equipmentLevels', 'souls.soulReaper'],
    field: 'ChestHuntTokenConversion.SoulTokenSlayerPoints()', unit: 'Slayer Points', label: 'Soul token value' });

  open('ascendingHeights', 'ascending_heights');
  const AH = D.minigames.ascendingHeights, GR = D.minigames.grappleRun;
  row('bootsEvery', 'generic_every', AH.unlocked ? AH.itemInterval : null, 'every', { model: true, field: '390 s (mean of 180..600), doubled when Grapple Run is active too', unit: 'seconds', label: 'Soul Climbing Boots every' });
  row('height', 'ascending_heights_height', AH.finishDistance, 'meters', { model: true, field: 'AscendingHeightsMap.GetFinishDistance()', unit: 'm' });
  row('completed', 'ascending_heights_completed', c.ascendingHeights, 'n0', { field: 'AscendingHeightsMap.timesCompleted' });
  row('armoryChestChance', 'generic_armory_chest_chance', St.ascendingHeightsArmoryChance, 'pct', { terms: ['armory.ascendingHeightsChance'], field: 'armoryItemAscendingHeightsChance', unit: '%' });

  open('grappleRun', 'grapple_run');
  row('capeEvery', 'generic_every', GR.unlocked ? GR.itemInterval : null, 'every', { model: true, field: '390 s (mean of 180..600), doubled when Ascending Heights is active too', unit: 'seconds', label: 'Soul Grapple Cape every' });
  row('completed', 'generic_completed', c.grappleRuns, 'n0', { field: 'ODMGearMap.timesCompleted' });
  row('armoryChestChance', 'generic_armory_chest_chance', St.grappleRunArmoryChance, 'pct', { terms: ['armory.grappleRunChance'], field: 'armoryItemGrappleRunChance', unit: '%' });

  open('ascension', 'ascension');
  row('totalSlayerPoints', 'total_slayer_points', S.totalSP, 'abbrSP', { field: 'SlayerPoints.lifetime' });
  row('unspentSlayerPoints', 'unspent_slayer_points', S.slayerPoints, 'abbrSP', { field: 'SlayerPoints.points' });
  row('totalAscensions', 'total_ascensions', c.ascensions, 'n0', { field: 'ascensions' });
  row('upgradesBought', 'ascension_upgrades_bought', n('Ascension Upgrades Bought'), 'n0', { field: 'ascensionUpgradesBought' });
  row('currentMaxCoinsRecord', 'current_ascension_max_coins_record', S.ascensionCoinsRecord, 'abbr', { field: 'currentAscensionCoinsRecord' });
  row('currentEnemiesSlain', 'current_ascension_enemies_slayed', n('Current Ascension Enemies Slayed'), 'n0', { field: 'currentAscensionEnemiesSlayed' });

  open('ultraAscension', 'ultra_ascension');
  row('totalUltraSlayerPoints', 'total_ultra_slayer_points', stones.usp?.total ?? null, 'n0', { model: true, field: 'UltraSlayerPoints.lifetime = points in stones + points held', note: 'Stone ranks plus the Ultra Slayer Points balance.' });
  row('unspentUltraSlayerPoints', 'unspent_ultra_slayer_points', stones.usp?.unspent ?? null, 'n0', { model: true, field: 'UltraSlayerPoints.USPAvailable() = points - active Upgrades of Time' });
  row('totalUltraAscensions', 'total_ultra_ascensions', c.ultraAscensions, 'n0', { field: 'ultraAscensions' });

  open('quests', 'quests');
  row('daily', 'daily_quests', n('Daily Quests Completed'), 'n0', { field: 'dailyQuestsCompleted' });
  row('weekly', 'weekly_quests', n('Weekly Quests Completed'), 'n0', { field: 'weeklyQuestsCompleted' });

  open('minions', 'minions');
  row('totalLevels', 'total_minions_levels', Object.values(S.minionLevels).reduce((a, b) => a + b, 0), 'n0', { model: true, field: 'MinionManager.GetAllMinionsLevels()' });
  row('missions', 'missions_completed', n('Minions Quests'), 'n0', { field: 'minionsQuests' });

  open('bag', 'bag');
  row('dropChance', 'drop_chance', St.dropChance, 'pctN0', { terms: ['materials.dropChance'], field: 'dropChance', unit: '%' });
  row('giantsDropChance', 'giants_drop_chance', St.giantsDropChance, 'pctN0', { terms: ['materials.giantsDropChance'], field: 'giantsDropChance', unit: '%' });
  row('offlineDropChance', 'offline_drop_chance', St.offlineDropChance, 'pctN0', { terms: ['materials.offlineDropChance'], field: 'offlineDropChance', unit: '%' });
  row('temporaryItemsCrafted', 'temporary_items_crafted', n('Temporary Items Crafted'), 'n0', { field: 'temporaryItemsCrafted' });
  row('materialsRefined', 'materials_refined', n('Materials Refined'), 'n0', { field: 'materialsRefined' });

  open('armory', 'armory');
  row('itemsFound', 'items_found', n('Weapons Found'), 'n0', { field: 'weaponsFound' });
  row('itemsBroken', 'items_broken', n('Weapons Broken'), 'n0', { field: 'weaponsBroken' });
  row('optionChance', 'option_chance', St.armoryOptionChance, 'pctN0', { terms: ['armory.optionChance'], field: 'WeaponsManager.optionChance + armoryOptionsModifier', unit: '%' });
  row('excellentChance', 'excellent_chance', St.armoryExcellentChance, 'pctN0', { terms: ['armory.excellentChance'], field: 'WeaponsManager.excellentChance + armoryExcellentModifier', unit: '%' });

  open('rageMode', 'rage_mode');
  row('used', 'rage_mode_used', c.rageModes, 'n0', { field: 'rageModeAmount' });
  row('cooldown', 'rage_mode_cooldown', D.rageCooldown, 'time', { terms: ['rates.rageCooldown'], field: 'RageModeManager.GetCD()', unit: 'seconds' });
  row('soulsMultiplier', 'rage_mode_souls_multiplier', D.rageMultiplier, 'x', { terms: ['souls.rage'], field: 'rageModeSoulsMultiplier' });
  row('coinsMultiplier', 'rage_mode_coins_multiplier', D.rageCoinsMultiplier, 'xDec', { terms: ['coins.rage'], field: 'rageModeCoinsMultiplier' });
  row('duration', 'rage_mode_duration', D.rageDuration, 'time', { terms: ['rates.rageDuration'], field: 'RageModeManager.GetDuration()', unit: 'seconds' });
  row('damage', 'rage_mode_damage', St.rageDamage, 'n0', { terms: ['rates.swordDamage'], field: 'rageModeDamage' });

  open('slayersLounge', 'slayers_casino');
  row('rouletteWins', 'slayers_casino_roulette_wins', n('Roulette Wins'), 'n0', { field: 'rouletteWins' });
  row('rouletteLosses', 'slayers_casino_roulette_losses', n('Roulette Losses'), 'n0', { field: 'rouletteLosses' });
  row('machineSpins', 'slayers_casino_slayers_machine_spins', n('Slayers Machine Spins'), 'n0', { field: 'slayersMachineSpins' });
  row('machineWins', 'slayers_casino_slayers_machine_wins', n('Slayers Machine Wins'), 'n0', { field: 'slayersMachineWins' });
  row('chipsSpent', 'slayers_casino_slayer_chips_spent', n('Slayer Chips Spent'), 'n0', { field: 'slayerChipsSpent' });
  return { sections, rows };
}

/**
 * @typedef {Object} IncomeModel
 * @property {object} assumptions  DEFAULT_ASSUMPTIONS with overrides
 * @property {object} constants    sceneConstants(...)
 * @property {object} state        readState(...) (plain data)
 * @property {Record<string, {id:string,label:string,product:number,sum:number,confidence:string,sources:object[]}>} terms
 * @property {object} derived      headline numbers (cps, coinValue, soulBonus, inGame, critChance, critMultiplier ...)
 * @property {object[]} dimensions locations with the active enemy forms and the Giant
 * @property {string[]} notes
 */
