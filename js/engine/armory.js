// Armory: items from the save, stat scaling, combined bonuses of a loadout.
// Pure ES module, no dependencies: runs in the browser and in Node. Reads no files, touches no window/document.
//
// Input:   game = indexGame(gamedata), save = indexSave(rawSave)   (web/js/core/game.js)
// Sources: research/reports/armory_rage_report.md (sections 3.1 - 3.2), game data 7.4.4 (gamedata.json), and the game's
// native code as read in research/reports/code_formulas.md ("read directly" = straight-line arithmetic fully followed):
//   - stat value = Round(base x (level + 1) x 1.25 if Excellent, 3)      WeaponItemInventory.GetOptionBenefitsWithLevel
//   - key items: fixed values picked by tier, no scaling                   WeaponItemInventory.GetPermanentBenefitsWithLevel
//   - an item counts only while the equipment level meets its requirement  WeaponItemInventory.HasRequirements
//   - list effects multiply (1 + v/100 each), plain fields add             PlayerInventory.CalculateValues / AddBenefit
//
// Units. In the game data an effect value is usually in percentage points (0.5 = 0.5%). In this module:
//   line.baseValue / line.value  = game units (what the player sees on the item),
//   line.amount                  = the number that enters the model: a fraction (value / 100) for percentages,
//                                  the raw value for "Rage Mode Souls" (the game shows "+0.1x"; it is added to a base
//                                  of about 200) and for stats without a percent sign (e.g. Max Coimbo Multiplier).

import { fmt } from '../core/game.js';

/**
 * @typedef {Object} StatLine  One stat line of an item (a base stat or a rolled option).
 * @property {string} benefitId        id of the NewBenefit object
 * @property {string} benefitKey       effect type key, e.g. 'benefit_increase_souls'
 * @property {string} benefitName      m_Name of the NewBenefit object, e.g. 'Increase Souls'
 * @property {number} baseValue        value from the game data (level 0, not Excellent), game units
 * @property {number} value            value after scaling (level, Excellent), game units
 * @property {number} amount           value for the model (see "Units" above)
 * @property {'percent'|'multiplier'|'flat'} unit
 * @property {string[]} categories     model categories the line feeds ([] = the model does not use it)
 * @property {string|null} enemyType   'Fire' | 'Electric' | 'Dark' | 'Ice' (only when the effect needs it)
 * @property {string|null} map         map id, e.g. 'frozen_fields'
 * @property {string|null} mapName     map name, e.g. 'Frozen Fields'
 * @property {string|null} equipment   name of the Power (slot) the effect refers to, e.g. 'Spellbook'
 * @property {string|null} perLevelOf  Power name when the line works "per level of that equipment"
 * @property {boolean} perAchievement  "per Achievement unlocked" line (Staff)
 * @property {number|null} roundDigits extra rounding of amount (the sheet's ROUND(...;4) on its Staff line); null for game items,
 *                                     whose values are all rounded to ITEM_STAT_ROUND_DIGITS decimals in game units
 * @property {boolean} permanent       true = base stat, false = option
 * @property {boolean} [rolled]        in possibleOptions only: whether this copy has the option
 * @property {string} text             English text as in the game, e.g. '+3.125% Souls bonus'
 */

/**
 * @typedef {Object} ArmoryItem
 * @property {number} uid              unique number of the copy in the save
 * @property {string} itemId           id of the WeaponItem / KeyWeaponItem object
 * @property {string} name             display name (for a key item: the name of its current tier)
 * @property {string} baseName         name of the data object (for a key item: the tier 0 name)
 * @property {string} key              localization key, e.g. 'weapon_adranos_axe'
 * @property {string|null} slot        slot name = m_Name of the Power object ('Sword', 'Axe', ...)
 * @property {string|null} slotId      id of the Power object
 * @property {boolean} isKeyItem
 * @property {{index:number,count:number,name:string,names:string[],next:(null|{name:string,requirements:Array})}|null} tier
 * @property {number} level            level +N (key item: always 0, the tier is in `tier.index`)
 * @property {boolean} excellent
 * @property {boolean} equipped        save: slot == -1
 * @property {number|null} bagSlot     position in the bag (null when equipped)
 * @property {StatLine[]} baseStats
 * @property {StatLine[]} options      rolled options
 * @property {StatLine[]} stats        baseStats + options (what the model counts)
 * @property {StatLine[]} possibleOptions  every option this item type can roll, with the `rolled` flag
 * @property {boolean} ambiguous       kept for compatibility, always false: the game itself resolves same-type options by first match (see resolvedAs)
 * @property {(string|null)} resolvedAs  'first-match (game behaviour)' when the item has fewer rolled options of one effect type than its base offers
 * @property {(string|null)} optionQuirk  plain sentence about that quirk of the game, for the item text
 * @property {string|null} ambiguity   description of the ambiguity
 * @property {{id:string,name:string}[]} skills
 * @property {string[]} loadouts       ids of the loadouts that use this copy
 * @property {number} [requiredEquipmentLevel]  equipment level this copy needs: levelRequirement + increasePerLevel x level
 * @property {number} [equipmentLevel]  level of its equipment in the save (set by resolveArmory)
 * @property {boolean} [meetsRequirement]  false = the game ignores the item's bonuses (set by resolveArmory)
 */

/**
 * @typedef {Object} Loadout
 * @property {string} id               'equipped' | 'custom_N' | 'auto_<LoadoutType id>'
 * @property {'equipped'|'custom'|'auto'} kind
 * @property {string} name
 * @property {number|null} index       N of custom_loadout_N
 * @property {string|null} flag        text before '#' in the save (custom: '0', auto: '1'; meaning not established)
 * @property {number[]} uids           uids of items that still exist
 * @property {number[]} missingUids    uids no longer in the inventory (item broken / sold)
 * @property {ArmoryItem[]} items      items in slot order
 * @property {{slot:string,uids:number[]}[]} conflicts  more than one item in the same slot
 * @property {boolean} sameAsEquipped
 */

