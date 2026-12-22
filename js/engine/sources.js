// Soul sources: Rage Mode, offline farming, Chest Hunt. The model of the community sheet "Armory-Rage Calculator"
// v1.7.1 (written for game 7.0.0), described and re-computed in research/reports/armory_rage_report.md.
// Pure ES module, no dependencies: runs in the browser and in Node.
//
// RESULTS ARE RELATIVE. The sheet does not know the player's global soul multiplier (upgrades, ascension, minions...),
// so the numbers (`score`) are not in-game souls. They serve comparisons only: loadout A vs loadout B (`relativeTo`)
// and dimension vs dimension.
//
// TWO MODES
//   compat: true   - reproduces the sheet bit for bit, bugs included; for the golden test (the recorded vector in
//                    armory_rage_tables.json) and for comparing with the sheet. Context: sheetContext(), loadout: sheetLoadout().
//   default        - follows the GAME: the formulas read from its native code (research/reports/code_formulas.md) where
//                    they were read directly, the sheet's model (with its bugs fixed) where the code reading has gaps;
//                    enemy values from the game data (7.4.4), inputs from the save: buildContext().
//
// Every deliberate difference between the default mode and the sheet is listed in SHEET_FIXES (R1 - R13), and every
// change made after reading the game code in CODE_RECONCILIATION (C1 - C11); the code refers to them by id.
//
// Rounding of the Staff line (ROUND(...;4)): done like Google Sheets / Excel, i.e. 0.00075 -> 0.0008 even when the binary
// number sits a hair below the half. The reference Python model (research/tools/ar_model.py) rounds such cases down
// (Decimal(repr(x))), so for configurations with an exact half (e.g. Staff +4, not Excellent) it differs from this module;
// apart from those, 645 random loadouts agree with it to 2e-15.

import { fmt } from '../core/game.js';
import { loadoutBonuses, ARMORY_SLOT_ORDER, EXCELLENT_MULTIPLIER } from './armory.js';

/**
 * @typedef {Object} EnemyFamily
 * @property {string} key          family name = m_Name of the base enemy ('Wasp', 'Worm', ...)
 * @property {string} name         name of the current evolution
 * @property {number} souls        base souls of the current evolution
 * @property {number} coins        base coins
 * @property {number} hp           HP (maxHealth + maxArmoredHealth)
 * @property {string|null} type    'Fire' | 'Electric' | 'Dark' | 'Ice' | null
 * @property {boolean} flying
 * @property {number} evolutionIndex
 * @property {Array<{name:string,souls:number,coins:number,hp:number,type:(string|null),unlocked:boolean}>} evolutions
 */
/**
 * @typedef {Object} Dimension
 * @property {string} key          map id from the game data ('hills', 'frozen_fields', 'sunset_valley' = Modern City, 'desert' = Hot Desert...)
 * @property {string} name
 * @property {boolean} unlocked
 * @property {string[]} families   keys of the small-enemy families
 * @property {string|null} flying  the flying family (counted x2 in a horde)
 * @property {string[]} ground     ground families
 * @property {{key:string,name:string,souls:number,coins:number,hp:number,types:string[],unlocked:boolean}|null} giant
 * @property {{family:string,count:number}[]} patterns  spawn patterns counted in this dimension
 * @property {number} patternCount number of distinct patterns (divisor of the average)
 */
/**
 * @typedef {Object} SourceContext  Every model input except the Armory.
 * @property {boolean} compat
 * @property {number} critChance            critical chance without Armory (fraction)        [RC!D5]
 * @property {number} critMultiplier        critical souls multiplier without Armory         [RC!D6 + 1]
 * @property {number} achievements          achievements unlocked                            [RC!D18]
 * @property {Object<string,number>} equipmentLevels  Power name -> level (Spellbook: RC!D21)
 * @property {number} giantSoulMult         Giants soul multiplier without Armory            [RC!D24 + 1]
 * @property {Object<string,number>} typeMult  type -> multiplier without Armory (Dark Charm...)  [RC!D37]
 * @property {Object<string,number>} mapMult   map id -> multiplier without Armory           [RC!D40:D46]
 * @property {number} spawn                 sum of the enemy spawn upgrades                  [RC!D12]
 * @property {number} rageDuration          Rage duration bonus from the Stone of Rage (fraction)  [RC!D15]
 * @property {number} rageSoulsBase         Rage Mode Souls without Armory (a sum, in "x" units)   [DU!AB11]
 * @property {number} swordDamage           sword damage without Armory                      [RC!L66]
 * @property {number} deathBringer          0 or 0.25                                        [RC!L76 / L77]
 * @property {number} bowVsGiants           Bow damage to Giants without Armory              [RC!L79]
 * @property {number} bowVsSmall            Bow damage to Small Enemies without Armory (not in the sheet)
 * @property {number} offlineInterval       seconds per offline kill                         [RC!D29]
 * @property {number} offlineGiantChance    chance that an offline kill is a Giant           [RC!D33]
 * @property {number} activeTime            Random Events time bonus (fraction)              [RC!D82]
 * @property {number} [rageSeconds]         Rage Mode duration by the game code: 6.5 s x every duration bonus (C5)
 * @property {number} [rageDistance]        distance covered in one Rage Mode, in spawn units (C5)
 * @property {number} [giantSpawn]          sum of the Giants spawn bonuses without Armory (fraction)
 * @property {boolean} [enchantedArrows]    whether spiritual enemies count offline (C7)
 * @property {number} [frozenSoulsReward]   base souls of a Chest Hunt soul token (C6)
 * @property {Object} [armoryDrop]          sums behind dropOdds() (C10)
 * @property {Object} [code]                game constants in use (GAME_CODE, with the data pack's scene values when available)
 * @property {Object} assumptions           assumptions the save cannot provide (DEFAULT_ASSUMPTIONS)
 * @property {Object} model                 model constants from the sheet (SHEET_MODEL)
 * @property {Object<string,EnemyFamily>} enemies
 * @property {Dimension[]} dimensions
 * @property {Object<string,string>} origin   field -> 'save' | 'gamedata' | 'game code' | 'sheet-constant' | 'assumption' | 'override'
 * @property {Array<{key:string,label:string,value:*,origin:string,sheetCell:(string|null),sources:Array}>} inputs  the same, with a label and the contributing upgrades
 * @property {Array<{name:string,value:*,cell:string,note:string}>} unmappedSheetConstants
 * @property {string[]} notes               remarks (things left out, doubts)
 */
/**
 * @typedef {Object} SourceResult  Result of one soul source for one loadout. RELATIVE values.
 * @property {'rage'|'offline'|'chest'} metric
 * @property {true} relative
 * @property {number} score                 result in the chosen dimension (for dimension:'best' = the best dimension)
 * @property {string|null} dimension        key of the dimension the score refers to
 * @property {Object<string,number>} byDimension
 * @property {{dimension:string,name:string,score:number,unlocked:boolean}[]} ranking  dimensions, best first
 * @property {{dimension:string,name:string,score:number}|null} best
 * @property {function(SourceResult|Array):{ratio:number,gain:number,byDimension:Object<string,number>}} relativeTo
 */

// ───────────────────────────── the sheet, and what this module does differently ─────────────────────────────

/** The community sheet the model comes from. Version and target game version are read from its cells (RC!B2, RC!T3). */
export const SHEET_INFO = Object.freeze({
  name: 'Armory-Rage Calculator',
  version: '1.7.1',              // title cell RC!B2 "Armory-Rage Calculator Ver 1.7.1"
  fileVersion: '1.7.0',          // version in the name of the shared file
  targetGameVersion: '7.0.0',    // cell RC!T3 "( Idle Slayer ver 7.0.0 )"
  author: 'wanwan7859',
  guestEditor: 'cdjblue',        // changelog 1.7.0
});

/**
 * Deliberate differences between the default mode and the sheet. `sheet` = what the sheet does, `ours` = what this
 * module does. Compat mode (compat: true) switches all of them off.
 * @type {ReadonlyArray<{id:string,title:string,sheet:string,ours:string}>}
 */
export const SHEET_FIXES = Object.freeze([
  {
    id: 'R1', title: 'Enemy type multipliers apply to every enemy family',
    sheet: 'The Worm row (Data(Enemy)!G20/H20) reads the "no Armory" column, so Magma, Voltage and Frost Worms never get the Fire / Electric / Ice multiplier.',
    ours: 'Type multipliers apply to every family, worms included.',
  },
  {
    id: 'R2', title: 'Giants in Rage Mode get the dimension multiplier everywhere',
    sheet: 'Only in Frozen Fields, Mystic Valley and Factory (Data(Patterns)!J15:R16).',
    ours: 'The dimension multiplier applies to the Giant in every dimension.',
  },
  {
    id: 'R3', title: 'Mega Horde gets the dimension multiplier',
    sheet: 'The Mega Horde term (Data(Patterns)!J19:R20) has no dimension multiplier.',
    ours: 'It is multiplied like the rest of the Rage Mode souls.',
  },
  {
    id: 'R4', title: 'Offline: the HP gate covers every enemy family, and the Bow counts against Small Enemies',
    sheet: 'The damage / HP gate covers only Mushroom, Soul Barrel and Funkloud; the Bow counts only against Giants.',
    ours: 'Every family is gated by min(damage / HP, 1), and Bow damage to Small Enemies is added to the damage (assumption bowHitsSmallEnemiesOffline; the sheet\'s own changelog 1.7.1 says the game does this).',
  },
  {
    id: 'R5', title: 'The offline coin bonus includes every CpS line',
    sheet: 'The CpS product (Data(Armory)!L2) skips the Spellbook slot, and the "CpS bonus" lines of the helmets and of Boreas Dagger are in no category.',
    ours: 'Every "CpS bonus" line from the game data counts, the Spellbook slot included.',
  },
  {
    id: 'R6', title: 'Chest Hunt and "Souls with Bow" (withdrawn: the sheet was right)',
    sheet: 'Rage calculator!J43 multiplies Chest Hunt souls by Data(Armory)!N4 (Bow souls). This looked like a wrong cell reference.',
    ours: 'Kept. The game code multiplies the souls of a Chest Hunt soul token by the Bow souls list (see C6), so the factor is no longer removed. In game 7.4.4 no item has a "Chest Hunt Souls" line any more (those lines are now Chest Hunt Coin Tokens).',
  },
  {
    id: 'R7', title: 'Critical Scimitar counts only when bought',
    sheet: 'Rage calculator!D8 is a constant 0.15; the checkbox B8 is not wired to anything.',
    ours: 'The 15% applies only when the upgrade is bought.',
  },
  {
    id: 'R8', title: 'Critical chance is capped at 100%',
    sheet: 'No cap: the player\'s chance plus the Armory chance can exceed 100%.',
    ours: 'The sum is clamped to 100%.',
  },
  {
    id: 'R9', title: 'Death Bringer also counts in the "Giant dies in Rage Mode" test',
    sheet: 'Death Bringer (+25% sword damage, temporary) is applied offline only.',
    ours: 'It applies to the Rage Mode test as well.',
  },
  {
    id: 'R10', title: 'Enemy values come from the installed game',
    sheet: 'A hand-kept enemy table for game 7.0.0.',
    ours: 'Souls, coins, HP (maxHealth + maxArmoredHealth, which is how the sheet\'s HP numbers are built), types and the enemies of each dimension come from the game data. Spawn patterns stay from the sheet, because the game data holds only their number, not their composition.',
  },
  {
    id: 'R11', title: 'Hard-coded factors are computed from the upgrades you own',
    sheet: 'Criticals x1.5 x1.3 x1.3, Giants +60%, sword damage x1.75 x1.5, Rage Mode Souls 100+10+10+50, spawn 3.15 and the dimension upgrades are fixed numbers.',
    ours: 'Each factor is built from the upgrades in the save, including ones the sheet does not know (e.g. Lethal Attack, Veins of Power). The combination rule (product or sum) stays as in the sheet.',
  },
  {
    id: 'R12', title: 'Stone Overcharge applies to all effects of the stone',
    sheet: 'Only "offline kills" of the Stone of Idle gets the +5%.',
    ours: 'Every effect of the stone gets it. Confirmed by the game code (see C9); stoneOverchargeAllEffects stays as a switch.',
  },
  {
    id: 'R13', title: '"Active time of Random Events" comes from the save',
    sheet: 'A hand-typed 1.1 (Rage calculator!D82).',
    ours: 'Computed from the owned upgrades and the Stone of Random, as a product of the factors (see C8).',
  },
]);

/**
 * Values read from the game's native code and scene files (research/reports/code_formulas.md). "direct" = read directly
 * (straight-line code fully followed), "gaps" = read with gaps. Scene values are also in the data pack (gamedata.scene);
 * buildContext() takes them from `game.scene` when the game index exposes it and from here otherwise.
 */
export const GAME_CODE = Object.freeze({
  critBaseYield: 2,             // PlayerInventory.CalculateValues: criticalGatherYield = 2 * PRODUCT(1 + v/100)         [direct]
  swordBaseDamage: 5,           // swordDamage = 5 * PRODUCT(1 + v/100)                                                  [direct]
  bowBaseDamage: 1,             // bow damage = 1 * PRODUCT(1 + v/100), separate lists for Small Enemies and Giants      [direct]
  rageDamageMultiplier: 12,     // rageModeDamage = 12 * swordDamage: the sheet's "factor 12"                            [direct]
  idleBaseSeconds: 30,          // secondsToSlayEnemiesWhileIdle = 30 * PRODUCT(1 - v/100); the sheet's 5.4 s is 30 x 0.18 [direct]
  rageBaseDuration: 6.5,        // scene RageModeManager.baseDuration; duration = 6.5 * PRODUCT(1 + v/100)               [gaps: ramp not read]
  rageSpeed: 2100,              // scene RageModeManager.rageModeSpeed
  fixedDeltaTime: 0.02,         // distance units per second = speed * 0.02 (PlayerMovement.FixedUpdate)                 [direct]
  enemyPatternGap: Object.freeze([60, 90]),   // MapController.CalculateRandomEnemyPosition: U(60, 90) / (1 + spawn) units [direct]
  giantGap: Object.freeze([250, 450]),        // MapController.CalculateRandomGiantPosition: U(250, 450) / (1 + giants spawn) [direct]
  chestHuntSoulTokenUnits: 2,   // ChestHuntManager.AddSoulTokens: one soul token = the souls of FrozenSouls(2.0)        [gaps]
  excellentChance: 3,           // scene WeaponsManager.excellentChance (percent)      } WeaponsManager.RollRandomWeapon  [direct]
  optionChance: 18,             // scene WeaponsManager.optionChance (percent, per possible option)
  skillChance: 75,              // scene WeaponsManager.skillChance (percent, one skill)
  maxRandomLevel: 4,            // scene WeaponsManager.maxRandomLevel: level uniform in [minimum, 4]
  ascendingHeightsArmoryChance: 20,   // PlayerInventory.CalculateValues initialiser                                      [direct]
  grappleRunArmoryChance: 20,
});

/**
 * What changed in the default mode after the game code was read. `sheet` = what the sheet-derived model did, `code` =
 * what the game does, `confidence` = 'direct' | 'gaps' (as marked in code_formulas.md), `effect` = what it does to results.
 * @type {ReadonlyArray<{id:string,title:string,sheet:string,code:string,confidence:string,effect:string}>}
 */
export const CODE_RECONCILIATION = Object.freeze([
  {
    id: 'C1', title: 'Item stats are rounded to 3 decimals',
    sheet: 'Value = base x (level + 1) x 1.25 if Excellent, unrounded; only the Staff line "Souls per Achievement" is rounded, to 0.01%.',
    code: 'Value = Round(base x (level + 1) x 1.25 if Excellent, 3), half to even, for every line; there is no 0.01% step.',
    confidence: 'direct',
    effect: 'Only tiny lines move: a Staff +8 Excellent gives 0.169% per Achievement instead of 0.17%. No change in which item is better.',
  },
  {
    id: 'C2', title: 'Souls per Achievement: one factor per source',
    sheet: 'One factor 1 + (sum of the lines) x Achievements.',
    code: 'Every source is its own entry of the souls list: PRODUCT(1 + v x Achievements / 100).',
    confidence: 'direct',
    effect: 'None for the Armory (one Staff, one such line). Matters for anything that adds a second source.',
  },
  {
    id: 'C3', title: 'An item counts only while its equipment level requirement is met',
    sheet: 'Not modelled.',
    code: 'Bonuses apply only if the equipment level >= levelRequirement + levelRequirementIncreasePerLevel x item level.',
    confidence: 'direct',
    effect: 'Items that fail the requirement are flagged and give nothing; the optimizer no longer picks them.',
  },
  {
    id: 'C4', title: 'Four "sheet constants" are game constants',
    sheet: 'Critical x2, sword damage 5, the factor 12 in the Giant test and 5.4 s per offline kill are typed into formulas.',
    code: 'criticalGatherYield base 2, swordDamage base 5, rageModeDamage = 12 x swordDamage, and 30 s per offline kill reduced by PRODUCT(1 - v/100) over every "Slay While Idle" source (the sheet\'s 5.4 = 30 x 0.5 x 0.8 x 0.75 x 0.8 x 0.75).',
    confidence: 'direct',
    effect: 'Same numbers when all five Slay While Idle sources are owned; a save without some of them now gets a longer offline interval. Origins change from "sheet constant" to "game code".',
  },
  {
    id: 'C5', title: 'Patterns and Giants per Rage Mode come from the spawn rule',
    sheet: '25 patterns per Rage at +290% spawn (measured by the author), scaled by spawn and by the Stone of Rage only; Giants per Rage typed by hand (3).',
    code: 'Rage Mode lasts 6.5 s x PRODUCT(1 + duration bonuses) at speed 2100 (42 units/s); a pattern spawns every U(60, 90) / (1 + enemy spawn) units and a Giant every U(250, 450) / (1 + Giants spawn) units.',
    confidence: 'gaps',
    effect: 'The derivation reproduces the sheet: 24.6 patterns where the author measured 25, about 2.5 Giants where the sample says 3. "Giants spawn rate" lines of helmets now count for Rage Mode. Switch: rageFromGameCode.',
  },
  {
    id: 'C6', title: 'Chest Hunt souls follow the soul-token rule',
    sheet: 'Average base souls of the dimension\'s enemies x Souls x Souls per Achievement x Chest Hunt Souls x Souls with Bow x dimension.',
    code: 'One soul token = SoulsBonus(FrozenSouls(2)): 45 x 2 x critical yield (always critical) x Bow souls list x in-game slay list, then the souls list (Souls, per Achievement, per level, Souls in the dimension the hunt started in).',
    confidence: 'gaps',
    effect: 'Chest Hunt no longer depends on the enemies of a dimension, only on its Souls bonus; "Souls bonus from Criticals", "in-game Souls bonus" and "Souls with Bow" lines now count. This changes the best Chest Hunt loadout. Switch: chestHuntFromGameCode.',
  },
  {
    id: 'C7', title: 'Offline kills: the code confirms the fixed model, and adds Enchanted Arrows',
    sheet: 'HP gate on three families only, Bow only against Giants (R4).',
    code: 'n = floor(share x min(1, (swordDamage + bow damage) / (maxHealth + maxArmoredHealth))) for every enemy, bow damage by target; criticals as an exact share (chance clamped to 100%); no in-game slay, Boost or Bow souls term; spiritual enemies (Toxic Gas, Wildfire families) count only with the skill Enchanted Arrows.',
    confidence: 'gaps',
    effect: 'No change for a save with Enchanted Arrows. Without it, Factory and Mystic Valley lose a third of their offline souls.',
  },
  {
    id: 'C8', title: 'Random Event time bonuses multiply',
    sheet: 'A hand-typed 1.1; the first version of this module added the bonuses up.',
    code: 'duration x PRODUCT(1 + v/100) over the list, the Stone of Random being one entry.',
    confidence: 'direct',
    effect: 'Longer Mega Horde than a sum gives (for example +157% instead of +105%). Only matters with Mega Horde switched on.',
  },
  {
    id: 'C9', title: 'Stones of Time: Overcharge and the level formula',
    sheet: 'Overcharge only on "offline kills" (R12); value by a recurrence.',
    code: 'value = min(cap, SUM max(minimum, perUSP - decrease x i)) x PRODUCT(1 + Overcharge/100): every effect of the stone, cap applied before the Overcharge.',
    confidence: 'direct',
    effect: 'Confirms R12 and the 94.5% offline-kill value. No change in results.',
  },
  {
    id: 'C10', title: 'Armory drop odds are known',
    sheet: 'Not modelled.',
    code: 'Excellent 3% + bonuses, each possible option 18% + bonuses (independent rolls), level uniform from the minimum to 4, one skill at 75%.',
    confidence: 'direct',
    effect: 'New helper dropOdds(ctx, items); no effect on the soul results.',
  },
  {
    id: 'C11', title: 'Sheet fixes the code confirms',
    sheet: 'See SHEET_FIXES.',
    code: 'R1 (type multipliers on every enemy), R2 and R3 (every kill goes through the souls list, which holds the dimension bonus), R4, R5, R7, R8, R9 (Death Bringer is a sword damage entry, so it is in 12 x swordDamage), R10 (HP = maxHealth + maxArmoredHealth), R11 (which effects multiply and which add).',
    confidence: 'direct',
    effect: 'None: these were already in the default mode.',
  },
  {
    id: 'C12', title: 'Grapple Run and Ascending Heights pay in the same tokens as Chest Hunt',
    sheet: 'Not modelled by the sheet.',
    code: 'Grapple Run: (tokens picked up + finish chest) x a multiplier of x10 to x300 set only by the finish time; Ascending Heights: 100,000 to 120,000 coin tokens and 400 to 500 soul tokens per climb x (1 + SUM of "Ascending Heights coins and souls"). One soul token = SoulsBonus(FrozenSouls(2)), one coin token = 5 x FrozenCoinsValue(), the functions Chest Hunt uses.',
    confidence: 'direct',
    effect: 'The metrics ascendingHeights and grappleRun use the soul-token rule of C6 (Grapple Run is no longer an assumption). Token counts, the finish-time multiplier and the "Ascending Heights coins and souls" bonuses (no Armory item has one) are the same for every loadout, so they are left out of the relative score.',
  },
  {
    id: 'C13', title: 'A token is priced with the minigame\'s own auto loadout',
    sheet: 'Not modelled by the sheet.',
    code: 'The auto loadout is equipped when the minigame\'s start window opens and reverted only after the payout. Coin token = 5 x 45 x coin value x PRODUCT(slay-coin list) x Frozen Coins boosts; coin tokens per Chest Hunt chest = ceil(1 + SUM/100). The soul-token value of a Chest Hunt is fixed at the first soul chest, a running Souls Bonus event included.',
    confidence: 'direct',
    effect: 'New metrics tokenCoins (coin value of one coin token: CpS, CpS from Coin and Coins from enemies lines) and chestCoins (the same x coin tokens per chest, where "Chest Hunt Coin Tokens" lines count). A minigame loadout is scored on its own items, never on the runner loadout.',
  },
  {
    id: 'C14', title: 'Dimension soul bonuses do not reach Bonus Stage, Ascending Heights or Grapple Run',
    sheet: 'Not modelled by the sheet.',
    code: 'The souls list holds the "Souls in <dimension>" entries of the CURRENT map only. A Chest Hunt opens over the dimension the runner is in, so its bonus counts; Bonus Stage, Ascending Heights and Grapple Run are maps of their own, and no bonus refers to them. (The list rule is read directly; that the minigame map is the current map during the payout is inferred.)',
    confidence: 'gaps',
    effect: 'bonusStage, ascendingHeights and grappleRun are the same in every dimension, and "Souls in Frozen Fields" style lines no longer count for them. Switch: minigameSoulsUseDimension. The community wiki\'s gear table says the same in its own words: the location bonus matters only for a Chest Hunt started in that location.',
  },
  {
    id: 'C15', title: 'Armory drops: one pool per source, independent rolls, no level cap, options saved by type',
    sheet: 'Items are typed in by hand; the sheet says nothing about where they come from.',
    code: 'Every source rolls one equipment type from a fixed pool of three bases (1 in 3): Swords (or Bows with Long Range Weapons) from Bonus Stage, Shields from Chest Hunt, Daggers from Ascending Heights, Spellbooks from Grapple Run, one fixed Ring per boss, the rest from five craftable chests. Excellent 3% + bonus, every option on its own at 18% + bonus, level uniform up to +4; no pity. The smithy has no level cap. Options are saved by effect type and reloaded by first match.',
    confidence: 'direct',
    effect: 'engine/armoryPlan.js: farm sources and farmPriorities, perfect-roll odds, ideal levels limited by the equipment level only. An item whose base has two options of one type (Kishar Axe) is resolved the way the game reloads it; `ambiguous` is always false.',
  },
]);

// ───────────────────────────── model constants (from the sheet; not in the game files) ─────────────────────────────

/**
 * Model constants of the sheet. Source: sheet cells (report sections 3.8 - 3.9, 4). Four of them turned out to be game
 * constants (C4: critBaseMultiplier, swordBaseDamage, bowBaseDamage, rageGiantHits); buildContext() takes those from
 * GAME_CODE and tags them 'game code'. The Rage Mode measurements are used only as the fallback of C5.
 */
export const SHEET_MODEL = Object.freeze({
  critBaseMultiplier: 2,        // RC!D6 "=2*(1+D9)*..." : base critical souls multiplier
  swordBaseDamage: 5,           // RC!L66 "=5*1.75*1.5*..." : base sword damage (1.75 and 1.5 are the upgrades Giant Slayer and Fort Sword)
  bowBaseDamage: 1,             // RC!L79 "=(L80+1)*(L81+1)" : Bow damage = 1 x upgrades (the base of 1 follows from the formula)
  oneShotSwordDamage: 999,      // RC!L66 : value used when "Deadly Slash" is ticked
  offlineBaseInterval: 5.4,     // RC!D29 "=5.4*(1-D30)" : seconds per offline kill at Stone of Idle 0
  observedBaseSpawn: 2.9,       // DU!T20 "Base spawn" : the spawn bonus at which the author measured a Rage
  observedClustersPerRage: 25,  // DU!T21 "Base enemies slay (observed value)" : patterns killed in one Rage at +290% spawn
  hordeEnemies: 176,            // DU!T24 "Enemies spawn in Horde (observed value)" : silver box, +100% event time
  hordeFlyingWeight: 2,         // DP!J19 "=F26*2+..." : weight of flying enemies in a horde
  hordeGroundWeight: 0.37,      // DU!T26 "Nonflying enemies spawn rate (observed value)"
  hordeGroundShare: 2,          // DP!J19 vs DP!K19 : one ground family counts x2, two families x1 each (weight 2 / number of families)
  hordeObservedTimeFactor: 2,   // RC!J32 ".../2/..." : the 176 enemies were measured at +100% event time, i.e. (1 + 1)
  hordeSilverFactor: 2,         // RC!J32 "/(2-D81)" : a horde without a silver box lasts half as long
  rageGiantHits: 12,            // DP!J15 "IF(GT(L66*N10*12, HP),1,0)" : a Giant dies in Rage when 12 hits exceed its HP
});

// Input formulas of the sheet used by sheetContext only (in the default mode these values come from game objects).
const SHEET_NECKLACE_OFFSET = 3, SHEET_NECKLACE_STEP = 0.10;   // RC!D7 "=IF(B7=0,0%,(B7+3)*10%)" : Necromantic Necklace, levels 1-5
const SHEET_DEATH_BRINGER_BONUS = 0.25;                         // RC!L76 / L77 : +25% sword damage (game: TemporaryCraftableItem "Death Bringer" = 25)

/**
 * Assumptions the save cannot provide. A screen can show them and let the player change them
 * (buildContext(game, save, { assumptions: {...} })). Labels and hints: ASSUMPTION_INFO.
 */
export const DEFAULT_ASSUMPTIONS = Object.freeze({
  giantsKilledInRage: 3,            // RC!D27 : Giants killed in one Rage (the value in the sheet's sample configuration)
  megaHorde: false,                 // RC!D79 : whether a Mega Horde (Random Event) happens during the Rage
  megaHordeGiants: 6,               // RC!D80 : Giants in the horde (a sheet constant)
  silverBox: true,                  // RC!D81 : the horde comes from a Silver Random Box
  oneShotGiants: false,             // RC!L65 "Deadly Slash" -> sword damage 999. In the game Deadly Slash is a 5% chance to kill
                                    // a Giant instantly, not a guarantee, hence an assumption and not a value read from the save.
  stoneOverchargeAllEffects: true,  // R12 / C9: Overcharge applies to every effect of the stone (confirmed by the game code)
  bowHitsSmallEnemiesOffline: true, // R4 / C7: the Bow adds to the damage against Small Enemies offline (game code, read with gaps)
  onlyUnlockedDimensions: true,     // the "best dimension" is picked among unlocked dimensions only
  rageFromGameCode: true,           // C5: patterns and Giants per Rage Mode from the game's spawn rule; false = the sheet's
                                    // measured 25 patterns and the hand-typed giantsKilledInRage
  chestHuntFromGameCode: true,      // C6: Chest Hunt souls by the game's soul-token rule; false = the sheet's model
  minigameSoulsUseDimension: false, // C14: "Souls in <dimension>" bonuses inside Bonus Stage, Ascending Heights and Grapple Run
                                    // (game code: only entries of the current map count, and these are maps of their own)
});

/** Label, hint and (for numbers) range of every assumption, for the settings UI. */
export const ASSUMPTION_INFO = Object.freeze({
  giantsKilledInRage: { label: 'Giants killed in one Rage Mode', min: 0, max: 100, hint: 'Used only when "Rage Mode from the game code" is off (the sheet\'s sample uses 3).' },
  megaHorde: { label: 'A Mega Horde happens during Rage Mode', hint: 'Adds the horde of the Random Event to the Rage Mode result.' },
  megaHordeGiants: { label: 'Giants in the Mega Horde', min: 0, max: 100, hint: 'Counts only with Mega Horde switched on (the sheet uses 6).' },
  silverBox: { label: 'The Mega Horde comes from a Silver Random Box', hint: 'Without a Silver Random Box the horde lasts half as long.' },
  oneShotGiants: { label: 'Every Giant dies in one hit', hint: 'The sheet\'s "Deadly Slash" switch (sword damage 999). In the game Deadly Slash is only a chance to kill a Giant instantly, so this is off by default.' },
  stoneOverchargeAllEffects: { label: 'Stone Overcharge applies to all effects of the stone', hint: 'This is what the game code does. The sheet applied it only to the "offline kills" of the Stone of Idle.' },
  bowHitsSmallEnemiesOffline: { label: 'The Bow adds to the damage against Small Enemies offline', hint: 'This is what the game code does. The sheet counted the Bow only against Giants.' },
  onlyUnlockedDimensions: { label: 'Pick the best dimension among unlocked dimensions only', hint: 'Switch off to see what a dimension you do not have yet would give.' },
  rageFromGameCode: { label: 'Rage Mode from the game code', hint: 'Patterns and Giants per Rage Mode follow the game\'s spawn rule and your Rage Mode duration. Off: the sheet\'s measured 25 patterns and the number of Giants typed above.' },
  minigameSoulsUseDimension: { label: 'Dimension Souls bonuses count inside minigames', hint: 'Off (game code): Bonus Stage, Ascending Heights and Grapple Run are maps of their own, so "Souls in Frozen Fields" style bonuses do not apply there. On: they count as in the dimension you entered from. Chest Hunt always uses the dimension it starts in.' },
  chestHuntFromGameCode: { label: 'Chest Hunt from the game code', hint: 'Souls of a Chest Hunt follow the game\'s soul-token rule (criticals, in-game Souls and Souls with Bow count; the enemies of the dimension do not). Off: the sheet\'s model.' },
});

/** Dimension order as in the sheet (columns J..V); the keys are map ids from the game data. */
export const DIMENSION_ORDER = ['hills', 'frozen_fields', 'jungle', 'sunset_valley', 'haunted_castle', 'mystic_valley', 'factory', 'desert', 'funky_space'];
/** Dimension name in the sheet -> map id in the game data. */
export const SHEET_DIMENSION_IDS = Object.freeze({
  'Hills': 'hills', 'Frozen Fields': 'frozen_fields', 'Jungle': 'jungle', 'Modern City': 'sunset_valley', 'Haunted Castle': 'haunted_castle',
  'Mystic Valley': 'mystic_valley', 'Factory': 'factory', 'Hot Desert': 'desert', 'Funky Space': 'funky_space',
});
export const METRICS = ['rage', 'offline', 'chest'];
/**
 * Metrics added for the loadout purposes (engine/armoryPlan.js). Every dimension record of evaluateLoadout() carries them
 * next to rage / offline / chest, as RELATIVE scores:
 *   active            souls per distance run in normal play outside Rage Mode (kill mix from the activity profile)
 *   coins             coin income per second in active play (CpS, coin value, kill coins, picked-up coins and gems)
 *   bonusStage        souls of the reward phase of a Bonus Stage
 *   ascendingHeights  souls of the finish chest of Ascending Heights (the soul-token rule shared with Chest Hunt, C12)
 *   grappleRun        souls of a Grapple Run (the same soul tokens, C12; the finish-time multiplier is the player's, not the loadout's)
 *   boss              damage dealt in a Boss Fight (the same in every dimension)
 *   tokenCoins        coins of one coin token: what a loadout is worth for the COIN side of Ascending Heights and Grapple Run (C13)
 *   chestCoins        coins of a coin chest of a Chest Hunt: tokenCoins x coin tokens per chest (C13)
 */
export const EXTRA_METRICS = ['active', 'coins', 'bonusStage', 'ascendingHeights', 'grappleRun', 'boss', 'tokenCoins', 'chestCoins'];
export const ALL_METRICS = [...METRICS, ...EXTRA_METRICS];
/** Metrics that never depend on the dimension. */
export const DIMENSION_FREE_METRICS = Object.freeze(['boss', 'tokenCoins', 'chestCoins']);
/** Metrics that are dimension-free unless the assumption minigameSoulsUseDimension is switched on (C14). */
export const MINIGAME_SOUL_METRICS = Object.freeze(['bonusStage', 'ascendingHeights', 'grappleRun']);
/** Whether a metric gives the same score in every dimension for this context (a mix: when all its parts do). */
export function isDimensionFree(metric, ctx) {
  if (typeof metric !== 'string') return Object.entries(metric ?? {}).filter(([, w]) => w > 0).every(([m]) => isDimensionFree(m, ctx));
  return DIMENSION_FREE_METRICS.includes(metric) || (MINIGAME_SOUL_METRICS.includes(metric) && !ctx?.assumptions?.minigameSoulsUseDimension);
}

/**
 * How the player plays, for the 'active', 'coins' and 'boss' metrics. These are behaviour, not account state: the save
 * supports some of them (engine/income.js resolveActivity fills ctx.activity through engine/armoryPlan.js); the rest are
 * guesses. Only the MIX between kill methods and between coin sources depends on them, never a loadout's own bonuses.
 */