/**
 * @typedef {Object} LoadoutBonuses
 * @property {Object<string,number>} categories  category -> combined bonus (multiplier >= 1, or a sum: see SUM_CATEGORIES)
 * @property {Object<string,number>} types       'Fire'|'Electric'|'Dark'|'Ice' -> multiplier (shortcut to categories['type:X'])
 * @property {Object<string,number>} maps        map id -> multiplier (shortcut to categories['map:id'])
 * @property {number|null} achievementMultiplier product over the "per Achievement" lines of (1 + v * achievements); in compat
 *                                     mode 1 + achSoul * achievements (null when ctx has no achievement count)
 * @property {Array<{uid:number,item:string,slot:string,required:number,level:number}>} inactive  items left out because the
 *                                     equipment level is below their requirement
 * @property {Object<string,Array<{uid:number,item:string,slot:string,text:string,amount:number,effective:number}>>|null} breakdown
 * @property {Array<{uid:number,item:string,slot:string,text:string}>} unmodelled  lines the model does not use
 */

/** Excellent multiplier. Source: the sheet (`(1+0.25*Excellent)` in every F cell), confirmed on idle-slayer-calculator.com. */
export const EXCELLENT_MULTIPLIER = 1.25;

/** Armory slot order as in the sheet (rows RC!5:15); the names are the m_Name of the Power objects. */
export const ARMORY_SLOT_ORDER = ['Sword', 'Shield', 'Armor', 'Helmet', 'Boots', 'Ring', 'Dagger', 'Axe', 'Staff', 'Bow', 'Spellbook'];

/**
 * Categories that add up (every other category multiplies as a product of (1 + v)).
 * Source: report section 3.2, formulas DA!J5, J11, J12, J13, N3.
 * critChance = critical chance, enemySpawn = enemy spawn ("ememy"), giantsSpawn = giants spawn,
 * achSoul = souls per achievement (Staff), rageSouls = Rage Mode Souls.
 */
export const SUM_CATEGORIES = new Set(['critChance', 'enemySpawn', 'giantsSpawn', 'achSoul', 'rageSouls']);

/**
 * More summed categories, used by the coin, boss and active-play metrics (sources.js). Game code: these effects are plain
 * fields that add up (coin spawn bonus, arrow shot speed, the Coimbo maximum and step, gem chances) [read directly].
 * Gem chances are 'gem:<Gem>' categories (percentage points / 100).
 */
export const EXTRA_SUM_CATEGORIES = new Set(['coinSpawn', 'arrowSpeed', 'coimboMax', 'coimboStep', 'chCoinTokens']);

/**
 * How the game matches saved options to an item base (WeaponsManager.SaveWeapons / LoadWeapons, read directly): an option is
 * saved as the id of its effect TYPE and reloaded as the FIRST not yet loaded possible option of that type. For 32 of the
 * 33 bases every option has its own type. The Kishar Axe has two "Souls from enemy type" options (Electric first, Dark
 * second): an axe that rolled only Dark comes back as Electric after a restart; both together persist.
 */
export const SAME_TYPE_OPTION_RULE = 'first-match (game behaviour)';

/**
 * Groups of possible options of an item base that share one effect type: [[index, index], ...] (empty for most bases).
 * Within a group the game keeps the first k options when k were rolled, whichever ones the roll picked.
 */
export function sameTypeOptionGroups(def) {
  const by = new Map();
  (def?.possibleOptions ?? []).forEach((o, i) => { const id = o.benefit?.id; if (id) by.set(id, [...(by.get(id) ?? []), i]); });
  return [...by.values()].filter(g => g.length > 1);
}
/** Whether a category adds up (true) or multiplies as (1 + v) factors (false). */
export const isSumCategory = c => SUM_CATEGORIES.has(c) || EXTRA_SUM_CATEGORIES.has(c) || c.startsWith('gem:');

/**
 * Every stat value of a regular item is rounded to 3 decimals in game units, half to even.
 * Game code: WeaponItemInventory.GetOptionBenefitsWithLevel / GetPermanentBenefitsWithLevel end in Math.Round(x, 3) [read directly].
 */
export const ITEM_STAT_ROUND_DIGITS = 3;

/**
 * Sheet only: its Staff line "Souls per Achievement" is rounded to 0.01% (ROUND(...;4), changelog 1.7.0). The game code
 * has no such step (only the 3-decimal rounding above: +8 Excellent is 0.169%, not 0.17%), so game items do not use it;
 * sheetLoadout() in sources.js still does.
 */
export const ACHIEVEMENT_LINE_ROUND_DIGITS = 4;