export const DEFAULT_PLAY = Object.freeze({
  killShare: Object.freeze({ sword: 0.46, bow: 0.47, windDash: 0.07 }),   // share of kills by method (income.js default: one late-game save)
  killsDuringBoost: 0.3,       // share of sword kills made while the Boost runs (Boost Kill) [guess]
  killFraction: 0.8,           // share of spawned small enemies that are killed [guess]
  giantKillFraction: 0.8,      // share of spawned Giants that are killed [guess]
  coinPickupFraction: 0.7,     // share of spawned coins and gems that are picked up [guess]
  speedFactor: 1.3,            // mean run speed / base speed; only weighs passive CpS against coins earned by running [guess]
  coimboChain: 20,             // with the skill Coimbo Mode: coins picked up in a row before one is missed [guess]
  bossBowShare: 0.5,           // share of the damage in a Boss Fight dealt with the Bow, before Armory bonuses [guess]
});

// Game code constants of the coin and kill chains (research/reports/code_formulas.md).
const BASE_RUN_UNITS = 4;                 // PlayerMovement.speed 200 x fixedDeltaTime 0.02 = 4 units per second [read directly]
const COIN_PATTERN_GAP = Object.freeze([25, 35]);   // MapController.CalculateRandomCoinPosition: U(25, 35) / (1 + coin spawn) units [read directly]
const COINS_PER_PATTERN = 12;             // mean coins of a coin pattern (engine/income.js COIN_PATTERN_SIZES; the pattern prefabs are not in the data pack)
const GEM_ROLL_ORDER = Object.freeze(['Zynium', 'Diamond', 'Emerald', 'Sapphire', 'Ruby']);   // CollectableRoll.Roll: independent rolls in this order [read directly]
const COIMBO = Object.freeze({ min: 1, max: 10, step: 0.01 });   // CoimboManager base values [read directly]
/** Display names of the three soul sources. */
export const METRIC_INFO = Object.freeze({
  rage: { label: 'Rage Mode', what: 'souls from one Rage Mode' },
  offline: { label: 'Offline', what: 'souls while the game is closed' },
  chest: { label: 'Chest Hunt', what: 'souls from a Chest Hunt' },
});
/** Display names of the `origin` values of a context input. */
export const ORIGIN_LABELS = Object.freeze({
  'save': 'from the save', 'gamedata': 'game data', 'game code': 'game code', 'sheet-constant': 'sheet constant', 'assumption': 'assumption', 'override': 'changed',
});

// Quirks of the sheet reproduced in compat mode only (see R1, R2, R4 in SHEET_FIXES).
const COMPAT_NO_TYPE_FAMILIES = new Set(['Worm', 'Mushroom', 'Soul Goblin']);
const COMPAT_GIANT_DIM_MULT = new Set(['frozen_fields', 'mystic_valley', 'factory']);
const COMPAT_HP_GATED_FAMILIES = new Set(['Mushroom', 'Soul Barrel', 'Funkloud']);

// Tables of the sheet (Data(Patterns)!B26:R126, Data(Enemy)!B13:J149), copied from armory_rage_tables.json.
// SHEET_PATTERNS is used in the default mode too (the game data pack has no pattern composition).
// Entry: [family, number of enemies, { dimensionId: flag (1 = counted, 0 = does not occur) }, true = second listing of a two-family pattern].
export const SHEET_PATTERNS = [
  ['Wasp', 1, { hills: 1, jungle: 0 }],   // Wasp*1
  ['Wasp', 2, { hills: 1, jungle: 0 }],   // Wasp*2
  ['Wasp', 3, { hills: 1, jungle: 1 }],   // Wasp*3
  ['Wasp', 3, { hills: 1, jungle: 1 }],   // Wasp*3
  ['Wasp', 3, { hills: 1, jungle: 0 }],   // Wasp*3
  ['Wasp', 4, { hills: 1, jungle: 0 }],   // Wasp*4
  ['Wasp', 6, { hills: 1, jungle: 1 }],   // Wasp*6
  ['Wasp', 8, { hills: 1, jungle: 1 }],   // Wasp*8
  ['Worm', 1, { hills: 1, sunset_valley: 0, haunted_castle: 1 }],   // worm*1
  ['Worm', 2, { hills: 1, sunset_valley: 1, haunted_castle: 1 }],   // worm*2
  ['Worm', 5, { hills: 1, sunset_valley: 1, haunted_castle: 1 }],   // worm*5
  ['Worm', 9, { hills: 1, sunset_valley: 1, haunted_castle: 1 }],   // worm*9
  ['Jelly', 2, { frozen_fields: 0, sunset_valley: 1, factory: 0 }],   // Jelly*2
  ['Jelly', 1, { frozen_fields: 1, sunset_valley: 0, factory: 0 }],   // Jelly*1, (Yeti*2)
  ['Jelly', 6, { frozen_fields: 0, sunset_valley: 1, factory: 1 }],   // Jelly*6
  ['Jelly', 3, { frozen_fields: 0, sunset_valley: 1, factory: 0 }],   // Jelly*3
  ['Jelly', 10, { frozen_fields: 0, sunset_valley: 1, factory: 1 }],   // Jelly*10
  ['Young Yeti', 1, { frozen_fields: 1 }],   // Young Yeti*1
  ['Young Yeti', 3, { frozen_fields: 1 }],   // Young Yeti*3
  ['Young Yeti', 2, { frozen_fields: 1 }, true],   // (Jelly*1), Yeti*2
  ['Young Yeti', 3, { frozen_fields: 1 }],   // Young Yeti*3
  ['Young Yeti', 4, { frozen_fields: 1 }],   // Young Yeti*4
  ['Ice Wraith', 3, { frozen_fields: 1 }],   // Ice Wraith*3
  ['Ice Wraith', 6, { frozen_fields: 1 }],   // Ice Wraith*6
  ['Carniplant', 2, { jungle: 1 }],   // Carniplant*2
  ['Carniplant', 3, { jungle: 1 }],   // Carniplant*3
  ['Mushroom', 1, { jungle: 0, mystic_valley: 1 }],   // mushroom*1
  ['Mushroom', 4, { jungle: 1, mystic_valley: 1 }],   // mushroom*4
  ['Mushroom', 4, { jungle: 0, mystic_valley: 1 }],   // mushroom*4, (Cursed Tree*2)
  ['Mushroom', 6, { jungle: 1, mystic_valley: 0 }],   // mushroom*6
  ['Bat', 4, { sunset_valley: 1, haunted_castle: 1 }],   // Bat*4
  ['Bat', 5, { sunset_valley: 1, haunted_castle: 1 }],   // Bat*5
  ['Bat', 10, { sunset_valley: 1, haunted_castle: 1 }],   // Bat*10
  ['Demon', 1, { haunted_castle: 1 }],   // Demon*1
  ['Demon', 2, { haunted_castle: 1 }],   // Demon*2
  ['Cursed Tree', 2, { mystic_valley: 1 }],   // Cursed Tree*2
  ['Cursed Tree', 2, { mystic_valley: 1 }],   // Cursed Tree*2
  ['Cursed Tree', 2, { mystic_valley: 1 }],   // Cursed Tree*2
  ['Cursed Tree', 2, { mystic_valley: 1 }, true],   // (mushroom*4), Cursed Tree*2
  ['Cursed Tree', 4, { mystic_valley: 1 }],   // Cursed Tree*4
  ['Wildfire', 1, { mystic_valley: 1 }],   // Wildfire*1
  ['Wildfire', 2, { mystic_valley: 1 }],   // Wildfire*2
  ['Wildfire', 3, { mystic_valley: 1 }],   // Wildfire*3
  ['Wildfire', 6, { mystic_valley: 1 }],   // Wildfire*6
  ['Wildfire', 8, { mystic_valley: 1 }],   // Wildfire*8
  ['Soul Barrel', 1, { factory: 1 }],   // Soul Barrel*1
  ['Soul Barrel', 3, { factory: 1 }],   // Soul Barrel*3
  ['Soul Barrel', 3, { factory: 1 }],   // Soul Barrel*3
  ['Soul Barrel', 5, { factory: 1 }],   // Soul Barrel*5
  ['Toxic Gas', 3, { factory: 1 }],   // Toxic Gase*3
  ['Toxic Gas', 3, { factory: 1 }],   // Toxic Gase*3
  ['Toxic Gas', 4, { factory: 1 }],   // Toxic Gase*4
  ['Cobra', 3, { desert: 1 }],   // Cobra*3
  ['Cobra', 2, { desert: 1 }],   // Cobra*2, (Scorpion*1)
  ['Cobra', 2, { desert: 1 }],   // Cobra*2, (Scorpion*3)
  ['Scorpion', 1, { desert: 1 }],   // Scorpion*1
  ['Scorpion', 1, { desert: 1 }, true],   // (Cobra*2), Scorpion*1
  ['Scorpion', 3, { desert: 1 }, true],   // (Cobra*2), Scorpion*3
  ['Vulture', 4, { desert: 1 }],   // Vulture*4
  ['Vulture', 6, { desert: 1 }],   // Vulture*6
  ['Vulture', 8, { desert: 1 }],   // Vulture*8
  ['Star Note', 6, { funky_space: 1 }],   // Ster Note*6
  ['Star Note', 6, { funky_space: 1 }],   // Ster Note*6
  ['Star Note', 6, { funky_space: 1 }],   // Ster Note*6
  ['Funkloud', 5, { funky_space: 1 }],   // Funkloud*5
];
export const SHEET_ENEMIES = {
  'Wasp': [['Wasp', 2, null, 1, 3], ['Hornet', 3, null, 1, 4], ['Black Hornet', 6, null, 1, 7], ['Dark Hornet', 35, 'Dark', 2, 35]],
  'Worm': [['Worm', 3, null, 1, 3], ['Blight Worm', 4, null, 1, 4], ['Sand Worm', 5, null, 1, 6], ['Magma Worm', 8, 'Fire', 1, 6], ['Voltage Worm', 12, 'Electric', 1, 10], ['Frost Worm', 16, 'Ice', 5, 13]],
  'Jelly': [['Jelly', 1, null, 1, 4], ['Red Jelly', 2, null, 1, 7], ['Blue Jelly', 8, null, 1, 15]],
  'Young Yeti': [['Young Yeti', 4, null, 1, 1], ['Electric Yeti', 16, 'Electric', 1, 5]],
  'Ice Wraith': [['Ice Wraith', 3, 'Ice', 1, 4], ['Dark Wraith', 30, 'Dark', 2, 20]],
  'Carniplant': [['Carniplant', 4, null, 1, 5], ['Venus Carniplant', 6, null, 1, 12], ['Dark Carniplant', 27, 'Dark', 1, 20]],
  'Mushroom': [['Mushroom', 3, null, 1, 6], ['Poison Mushroom', 5, null, 1, 10], ['Blue Milk Mushroom', 16, null, 2, 46], ['Inky Cap Mushroom', 65, null, 40, 122]],
  'Bat': [['Bat', 1, null, 1, 2], ['Fire Bat', 12, 'Fire', 1, 8], ['Ice Bat', 16, 'Ice', 1, 12]],
  'Demon': [['Demon', 7, null, 1, 15], ['Black Demon', 16, null, 1, 12], ['Corrupted Demons', 78, 'Dark', 18, 42]],
  'Cursed Tree': [['Cursed Tree', 6, null, 1, 2], ['Cursed Oak Tree', 11, null, 1, 4], ['Cursed Willow Trees', 80, null, 20, 20]],
  'Wildfire': [['Wildfire', 7, null, 1, 1], ['Blue Wildfire', 16, null, 1, 2], ['Mystic Wildfire', 70, null, 1, 4]],
  'Soul Goblin': [['Soul Goblin', 8, null, 1, 3], ['Soul Hobgoblin', 15, null, 1, 8], ['Soul Goblin Chief', 30, null, 1, 10], ['Soul Goblin General', 60, null, 1, 45]],
  'Soul Barrel': [['Soul Barrel', 19, null, 1, 0], ['Golden Soul Barrel', 25, null, 1, 35], ['Large Soul Barrel', 75, null, 30, 35]],
  'Toxic Gas': [['Toxic Gas', 12, null, 1, 3], ['Poisonous Gas', 28, null, 2, 10], ['Ice Gas', 42, 'Ice', 1, 15]],
  'Cobra': [['Cobra', 15, null, 1, 10], ['Golden Cobra', 22, null, 1, 30]],
  'Scorpion': [['Scorpion', 12, null, 1, 5], ['Metal Scorpions', 45, null, 10, 34]],
  'Vulture': [['Vulture', 9, null, 1, 8], ['Elder Vulture', 65, null, 10, 36]],
  'Star Note': [['Star Note', 56, null, 5, 15], ['Golden Star Note', 78, null, 14, 42], ['Twin Note', 112, null, 20, 76]],
  'Funkloud': [['Funkloud', 38, null, 4, 25], ['Crystal Funkloud', 80, null, 30, 40], ['Funkloud Star', 90, null, 40, 100]],
};
export const SHEET_GIANTS = {
  'Goblin King': [['Goblin King', 85, 'Giants', 1, 15], ['Goblin Emperor', 120, 'Giants', 2, 26]],
  "Hills' Giant": [["Hills' Giant", 60, 'Giants', 30, 40], ["Jade Hill's Giant", 330, 'Giants', 180, 75]],
  'Adult Yeti': [['Adult Yeti', 74, 'Giants', 25, 50], ['Charged Adult Yeti', 400, 'Giants, Electric', 250, 200]],
  'Fairy Queen': [['Fairy Queen', 150, 'Giants', 80, 75], ['Ice Fairy Queen', 380, 'Giants, Ice', 450, 120]],
  'Archdemon': [['Archdemon', 275, 'Giants', 70, 100], ['Dark Archdemon', 355, 'Giants', 130, 150]],
  'Anubis Warrior': [['Anubis Warrior', 310, 'Giants', 90, 250], ['Anubis Guardians', 430, 'Giants', 250, 300]],
  'Giant Gorilla': [['Giant Gorilla', 230, 'Giants', 170, 80]],
  'Wererat': [['Wererat', 320, 'Giants', 110, 25]],
  'Funky Speaker': [['Funky Speaker', 380, 'Giants', 140, 25], ['Funky Subwoofer', 480, 'Giants', 200, 38]],
  'Soul Tank': [['Soul Tank', 550, 'Giants', 300, 50], ['Awakened Tank', 640, 'Giants', 400, 80]],
};
export const SHEET_DIMENSIONS = {
  hills: { name: 'Hills', families: ['Wasp','Worm'], giant: "Hills' Giant", flying: 'Wasp', ground: ['Worm'], patternCount: 12 },
  frozen_fields: { name: 'Frozen Fields', families: ['Jelly','Young Yeti','Ice Wraith'], giant: 'Adult Yeti', flying: 'Ice Wraith', ground: ['Jelly','Young Yeti'], patternCount: 7 },
  jungle: { name: 'Jungle', families: ['Wasp','Carniplant','Mushroom'], giant: 'Giant Gorilla', flying: 'Wasp', ground: ['Carniplant','Mushroom'], patternCount: 8 },
  sunset_valley: { name: 'Modern City', families: ['Worm','Jelly','Bat'], giant: 'Wererat', flying: 'Bat', ground: ['Worm','Jelly'], patternCount: 10 },
  haunted_castle: { name: 'Haunted Castle', families: ['Worm','Bat','Demon'], giant: 'Archdemon', flying: 'Bat', ground: ['Worm','Demon'], patternCount: 9 },
  mystic_valley: { name: 'Mystic Valley', families: ['Mushroom','Cursed Tree','Wildfire'], giant: 'Fairy Queen', flying: 'Wildfire', ground: ['Mushroom','Cursed Tree'], patternCount: 12 },
  factory: { name: 'Factory', families: ['Jelly','Soul Barrel','Toxic Gas'], giant: 'Soul Tank', flying: 'Toxic Gas', ground: ['Soul Barrel','Jelly'], patternCount: 9 },
  desert: { name: 'Hot Desert', families: ['Cobra','Scorpion','Vulture'], giant: 'Anubis Warrior', flying: 'Vulture', ground: ['Cobra','Scorpion'], patternCount: 7 },
  funky_space: { name: 'Funky Space', families: ['Star Note','Funkloud'], giant: 'Funky Speaker', flying: 'Star Note', ground: ['Funkloud'], patternCount: 4 },
};

// Names in the sheet that read differently in the game data (for comparing the tables).
const SHEET_NAME_ALIASES = {
  "Hills' Giant": 'Hills Giant', 'Goblin King': 'King Goblin', 'Soul Tank': 'Souls Tank',
  'Kishar Kiteshield': 'Kishar Shield', 'Coimbo Shield': 'Coimbo Shield I', 'Coimbo Shield+': 'Coimbo Shield I',
  'Ring of Luck+': 'Ring of Luck', 'Bat Long Bow+': 'Bat Long Bow', 'Flame Crosier+': 'Flame Crosier',
};

// ───────────────────────────── helpers ─────────────────────────────

const num = v => (v == null || v === '' ? 0 : v === true ? 1 : v === false ? 0 : Number(v) || 0);
const avg = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const product = a => a.reduce((x, y) => x * y, 1);

/**
 * Effect of a stone at a given level, in game units, before Overcharge (C9).
 * Game code (StoneBenefit.GetCurrentValue, read directly): SUM over i = 0..level-1 of max(minimum, perUSP - decreasePerUSP x i),
 * capped at totalMaximum; Overcharge multiplies afterwards. The sheet's recurrence (DU!C14) gives the same numbers for
 * the stones used here (it differs only when perUSP < minimum, where the game applies the minimum from the first level).
 * A local helper: engine/stones.js is written in parallel and is not imported here.
 * @param {object|null} stone        StoneOfTime object
 * @param {string} benefitName       m_Name of the effect, e.g. 'Increase Rage Mode Souls Multiplier'
 * @param {number} level
 * @returns {number}
 */
export function stoneEffect(stone, benefitName, level) {
  const b = stone?.benefits?.find(x => x.newBenefit?.benefit?.name === benefitName);
  if (!b || !(level > 0)) return 0;
  let v = 0;
  for (let i = 0; i < level; i++) v += Math.max(b.minimum ?? 0, b.perUSP - (b.decreasePerUSP ?? 0) * i);
  return b.totalMaximum ? Math.min(b.totalMaximum, v) : v;
}

// Classes of objects that carry a single effect in `newBenefit`.
const SOURCE_CLASSES = ['Upgrade', 'AscensionSkill', 'PermanentCraftableItem', 'TemporaryCraftableItem', 'Divinity'];

/**
 * Index of effect sources outside the Armory: effect m_Name -> list of { cls, id, name, value, owned, temporary, enemyType, map, ... }.
 * Ownership (save, section 6 of game_data_inventory.md): Upgrade 1 = bought (Upgrades of Time: the entry under the id of
 * the UpgradeOfTime object); AscensionSkill 1 or 2; PermanentCraftableItem 1; Divinity "1#1" (second flag = active; an
 * inference from the data: "1#0" is found almost only on dark, switchable divinities); TemporaryCraftableItem: time
 * left > 0 (StringData).
 * Paid upgrades enhanced with Jewels of Soul: value x (1 + bonusPerLevel% x (level - 1)), e.g. Necromantic Necklace
 * 40% -> 50% -> ... (matches the sheet's formula RC!D7 "(level+3)*10%").
 */
function indexSources(game, save, forced = {}) {
  const uotByUpgrade = new Map(game.all('UpgradeOfTime').map(u => [u.upgrade?.id, u]));
  const suByUpgrade = new Map(game.all('SoulUpgrade').map(u => [u.upgrade?.id, u]));
  const owned = (cls, o) => {
    // forced by overrides.sources: by id, by the name shown in the game, or by m_Name
    if (o.id in forced) return !!forced[o.id];
    const shown = game.label(o);
    if (shown in forced) return !!forced[shown];
    if (o.m_Name in forced) return !!forced[o.m_Name];
    switch (cls) {
      case 'Upgrade': {
        if (save.int.get(o.id) === 1) return true;
        const uot = uotByUpgrade.get(o.id);
        return !!uot && save.int.get(uot.id) === 1;
      }
      case 'AscensionSkill': return (save.int.get(o.id) ?? 0) >= 1;
      case 'PermanentCraftableItem': return save.int.get(o.id) === 1;
      case 'Divinity': return String(save.str.get(o.id) ?? '').split('#')[1] === '1';
      case 'TemporaryCraftableItem': return Number(save.str.get(o.id) ?? 0) > 0;
      default: return false;
    }
  };
  const index = new Map();
  for (const cls of SOURCE_CLASSES) for (const o of game.all(cls)) {
    const nb = o.newBenefit;
    if (!nb?.benefit) continue;
    let value = Number(nb.value) || 0;
    const su = cls === 'Upgrade' ? suByUpgrade.get(o.id) : null;
    const suLevel = su ? save.int.get(su.id) ?? 0 : 0;
    if (su && suLevel > 1) value *= 1 + (su.enhancementBonusPerLevel ?? 0) / 100 * (suLevel - 1);
    const entry = {
      cls, id: o.id, name: game.label(o), value, owned: owned(cls, o), temporary: cls === 'TemporaryCraftableItem',
      enemyType: nb.enemyType?.name ?? null, map: nb.map?.id ?? null, mapName: nb.map ? game.label(game.get(nb.map)) || nb.map.name : null,
      enemy: nb.enemy?.name ?? null, stoneOfTime: nb.stoneOfTime?.id ?? null, enhancementLevel: su ? suLevel : null,
    };
    const list = index.get(nb.benefit.name);
    if (list) list.push(entry); else index.set(nb.benefit.name, [entry]);
  }
  return { get: name => index.get(name) ?? [], owned };
}

// ───────────────────────────── context from the save and the game data ─────────────────────────────

/**
 * Builds every model input except the Armory from the save and the game data.
 * The origin of each value is recorded (ctx.origin[field], ctx.inputs[]); display names: ORIGIN_LABELS.
 *   'save'            - read from the save (state of the upgrades x values from the game data)
 *   'gamedata'        - from the game data alone
 *   'game code'       - a constant or rule read from the game's native code or scene (GAME_CODE, CODE_RECONCILIATION)
 *   'sheet-constant'  - a sheet constant that is not in the game files (ctx.unmappedSheetConstants)
 *   'assumption'      - an assumption the player can change (ctx.assumptions)
 *   'override'        - overridden through the `overrides` argument
 *
 * @param {object} game indexGame(...)
 * @param {object} save indexSave(...)
 * @param {{assumptions?:Object, evolutions?:Object<string,(number|string)>, giants?:Object<string,{unlocked?:boolean,evolution?:(number|string)}>,
 *          sources?:Object<string,boolean>, set?:Object}} [overrides]
 *        assumptions - overrides DEFAULT_ASSUMPTIONS;  evolutions - family -> evolution index / name / 'last' / 'base';
 *        giants - dimension id -> { unlocked?, evolution? (index / name / 'last' / 'base') };
 *        evolutionState - which evolutions count as unlocked (EVOLUTION_STATES; default 'current' = bought right now);
 *        evolutionReachable - for 'runEnd': Set of ids of the unlock upgrades the player will have by the end of a run,
 *        or a function (upgradeId) => boolean (engine/armoryPlan.js builds it from the upgrade states);
 *        sources - upgrade id or name -> "treat as bought / not bought";
 *        An override that matches nothing is not applied silently: see ctx.overrideWarnings.
 *        set - any context field -> value (e.g. { critChance: 0.5 })
 * @returns {SourceContext}
 */
export function buildContext(game, save, overrides = {}) {
  const A = { ...DEFAULT_ASSUMPTIONS, ...(overrides.assumptions ?? {}) };
  // Game constants: the data pack's `scene` section when the game index exposes it, GAME_CODE otherwise.
  const sceneOf = cls => game.scene?.[cls]?.[0] ?? {};
  const rageScene = sceneOf('RageModeManager'), weaponsScene = sceneOf('WeaponsManager');
  const G = {
    ...GAME_CODE,
    rageBaseDuration: rageScene.baseDuration ?? GAME_CODE.rageBaseDuration, rageSpeed: rageScene.rageModeSpeed ?? GAME_CODE.rageSpeed,
    excellentChance: weaponsScene.excellentChance ?? GAME_CODE.excellentChance, optionChance: weaponsScene.optionChance ?? GAME_CODE.optionChance,
    skillChance: weaponsScene.skillChance ?? GAME_CODE.skillChance, maxRandomLevel: weaponsScene.maxRandomLevel ?? GAME_CODE.maxRandomLevel,
  };
  // C4: four of the sheet's model constants are game constants.
  const CODE_BACKED = { critBaseMultiplier: G.critBaseYield, swordBaseDamage: G.swordBaseDamage, bowBaseDamage: G.bowBaseDamage, rageGiantHits: G.rageDamageMultiplier };
  const M = { ...SHEET_MODEL, ...CODE_BACKED };
  const src = indexSources(game, save, overrides.sources ?? {});
  const origin = {}, inputs = [], notes = [];
  const ctx = { compat: false, assumptions: A, model: M, code: G, origin, inputs, notes };
  const put = (key, value, org, label, sheetCell = null, sources = []) => {
    ctx[key] = value; origin[key] = org; inputs.push({ key, label, value, origin: org, sheetCell, sources });
  };
  const ownedOf = name => src.get(name).filter(s => s.owned);
  const describe = list => list.map(s => ({ name: s.name, cls: s.cls, value: s.value, owned: s.owned }));
  const sumPct = list => list.reduce((a, s) => a + s.value, 0) / 100;
  const prodPct = list => list.reduce((a, s) => a * (1 + s.value / 100), 1);
  for (const [k] of Object.entries(A)) origin[`assumptions.${k}`] = overrides.assumptions && k in overrides.assumptions ? 'override' : 'assumption';
  for (const k of Object.keys(M)) origin[`model.${k}`] = k in CODE_BACKED ? 'game code' : 'sheet-constant';

  // Stones: level = StringData under the stone's id. Overcharge = an AscensionSkill with the effect "Increase Stone of Time Effects".
  const stone = name => {
    const s = game.all('StoneOfTime').find(x => x.m_Name === name) ?? null;
    const level = s ? Math.max(0, Math.trunc(save.num(s.id, 0))) : 0;
    const oc = s ? ownedOf('Increase Stone of Time Effects').filter(x => x.stoneOfTime === s.id) : [];
    return { stone: s, level, overcharge: sumPct(oc), overchargeSources: oc };
  };
  const idle = stone('Stone of Idle'), rage = stone('Stone of Rage'), random = stone('Stone of Random');
  const ocAll = st => (A.stoneOverchargeAllEffects ? 1 + st.overcharge : 1);
  put('stoneOfIdleLevel', idle.level, 'save', 'Stone of Idle', 'RC!B9');
  put('stoneOfRageLevel', rage.level, 'save', 'Stone of Rage', 'RC!B15');
  put('stoneOfIdleOvercharge', idle.overcharge, 'save', 'Stone of Idle Overcharge', 'RC!B31', describe(src.get('Increase Stone of Time Effects').filter(x => x.stoneOfTime === idle.stone?.id)));

  // Achievements and equipment levels.
  put('achievements', game.all('Achievement').filter(a => save.int.get(a.id) === 1).length, 'save', 'Achievements unlocked', 'RC!D18');
  const equipmentLevels = {};
  for (const p of game.all('Power')) equipmentLevels[p.m_Name] = save.num(p.id, 0);
  put('equipmentLevels', equipmentLevels, 'save', 'Equipment levels (Spellbook: RC!D21)', 'RC!D21');
  put('spellbookLevel', equipmentLevels.Spellbook ?? 0, 'save', 'Spellbook level', 'RC!D21');

  // Criticals. Chance = sum of the owned sources (a plain field in the game code); multiplier = 2 x product of (1 + source),
  // the Stone of Idle being one of the sources (game code, read directly; the same as the sheet's RC!D6).
  const critChanceSrc = src.get('Increase Critical Gather Chance');
  put('critChance', Math.min(1, sumPct(critChanceSrc.filter(s => s.owned))), 'save', 'Critical chance', 'RC!D5', describe(critChanceSrc));
  const critYieldSrc = src.get('Increase Critical Gather Souls Yield');
  const soiCrit = stoneEffect(idle.stone, 'Increase Critical Gather Souls Yield', idle.level) / 100 * ocAll(idle);
  put('stoneOfIdleCritSouls', soiCrit, 'save', 'Stone of Idle: Souls bonus from Criticals', 'RC!D9');
  put('critMultiplier', M.critBaseMultiplier * (1 + soiCrit) * prodPct(critYieldSrc.filter(s => s.owned)), 'save',
    'Critical souls multiplier (without Armory)', 'RC!D6', describe(critYieldSrc));

  // Giants: product of the owned "Giant Souls Bonus" sources (sheet: 1.6 x Wander's Path x Titan's Soul Jar).
  const giantSrc = src.get('Increase Giant Souls Bonus');
  put('giantSoulMult', prodPct(giantSrc.filter(s => s.owned)), 'save', 'Giants Souls multiplier (without Armory)', 'RC!D24', describe(giantSrc));

  // Enemy types and dimensions: product of the owned sources (Dark Charm; Ice Ring, Souls On Belts, the per-dimension skills...).
  const typeMult = {};
  for (const t of game.all('EnemyType')) typeMult[t.m_Name] = 1;
  const typeSrc = src.get('Increase Souls From Enemy Type');
  for (const s of typeSrc) if (s.owned && s.enemyType) typeMult[s.enemyType] = (typeMult[s.enemyType] ?? 1) * (1 + s.value / 100);
  put('typeMult', typeMult, 'save', 'Enemy type multipliers (without Armory)', 'RC!D37', describe(typeSrc));
  const mapMult = {};
  const mapSrc = src.get('Increase Souls In Location');
  for (const m of game.all('Map')) mapMult[m.id] = 1;
  for (const s of mapSrc) {
    if (!s.owned || !s.map) continue;
    mapMult[s.map] = (mapMult[s.map] ?? 1) * (1 + s.value / 100);
    if (s.enemy) notes.push(`${s.name}: the effect carries an extra field enemy=${s.enemy} in the game data; it is treated as a bonus for the whole dimension ${s.mapName}.`);
  }
  put('mapMult', mapMult, 'save', 'Dimension multipliers (without Armory)', 'RC!D40:D46', describe(mapSrc));

  // Enemy spawn: sum of the owned sources (sheet: the full 3.15 minus unticked Enemy Nests / Legendary Leaf).
  const spawnSrc = src.get('Increase Enemies Spawn');
  put('spawn', sumPct(spawnSrc.filter(s => s.owned)), 'save', 'Enemies spawn bonus', 'RC!D12', describe(spawnSrc));

  // Rage: Rage Mode Souls = sum of the owned sources (Rage Mode 100, Outrage 10, Bad-Tempered 50, Internal Fury 10...) + Stone of Rage.
  const rageSrc = src.get('Increase Rage Mode Souls Multiplier');
  const sorSouls = stoneEffect(rage.stone, 'Increase Rage Mode Souls Multiplier', rage.level) * ocAll(rage);
  put('rageSoulsBase', rageSrc.filter(s => s.owned).reduce((a, s) => a + s.value, 0) + sorSouls, 'save', 'Rage Mode Souls (without Armory)', 'DU!AB11',
    [...describe(rageSrc), { name: 'Stone of Rage', cls: 'StoneOfTime', value: sorSouls, owned: rage.level > 0 }]);
  const sorDuration = stoneEffect(rage.stone, 'Increase Rage Mode Duration', rage.level) / 100 * ocAll(rage);
  put('rageDuration', sorDuration, 'save', 'Stone of Rage: Rage Mode duration', 'RC!D15');
  // C5 (game code, read with gaps: the speed ramp at the start and end of a Rage was not read):
  //   duration = 6.5 s x PRODUCT(1 + v/100) over every duration source, the Stone of Rage being one entry;
  //   distance = duration x rageModeSpeed x fixedDeltaTime (2100 x 0.02 = 42 units per second).
  // The sheet scales its measured 25 patterns with the Stone of Rage only; that stays as the fallback (rageFromGameCode: false).
  const durSrc = src.get('Increase Rage Mode Duration');
  const rageSeconds = G.rageBaseDuration * prodPct(durSrc.filter(s => s.owned)) * (1 + sorDuration);
  put('rageSeconds', rageSeconds, 'game code', 'Rage Mode duration (seconds)', null,
    [...describe(durSrc), { name: 'Stone of Rage', cls: 'StoneOfTime', value: sorDuration * 100, owned: rage.level > 0 }]);
  put('rageDistance', rageSeconds * G.rageSpeed * G.fixedDeltaTime, 'game code', 'Distance covered in one Rage Mode (units)');
  // Giants spawn bonus: a plain sum in the game code (giant gap / (1 + sum/100)); the sheet computes it but never uses it.
  const giantSpawnSrc = src.get('Increase Giants Spawn Rate');
  put('giantSpawn', sumPct(giantSpawnSrc.filter(s => s.owned)), 'save', 'Giants spawn bonus', null, describe(giantSpawnSrc));
  if (!A.rageFromGameCode) {
    const durOther = durSrc.filter(s => s.owned && s.cls === 'Upgrade');
    if (durOther.length) notes.push(`Rage Mode duration from upgrades (${durOther.map(s => `${s.name} +${fmt(s.value)}%`).join(', ')}) is not counted while "Rage Mode from the game code" is off: the sheet scales the length of a Rage with the Stone of Rage only.`);
  }

  // Offline. C4 (game code, read directly): seconds per kill = 30 x PRODUCT(1 - v/100) over every "Slay While Idle" source,
  // the Stone of Idle (capped at 90, then Overcharge) being one of them. The sheet's 5.4 s is 30 x the five non-stone
  // sources (0.5 x 0.8 x 0.75 x 0.8 x 0.75); here the product uses the sources the save really has.
  const offlineKills = stoneEffect(idle.stone, 'Slay While Idle Bonus', idle.level) / 100 * (1 + idle.overcharge);
  put('offlineKills', offlineKills, 'save', 'Stone of Idle: offline kills', 'RC!D30');
  const idleSrc = src.get('Slay While Idle Bonus');
  M.offlineBaseInterval = G.idleBaseSeconds * idleSrc.filter(s => s.owned).reduce((a, s) => a * (1 - s.value / 100), 1);
  origin['model.offlineBaseInterval'] = 'game code';
  put('offlineInterval', M.offlineBaseInterval * (1 - offlineKills), 'game code', 'Seconds per offline kill', 'RC!D29',
    [...describe(idleSrc), { name: 'Stone of Idle', cls: 'StoneOfTime', value: offlineKills * 100, owned: idle.level > 0 }]);
  // C7 (game code, read with gaps): spiritual enemies (Toxic Gas and Wildfire families) count offline only with Enchanted Arrows.
  const enchanted = game.all('AscensionSkill').find(x => x.m_Name === 'Enchanted Arrows');
  put('enchantedArrows', !enchanted || src.owned('AscensionSkill', enchanted), 'save', 'Enchanted Arrows (spiritual enemies count offline)');
  const giantIdleSrc = src.get('Increase Slay Giants While Idle');
  put('offlineGiantChance', sumPct(giantIdleSrc.filter(s => s.owned)), 'save', 'Offline Giant kill chance', 'RC!D33', describe(giantIdleSrc));

  // Sword damage: 5 x product of the owned sources (temporary ones excluded; Death Bringer is separate). Bow: 1 x product.
  const swordSrc = src.get('Increase Sword Damage Modifier');
  const swordPerm = swordSrc.filter(s => s.owned && !s.temporary);
  put('swordDamage', A.oneShotGiants ? M.oneShotSwordDamage : M.swordBaseDamage * prodPct(swordPerm), A.oneShotGiants ? 'assumption' : 'save',
    'Sword damage (without Armory)', 'RC!L66', describe(swordSrc));
  const db = swordSrc.filter(s => s.temporary);
  put('deathBringer', sumPct(db.filter(s => s.owned)), 'save', 'Death Bringer active (Craftable Temporary Item)', 'RC!L76', describe(db));
  const bowGSrc = src.get('Increase Bow Damage Giants'), bowSSrc = src.get('Increase Bow Damage Small Enemies');
  put('bowVsGiants', M.bowBaseDamage * prodPct(bowGSrc.filter(s => s.owned)), 'save', 'Bow damage to Giants (without Armory)', 'RC!L79', describe(bowGSrc));
  put('bowVsSmall', M.bowBaseDamage * prodPct(bowSSrc.filter(s => s.owned)), 'save', 'Bow damage to Small Enemies (without Armory)', null, describe(bowSSrc));

  // Random Events: duration (for the Mega Horde).
  const timeSrc = src.get('Increase Time of Random Events');
  const sorTime = stoneEffect(random.stone, 'Increase Time of Random Events', random.level) * ocAll(random);
  // C8 (game code, read directly): the time bonuses are a list, so they multiply: PRODUCT(1 + v/100) - 1.
  put('activeTime', prodPct(timeSrc.filter(s => s.owned)) * (1 + sorTime / 100) - 1, 'game code', 'Active time of Random Events', 'RC!D82',
    [...describe(timeSrc), { name: 'Stone of Random', cls: 'StoneOfTime', value: sorTime, owned: random.level > 0 }]);

  // Mega Horde / Giant Horde: just whether the skill is owned (for information; whether a horde happens during a Rage is the assumption megaHorde).
  for (const n of ['Mega Horde', 'Giant Horde']) {
    const sk = game.all('AscensionSkill').find(x => x.m_Name === n);
    put(n === 'Mega Horde' ? 'megaHordeUnlocked' : 'giantHordeUnlocked', !!sk && src.owned('AscensionSkill', sk), 'save', `${n} (Ascension skill)`, n === 'Mega Horde' ? 'RC!D79' : 'RC!D80');
  }

  // Inputs of the 'active', 'coins' and 'boss' metrics (game code: which effects are lists and which are sums, read directly).
  const stoneEntry = (name, benefit) => { const st = stone(name); return stoneEffect(st.stone, benefit, st.level) * ocAll(st); };
  const bowSoulSrc = src.get('Increase Bow Souls Bonus'), windSrc = src.get('Increase Souls Bonus Per Wind Dash Kill');
  put('bowSoulsBase', prodPct(bowSoulSrc.filter(s => s.owned)) * (1 + stoneEntry('Stone of Activity', 'Increase Bow Souls Bonus') / 100), 'save', 'Souls with Bow (without Armory)', null, describe(bowSoulSrc));
  put('windDashBase', prodPct(windSrc.filter(s => s.owned)), 'save', 'Souls per Wind Dash kill (without Armory)', null, describe(windSrc));
  const skillOwned = n => { const sk = game.all('AscensionSkill').find(x => x.m_Name === n); return !!sk && src.owned('AscensionSkill', sk); };
  // Boost Kill is a list entry of 100 (x2); Augmented Boost Kill a second one (x4) [read directly].
  put('boostKillFactor', skillOwned('Boost Kill') ? (skillOwned('Augmented Boost Kill') ? 4 : 2) : 1, 'save', 'Boost Kill multiplier');
  const cvSrc = src.get('Increase Coin Value By CPS'), slayCoinSrc = src.get('Increase Slay Coin Multiplier'), pickSrc = src.get('Increase Coin Value Pick Up Only');
  put('coinValueByCps', prodPct(cvSrc.filter(s => s.owned)), 'save', 'Coin value from CpS (product, without Armory)', null, describe(cvSrc));
  put('slayCoinBase', prodPct(slayCoinSrc.filter(s => s.owned)) * (1 + stoneEntry('Stone of Activity', 'Increase Slay Coin Multiplier') / 100), 'save', 'Coins from enemies (without Armory)', null, describe(slayCoinSrc));
  put('coinPickupBase', prodPct(pickSrc.filter(s => s.owned)), 'save', 'Coin pick up bonus (without Armory)', null, describe(pickSrc));
  const coinSpawnSrc = src.get('Increase Coins Spawn Rate');
  put('coinSpawnBase', sumPct(coinSpawnSrc.filter(s => s.owned)) + stoneEntry('Stone of Hope', 'Increase Coins Spawn Rate') / 100, 'save', 'Coins spawn bonus (without Armory)', null, describe(coinSpawnSrc));
  const gemChances = {};
  for (const gem of GEM_ROLL_ORDER) gemChances[gem] = sumPct(src.get(`Increase ${gem} Chance`).filter(s => s.owned));
  put('gemChances', gemChances, 'save', 'Gem chances (without Armory)');
  const gemValues = { Coin: 1 };
  for (const c2 of game.all('Collectable')) gemValues[c2.m_Name] = c2.rewardAmount ?? 1;
  put('gemValues', gemValues, 'gamedata', 'Coin value of a collectable');
  const coinTokenSrc = src.get('Increase Chest Hunt Coin Tokens');
  // percent of a token: tokens per coin chest = ceil(1 + SUM / 100) [read directly]; sumPct divides by 100, hence x 100
  put('chestCoinTokensBase', sumPct(coinTokenSrc.filter(s => s.owned)) * 100, 'save', 'Chest Hunt Coin Tokens (percent of a token, without Armory)', null, describe(coinTokenSrc));
  const arrowSrc = src.get('Increase Arrow Shot Speed');
  put('arrowSpeedBase', sumPct(arrowSrc.filter(s => s.owned)), 'save', 'Bow attack speed bonus (without Armory)', null, describe(arrowSrc));

  // C6: Chest Hunt soul tokens are priced in Frozen Souls (an Enemy object of the game data, soulsReward 45).
  const frozen = game.all('Enemy').find(e => e.m_Name === 'Frozen Souls');
  put('frozenSoulsReward', frozen?.soulsReward ?? 0, 'gamedata', 'Frozen Souls (base souls of a Chest Hunt soul token)');

  // C10: Armory drop odds (game code, WeaponsManager.RollRandomWeapon, read directly). Sums of the non-Armory sources;
  // dropOdds(ctx, items) adds the lines of the equipped items (Ring of Luck).
  const dropSum = name => { const list = src.get(name); return { total: list.filter(s => s.owned).reduce((a, s) => a + s.value, 0), sources: describe(list) }; };
  const dExc = dropSum('Increase Armory Excellent Chance'), dOpt = dropSum('Increase Armory Options Chance'), dMin = dropSum('Increase Armory Items Minimum Levels');
  const dCh = dropSum('Increase Chest Hunt Armory Chests'), dBs = dropSum('Increase Bonus Stage Armory Chests');
  const dAh = dropSum('Increase Armory Chest Chance From Ascending Heights'), dGr = dropSum('Increase Armory Chest Chance From Grapple Run');
  put('armoryDrop', {
    excellentChance: G.excellentChance + dExc.total, optionChance: G.optionChance + dOpt.total, skillChance: G.skillChance,
    minLevel: Math.min(G.maxRandomLevel, Math.trunc(dMin.total)), maxLevel: G.maxRandomLevel,
    chestHuntChest: dCh.total, bonusStageChest: dBs.total,
    bonusStages: game.all('BonusMap').map(b => ({ name: game.label(b), modifier: b.armoryItemDropModifier ?? 0 })),
    ascendingHeights: G.ascendingHeightsArmoryChance + dAh.total, grappleRun: G.grappleRunArmoryChance + dGr.total,
    sources: { excellent: dExc.sources, options: dOpt.sources, minLevel: dMin.sources, chestHunt: dCh.sources, bonusStage: dBs.sources, ascendingHeights: dAh.sources, grappleRun: dGr.sources },
  }, 'game code', 'Armory drop odds (percent, without the equipped items)');

  // World: dimensions, enemy families, evolutions, Giants (game data + the state of the upgrades in the save).
  const overrideWarnings = [];
  const evolutionState = overrides.evolutionState ?? 'current';
  if (!EVOLUTION_STATES.includes(evolutionState)) throw new Error(`buildContext: unknown evolutionState "${evolutionState}" (use ${EVOLUTION_STATES.join(', ')})`);
  const world = buildWorld(game, src, overrides, notes, overrideWarnings);
  ctx.evolutionState = evolutionState; origin.evolutionState = evolutionState === 'current' ? 'save' : 'assumption';
  ctx.overrideWarnings = overrideWarnings;
  for (const w of overrideWarnings) notes.push(`Override not applied as written: ${w}`);
  put('enemies', world.enemies, 'save', 'Enemy evolutions', 'RC!B49:B66');
  // Bonus Stage reward phase spawns the bonus map's enemies (Soul Goblin family, at its current evolution).
  put('bonusEnemySouls', world.bonusEnemySouls, 'save', 'Base souls of the Bonus Stage enemy');
  put('dimensions', world.dimensions, 'save', 'Dimensions, Giants, patterns', 'RC!B69:D77');
  origin['dimensions.patterns'] = 'sheet-constant';
  origin['enemies.values'] = 'gamedata';

  // Sheet constants with no game object behind them. With rageFromGameCode on, the two Rage measurements and
  // giantsKilledInRage are only a fallback; the horde numbers stay in use (the Horde event code was not recovered).
  ctx.unmappedSheetConstants = [
    { name: 'oneShotSwordDamage', value: M.oneShotSwordDamage, cell: 'RC!L66', note: 'the sheet\'s stand-in for "kills in one hit"' },
    { name: 'observedBaseSpawn', value: M.observedBaseSpawn, cell: 'DU!T20', note: 'spawn bonus at the time of the author\'s measurement (fallback of C5)' },
    { name: 'observedClustersPerRage', value: M.observedClustersPerRage, cell: 'DU!T21', note: 'patterns killed in one Rage Mode, measured by the author (fallback of C5)' },
    { name: 'giantsKilledInRage', value: A.giantsKilledInRage, cell: 'RC!D27', note: 'Giants killed in one Rage Mode, typed by hand in the sheet (fallback of C5)' },
    { name: 'hordeEnemies', value: M.hordeEnemies, cell: 'DU!T24', note: 'enemies in a Mega Horde (measured by the author)' },
    { name: 'hordeFlyingWeight', value: M.hordeFlyingWeight, cell: 'DP!J19', note: 'weight of flying enemies in a horde' },
    { name: 'hordeGroundWeight', value: M.hordeGroundWeight, cell: 'DU!T26', note: 'weight of ground enemies in a horde (measured by the author)' },
    { name: 'hordeGroundShare', value: M.hordeGroundShare, cell: 'DP!J19', note: 'total weight shared by the ground families in a horde' },
    { name: 'hordeObservedTimeFactor', value: M.hordeObservedTimeFactor, cell: 'RC!J32', note: 'normalisation of the horde measurement (+100% event time)' },
    { name: 'hordeSilverFactor', value: M.hordeSilverFactor, cell: 'RC!J32', note: 'a horde without a Silver Random Box is half as long' },
    { name: 'megaHordeGiants', value: A.megaHordeGiants, cell: 'RC!D80', note: 'Giants in a Mega Horde (typed by hand in the sheet)' },
    { name: 'SHEET_PATTERNS', value: `${SHEET_PATTERNS.length} patterns`, cell: 'DP!B26:R126', note: 'composition of the spawn patterns; the game data holds only their number' },
  ];

  notes.push('Global multipliers (Souls from upgrades, Ascension, Chest Hunt Souls from upgrades, offline Souls from Ascension) are the same for every loadout, so the model leaves them out: results are relative.');
  notes.push('Not modelled, because the game code for them was not recovered or they depend on how you play: what a Mega Horde spawns, the speed ramp of Rage Mode, Boost Kill and Wind Dash kills.');

  for (const [k, v] of Object.entries(overrides.set ?? {})) { ctx[k] = v; origin[k] = 'override'; const i = inputs.find(x => x.key === k); if (i) { i.value = v; i.origin = 'override'; } }
  return ctx;
}