/** Category names for the UI, worded like the game's short stat texts. */
export const CATEGORY_LABELS = {
  soul: 'Souls bonus', inGame: 'In-game Souls bonus', critical: 'Souls bonus from Criticals', critChance: 'Critical chance',
  giants: 'Giants Souls', enemySpawn: 'Enemies spawn', giantsSpawn: 'Giants spawn', achSoul: 'Souls Bonus per Achievement unlocked',
  rageSouls: 'Rage Mode Souls', swordDamage: 'Sword damage', bowDamageGiants: 'Bow damage to Giants',
  bowDamageSmall: 'Bow damage to Small Enemies', bowSouls: 'Souls with Bow', offlineSoul: 'Offline Souls',
  offlineCoin: 'Offline CpS', bonusCps: 'CpS bonus', cpsPerCoin: 'CpS from Coin', coinsFromEnemies: 'Coins from enemies',
  coinPickup: 'Coin pick up bonus', windDashSouls: 'Souls per Wind Dash kill', bonusStage: 'Bonus Stage rewards', chSouls: 'Chest Hunt Souls',
  coinSpawn: 'Coins spawn rate', arrowSpeed: 'Bow attack speed', bowDamageBosses: 'Bow damage to Bosses',
  coimboMax: 'Max Coimbo Multiplier', coimboStep: 'Coimbo Multiplier per Coin', 'gem:Emerald': 'Emeralds', 'gem:Sapphire': 'Sapphires',
  chCoinTokens: 'Chest Hunt Coin Tokens',
};
/**
 * Display name of a model category. Pass `game` to get the dimension name for 'map:<id>' categories.
 * @param {string} c  category key, e.g. 'soul', 'type:Dark', 'map:frozen_fields'
 * @param {object} [game] indexGame(...)
 */
export const categoryLabel = (c, game = null) => {
  if (CATEGORY_LABELS[c]) return CATEGORY_LABELS[c];
  if (c.startsWith('type:')) return `${c.slice(5)}-type Souls`;
  if (c.startsWith('map:')) { const id = c.slice(4); return `Souls in ${game ? game.label(game.all('Map').find(m => m.id === id)) || id : id}`; }
  return c;
};

// Effect types used by Armory items (game 7.4.4): model categories, parameters, and a fallback label.
//   cats   - model categories ({enemyType} / {map} filled from the option's parameters); none = the model ignores the line
//   unit   - 'percent' (default), 'multiplier', 'flat'
//   label  - used only when the data pack has no localized text for the effect (the game's own text is preferred)
//   sign   - '-' for "Decrease" effects in the fallback label (the data value is positive, the effect is a reduction)
//   div    - divisor for display only
// Category assignment: report, Appendix A (column "Category in the model") mapped to the game's effect types.
const BENEFITS = {
  benefit_increase_souls: { label: 'Souls bonus', cats: ['soul'] },
  benefit_increase_cps_and_souls: { label: 'CpS and Souls bonus', cats: ['soul', 'bonusCps'] },
  benefit_souls_bonus_per_one_equipment_level: { label: 'Souls per {equipment} level', cats: ['soul'], perLevel: true, params: ['equipment'] },
  benefit_cps_bonus_per_one_equipment_level: { label: 'CpS per {equipment} level', cats: ['bonusCps'], perLevel: true, params: ['equipment'] },
  benefit_increase_slay_soul_multiplier: { label: 'in-game Souls bonus', cats: ['inGame'] },
  benefit_increase_critical_gather_yield: { label: 'Souls bonus from Criticals', cats: ['critical'] },
  benefit_increase_critical_gather_chance: { label: 'Critical chance', cats: ['critChance'] },
  benefit_increase_giants_souls_bonus: { label: 'Giants Souls', cats: ['giants'] },
  benefit_increase_souls_from_enemy_type: { label: '{enemyType} Souls', cats: ['type:{enemyType}'], params: ['enemyType'] },
  benefit_increase_souls_in_dimension: { label: 'Souls in {map}', cats: ['map:{map}'], params: ['map'] },
  benefit_increase_idle_souls_bonus: { label: 'offline Souls', cats: ['offlineSoul'] },
  benefit_increase_idle_cps: { label: 'offline CpS', cats: ['offlineCoin'] },
  benefit_increase_cps: { label: 'CpS bonus', cats: ['bonusCps'] },
  benefit_increase_coin_value_by_cps: { label: 'CpS from Coin', cats: ['cpsPerCoin'] },
  benefit_increase_slayer_coin_multiplier: { label: 'Coins from enemies', cats: ['coinsFromEnemies'] },
  benefit_increase_coins_value_pick_up_only: { label: 'Coin pick up bonus', cats: ['coinPickup'] },
  benefit_increase_enemies_spawn: { label: 'enemies', cats: ['enemySpawn'] },
  benefit_increase_giants_spawn_rate: { label: 'Giants', cats: ['giantsSpawn'] },
  benefit_increase_souls_achievement_multiplier: { label: 'Souls Bonus per Achievement unlocked', cats: ['achSoul'], perAchievement: true },
  // Unit: the game shows "+0.1x"; the values of this effect on upgrades (Rage Mode 100, Bad-Tempered 50,
  // Internal Fury 10...) are in the same units and add up.
  benefit_increase_rage_mode_souls_multiplier: { label: 'Rage Mode Souls', cats: ['rageSouls'], unit: 'multiplier' },
  benefit_increase_sword_damage_modifier: { label: 'sword damage', cats: ['swordDamage'] },
  benefit_increase_bow_damage_giants: { label: 'Bow damage to Giants', cats: ['bowDamageGiants'] },
  benefit_increase_bow_damage_small_enemies: { label: 'Bow damage to Small Enemies', cats: ['bowDamageSmall'] },
  benefit_increase_bow_damage_bosses: { label: 'Bow damage to Bosses', cats: ['bowDamageBosses'] },
  benefit_increase_bow_souls_bonus: { label: 'Souls with Bow', cats: ['bowSouls'] },
  benefit_increase_souls_bonus_per_wind_dash_kill: { label: 'Souls per Wind Dash kill', cats: ['windDashSouls'] },
  benefit_increase_bonus_stage_rewards: { label: 'Bonus Stage rewards', cats: ['bonusStage'] },
  // In the sheet (7.0.0) these two lines (Kishar Greatsword, Book of Sacrifice) were labelled "Chest Hunt Souls";
  // in game 7.4.4 they are Chest Hunt Coin Tokens (the calculator site shows value / 100), not souls -> no category.
  benefit_increase_chest_hunt_coin_tokens: { label: 'Chest Hunt Coin Tokens', unit: 'flat', div: 100, cats: ['chCoinTokens'] },
  benefit_increase_emerald_chance: { label: 'Emeralds', cats: ['gem:Emerald'] },
  benefit_increase_sapphire_chance: { label: 'Sapphires', cats: ['gem:Sapphire'] },
  benefit_increase_drop_chance: { label: 'Materials drop chance' },
  benefit_increase_spirit_boost: { label: 'Spirit Boost chance' },
  benefit_increase_boost_speed: { label: 'Boost max speed' },
  benefit_increase_magnet_radius: { label: 'Collectables Magnet radius' },
  benefit_decrease_boost_cd_when_pick_up_coin: { label: 'Boost cooldown per Coin', sign: '-' },
  benefit_decrease_random_box_coins_chances: { label: 'Random Event chance instead of Coins' },
  benefit_increase_arrow_shot_speed: { label: 'Bow attack speed', cats: ['arrowSpeed'] },
  benefit_increase_craftable_temporary_items_duration: { label: 'Craftable Temporary Items duration' },
  benefit_increase_minion_souls_bonus: { label: 'Slayer Points from Minions' },
  benefit_increase_coin_spawn_rate: { label: 'Coins spawn rate', cats: ['coinSpawn'] },
  benefit_increase_maximum_coimbo_multiplier: { label: 'Max Coimbo Multiplier', unit: 'flat', cats: ['coimboMax'] },
  benefit_increase_coimbo_multiplier_step: { label: 'Coimbo Multiplier per Coin', unit: 'flat', cats: ['coimboStep'] },
  benefit_increase_bonus_stage_armory_chests: { label: 'Bonus Stage Armory Chests' },
  benefit_increase_chest_hunt_armory_chests: { label: 'Chest Hunt Armory Chests' },
  benefit_increase_armory_excellent_chance: { label: 'Excellent Chance' },
  benefit_increase_armory_options_chance: { label: 'Options Chance' },
  benefit_increase_quest_progress_per_kill: { label: 'quest progress per kill', unit: 'flat' },
  benefit_increase_collectables_progress: { label: 'quest progress per collectable', unit: 'flat' },
  benefit_increase_random_box_quests_progress: { label: 'quest progress per Random Box', unit: 'flat' },
};