/**
 * Which evolutions of enemies and Giants count as unlocked.
 *   'current'       bought right now (the save as it is). Coin evolutions are bought again in every ascension and quest-gated
 *                   ones again after every Ultra Ascension, so this is a momentary state.
 *   'runEnd'        also what the player will have by the end of a normal ascension: evolutions whose unlock upgrade is
 *                   reachable (overrides.evolutionReachable; without it the same as 'current').
 *   'unlocked-all'  the last evolution of every family and every Giant: the long-term target, after every gating quest.
 */
export const EVOLUTION_STATES = Object.freeze(['current', 'runEnd', 'unlocked-all']);

// Index of the evolution a family or Giant is at. `want` = explicit override (index, name, id, 'last', 'base'); otherwise the
// furthest evolution along the chain that counts as unlocked in the given state. A bad override is reported through `warn`.
function resolveEvolution(evolutions, want, state, reachable, warn, label) {
  if (want != null) {
    const last = evolutions.length - 1;
    if (typeof want === 'number' && Number.isFinite(want)) {
      const i = Math.round(want);
      if (i >= 0 && i <= last) return i;
      warn(`${label}: evolution ${want} does not exist (0 to ${last}: ${evolutions.map(e => e.name).join(', ')}); ${i > last ? `the last one (${evolutions[last].name})` : `the base one (${evolutions[0].name})`} is used`);
      return i > last ? last : 0;
    }
    const w = String(want).trim().toLowerCase();
    if (w === 'last' || w === 'max') return last;
    if (w === 'base' || w === 'first') return 0;
    const i = evolutions.findIndex(e => [e.name, e.id, e.mName].some(x => x != null && String(x).toLowerCase() === w));
    if (i >= 0) return i;
    warn(`${label}: no evolution "${want}" (known: ${evolutions.map(e => e.name).join(', ')}); the override is ignored`);
  }
  if (state === 'unlocked-all') return evolutions.length - 1;
  const ok = e => e.unlocked || (state === 'runEnd' && !!reachable && e.unlockUpgradeId != null && reachable(e.unlockUpgradeId));
  let i = 0;
  while (i + 1 < evolutions.length && ok(evolutions[i + 1])) i++;
  return i;
}
const reachableFn = r => (r == null ? null : typeof r === 'function' ? r : id => r.has(id));
const familyAt = (f, i) => { const cur = f.evolutions[i]; return { ...f, name: cur.name, souls: cur.souls, coins: cur.coins, hp: cur.hp, type: cur.type, spiritual: cur.spiritual, evolutionIndex: i }; };
const giantAt = (g, i, unlocked) => { const cur = g.evolutions[i]; return { ...g, name: cur.name, souls: cur.souls, coins: cur.coins, hp: cur.hp, types: cur.type ? [cur.type] : [], unlocked, evolutionIndex: i }; };
const giantUnlocked = (g, ov, state, reachable) => ov?.unlocked ?? (state === 'unlocked-all' ? true
  : g.evolutions[0].unlocked || (state === 'runEnd' && !!reachable && g.evolutions[0].unlockUpgradeId != null && reachable(g.evolutions[0].unlockUpgradeId)));
// Checks the keys of the two override maps against what exists; returns lookups that also accept display names.
function overrideLookups(ctxLike, overrides, warn) {
  const famKey = new Map(), dimKey = new Map();
  for (const f of Object.values(ctxLike.enemies)) for (const n of [f.key, f.evolutions[0].name]) famKey.set(String(n).toLowerCase(), f.key);
  for (const d of ctxLike.dimensions) for (const n of [d.key, d.name]) dimKey.set(String(n).toLowerCase(), d.key);
  const evolutions = {}, giants = {};
  for (const [k, v] of Object.entries(overrides.evolutions ?? {})) {
    const key = famKey.get(String(k).toLowerCase()) ?? (k === 'Soul Goblin' ? k : null);
    if (key) evolutions[key] = v; else warn(`evolutions: no enemy family "${k}" (known: ${[...new Set(famKey.values())].join(', ')})`);
  }
  for (const [k, v] of Object.entries(overrides.giants ?? {})) {
    const key = dimKey.get(String(k).toLowerCase());
    const dim = key ? ctxLike.dimensions.find(d => d.key === key) : null;
    if (!dim) warn(`giants: no dimension "${k}" (known: ${ctxLike.dimensions.map(d => d.key).join(', ')})`);
    else if (!dim.giant) warn(`giants: ${dim.name} has no Giant`);
    else giants[key] = v ?? {};
  }
  return { evolutions, giants };
}

/**
 * The same context with other evolutions: another state (EVOLUTION_STATES) and / or explicit overrides, without reading the
 * save again (the evolution chains are kept in the context). Used to compare "what is bought now" with "the end of a run"
 * and "everything unlocked". Explicit overrides win over the state.
 * @param {SourceContext} ctx
 * @param {{evolutionState?:string, evolutionReachable?:(Set<string>|function), evolutions?:object, giants?:object}} [opts]
 * @returns {SourceContext} a shallow copy with its own `enemies`, `dimensions`, `evolutionState` and `overrideWarnings`
 */
export function withEvolutions(ctx, opts = {}) {
  const state = opts.evolutionState ?? ctx.evolutionState ?? 'current';
  if (!EVOLUTION_STATES.includes(state)) throw new Error(`withEvolutions: unknown evolutionState "${state}" (use ${EVOLUTION_STATES.join(', ')})`);
  const reachable = reachableFn(opts.evolutionReachable), warnings = [];
  const warn = m => warnings.push(m);
  const ov = overrideLookups(ctx, opts, warn);
  const enemies = {};
  for (const [k, f] of Object.entries(ctx.enemies)) enemies[k] = familyAt(f, resolveEvolution(f.evolutions, ov.evolutions[k], state, reachable, warn, k));
  const dimensions = ctx.dimensions.map(d => {
    if (!d.giant) return d;
    const o = ov.giants[d.key] ?? {};
    return { ...d, giant: giantAt(d.giant, resolveEvolution(d.giant.evolutions, o.evolution, state, reachable, warn, `${d.name} Giant`), giantUnlocked(d.giant, o, state, reachable)) };
  });
  return { ...ctx, enemies, dimensions, evolutionState: state, overrideWarnings: warnings };
}

// Dimensions and enemies from the game data. A family = a base enemy from Map.enemies + its evolutionForward chain.
// Evolution in use: the furthest one along the chain that counts as unlocked (resolveEvolution; by default the bought ones,
// Enemy.upgradeToUnlockIt), or the one an override names.
function buildWorld(game, src, overrides, notes, warnings = []) {
  const hp = e => (e.maxHealth ?? 1) + (e.maxArmoredHealth ?? 0);
  const state = overrides.evolutionState ?? 'current', reachable = reachableFn(overrides.evolutionReachable);
  const warn = m => warnings.push(m);
  const row = e => ({
    id: e.id, name: game.label(e), mName: e.m_Name, souls: e.soulsReward ?? 0, coins: e.enemySlayReward ?? 0, hp: hp(e), type: e.type?.name ?? null,
    spiritual: !!e.isSpiritual, unlockUpgradeId: e.upgradeToUnlockIt?.id ?? null,
    unlocked: !e.upgradeToUnlockIt || src.owned('Upgrade', game.get(e.upgradeToUnlockIt) ?? { id: e.upgradeToUnlockIt.id }),
  });
  const chain = root => { const out = []; const seen = new Set(); for (let e = root; e && !seen.has(e.id); e = game.get(e.evolutionForward)) { seen.add(e.id); out.push(row(e)); } return out; };
  const pick = (evolutions, want, label) => resolveEvolution(evolutions, want, state, reachable, warn, label);
  // override keys: enemy families by m_Name or display name, Giants by dimension id or name
  const famNames = new Map(), dimNames = new Map();
  for (const map of game.all('Map')) {
    for (const n of [map.id, game.label(map)]) dimNames.set(String(n).toLowerCase(), map.id);
    for (const e of (map.enemies ?? []).map(r => game.get(r)).filter(x => x && !x.isGiant)) for (const n of [e.m_Name, game.label(e)]) famNames.set(String(n).toLowerCase(), e.m_Name);
  }
  const evoOverride = {}, giantOverride = {};
  for (const [k, v] of Object.entries(overrides.evolutions ?? {})) {
    const key = k === 'Soul Goblin' ? k : famNames.get(String(k).toLowerCase());
    if (key) evoOverride[key] = v; else warn(`evolutions: no enemy family "${k}" (known: ${[...new Set(famNames.values())].join(', ')})`);
  }
  for (const [k, v] of Object.entries(overrides.giants ?? {})) {
    const key = dimNames.get(String(k).toLowerCase());
    if (key) giantOverride[key] = v ?? {}; else warn(`giants: no dimension "${k}" (known: ${[...new Set(dimNames.values())].join(', ')})`);
  }
  const enemies = {};
  const family = root => {
    if (enemies[root.m_Name]) return enemies[root.m_Name];
    const evolutions = chain(root);
    const i = pick(evolutions, evoOverride[root.m_Name], root.m_Name);
    return (enemies[root.m_Name] = familyAt({ key: root.m_Name, flying: !!root.isFlying, evolutions }, i));
  };
  const dimensions = [];
  const rank = id => { const i = DIMENSION_ORDER.indexOf(id); return i < 0 ? 99 : i; };
  for (const map of [...game.all('Map')].sort((a, b) => rank(a.id) - rank(b.id))) {
    const members = (map.enemies ?? []).map(r => game.get(r)).filter(Boolean);
    const fams = members.filter(e => !e.isGiant).map(family);
    const giantRoot = members.find(e => e.isGiant) ?? null;
    let giant = null;
    if (giantRoot) {
      const evolutions = chain(giantRoot);
      const ov = giantOverride[map.id] ?? {};
      const i = pick(evolutions, ov.evolution, `${game.label(map)} Giant`);
      giant = giantAt({ key: giantRoot.m_Name, evolutions }, i, giantUnlocked({ evolutions }, ov, state, reachable));
    } else if (giantOverride[map.id]) warn(`giants: ${game.label(map)} has no Giant`);
    const flying = fams.filter(f => f.flying), ground = fams.filter(f => !f.flying);
    if (flying.length !== 1) notes.push(`${game.label(map)}: ${flying.length} flying families (the horde model assumes one).`);
    const listed = SHEET_PATTERNS.filter(p => p[2][map.id] === 1);
    const patterns = listed.filter(p => fams.some(f => f.key === p[0])).map(p => ({ family: p[0], count: p[1] }));
    if (!listed.length) notes.push(`${game.label(map)}: no spawn patterns in the sheet's table; the pattern part of Rage Mode is 0.`);
    else if (patterns.length !== listed.length) notes.push(`${game.label(map)}: some of the sheet's patterns are for families this dimension does not have in the game data.`);
    dimensions.push({
      key: map.id, name: game.label(map),
      unlocked: !map.unlockedWith || src.owned('AscensionSkill', game.get(map.unlockedWith) ?? { id: map.unlockedWith.id }),
      families: fams.map(f => f.key), flying: flying[0]?.key ?? null, ground: ground.map(f => f.key), giant,
      patterns, patternCount: listed.filter(p => !p[3]).length,
    });
  }
  const goblin = game.all('Enemy').find(e => e.m_Name === 'Soul Goblin');
  let bonusEnemySouls = 0;
  if (goblin) { const ev = chain(goblin); bonusEnemySouls = ev[pick(ev, evoOverride['Soul Goblin'], 'Soul Goblin')].souls; }
  return { enemies, dimensions, bonusEnemySouls };
}

// ───────────────────────────── context and loadout from the sheet's tables (compat mode) ─────────────────────────────

/**
 * A context built only from the sheet's tables (armory_rage_tables.json) and the input cells of 'Rage calculator'.
 * With compat: true (default) it reproduces the sheet exactly; with compat: false it uses the same tables, but the
 * Critical Scimitar checkbox (RC!B8) is wired (R7).
 * @param {object} tables   content of armory_rage_tables.json
 * @param {Object<string,*>} [cells]  cell address -> value (default: the sample configuration stored in the file)
 * @param {{compat?:boolean, set?:(1|2)}} [opts]  set = which loadout (Death Bringer has a checkbox per set)
 * @returns {SourceContext}
 */
export function sheetContext(tables, cells = tables.sample_inputs_rage_calculator.cells, opts = {}) {
  const compat = opts.compat ?? true, set = opts.set ?? 1;
  const C = tables.constants, I = cells, obs = tables.rage_observed_constants;
  const cellRow = f => /!\$?[A-Z]+\$?(\d+)/.exec(f)[1];
  const soi = tables.stone_of_idle.levels.find(r => r.level === num(I.B9));
  const sor = tables.stone_of_rage.levels.find(r => r.level === num(I.B15));
  if (!soi || !sor) throw new Error('sheetContext: stone level outside the sheet\'s table (0-200)');
  const necklace = num(I.B7) === 0 ? 0 : (num(I.B7) + SHEET_NECKLACE_OFFSET) * SHEET_NECKLACE_STEP;   // RC!D7
  const scimitar = compat ? num(I.D8) : num(I.B8) * C.critical_scimitar;                 // RC!D8 (R7)
  const [critBase, ...critRest] = C.crit_hardcoded_factors;
  const spawn = tables.enemy_spawn_upgrades.reduce((a, u) => a + u.bonus, 0) - C.enemy_nests - C.legendary_leaf
    + C.enemy_nests * num(I.B13) + C.legendary_leaf * num(I.B14);                        // RC!D12
  const uot = C.upgrades_of_time * num(I.B44), ls = C.land_surveyor * num(I.B45), cb = C.cosmic_blessing * num(I.B46);
  const sw = C.sword_damage_upgrades.filter(u => u.in_L66_product);
  const deathBringer = C.sword_damage_upgrades.filter(u => !u.in_L66_product)[set - 1];   // "Death Bringer (Temp, Set N)"
  const swordDamage = num(I.L65) ? C.deadly_slash_value
    : sw.reduce((a, u, k) => a * (1 + u.bonus * num(I[`F${67 + k}`])), product(C.sword_damage_base_factors));   // RC!L66
  const [bigArrow, demolitionBow] = C.bow_damage_vs_giants_upgrades;
  const rageEntries = tables.rage_mode_soul_sources.entries.filter(e => !e.formula);
  const model = {
    ...SHEET_MODEL,
    critBaseMultiplier: critBase, swordBaseDamage: C.sword_damage_base_factors[0], oneShotSwordDamage: C.deadly_slash_value,
    offlineBaseInterval: C.offline_base_interval, observedBaseSpawn: obs['Base spawn'],
    observedClustersPerRage: obs['Base enemies slay (observed value)'], hordeEnemies: obs['Enemies spawn in Horde (observed value)'],
    hordeGroundWeight: obs['Nonflying enemies spawn rate (observed value)'], rageGiantHits: C.rage_giant_hits_factor,
  };
  // Enemies: the evolution picked in the dropdown (RC!B49:B66); Soul Goblin: the evolution with the most souls (DE!C72).
  const enemies = {};
  for (const [fam, F] of Object.entries(tables.enemy_families)) {
    const sel = F.evolution_selector;
    const i = sel.startsWith("='Rage calculator'") ? F.evolutions.findIndex(e => e.name === I[`B${cellRow(sel)}`])
      : F.evolutions.reduce((b, e, k, a) => (e.base_souls > a[b].base_souls ? k : b), 0);
    if (i < 0) throw new Error(`sheetContext: unknown evolution of the family ${fam}: ${I[`B${cellRow(sel)}`]}`);
    const e = F.evolutions[i];
    enemies[fam] = {
      key: fam, name: e.name, souls: e.base_souls, coins: e.base_coins, hp: e.health, type: e.type ?? null, flying: false, evolutionIndex: i,
      evolutions: F.evolutions.map(x => ({ name: x.name, souls: x.base_souls, coins: x.base_coins, hp: x.health, type: x.type ?? null, unlocked: true })),
    };
  }
  const patternsByFamily = Object.values(tables.patterns);
  const dimensions = Object.entries(tables.dimensions).map(([name, D]) => {
    const key = SHEET_DIMENSION_IDS[name] ?? name;
    const G = tables.giants[D.giant_family];
    const gi = G.evolutions.findIndex(e => e.name === I[`B${cellRow(G.evolution_selector)}`]);
    if (gi < 0) throw new Error(`sheetContext: unknown variant of the Giant ${D.giant_family}`);
    const ge = G.evolutions[gi];
    const patterns = []; let listed = 0;
    for (const P of patternsByFamily) for (const p of P.patterns) {
      const f = p.dimension_flags[name];
      if (f == null) continue;
      if (f) { patterns.push({ family: P.enemy_family, count: p.count }); if (!p.shared_pattern_marker) listed++; }
    }
    enemies[D.horde_flying_family].flying = true;
    return {
      key, name, unlocked: true, families: [...D.enemy_families], flying: D.horde_flying_family, ground: [...D.horde_ground_families],
      giant: {
        key: D.giant_family, name: ge.name, souls: ge.base_souls, coins: ge.base_coins, hp: ge.health,
        types: ge.type.split(',').map(s => s.trim()).filter(t => t && t !== 'Giants'), unlocked: !!num(I[`D${cellRow(G.enabled_checkbox)}`]),
        evolutionIndex: gi, evolutions: G.evolutions.map(x => ({ name: x.name, souls: x.base_souls, coins: x.base_coins, hp: x.health, type: x.type, unlocked: true })),
      },
      patterns, patternCount: listed,
    };
  }).sort((a, b) => DIMENSION_ORDER.indexOf(a.key) - DIMENSION_ORDER.indexOf(b.key));

  const ctx = {
    compat, model,
    assumptions: {
      ...DEFAULT_ASSUMPTIONS, giantsKilledInRage: num(I.D27), megaHorde: !!num(I.D79), megaHordeGiants: num(I.D80), silverBox: !!num(I.D81),
      oneShotGiants: !!num(I.L65), stoneOverchargeAllEffects: false, bowHitsSmallEnemiesOffline: false, onlyUnlockedDimensions: false,
      rageFromGameCode: false, chestHuntFromGameCode: false,       // the sheet's own Rage Mode and Chest Hunt models
    },
    critChance: num(I.D5),
    critMultiplier: critBase * (1 + soi.crit_souls) * product(critRest) * (1 + necklace) * (1 + scimitar),   // RC!D6 + 1
    achievements: num(I.D18), equipmentLevels: { Spellbook: num(I.D21) }, spellbookLevel: num(I.D21),
    stoneOfIdleLevel: num(I.B9), stoneOfRageLevel: num(I.B15),
    giantSoulMult: (1 + C.giants_base_bonus) * (1 + C.wanders_path * num(I.B25)) * (1 + C.titans_soul_jar * num(I.B26)),   // RC!D24 + 1
    typeMult: { Fire: 1, Electric: 1, Ice: 1, Dark: 1 + C.dark_charm * num(I.B37) },
    mapMult: {
      hills: 1 + uot, jungle: 1 + uot, sunset_valley: 1 + uot, haunted_castle: 1 + uot,
      frozen_fields: (1 + C.ice_ring * num(I.B41)) * (1 + uot),                             // RC!D40 + 1
      mystic_valley: 1 + ls, factory: (1 + C.souls_on_belts * num(I.B43)) * (1 + ls),       // RC!D42 + 1
      desert: 1 + ls, funky_space: 1 + cb,
    },
    spawn, rageDuration: sor.rage_mode_duration,
    rageSoulsBase: tables.rage_mode_soul_sources.base + rageEntries.reduce((a, e) => a + e.value, 0) + sor.rage_mode_souls,   // DU!AB11
    swordDamage, deathBringer: (deathBringer?.bonus ?? SHEET_DEATH_BRINGER_BONUS) * num(I[`F${75 + set}`]),   // RC!L76 / L77
    bowVsGiants: (1 + bigArrow.bonus * num(I.F80)) * (1 + demolitionBow.bonus * num(I.F81)), // RC!L79
    bowVsSmall: 1,
    offlineKills: soi.offline_kills * (1 + C.stone_of_idle_overcharge_per_toggle * num(I.B31)),
    offlineGiantChance: C.offline_giant_kill_chance_base + C.giants_overkill * num(I.B34),   // RC!D33
    activeTime: num(I.D82),
    enemies, dimensions, origin: {}, inputs: [], notes: [`Context built from the tables of the sheet (game ${SHEET_INFO.targetGameVersion}), not from the game.`], unmappedSheetConstants: [],
  };
  ctx.offlineInterval = C.offline_base_interval * (1 - ctx.offlineKills);                    // RC!D29
  return ctx;
}

// Sheet category -> model category (armory.js).
const SHEET_CATEGORY = {
  'soul': 'soul', 'in-game': 'inGame', 'critical': 'critical', 'Giants': 'giants', 'Fire': 'type:Fire', 'Electric': 'type:Electric',
  'Dark': 'type:Dark', 'Ice': 'type:Ice', 'bonus CpS': 'bonusCps', 'CpS per Coin': 'cpsPerCoin', 'Coins from enemies': 'coinsFromEnemies',
  'Offline Coin': 'offlineCoin', 'Coin Pick up Bonus': 'coinPickup', 'CHsouls': 'chSouls', 'Bow souls': 'bowSouls',
  'Wind dash souls': 'windDashSouls', 'FF souls': 'map:frozen_fields', 'Mystic Soul': 'map:mystic_valley', 'offline soul': 'offlineSoul',
  'BS souls': 'bonusStage', 'Sword Damage': 'swordDamage', 'Giant Bow Damage': 'bowDamageGiants', 'crit chance': 'critChance',
  'ememy': 'enemySpawn', 'Giants spawn': 'giantsSpawn', 'Achvement Soul': 'achSoul', 'Rage Souls': 'rageSouls',
};
const SHEET_TOGGLE_COLUMN = { 1: 'M', 2: 'P', 3: 'S', 4: 'V', 5: 'Y' };

/**
 * A loadout (Set 1 or Set 2) from the sheet's cells, in the same shape as the items of resolveArmory().
 * Line values: base x (1 + 0.25 Excellent) x (level + 1) x option checkbox; Key Armory: a fixed value.
 * @param {object} tables @param {Object<string,*>} [cells] @param {1|2} [set]
 * @returns {Array} items (uid = the row number of the slot in the sheet)
 */