// m_Name -> key for effects whose key does not follow from the name. A fallback in case the data pack has the key
// neither in `name` nor in `description` of the NewBenefit object.
const BENEFIT_KEY_BY_NAME = {
  'Increase Souls In Location': 'benefit_increase_souls_in_dimension',
  'Increase Coin Value Pick Up Only': 'benefit_increase_coins_value_pick_up_only',
  'Increase Slay Coin Multiplier': 'benefit_increase_slayer_coin_multiplier',
  'Decrease Random Box Coins Chance': 'benefit_decrease_random_box_coins_chances',
  'Minions Souls Bonus': 'benefit_increase_minion_souls_bonus',
  'Increase Spirit Boost Chance': 'benefit_increase_spirit_boost',
  'Increase Critical Gather Souls Yield': 'benefit_increase_critical_gather_yield',
  'Increase Coins Spawn Rate': 'benefit_increase_coin_spawn_rate',
  'Increase Collectables Quest Progress': 'benefit_increase_collectables_progress',
  'Increase Giant Souls Bonus': 'benefit_increase_giants_souls_bonus',
};

/**
 * Effect type key (`benefit_...`) of a NewBenefit object. DESIGN.md puts the key in `name`; the current data pack has
 * it in `description`, so both are checked, and as a last resort the key is derived from m_Name.
 * @param {object|null} benefit NewBenefit object (or a reference whose `name` is the m_Name)
 * @returns {string}
 */