export function sheetLoadout(tables, cells = tables.sample_inputs_rage_calculator.cells, set = 1) {
  const items = [];
  for (const [slot, S] of Object.entries(tables.armory_items)) {
    const row = set === 1 ? S.rc_input_row_set1 : S.rc_input_row_set2;
    const name = cells[`K${row}`];
    const def = S.items[name];
    if (!def) continue;                                   // 'ー' = empty slot
    const level = num(cells[`G${row}`]), excellent = !!num(cells[`H${row}`]);
    const isKeyItem = def.kind !== 'regular';
    const stats = [];
    for (const b of def.bonuses) {
      if (b.base == null) continue;
      if (typeof b.toggle === 'string') continue;         // quirk: Boreas Bow additional bonus 3 refers to an empty cell
      if (typeof b.toggle === 'number' && !num(cells[`${SHEET_TOGGLE_COLUMN[b.toggle]}${row}`])) continue;
      let amount = b.scaling === 'level_excellent' ? b.base * (1 + (EXCELLENT_MULTIPLIER - 1) * (excellent ? 1 : 0)) * (level + 1) : b.base;
      if (b.round_digits != null) amount = Math.round(amount * 10 ** b.round_digits + 1e-9) / 10 ** b.round_digits;
      const cats = (b.categories ?? []);
      stats.push({
        benefitId: '', benefitKey: `sheet:${b.stat}`, benefitName: b.stat, baseValue: b.base, value: amount, amount, unit: 'fraction',
        categories: cats.map(c => SHEET_CATEGORY[c.category]).filter(Boolean),
        enemyType: null, map: null, mapName: null, equipment: null,
        perLevelOf: cats.some(c => c.times_spellbook_level) ? 'Spellbook' : null,
        perAchievement: b.round_digits != null, roundDigits: b.round_digits ?? null,
        permanent: b.toggle == null, text: `${b.stat} ${fmt(amount * 100, 4)}%`,
      });
    }
    items.push({
      uid: row, itemId: `sheet:${name}`, name, baseName: name, key: '', slot, slotId: slot, isKeyItem, tier: null, level: isKeyItem ? 0 : level,
      excellent: !isKeyItem && excellent, equipped: false, bagSlot: null, baseStats: stats.filter(s => s.permanent), options: stats.filter(s => !s.permanent),
      stats, possibleOptions: [], ambiguous: false, ambiguity: null, skills: [], loadouts: [],
    });
  }
  return items.sort((a, b) => ARMORY_SLOT_ORDER.indexOf(a.slot) - ARMORY_SLOT_ORDER.indexOf(b.slot));
}

// ───────────────────────────── the model ─────────────────────────────

/**
 * Full evaluation of a loadout: Armory bonuses, intermediate values and the three soul sources in every dimension.
 * Formulas: report sections 3.3 - 3.11 (the comments name the sheet cells). RELATIVE results.
 *
 * @param {Array} items  items of the loadout (ArmoryItem from armory.js or from sheetLoadout)
 * @param {SourceContext} ctx
 * @param {{compat?:boolean, breakdown?:boolean, only?:string}} [opts]  only = evaluate just this dimension (faster)
 * @returns {{compat:boolean, relative:true, bonuses:object, derived:object,
 *            dimensions:Object<string,{name:string,unlocked:boolean,rage:number,offline:number,chest:number,dimMult:number,
 *              rageParts:{patterns:number,giants:number,horde:number}, giantKillableInRage:boolean,
 *              baseOfflineSoul:number, baseOfflineCoin:number, baseChestSoul:number}>}}
 */
export function evaluateLoadout(items, ctx, opts = {}) {
  const compat = opts.compat ?? ctx.compat ?? false;
  const B = loadoutBonuses(items, ctx, { compat, breakdown: opts.breakdown ?? false });
  const c = B.categories, m = ctx.model, A = ctx.assumptions;

  // 3.4 achievements, 3.3 criticals, 3.4 total soul bonus in active play.
  // The game code (PlayerInventory.EnemySlayed, SlayerPoints.SoulsBonus, read directly) has the same chain for a sword
  // kill in Rage Mode: base x Giants x type x in-game slay list x critical x Rage Mode Souls (a sum), then the souls list
  // (Souls, per Achievement, per equipment level, Souls in the current dimension). Boost Kill is off in Rage Mode.
  const ach = compat || B.achievementMultiplier == null ? 1 + c.achSoul * (ctx.achievements ?? 0) : B.achievementMultiplier;   // DA!L11; C2
  const p0 = compat ? ctx.critChance : Math.min(1, Math.max(0, ctx.critChance));
  let p = p0 + c.critChance;
  if (!compat) p = Math.min(1, Math.max(0, p));                                          // R8
  const Mc = ctx.critMultiplier;
  const critRatio = (Mc * c.critical * p + 1 - p) / (Mc * p0 + 1 - p0);                  // DA!L12
  const total = c.soul * critRatio * c.inGame * ach;                                     // DA!L13
  const rageMult = ctx.rageSoulsBase + c.rageSouls;                                      // DA!N3
  const typeMult = t => (c[`type:${t}`] ?? 1) * (ctx.typeMult[t] ?? 1);                  // DE!G6:G9
  const giantsMult = ctx.giantSoulMult * c.giants;                                       // DE!G5
  const swordOffline = ctx.swordDamage * (1 + ctx.deathBringer) * c.swordDamage;         // RC!L66*(L76+1)*DA!N10
  const swordRage = compat ? ctx.swordDamage * c.swordDamage : swordOffline;             // R9
  const bowGiants = ctx.bowVsGiants * c.bowDamageGiants;                                 // RC!L79*DA!N11
  const bowSmall = (ctx.bowVsSmall ?? 1) * c.bowDamageSmall;
  const smallDamage = swordOffline + (!compat && A.bowHitsSmallEnemiesOffline ? bowSmall : 0);   // R4
  const spawn = ctx.spawn;
  const clusters = m.observedClustersPerRage * (1 + spawn) / (1 + m.observedBaseSpawn) * (1 + ctx.rageDuration);   // RC!D11
  // C5: with the game's spawn rule, patterns = distance x (1 + spawn) / mean gap and Giants = distance x (1 + giants spawn) / mean gap.
  // Sheet (and fallback): the measured clusters scaled by the Armory spawn, and a typed number of Giants.
  const code = ctx.code ?? GAME_CODE;
  const rageCode = !compat && !!A.rageFromGameCode && ctx.rageDistance > 0;
  const mean = r => (r[0] + r[1]) / 2;
  const patternsPerRage = rageCode ? ctx.rageDistance * (1 + spawn + c.enemySpawn) / mean(code.enemyPatternGap)
    : clusters * (1 + spawn + c.enemySpawn) / (1 + spawn);
  const giantsPerRage = rageCode ? ctx.rageDistance * (1 + (ctx.giantSpawn ?? 0) + c.giantsSpawn) / mean(code.giantGap) : A.giantsKilledInRage;
  // C6: Chest Hunt by the soul-token rule (game code, read with gaps). Sheet (and fallback): the average base souls of the dimension.
  const chestCode = !compat && !!A.chestHuntFromGameCode && ctx.frozenSoulsReward > 0;
  const mh = A.megaHorde ? 1 : 0;
  const pG = ctx.offlineGiantChance;
  const soulOf = fam => {
    const e = ctx.enemies[fam];
    if (!e) return 0;
    return e.souls * (e.type && !(compat && COMPAT_NO_TYPE_FAMILIES.has(fam)) ? typeMult(e.type) : 1);   // R1
  };

  // Extra metrics (EXTRA_METRICS). Game code chains, the same in both modes (the sheet has no counterpart).
  const play = { ...DEFAULT_PLAY };
  for (const [k, v] of Object.entries(ctx.activity ?? {})) if (v != null) play[k] = v;      // null = "not known": keep the default
  const share = play.killShare ?? DEFAULT_PLAY.killShare;
  const boostMean = 1 + (play.killsDuringBoost ?? DEFAULT_PLAY.killsDuringBoost) * ((ctx.boostKillFactor ?? 1) - 1);
  const bowFactor = (ctx.bowSoulsBase ?? 1) * c.bowSouls, windFactor = (ctx.windDashBase ?? 1) * c.windDashSouls;
  const shareSum = (share.sword ?? 0) + (share.bow ?? 0) + (share.windDash ?? 0) || 1;
  // PlayerInventory.EnemySlayed [read directly]: Boost Kill and Wind Dash multiply sword kills, the Bow list multiplies bow kills.
  const methodMix = ((share.sword ?? 0) * boostMean + (share.bow ?? 0) * bowFactor + (share.windDash ?? 0) * windFactor * boostMean) / shareSum;
  const methodOf = e => (e.spiritual ? (ctx.enchantedArrows === false ? 0 : bowFactor) : methodMix);   // spiritual enemies: Enchanted Arrows only
  const killFraction = play.killFraction ?? 1, giantKillFraction = play.giantKillFraction ?? 1;
  const patternGap = mean(code.enemyPatternGap), giantGapMean = mean(code.giantGap);
  // Soul token of Chest Hunt / Ascending Heights / Grapple Run (FrozenSouls -> CommonSoulsBonuses -> SoulsBonus; C6, C12).
  const tokenBase = (ctx.frozenSoulsReward || 45) * code.chestHuntSoulTokenUnits * Mc * c.critical * c.bowSouls * c.inGame * c.soul * ach;
  // Coins. coinValue = CpS x (PRODUCT(1 + q) - 1) + 1 + flat [read directly]; the flat part is negligible next to CpS.
  const coinValue = Math.max(0, (ctx.coinValueByCps ?? 1) * c.cpsPerCoin - 1);
  // C13: coin token = 5 x 45 x coin value x PRODUCT(slay-coin list) (x boosts that no Armory item has); coin value scales with CpS.
  const tokenCoins = c.bonusCps * coinValue * (ctx.slayCoinBase ?? 1) * c.coinsFromEnemies;
  const coinTokensPerChest = Math.ceil(Math.round((1 + ((ctx.chestCoinTokensBase ?? 0) + c.chCoinTokens) / 100) * 1e4) / 1e4);
  const chestCoins = tokenCoins * coinTokensPerChest;
  const minigameDim = !!A.minigameSoulsUseDimension;                                     // C14
  const runUnits = BASE_RUN_UNITS * (play.speedFactor ?? 1);
  let meanCollectable = 0, left = 1;
  for (const gem of GEM_ROLL_ORDER) {
    const chance = Math.min(1, Math.max(0, (ctx.gemChances?.[gem] ?? 0) + (c[`gem:${gem}`] ?? 0)));
    meanCollectable += left * chance * (ctx.gemValues?.[gem] ?? 1); left *= 1 - chance;
  }
  meanCollectable += left * (ctx.gemValues?.Coin ?? 1);
  let coimbo = 1;                                   // CoimboManager [read directly]: only with the Armory skill Coimbo Mode
  if (items.some(it => it && it.skills?.some(sk => /coimbo/i.test(sk.name)))) {
    const top = COIMBO.max + c.coimboMax, step = COIMBO.step + c.coimboStep, n = Math.max(1, Math.round(play.coimboChain ?? 1));
    let sum = 0;
    for (let k = 1; k <= n; k++) sum += Math.min(top, COIMBO.min + step * k);
    coimbo = sum / n;
  }
  const pickCoins = runUnits / mean(COIN_PATTERN_GAP) * (1 + (ctx.coinSpawnBase ?? 0) + c.coinSpawn) * COINS_PER_PATTERN
    * (play.coinPickupFraction ?? 1) * meanCollectable * (ctx.coinPickupBase ?? 1) * c.coinPickup * coimbo;
  // Boss Fight: sword damage to bosses has its own list (no Armory line feeds it); the Bow part scales with its damage and speed.
  const bowShare = play.bossBowShare ?? DEFAULT_PLAY.bossBowShare;
  const boss = (1 - bowShare) + bowShare * c.bowDamageBosses * (1 + (ctx.arrowSpeedBase ?? 0) + c.arrowSpeed) / (1 + (ctx.arrowSpeedBase ?? 0));

  const dimensions = {};
  for (const dim of ctx.dimensions) {
    if (opts.only && dim.key !== opts.only) continue;
    const dimMult = (c[`map:${dim.key}`] ?? 1) * (ctx.mapMult[dim.key] ?? 1);            // DP!J7:R7
    const g = dim.giant, gOn = !!(g && g.unlocked);
    const giantSoul = gOn ? g.souls * giantsMult * g.types.reduce((a, t) => a * typeMult(t), 1) : 0;   // DE!G117...
    const giantHp = gOn ? g.hp : 1;

    // Rage Mode (3.7, 3.8)
    let patternSum = 0;
    for (const p2 of dim.patterns) patternSum += soulOf(p2.family) * p2.count;
    const avgPattern = dim.patternCount > 0 ? patternSum * total / dim.patternCount * dimMult : 0;      // DP!J11
    const giantKillable = swordRage * m.rageGiantHits > giantHp;
    const giantRage = giantSoul * total * (compat && !COMPAT_GIANT_DIM_MULT.has(dim.key) ? 1 : dimMult) * (giantKillable ? 1 : 0);   // DP!J15 (R2)
    let groundSum = 0;
    for (const f of dim.ground) groundSum += soulOf(f);
    const hordeUnit = (m.hordeFlyingWeight * soulOf(dim.flying) + (dim.ground.length ? m.hordeGroundWeight * (m.hordeGroundShare / dim.ground.length) * groundSum : 0))
      * total * (compat ? 1 : dimMult);                                                  // DP!J19 (R3)
    const patternsPart = avgPattern * patternsPerRage * rageMult;
    const giantsPart = giantRage * (giantsPerRage + A.megaHordeGiants * mh) * rageMult;
    const hordePart = hordeUnit * m.hordeEnemies * mh / m.hordeObservedTimeFactor / (m.hordeSilverFactor - (A.silverBox ? 1 : 0)) * (1 + ctx.activeTime) * rageMult;
    const rage = patternsPart + giantsPart + hordePart;                                  // RC!J32

    // Offline (3.9)
    const vals = [], coins = [], bases = [];
    for (const f of dim.families) {
      const e = ctx.enemies[f];
      if (!e) continue;
      const gated = compat ? COMPAT_HP_GATED_FAMILIES.has(f) : true;                     // R4
      const counts = compat || !e.spiritual || ctx.enchantedArrows !== false;            // C7: spiritual enemies need Enchanted Arrows
      vals.push(counts ? soulOf(f) * (gated ? Math.min((compat ? swordOffline : smallDamage) / e.hp, 1) : 1) : 0);
      coins.push(e.coins); bases.push(e.souls);
    }
    const baseOfflineSoul = avg(vals) * (1 - pG * (gOn ? 1 : 0)) + Math.min((bowGiants + swordOffline) / giantHp, 1) * giantSoul * pG;   // DP!W17
    const offline = baseOfflineSoul * c.soul * critRatio * c.offlineSoul * ach / ctx.offlineInterval * dimMult;                          // RC!J38
    const baseOfflineCoin = avg(coins) * (1 - pG * (gOn ? 1 : 0)) + (gOn ? g.coins : 0) * pG;                                           // DP!Y17

    // Chest Hunt (3.10).
    // Sheet: average base souls of the dimension's enemies x Souls x per Achievement x Chest Hunt Souls x Souls with Bow x dimension.
    // Game code (C6, ChestHuntManager.AddSoulTokens -> FrozenSouls -> CommonSoulsBonuses -> SoulsBonus; read with gaps):
    //   one soul token = Frozen Souls (45) x 2 x critical yield (always critical) x Bow souls list x in-game slay list,
    //   then the souls list with the bonus of the dimension the hunt started in. Token count and chest multipliers are the
    //   same for every loadout, so they are left out.
    const baseChestSoul = chestCode ? ctx.frozenSoulsReward * code.chestHuntSoulTokenUnits : avg(bases);   // DP!U17
    const chest = chestCode
      ? baseChestSoul * Mc * c.critical * c.bowSouls * c.inGame * c.soul * ach * dimMult
      : baseChestSoul * c.soul * ach * c.chSouls * c.bowSouls * dimMult;                 // RC!J43 (R6 withdrawn: the Bow factor stays)

    // active play: souls per distance unit = patterns per unit x souls of a pattern + Giants per unit x souls of a Giant
    let activePattern = 0, coinPattern = 0;
    for (const p2 of dim.patterns) {
      const e = ctx.enemies[p2.family];
      if (!e) continue;
      activePattern += soulOf(p2.family) * p2.count * methodOf(e);
      coinPattern += e.coins * p2.count;
    }
    const perPattern = dim.patternCount > 0 ? 1 / dim.patternCount : 0;
    const smallPerUnit = (1 + spawn + c.enemySpawn) / patternGap * killFraction, giantPerUnit = gOn ? (1 + (ctx.giantSpawn ?? 0) + c.giantsSpawn) / giantGapMean * giantKillFraction : 0;
    const active = (smallPerUnit * activePattern * perPattern + giantPerUnit * giantSoul * methodMix) * total * dimMult;
    // coins per second, in units of the CpS without Armory: passive CpS + coin value x (kill coins + picked-up coins)
    const killCoins = runUnits * (smallPerUnit * coinPattern * perPattern + giantPerUnit * (gOn ? g.coins : 0)) * (ctx.slayCoinBase ?? 1) * c.coinsFromEnemies;
    const coinsScore = c.bonusCps * (1 + coinValue * (killCoins + pickCoins));
    const tokenSouls = tokenBase * (minigameDim ? dimMult : 1);
    const bonusStage = c.bonusStage * (ctx.bonusEnemySouls || 1) * total * (minigameDim ? dimMult : 1);   // reward zone: ordinary kills of the bonus enemy for the section's seconds x reward list [read directly]

    dimensions[dim.key] = {
      name: dim.name, unlocked: dim.unlocked, rage, offline, chest, dimMult,
      active, coins: coinsScore, bonusStage, ascendingHeights: tokenSouls, grappleRun: tokenSouls, boss, tokenCoins, chestCoins,
      rageParts: { patterns: patternsPart, giants: giantsPart, horde: hordePart }, giantKillableInRage: giantKillable,
      baseOfflineSoul, baseOfflineCoin, baseChestSoul,
    };
  }
  return {
    compat, relative: true, bonuses: B,
    derived: {
      achievementMultiplier: ach, critChance: p, critRatio, totalSoulBonus: total, rageMultiplier: rageMult, giantsMultiplier: giantsMult,
      swordDamageOffline: swordOffline, swordDamageRage: swordRage, bowDamageGiants: bowGiants, bowDamageSmall: bowSmall, clustersPerRage: clusters,
      patternsPerRage, giantsPerRage, rageFromGameCode: rageCode, chestHuntFromGameCode: chestCode,
      offlineSoulBonus: c.soul * critRatio * c.offlineSoul * ach - 1,                    // RC!R47
      offlineCoinBonus: c.bonusCps * c.cpsPerCoin * c.coinsFromEnemies * c.offlineCoin - 1,   // RC!S47 (R5)
    },
    dimensions,
  };
}

const allowedDims = (ctx, opts) => {
  const only = opts.onlyUnlocked ?? ctx.assumptions?.onlyUnlockedDimensions ?? false;
  const list = only ? ctx.dimensions.filter(d => d.unlocked) : ctx.dimensions;
  return list.length ? list : ctx.dimensions;
};

// Score of a metric from an evaluation: a given dimension, or the best of the allowed ones.
function pickScore(ev, ctx, metric, opts) {
  const dimension = opts.dimension ?? 'best';
  if (dimension !== 'best') return { dimension, score: ev.dimensions[dimension]?.[metric] ?? 0 };
  let best = { dimension: null, score: -Infinity };
  for (const d of allowedDims(ctx, opts)) { const s = ev.dimensions[d.key]?.[metric]; if (s != null && s > best.score) best = { dimension: d.key, score: s }; }
  return best.dimension ? best : { dimension: null, score: 0 };
}

function sourceResult(metric, items, ctx, opts) {
  const ev = opts.evaluation ?? evaluateLoadout(items, ctx, opts);
  const byDimension = {};
  for (const [k, d] of Object.entries(ev.dimensions)) byDimension[k] = d[metric];
  const allowed = new Set(allowedDims(ctx, opts).map(d => d.key));
  const ranking = Object.entries(ev.dimensions).map(([k, d]) => ({ dimension: k, name: d.name, score: d[metric], unlocked: d.unlocked, allowed: allowed.has(k) }))
    .sort((a, b) => b.score - a.score);
  const b = pickScore(ev, ctx, metric, { ...opts, dimension: 'best' });
  const sel = pickScore(ev, ctx, metric, opts);
  const result = {
    metric, relative: true, compat: ev.compat, score: sel.score, dimension: sel.dimension, byDimension, ranking,
    best: b.dimension ? { dimension: b.dimension, name: ev.dimensions[b.dimension].name, score: b.score } : null,
    evaluation: ev,
    /**
     * Comparison with another loadout (or with a result of the same metric): ratio = this / other, gain = ratio - 1.
     * This is the only meaningful reading of `score`: absolute values are not in-game souls.
     */
    relativeTo(other) {
      const o = Array.isArray(other) ? sourceResult(metric, other, ctx, { ...opts, evaluation: undefined }) : other;
      const per = {};
      for (const k of Object.keys(byDimension)) per[k] = o.byDimension[k] > 0 ? byDimension[k] / o.byDimension[k] : NaN;
      const ratio = o.score > 0 ? result.score / o.score : NaN;
      return { ratio, gain: ratio - 1, byDimension: per };
    },
  };
  return result;
}

/**
 * Souls from one Rage Mode (a relative value), per dimension + the best dimension.
 * @param {Array} items @param {SourceContext} ctx
 * @param {{compat?:boolean, dimension?:('best'|string), onlyUnlocked?:boolean}} [opts]
 * @returns {SourceResult}
 */
export const rageSouls = (items, ctx, opts = {}) => sourceResult('rage', items, ctx, opts);
/** Offline souls per second (a relative value), per dimension + the best dimension. Arguments as for rageSouls. @returns {SourceResult} */
export const offlineSouls = (items, ctx, opts = {}) => sourceResult('offline', items, ctx, opts);
/** Souls from a Chest Hunt (a relative value), per dimension + the best dimension. Arguments as for rageSouls. @returns {SourceResult} */
export const chestHuntSouls = (items, ctx, opts = {}) => sourceResult('chest', items, ctx, opts);

const baselineCache = new WeakMap();
function emptyEvaluation(ctx, compat) {
  let m = baselineCache.get(ctx);
  if (!m) baselineCache.set(ctx, (m = new Map()));
  if (!m.has(compat)) m.set(compat, evaluateLoadout([], ctx, { compat }));
  return m.get(compat);
}

/**
 * One number for comparing loadouts.
 *  - metric 'rage' | 'offline' | 'chest': the (relative) result of that source in `dimension` ('best' = the best allowed one).
 *  - metric = { rage: w1, offline: w2, chest: w3 }: a mix. The sources have different scales, so each one is first divided
 *    by the result of an empty loadout (the pure Armory multiplier) and then combined as a weighted geometric mean:
 *    exp(sum w_i * ln(score_i / empty_i) / sum w_i). +10% in any source weighs the same (times its weight).
 * @param {Array} items @param {SourceContext} ctx
 * @param {('rage'|'offline'|'chest'|Object<string,number>)} [metric]
 * @param {{compat?:boolean, dimension?:('best'|string), onlyUnlocked?:boolean}} [opts]
 * @returns {number}
 */
export function metricScore(items, ctx, metric = 'rage', opts = {}) {
  const dimension = opts.dimension ?? 'best';
  const ev = evaluateLoadout(items, ctx, { compat: opts.compat, breakdown: false, only: dimension === 'best' ? undefined : dimension });
  if (typeof metric === 'string') return pickScore(ev, ctx, metric, opts).score;
  const base = emptyEvaluation(ctx, ev.compat);
  let logSum = 0, wSum = 0;
  for (const [mk, w] of Object.entries(metric)) {
    if (!(w > 0)) continue;
    const s = pickScore(ev, ctx, mk, opts).score, b = pickScore(base, ctx, mk, opts).score;
    if (!(s > 0) || !(b > 0)) return 0;
    logSum += w * Math.log(s / b); wSum += w;
  }
  return wSum > 0 ? Math.exp(logSum / wSum) : 0;
}

/** Readable name of a metric (for descriptions). */
export const metricLabel = metric => (typeof metric === 'string' ? metric
  : Object.entries(metric).filter(([, w]) => w > 0).map(([k, w]) => `${k}x${w}`).join(' + '));

// ───────────────────────────── Armory drop odds (game code) ─────────────────────────────

/**
 * Odds of what a newly found Armory item looks like, and of finding one (C10).
 * Game code, WeaponsManager.RollRandomWeapon [read directly]: Excellent if (3 + bonuses) >= Random(0, 100); level uniform
 * in [minimum, 4]; EACH possible option is rolled on its own at (18 + bonuses)%; an item with skills gets one at 75%.
 * Bonuses are flat percentage points and add up. Sources of items [read directly]: a Chest Hunt chest becomes an Armory
 * Chest with the Chest In a Chest chance, a Bonus Stage gives one with (stage modifier + bonuses)%, Ascending Heights and
 * Grapple Run with (20 + bonuses)%. Bosses always drop one.
 * @param {SourceContext} ctx  from buildContext (ctx.armoryDrop holds the non-Armory sums)
 * @param {Array} [items]  the equipped loadout: its Ring of Luck style lines are added (only equipped items count)
 * @returns {{origin:'game code', excellentChance:number, optionChance:number, skillChance:number, minLevel:number, maxLevel:number,
 *            levelChances:Object<number,number>, expectedLevel:number,
 *            options:function(number):{expected:number, all:number, none:number, exactly:number[]},
 *            chest:{chestHuntPerChest:number, bonusStage:Array<{name:string,chance:number}>, ascendingHeights:number, grappleRun:number},
 *            fromItems:Object<string,number>, sources:Object}}
 *          every chance is a fraction (0.03 = 3%)
 */
export function dropOdds(ctx, items = []) {
  const D = ctx.armoryDrop ?? {
    excellentChance: GAME_CODE.excellentChance, optionChance: GAME_CODE.optionChance, skillChance: GAME_CODE.skillChance, minLevel: 0,
    maxLevel: GAME_CODE.maxRandomLevel, chestHuntChest: 0, bonusStageChest: 0, bonusStages: [],
    ascendingHeights: GAME_CODE.ascendingHeightsArmoryChance, grappleRun: GAME_CODE.grappleRunArmoryChance, sources: {},
  };
  const levels = ctx.equipmentLevels ?? {};
  const active = it => it && (it.requiredEquipmentLevel == null || (levels[it.slot] != null ? levels[it.slot] >= it.requiredEquipmentLevel : it.meetsRequirement !== false));
  const add = key => items.reduce((a, it) => a + (active(it) ? it.stats.filter(l => l.benefitKey === key).reduce((x, l) => x + l.value, 0) : 0), 0);
  const fromItems = {
    excellent: add('benefit_increase_armory_excellent_chance'), options: add('benefit_increase_armory_options_chance'),
    chestHunt: add('benefit_increase_chest_hunt_armory_chests'), bonusStage: add('benefit_increase_bonus_stage_armory_chests'),
  };
  const frac = v => Math.min(1, Math.max(0, v / 100));
  const excellentChance = frac(D.excellentChance + fromItems.excellent), optionChance = frac(D.optionChance + fromItems.options);
  const levelChances = {};
  const span = D.maxLevel - D.minLevel + 1;
  for (let l = D.minLevel; l <= D.maxLevel; l++) levelChances[l] = 1 / span;
  const binom = (n, k) => { let r = 1; for (let i = 1; i <= k; i++) r = r * (n - k + i) / i; return r; };
  return {
    origin: 'game code', excellentChance, optionChance, skillChance: frac(D.skillChance), minLevel: D.minLevel, maxLevel: D.maxLevel,
    levelChances, expectedLevel: (D.minLevel + D.maxLevel) / 2,
    /** Odds for an item type with `n` possible options: expected number, all of them, none, and exactly k (index k). */
    options: n => ({
      expected: n * optionChance, all: optionChance ** n, none: (1 - optionChance) ** n,
      exactly: Array.from({ length: n + 1 }, (_, k) => binom(n, k) * optionChance ** k * (1 - optionChance) ** (n - k)),
    }),
    chest: {
      chestHuntPerChest: frac(D.chestHuntChest + fromItems.chestHunt),
      bonusStage: D.bonusStages.map(b => ({ name: b.name, chance: frac(b.modifier + D.bonusStageChest + fromItems.bonusStage) })),
      ascendingHeights: frac(D.ascendingHeights), grappleRun: frac(D.grappleRun),
    },
    fromItems, sources: D.sources,
  };
}

// ───────────────────────────── game data (7.4.4) vs the sheet's tables (7.0.0) ─────────────────────────────

/**
 * Lists where the game data disagrees with the sheet's tables. Enemies are paired by family and position in the
 * evolution chain (the names are spelled differently), Giants likewise. Without `tables` the tables built into this
 * module are compared (SHEET_ENEMIES, SHEET_GIANTS, SHEET_PATTERNS); with `tables` (armory_rage_tables.json) the
 * Armory items are compared as well.
 * @param {object} game indexGame(...)
 * @param {object} [tables]
 * @returns {{enemies:Array, giants:Array, onlyInGame:Array, onlyInSheet:Array, patterns:Array, items:Array, summary:string[]}}
 */
export function gameVsSheetDifferences(game, tables = null) {
  const byName = new Map(game.all('Enemy').map(e => [e.m_Name, e]));
  const hp = e => (e.maxHealth ?? 1) + (e.maxArmoredHealth ?? 0);
  const out = { enemies: [], giants: [], onlyInGame: [], onlyInSheet: [], patterns: [], items: [], summary: [] };
  const seen = new Set();
  const compare = (kind, sheetTable) => {
    for (const [fam, evos] of Object.entries(sheetTable)) {
      let e = byName.get(SHEET_NAME_ALIASES[fam] ?? fam);
      if (!e) { out.onlyInSheet.push({ kind, family: fam, name: fam }); continue; }
      evos.forEach(([name, souls, type, health, coins]) => {
        if (!e) { out.onlyInSheet.push({ kind, family: fam, name }); return; }
        seen.add(e.id);
        const sheetType = (type ?? '').split(',').map(s => s.trim()).filter(t => t && t !== 'Giants').join(',') || null;
        const pairs = [['souls', souls, e.soulsReward ?? 0], ['coins', coins, e.enemySlayReward ?? 0], ['hp', health, hp(e)], ['type', sheetType, e.type?.name ?? null]];
        for (const [field, s, g] of pairs) if (s !== g) out[kind === 'giant' ? 'giants' : 'enemies'].push({ kind, family: fam, sheetName: name, gameName: game.label(e), field, sheet: s, game: g });
        e = game.get(e.evolutionForward);
      });
      for (; e; e = game.get(e.evolutionForward)) { seen.add(e.id); out.onlyInGame.push({ kind, family: fam, name: game.label(e), souls: e.soulsReward ?? 0, hp: hp(e), type: e.type?.name ?? null }); }
    }
  };
  compare('enemy', SHEET_ENEMIES);
  compare('giant', SHEET_GIANTS);
  for (const e of game.all('Enemy')) {
    if (seen.has(e.id) || e.hideInBestiary || e.soulsReward == null) continue;
    out.onlyInGame.push({ kind: e.isGiant ? 'giant' : 'enemy', family: e.m_Name, name: game.label(e), souls: e.soulsReward, hp: hp(e), type: e.type?.name ?? null });
  }
  // Enemies of each dimension and the number of patterns.
  const gamePatterns = game.all('EnemyPattern');
  for (const [id, D] of Object.entries(SHEET_DIMENSIONS)) {
    const map = game.all('Map').find(m => m.id === id);
    if (!map) { out.patterns.push({ dimension: id, name: D.name, field: 'map', sheet: D.name, game: null }); continue; }
    const members = (map.enemies ?? []).map(r => game.get(r)).filter(Boolean);
    const fams = members.filter(e => !e.isGiant).map(e => e.m_Name).sort().join(', ');
    const sheetFams = [...D.families].sort().join(', ');
    if (fams !== sheetFams) out.patterns.push({ dimension: id, name: D.name, field: 'families', sheet: sheetFams, game: fams });
    const giant = members.find(e => e.isGiant)?.m_Name ?? null;
    if (giant !== (SHEET_NAME_ALIASES[D.giant] ?? D.giant)) out.patterns.push({ dimension: id, name: D.name, field: 'giant', sheet: D.giant, game: giant });
    const flying = members.filter(e => !e.isGiant && e.isFlying).map(e => e.m_Name).join(', ');
    if (flying !== D.flying) out.patterns.push({ dimension: id, name: D.name, field: 'flying family', sheet: D.flying, game: flying });
    const n = gamePatterns.filter(p => (p.maps ?? []).some(m => m.id === id)).length;
    if (gamePatterns.length && n !== D.patternCount) out.patterns.push({ dimension: id, name: D.name, field: 'pattern count', sheet: D.patternCount, game: n });
  }
  for (const map of game.all('Map')) if (!SHEET_DIMENSIONS[map.id]) out.patterns.push({ dimension: map.id, name: game.label(map), field: 'map', sheet: null, game: game.label(map) });

  // Armory items: base values of the lines (only when the sheet's tables are given).
  if (tables?.armory_items) {
    const defs = new Map([...game.all('WeaponItem'), ...game.all('KeyWeaponItem')].map(o => [o.m_Name, o]));
    const sheetNames = new Set();
    for (const [slot, S] of Object.entries(tables.armory_items)) for (const [name, def] of Object.entries(S.items)) {
      const gameName = SHEET_NAME_ALIASES[name] ?? name;
      const o = defs.get(gameName);
      if (!o) { out.items.push({ item: name, slot, field: 'item', sheet: name, game: null }); continue; }
      sheetNames.add(gameName);
      const plus = name.endsWith('+');
      const gameOpts = plus ? o.upgrades?.[0]?.permanentOptions ?? [] : [...(o.permanentOptions ?? []), ...(o.possibleOptions ?? [])];
      const gameLines = gameOpts.map(x => ({ stat: game.get(x.benefit)?.m_Name ?? x.benefit?.name, value: Number(x.value) || 0, used: false }));
      for (const b of def.bonuses) {
        if (b.base == null) continue;
        // Values are compared by magnitude (the sheet stores reductions as negatives) and in both scales (Rage Mode Souls: 0.1 = "+0.1x").
        const sv = Math.abs(b.base);
        const hit = gameLines.find(l => !l.used && (Math.abs(l.value - sv * 100) < 1e-9 || Math.abs(l.value - sv) < 1e-9));
        if (hit) hit.used = true;
        else out.items.push({ item: name, slot, field: 'line', sheet: `${b.stat} ${fmt(b.base * 100, 4)}%`, game: null });
      }
      for (const l of gameLines) if (!l.used) out.items.push({ item: name, slot, field: 'line', sheet: null, game: `${l.stat} ${fmt(l.value, 4)}` });
      if (!plus && (o.upgrades?.length ?? 0) > (S.items[`${name}+`] ? 1 : 0)) {
        const known = S.items[`${name}+`] ? 1 : 0;
        out.items.push({ item: name, slot, field: 'tiers', sheet: 1 + known, game: 1 + o.upgrades.length });
      }
    }
    for (const [n, o] of defs) if (!sheetNames.has(n)) out.items.push({ item: n, slot: o.forEquipment?.name ?? null, field: 'item', sheet: null, game: n });
  }
  const cnt = (a, f) => a.filter(f).length;
  const fields = a => `souls ${cnt(a, x => x.field === 'souls')}, coins ${cnt(a, x => x.field === 'coins')}, HP ${cnt(a, x => x.field === 'hp')}, type ${cnt(a, x => x.field === 'type')}`;
  out.summary = [
    `Enemies: ${out.enemies.length} differing values (${fields(out.enemies)})`,
    `Giants: ${out.giants.length} differing values (${fields(out.giants)})`,
    `Only in the game: ${out.onlyInGame.map(x => x.name).join(', ') || '-'}`,
    `Only in the sheet: ${out.onlyInSheet.map(x => x.name).join(', ') || '-'}`,
    `Dimensions / patterns: ${out.patterns.length} differences`,
    ...(tables?.armory_items ? [`Armory items: ${out.items.length} differing lines / entries`] : []),
  ];
  return out;
}