export function benefitKeyOf(benefit) {
  if (!benefit) return '';
  for (const k of [benefit.name, benefit.description]) if (typeof k === 'string' && k.startsWith('benefit_')) return k;
  const n = benefit.m_Name ?? benefit.name ?? benefit.id ?? '';
  return BENEFIT_KEY_BY_NAME[n] ?? 'benefit_' + String(n).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

// Math.Round(x, digits) of .NET: scale, round half to even, scale back.
const roundHalfEven = (x, digits) => {
  const p = 10 ** digits, y = x * p;
  const r = Math.abs(y - Math.trunc(y)) === 0.5 ? 2 * Math.round(y / 2) : Math.round(y);
  return r / p;
};

/**
 * Line value: Round(base x (level + 1) x 1.25 when Excellent, 3).
 * The sheet (report section 3.1) has the same product without the rounding; the game code rounds [read directly].
 * The rounding matters only for tiny lines, e.g. Protection Spellbook +0 Excellent: 0.002% x 1.25 = 0.0025% -> 0.002%.
 */
export function scaleValue(baseValue, level = 0, excellent = false) {
  return roundHalfEven(baseValue * (level + 1) * (excellent ? EXCELLENT_MULTIPLIER : 1), ITEM_STAT_ROUND_DIGITS);
}

// "Half up" rounding like the sheet's ROUND(); the epsilon guards against 4.4999999 instead of 4.5.
const roundHalfUp = (x, digits) => { const p = 10 ** digits; return Math.round(x * p + 1e-9) / p; };
// Stat values keep their decimals at every size ("+123.2%"); the shared fmt() drops them from 100 up, and switches to
// exponent notation below 0.001, so it is used only in between.
const statNumber = v => {
  const a = Math.abs(v);
  if (a >= 100) return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (a !== 0 && a < 1e-3) return String(+v.toPrecision(3));
  return fmt(v, 4);
};
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const humanize = key => String(key || '').replace(/^weapon_/, '').split('_').filter(Boolean)
  .map((w, i) => (/^\d+$/.test(w) ? ['', 'I', 'II', 'III', 'IV', 'V'][+w] ?? w : i > 0 && ['of', 'the', 'and'].includes(w) ? w : cap(w))).join(' ');

/**
 * Turns an option entry from the game data ({benefit, value, enemyType?, map?, equipment?}) into a stat line.
 * Data caveat: options sometimes carry stray enemyType / map fields (leftovers of the Unity editor), so a parameter
 * is taken only when the effect type needs it.
 * Text: the game's own short description of the effect when the data pack has it ("+{0}% Souls bonus."), otherwise
 * its long description, otherwise the fallback label from BENEFITS.
 * @returns {StatLine}
 */
export function makeStatLine(game, opt, { level = 0, excellent = false, scaled = true, permanent = false } = {}) {
  const benefit = game.get(opt.benefit) ?? { m_Name: opt.benefit?.name, id: opt.benefit?.id };
  const benefitKey = benefitKeyOf(benefit);
  const info = BENEFITS[benefitKey] ?? {};
  const uses = p => (info.params ? info.params.includes(p) : !BENEFITS[benefitKey] && !!benefit['requires' + cap(p)]);
  const enemyType = uses('enemyType') && opt.enemyType ? opt.enemyType.name : null;
  const mapObj = uses('map') && opt.map ? opt.map : null;
  const equipment = uses('equipment') && opt.equipment ? opt.equipment.name : null;
  const baseValue = Number(opt.value) || 0;
  const value = scaled ? scaleValue(baseValue, level, excellent) : baseValue;
  const unit = info.unit ?? 'percent';
  let amount = unit === 'percent' ? value / 100 : value;
  if (info.round != null) amount = roundHalfUp(amount, info.round);
  const fill = s => s.replace('{enemyType}', enemyType ?? '?').replace('{map}', mapObj?.id ?? '?').replace('{equipment}', equipment ?? '?');
  const categories = (info.cats ?? []).map(fill).filter(c => !c.includes('?'));
  // A rounded line (Staff) shows what the game actually counts, i.e. the value after rounding.
  const shown = statNumber((info.round != null && unit === 'percent' ? amount * 100 : value) / (info.div ?? 1));
  const shownName = ref => (ref ? game.label(game.get(ref)) || ref.name : null);
  const names = { enemyType: enemyType ? shownName(opt.enemyType) : null, map: mapObj ? shownName(mapObj) : null, equipment: equipment ? shownName(opt.equipment) : null };
  const template = game.loc?.(`${benefitKey}_short`) ?? game.loc?.(benefit.shortDescription) ?? game.loc?.(benefitKey) ?? game.loc?.(benefit.description);
  let text;
  if (template && template.includes('{0}')) {
    text = template.replace('{0}', shown).replace('{1}', names.enemyType ?? names.map ?? names.equipment ?? '?').replace(/\.$/, '');
  } else {
    const label = (info.label ?? benefit.m_Name ?? benefitKey)
      .replace('{enemyType}', names.enemyType ?? '?').replace('{map}', names.map ?? '?').replace('{equipment}', names.equipment ?? '?');
    text = `${info.sign ?? '+'}${shown}${unit === 'percent' ? '%' : unit === 'multiplier' ? 'x' : ''} ${label}`;
  }
  return {
    benefitId: benefit.id ?? opt.benefit?.id ?? '', benefitKey, benefitName: benefit.m_Name ?? '',
    baseValue, value, amount, unit, categories,
    enemyType, map: mapObj?.id ?? null, mapName: names.map, equipment,
    perLevelOf: info.perLevel ? equipment : null, perAchievement: !!info.perAchievement, roundDigits: info.round ?? null,
    permanent, text,
  };
}

/**
 * One entry of `Weapon Inventory` / `Key Items Inventory` -> ArmoryItem.
 *
 * Key items and tiers. A KeyWeaponItem has `permanentOptions` (tier 0) and a list of `upgrades` (the next tiers, each
 * with its own `permanentOptions`, `permanentSkills` and cost). In the save, `currentLevel` of a key item is the tier
 * index: 0 = the base item, k = upgrades[k-1]. Evidence (from the save this was studied on): (1) only the values 0 and
 * 1 occur, with two upgrades in the data; (2) the field is shared with the level of regular items, and a key item has
 * no level; (3) the value 1 is on exactly the two cheapest upgrades (Flame Crosier -> Sacred: 3 Astral Keys, Coimbo
 * Shield -> II: 4 Astral Keys), and tier 2 needs the material Blood Shard, which that save never held.
 * Confidence: high, but it is an inference from the data, not confirmed in game.
 *
 * @param {object} game  indexGame(...)
 * @param {{uid:number,itemID:string,currentLevel:number,isExcellent:boolean,currentBenefits:string[],currentSkills?:string[],slot:number}} raw
 * @param {{warnings?:string[]}} [opts]
 * @returns {ArmoryItem}
 */
export function resolveItem(game, raw, opts = {}) {
  const warn = m => opts.warnings?.push(m);
  const def = game.get(raw.itemID);
  const uid = raw.uid;
  if (!def) {
    warn(`uid ${uid}: unknown item ${raw.itemID} (not in the game data)`);
    return {
      uid, itemId: raw.itemID, name: `? ${raw.itemID}`, baseName: '', key: '', slot: null, slotId: null, isKeyItem: false, tier: null,
      level: raw.currentLevel || 0, excellent: !!raw.isExcellent, equipped: raw.slot === -1, bagSlot: raw.slot === -1 ? null : raw.slot,
      baseStats: [], options: [], stats: [], possibleOptions: [], ambiguous: false, ambiguity: null, resolvedAs: null, optionQuirk: null, skills: [], loadouts: [], unknown: true,
    };
  }
  const isKeyItem = def._class === 'KeyWeaponItem' || Array.isArray(def.upgrades);
  const power = game.get(def.forEquipment);
  const rawLevel = Math.max(0, Math.trunc(Number(raw.currentLevel) || 0));
  const baseName = game.label(def);
  let name = baseName, tier = null, level = rawLevel, excellent = !!raw.isExcellent;
  let permanent = def.permanentOptions ?? [], skillRefs = def.permanentSkills ?? [];

  if (isKeyItem) {
    const ups = def.upgrades ?? [];
    let index = rawLevel;
    if (index > ups.length) { warn(`uid ${uid} ${baseName}: tier ${index} is beyond the game data (max ${ups.length}); using the highest tier`); index = ups.length; }
    const tierName = k => (k === 0 ? baseName : game.loc(ups[k - 1].name) ?? humanize(ups[k - 1].name));
    if (index > 0) {
      const u = ups[index - 1];
      permanent = u.permanentOptions ?? permanent;
      skillRefs = u.permanentSkills ?? skillRefs;
    }
    name = tierName(index);
    const nx = ups[index];
    tier = {
      index, count: ups.length + 1, name, names: [baseName, ...ups.map((_, k) => tierName(k + 1))],
      next: nx ? { name: tierName(index + 1), requirements: (nx.requirements ?? []).map(r => ({ material: r.material ? game.label(game.get(r.material)) || r.material.name : (r.divinityPoints ? 'Divinity Points' : '?'), amount: r.amount })) } : null,
    };
    level = 0; excellent = false;        // key item: fixed values, no level and no Excellent
  }

  const lineOpts = { level, excellent, scaled: !isKeyItem };
  const baseStats = permanent.map(o => makeStatLine(game, o, { ...lineOpts, permanent: true }));

  // Options: the save stores only the ids of the effect types (currentBenefits), without values or parameters. They
  // are matched to possibleOptions by effect id. When an item type has several options with the same effect (Kishar
  // Axe: Electric and Dark) and fewer of them are rolled, the first ones in the list are taken. That is not a guess: the
  // game's own loader does the same (SAME_TYPE_OPTION_RULE), so after a restart the item IS what is resolved here.
  const possible = def.possibleOptions ?? [];
  const rolledCount = new Map();
  for (const id of raw.currentBenefits ?? []) rolledCount.set(id, (rolledCount.get(id) ?? 0) + 1);
  const taken = new Map();
  let ambiguous = false; const ambiguousNames = [];
  const possibleOptions = possible.map(o => {
    const id = o.benefit?.id;
    const have = rolledCount.get(id) ?? 0, used = taken.get(id) ?? 0;
    const rolled = used < have;
    if (rolled) taken.set(id, used + 1);
    return { ...makeStatLine(game, o, lineOpts), rolled };
  });
  for (const [id, have] of rolledCount) {
    const same = possible.filter(o => o.benefit?.id === id);
    if (same.length === 0) warn(`uid ${uid} ${name}: option ${game.get(id)?.m_Name ?? id} does not match the item definition`);
    else if (have > same.length) warn(`uid ${uid} ${name}: option ${game.get(id)?.m_Name ?? id} occurs ${have}x but the definition has ${same.length}`);
    else if (have < same.length) {
      const sig = o => `${o.value}|${o.enemyType?.id ?? ''}|${o.map?.id ?? ''}`;
      if (new Set(same.map(sig)).size > 1) { ambiguous = true; ambiguousNames.push(possibleOptions.filter(l => l.benefitId === id).map(l => l.text).join(' / ')); }
    }
  }
  const options = possibleOptions.filter(l => l.rolled).map(({ rolled, ...l }) => l);
  const skills = [...skillRefs.map(s => s.id), ...(raw.currentSkills ?? [])].filter((v, i, a) => v && a.indexOf(v) === i)
    .map(id => ({ id, name: game.label(game.get(id)) || id }));

  // Game code (WeaponItemInventory.GetLevelRequirement, read directly): levelRequirement + levelRequirementIncreasePerLevel x currentLevel
  // (for a key item currentLevel is its tier). The item's bonuses count only while the equipment level is at least that.
  const requiredEquipmentLevel = (def.levelRequirement ?? 0) + (def.levelRequirementIncreasePerLevel ?? 0) * rawLevel;
  return {
    uid, itemId: def.id, name, baseName, key: def.name ?? '', slot: power?.m_Name ?? def.forEquipment?.name ?? null,
    slotId: power?.id ?? def.forEquipment?.id ?? null, isKeyItem, tier, level, excellent, requiredEquipmentLevel,
    equipped: raw.slot === -1, bagSlot: raw.slot === -1 ? null : raw.slot,
    baseStats, options, stats: [...baseStats, ...options], possibleOptions,
    ambiguous: false, ambiguity: null,
    resolvedAs: ambiguous ? SAME_TYPE_OPTION_RULE : null,
    optionQuirk: ambiguous ? `The game saves options by effect type and reloads the first match (${ambiguousNames.join('; ')}): the later option of such a pair only lasts across a restart when the earlier one was rolled too.` : null,
    skills, loadouts: [],
  };
}

/**
 * Builds a hypothetical item from the game data (for tests and "what if" questions).
 * @param {object} game
 * @param {string} nameOrId   m_Name or id of a WeaponItem / KeyWeaponItem object
 * @param {{level?:number, excellent?:boolean, options?:(number[]|'all'), tier?:number, uid?:number, equipped?:boolean}} [spec]
 *        options = indexes into possibleOptions (or 'all'); tier = tier of a key item
 * @returns {ArmoryItem}
 */
export function makeItem(game, nameOrId, spec = {}) {
  const def = game.get(nameOrId) ?? [...game.all('WeaponItem'), ...game.all('KeyWeaponItem')].find(o => o.m_Name === nameOrId);
  if (!def) throw new Error(`makeItem: no item "${nameOrId}" in the game data`);
  const possible = def.possibleOptions ?? [];
  const idx = spec.options === 'all' ? possible.map((_, i) => i) : spec.options ?? [];
  const isKey = def._class === 'KeyWeaponItem' || Array.isArray(def.upgrades);
  return resolveItem(game, {
    uid: spec.uid ?? -1, itemID: def.id, currentLevel: isKey ? spec.tier ?? 0 : spec.level ?? 0, isExcellent: !!spec.excellent,
    currentBenefits: idx.map(i => possible[i].benefit.id), currentSkills: [], slot: spec.equipped ? -1 : 0,
  });
}

/** Armory slots from the game data (every Power some item exists for), in ARMORY_SLOT_ORDER. */
export function armorySlots(game) {
  const seen = new Map();
  for (const cls of ['WeaponItem', 'KeyWeaponItem']) for (const w of game.all(cls)) {
    const p = game.get(w.forEquipment);
    if (p && !seen.has(p.id)) seen.set(p.id, { id: p.id, name: p.m_Name });
  }
  const rank = n => { const i = ARMORY_SLOT_ORDER.indexOf(n); return i < 0 ? 99 : i; };
  return [...seen.values()].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

const slotRank = it => { const i = ARMORY_SLOT_ORDER.indexOf(it.slot); return i < 0 ? 99 : i; };

/** Items -> { slotName: item } (on a conflict the first one wins). */
export function itemsBySlot(items) {
  const out = {};
  for (const it of items) if (it && it.slot && !(it.slot in out)) out[it.slot] = it;
  return out;
}

/**
 * Reads the player's whole armory from the save.
 * @param {object} game indexGame(...)
 * @param {object} save indexSave(...)
 * @returns {{items:ArmoryItem[], loadouts:Loadout[], equippedUids:number[], slots:{id:string,name:string}[], warnings:string[]}}
 */
export function resolveArmory(game, save) {
  const warnings = [];
  const readList = key => {
    const txt = save.text(key);
    if (!txt) return [];
    try { return JSON.parse(txt).list ?? []; } catch (e) { warnings.push(`${key}: cannot be read (${e.message})`); return []; }
  };
  const items = [...readList('Weapon Inventory'), ...readList('Key Items Inventory')].map(raw => resolveItem(game, raw, { warnings }));
  const byUid = new Map();
  for (const it of items) {
    if (byUid.has(it.uid)) warnings.push(`uid ${it.uid} appears twice in the inventory`);
    byUid.set(it.uid, it);
  }
  for (const it of items) {
    if (!it.slotId || it.requiredEquipmentLevel == null) continue;
    it.equipmentLevel = save.num(it.slotId, 0);
    it.meetsRequirement = it.equipmentLevel >= it.requiredEquipmentLevel;
    if (!it.meetsRequirement) warnings.push(`uid ${it.uid} ${it.name}: needs ${it.slot} level ${fmt(it.requiredEquipmentLevel)} (you have ${fmt(it.equipmentLevel)}); the game ignores its bonuses until then`);
  }

  const equippedUids = items.filter(it => it.equipped).map(it => it.uid);
  const sameSet = (a, b) => a.length === b.length && [...a].sort((x, y) => x - y).join() === [...b].sort((x, y) => x - y).join();

  const makeLoadout = (id, kind, name, index, flag, uidList) => {
    const uids = [], missingUids = [];
    for (const u of uidList) (byUid.has(u) ? uids : missingUids).push(u);
    const its = uids.map(u => byUid.get(u)).sort((a, b) => slotRank(a) - slotRank(b) || a.uid - b.uid);
    const per = new Map();
    for (const it of its) if (it.slot) per.set(it.slot, [...(per.get(it.slot) ?? []), it.uid]);
    const conflicts = [...per].filter(([, u]) => u.length > 1).map(([slot, u]) => ({ slot, uids: u }));
    if (missingUids.length) warnings.push(`${name}: ${missingUids.length} item(s) of this loadout no longer exist (uid ${missingUids.join(', ')})`);
    for (const c of conflicts) warnings.push(`${name}: two items in the ${c.slot} slot (uid ${c.uids.join(', ')})`);
    for (const it of its) it.loadouts.push(id);
    return { id, kind, name, index, flag, uids: its.map(i => i.uid), missingUids, items: its, conflicts, sameAsEquipped: kind !== 'equipped' && sameSet(uids, equippedUids) };
  };
  const parse = value => {
    const s = String(value ?? '');
    const k = s.indexOf('#');
    const list = (k < 0 ? s : s.slice(k + 1)).split(',').map(x => x.trim()).filter(Boolean).map(Number).filter(Number.isFinite);
    return { flag: k < 0 ? null : s.slice(0, k), list };
  };

  const loadouts = [makeLoadout('equipped', 'equipped', 'Currently equipped', null, null, equippedUids)];
  const custom = [];
  for (const key of save.str.keys()) { const m = /^custom_loadout_(\d+)$/.exec(key); if (m) custom.push(+m[1]); }
  const customName = game.loc('armory_loadout_custom_loadout') ?? 'Custom Loadout';
  for (const n of custom.sort((a, b) => a - b)) {
    const { flag, list } = parse(save.text(`custom_loadout_${n}`));
    loadouts.push(makeLoadout(`custom_${n}`, 'custom', save.text(`custom_loadout_name_${n}`) || `${customName} ${n + 1}`, n, flag, list));
  }
  // Auto-loadouts (Idle, Bonus Stage, Chest Hunt...): StringData under the id of the LoadoutType object, "flag#uid,uid,...".
  for (const lt of [...game.all('LoadoutType')].sort((a, b) => (a.sortingOrder ?? 0) - (b.sortingOrder ?? 0))) {
    if (!save.str.has(lt.id)) continue;
    const { flag, list } = parse(save.text(lt.id));
    if (!list.length) continue;
    loadouts.push(makeLoadout(`auto_${lt.id}`, 'auto', game.label(lt), null, flag, list));
  }
  return { items, loadouts, equippedUids, slots: armorySlots(game), warnings };
}

const NEUTRAL = c => (isSumCategory(c) ? 0 : 1);

/** Value of a category in a loadoutBonuses result (1 for multiplied and 0 for summed categories the loadout lacks). */
export const categoryValue = (bonuses, category) => bonuses.categories[category] ?? NEUTRAL(category);

/**
 * Combined bonus of a loadout in every category. Rules (report section 3.2):
 *  - every line enters as a factor (1 + v); lines of one category MULTIPLY, including two lines of a single item;
 *  - five categories ADD UP: critChance, enemySpawn, giantsSpawn, achSoul, rageSouls (SUM_CATEGORIES);
 *  - "per Spellbook level" lines: (1 + v * equipment level), the level from ctx.equipmentLevels[Power name];
 *  - the Staff line "per Achievement unlocked": summed into achSoul; achievementMultiplier is one factor
 *    (1 + v * achievements) PER LINE (game code, SlayerPoints.SoulsBonus: every source is its own entry of the souls
 *    list [read directly]); the sheet uses 1 + sum * achievements, which is the same for a single Staff.
 *  - an item whose equipment level is below its requirement gives nothing (game code, HasRequirements [read directly]):
 *    checked against ctx.equipmentLevels when that has the slot, else against item.meetsRequirement.
 * The game code confirms the multiply / add split: effects stored in a List<double> multiply, plain fields add
 * (critical chance, enemy and giant spawn, Rage Mode Souls).
 * Compat mode (a quirk of the sheet): the bonusCps category skips the whole Spellbook slot (DA!L2 lacks L283 in its product).
 *
 * @param {ArmoryItem[]} items  items of the loadout (one per slot; the function does not enforce that)
 * @param {{equipmentLevels?:Object<string,number>, achievements?:number, compat?:boolean}} [ctx]
 * @param {{compat?:boolean, breakdown?:boolean}} [opts]  breakdown=false skips the per-item breakdown (faster)
 * @returns {LoadoutBonuses}
 */
export function loadoutBonuses(items, ctx = {}, opts = {}) {
  const compat = opts.compat ?? ctx.compat ?? false;
  const wantBreakdown = opts.breakdown !== false;
  const categories = {
    soul: 1, inGame: 1, critical: 1, critChance: 0, giants: 1, enemySpawn: 0, giantsSpawn: 0, achSoul: 0, rageSouls: 0,
    swordDamage: 1, bowDamageGiants: 1, bowDamageSmall: 1, bowSouls: 1, offlineSoul: 1, offlineCoin: 1, bonusCps: 1,
    cpsPerCoin: 1, coinsFromEnemies: 1, coinPickup: 1, windDashSouls: 1, bonusStage: 1, chSouls: 1,
    coinSpawn: 0, arrowSpeed: 0, coimboMax: 0, coimboStep: 0, bowDamageBosses: 1, chCoinTokens: 0,
  };
  const breakdown = wantBreakdown ? {} : null, unmodelled = [], inactive = [];
  const levels = ctx.equipmentLevels ?? {};
  const achievements = ctx.achievements;
  let achFactor = 1;
  for (const item of items) {
    if (!item) continue;
    if (item.requiredEquipmentLevel != null) {
      const have = levels[item.slot];
      const ok = have != null ? have >= item.requiredEquipmentLevel : item.meetsRequirement !== false;
      if (!ok) { inactive.push({ uid: item.uid, item: item.name, slot: item.slot, required: item.requiredEquipmentLevel, level: have ?? item.equipmentLevel ?? 0 }); continue; }
    }
    for (const line of item.stats) {
      if (!line.categories.length) { if (wantBreakdown) unmodelled.push({ uid: item.uid, item: item.name, slot: item.slot, text: line.text }); continue; }
      const effective = line.perLevelOf ? line.amount * (levels[line.perLevelOf] ?? 0) : line.amount;
      for (const c of line.categories) {
        if (compat && c === 'bonusCps' && item.slot === 'Spellbook') continue;
        if (isSumCategory(c)) categories[c] = (categories[c] ?? 0) + effective;
        else categories[c] = (categories[c] ?? 1) * (1 + effective);
        if (c === 'achSoul' && achievements != null) achFactor *= 1 + effective * achievements;
        if (wantBreakdown) (breakdown[c] ??= []).push({ uid: item.uid, item: item.name, slot: item.slot, text: line.text, amount: line.amount, effective });
      }
    }
  }
  const types = {}, maps = {};
  for (const [c, v] of Object.entries(categories)) {
    if (c.startsWith('type:')) types[c.slice(5)] = v;
    else if (c.startsWith('map:')) maps[c.slice(4)] = v;
  }
  return {
    categories, types, maps,
    achievementMultiplier: achievements == null ? null : compat ? 1 + categories.achSoul * achievements : achFactor,
    breakdown, unmodelled, inactive,
  };
}
