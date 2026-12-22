// Quest plan: which quests to do first, where, how long each takes, what it gives and which helpers pay off.
// Pure ES module, no dependencies; runs in the browser and in Node.
//
// WHAT IT ANSWERS
//   questPlan(game, save).next      the short ordered list "do these next, here" (also read by the Start page)
//   .routes                         quests that advance together: one dimension in play, one parking spot offline,
//                                   one trip to the crafting menu
//   .quests                         every open quest with its requirement, places, times, blockers, reward and value
//   .helpers                        Enemy Splitter verdict, kill-progress bonuses, craftable helpers, Temporal Rune
//   .assumptions / .notes / .rules  everything that is not read from the files, and the code rules it rests on
//
// RULES READ FROM THE GAME CODE (GameAssembly.dll 7.4.4; [D] = read directly, the RVA names the method)
//   R1  A quest takes progress only while Quest.CanBeCompleted (0x4131e0): its bundle upgrade is bought
//       (BundleBought 0x413080), EventAvailable (0x413430), goal not reached, not claimed. [D]
//   R2  Event quests: the event must be running and its quest set unlocked. A set is unlocked when its set upgrade is
//       bought and the PREVIOUS set is finished, i.e. every quest of the lower tier is claimed
//       (EventQuestSet.get_Unlocked 0x3c2c30). [D] The set upgrade itself is not mapped here (see notes).
//   R3  Kill quests (QuestManager.EnemySlayed 0x3ce720): a kill counts for a quest that names an enemy when that enemy
//       is the slain one or an EARLIER evolution of it (EnemyFromSameStageOrBelow 0x3ce660 walks evolutionBackward
//       from the slain enemy). So later evolutions keep counting; a quest that names a later form needs that form. [D]
//   R4  Progress per kill = KillProgress(amount, plain) (0x3cf810): plain ? amount
//       : questProgressPerKill x amount x (Enemy Splitter bought ? max(1, its value = 2) : 1), with
//       questProgressPerKill = 1 + the sum of every active "Increase Quest Progress Per Kill" source. [D]
//       plain = the kill was made while the game was closed, OR the quest belongs to a map event, OR to a collab. So
//       Enemy Splitter, Collateral, Edible Zynium and the quest staffs do nothing offline and nothing for event quests.
//       (Rage and Wind Dash kill quests: plain only for event quests; they never count offline.) [D]
//   R5  Offline kills call EnemySlayed with cause = None and wasIdle = true (PlayerInventory.CalculateIdleGains
//       0x30cd90, call at 0x30db5a). So offline kills count for kill / type / Giant / flyer / location quests, never for
//       arrow quests (cause must be BowKilled), Rage quests or Wind Dash quests. Offline criticals are sent to
//       "Do Criticals" and offline shinies to "Kill Shiny Enemies" (0x30deba, 0x30defe). [D]
//   R6  Every other quest type goes through QuestManager.AddProgress(type, progress, boosted) (0x3ccf60): an event quest
//       gets the plain amount, a collab quest 1, a regular quest the boosted amount when one is passed. [D]
//   R7  Crafting ANY temporary item adds 1 to "Craft Temporary Items" quests, whatever the item does
//       (TemporaryCraftableItem.Craft 0x416c50, AddProgress at 0x4173d7). A timed item ADDS its duration
//       (x the duration bonuses) to the time it has left, so the same item can be crafted several times in a row.
//       An item with the effect "Get Offline Rewards" (Temporal Rune) pays value x 3600 seconds of offline rewards at
//       once (ApplyIdleRewards), which runs the same offline kill routine as R5. [D]
//   R8  Every Armory item you receive progresses "Find Armory Items" (code_secrets.md, armory section). [D]
//   R9  Enemy Splitter is an Upgrade of Time: activating it needs 5 spendable Ultra Slayer Points, which stay reserved
//       while it is on; switching it off is free (code_formulas.md, "Upgrades of Time"). It costs no Divinity Points.
//       The only route to Divinity Points is an Ultra Reset, needed when the 5 USP sit in the stones. [D]
//
// WHERE THE RATES COME FROM (nothing is re-derived here)
//   kills per second by enemy and dimension   engine/income.js expectedSoulsPerSecond (spawn rules from the code, the
//                                             player's habits from the save; Rage kills are spread like normal kills)
//   offline kills by enemy and dimension      engine/mechanics.js offlineGuide (seconds per kill, Giant share, the
//                                             damage gate per enemy)
//   Rage / Boost / Random Box / minigame rates engine/income.js model.derived and resolveActivity
//   value of an evolution                      engine/armoryPlan.js dimensionOutlook().drivers (best owned set per
//                                             dimension re-scored with that evolution alone)
//   value of any other upgrade                 engine/advisor.js evaluatePurchase (whole income model re-evaluated)
//   what the 5 USP of Enemy Splitter are worth engine/stones.js planSpend
//   states, costs, requirements, materials     state/progress.js
//
// HOW QUESTS ARE RANKED
//   worth  = souls gain + coinWeight x coin gain (fractions of income; an evolution counts by how much it lifts your
//            BEST dimension for Rage / active play / offline, weighted by your income mix)
//   effort = the cheapest of: crafting actions, active play time, offlineHourCost x offline time, and (when
//            useTemporalRunes is on) the Temporal Runes you can craft now, planned by planBursts
//   score  = worth per hour of effort; a quest that gates others gets the best worth / (its effort + theirs) it leads to
//   next   = ready to claim, then quick wins (effort <= quickWinSeconds), then by score, then shortest first
// Every number that is not in the files is in DEFAULT_ASSUMPTIONS and can be overridden through opts.assumptions.

import { fmt } from '../core/game.js';
import { quests as readQuests, dimensions as readDimensions, upgrades as readUpgrades, crafting as readCrafting, divinities as readDivinities } from '../state/progress.js';
import { buildIncomeModel, resolveActivity, expectedSoulsPerSecond, movement, loadoutModel, COIN_PATTERN_GAP } from './income.js';
import { offlineGuide, dropGuide } from './mechanics.js';
import { buildPlan, dimensionOutlook } from './armoryPlan.js';
import { evaluatePurchase, ADVISOR_DEFAULTS } from './advisor.js';
import { resolveStones, buildStoneModel, assumptionsFromSave, planSpend, sharesFromIncome, incomeAdapterFrom } from './stones.js';
import { evaluateDivinitySet } from './divinities.js';

// ───────────────────────────── constants ─────────────────────────────

/** UpgradeOfTime "Enemy Splitter" (5 USP). Its wrapped Upgrade carries the multiplier (2 in 7.4.4). */
export const ENEMY_SPLITTER_ID = '48o7u52lmscrl0wfna1c';

/** Effect type keys (NewBenefit.description) this module reads. */
export const EFFECT = Object.freeze({
  perKill: 'benefit_increase_quest_progress_per_kill',
  perBox: 'benefit_increase_random_box_quests_progress',
  perCollectable: 'benefit_increase_collectables_progress',
  itemDuration: 'benefit_increase_craftable_temporary_items_duration',
  giantSpawn: 'benefit_increase_giants_spawn_rate',
  offlineRewards: 'benefit_get_offline_rewards',
  evolution: 'benefit_increase_enemy_level',
  bundle: 'benefit_increase_quests_level',
});

/** Temporary item "Rage Pill": no structured effect in the data; its text reads "Instantly recharge the Rage Mode." */
export const RAGE_PILL_NAME = 'Rage Pill';

/** Quest types (QuestType.m_Name) by how they are counted. */
const TYPE = Object.freeze({
  kill: 'Kill Enemies', killArrows: 'Kill Enemies With Arrows', killCharacter: 'Kill Enemies With Character', killType: 'Kill Enemies Of Type',
  killFlyers: 'Kill Flyers', killGiants: 'Kill Giants', killRage: 'Kill Enemies With Rage Mode', killTypeRage: 'Kill Enemies Of Type With Rage Mode',
  killWindDash: 'Wind Dash Kills', killInMap: 'Kill Enemies In Location', killInMapWindDash: 'Kill Enemies In Location With Wind Dash', killShiny: 'Kill Shiny Enemies',
  useRage: 'Use Rage Mode', boost: 'Boost', crits: 'Do Criticals', boxes: 'Hit Random Boxes', silverBoxes: 'Hit Random Silver Boxes', goldenBoxes: 'Hit Random Golden Boxes',
  boxCoins: 'Get Coins From Random Box', coins: 'Pick Up Coins', gems: 'Pick Up Gemstones', rubies: 'Pick Up Rubies', sapphires: 'Pick Up Sapphires', emeralds: 'Pick Up Emeralds',
  diamonds: 'Pick Up Diamonds', zyniums: 'Pick Up Zyniums', chests: 'Chest Hunt Chests', climbs: 'Complete Ascending Heights', grapple: 'Complete Grapple Runs',
  craft: 'Craft Temporary Items', armory: 'Find Armory Items',
});
const GEM_OF_TYPE = Object.freeze({ [TYPE.rubies]: 'Ruby', [TYPE.sapphires]: 'Sapphire', [TYPE.emeralds]: 'Emerald', [TYPE.diamonds]: 'Diamond', [TYPE.zyniums]: 'Zynium' });
/** Kill quest types that take the per-kill bonuses in play (all of them; listed so a new type is not boosted by accident). */
const KILL_TYPES = new Set([TYPE.kill, TYPE.killArrows, TYPE.killCharacter, TYPE.killType, TYPE.killFlyers, TYPE.killGiants, TYPE.killRage, TYPE.killTypeRage, TYPE.killWindDash, TYPE.killInMap, TYPE.killInMapWindDash, TYPE.killShiny]);
/** Kill quest types that also count while the game is closed (rule R5). */
const OFFLINE_KILL_TYPES = new Set([TYPE.kill, TYPE.killCharacter, TYPE.killType, TYPE.killFlyers, TYPE.killGiants, TYPE.killInMap, TYPE.killShiny]);

/** The code rules above as data, for a screen. conf: 'D' read directly. */
export const RULES = Object.freeze([
  { id: 'R3', conf: 'D', text: 'A kill counts for a quest that names an enemy when you kill that enemy or any later evolution of it. A quest that names a later evolution needs that evolution to spawn.' },
  { id: 'R4', conf: 'D', text: 'In play a kill adds 1 + your "quest progress per kill" bonuses, and Enemy Splitter doubles the total. Offline kills and event quests always add 1 per kill: no bonus applies to them.' },
  { id: 'R5', conf: 'D', text: 'Kills made while the game is closed count for kill, Giant, element, flyer and location quests, and offline criticals count for critical-hit quests. Arrow, Rage and Wind Dash quests only move in play.' },
  { id: 'R2', conf: 'D', text: 'Event quests come in tiers: a tier opens when every quest of the tier below is claimed.' },
  { id: 'R7', conf: 'D', text: 'Crafting any temporary item counts for "Craft Temporary Items" quests. Crafting a timed item again adds to its time left. A Temporal Rune pays 12 hours of offline rewards at once, quest kills included.' },
  { id: 'R8', conf: 'D', text: 'Every Armory item you receive counts for "Find Armory Items" quests, including items from crafted chests.' },
  { id: 'R9', conf: 'D', text: 'Enemy Splitter is an Upgrade of Time: it keeps 5 Ultra Slayer Points reserved while it is on and switching it off is free. It does not cost Divinity Points.' },
]);

/**
 * Everything that is not in the game files or the save. Override any of them with opts.assumptions.
 * The texts are in ASSUMPTION_INFO.
 */
export const DEFAULT_ASSUMPTIONS = Object.freeze({
  offlineHourCost: 0.25,       // effort of one hour parked offline, in hours of play [judgement: it costs no attention, but it takes the parking spot]
  quickWinSeconds: 900,        // a quest that needs at most this much effort is listed first [judgement]
  craftSeconds: 10,            // seconds of attention per crafting action [guess]
  coinWeight: ADVISOR_DEFAULTS?.coinWeight ?? 0.25,   // worth of +1% coins in % souls (advisor.js 'balanced' goal)
  purposeWeights: null,        // { rage, active, offline } for evolution values; null = from the income mix (stones.js sharesFromIncome)
  routeShare: 0.5,             // a quest joins another quest's route when its rate there is at least this share of its best rate [judgement]
  offlineSessionHours: 8,      // length of one stretch with the game closed, used to compare parking spots [guess]
  focused: true,               // Boost / Rage / Ascending Heights quests: you use every cooldown and take every item while you work on them
  useTemporalRunes: true,      // Temporal Runes you can craft now count as a way to finish offline-capable quests at once (rule R7)
});
export const ASSUMPTION_INFO = Object.freeze({
  offlineHourCost: 'How much one hour parked offline "costs" compared with one hour of play when quests are ranked. 0.25 = offline progress is four times cheaper than play.',
  quickWinSeconds: 'Quests that need no more effort than this (seconds) are listed first as quick wins.',
  craftSeconds: 'Seconds one crafting action takes you.',
  coinWeight: 'How much +1% coin income counts next to +1% souls when rewards are compared (the advisor\'s "balanced" weight).',
  purposeWeights: 'How Rage, active play and offline count when an enemy evolution is valued. Empty = your own income mix from the income model.',
  routeShare: 'A quest is grouped into another quest\'s dimension when it advances there at least this fast, relative to its best place.',
  offlineSessionHours: 'Length of one stretch with the game closed, used to compare parking spots.',
  focused: 'Boost, Rage Mode and Ascending Heights quests are timed as if you use every cooldown and take every item while working on them. Off = your lifetime habits.',
  useTemporalRunes: 'Count the Temporal Runes you can craft now as a way to finish quests: one rune is 12 hours of offline kills at once. Off = runes are only mentioned as a helper.',
});

/** Confidence of a time estimate, weakest last. */
export const CONFIDENCE = Object.freeze({
  code: 'Counted from the game code and your materials: exact.',
  model: 'Spawn rules from the game code, your kill habits from the save: within about a factor of 1.5.',
  rough: 'Based on habits the save cannot show (how often you use an ability or take an item): order of magnitude.',
  unknown: 'No rate in the model for this quest type.',
});
const CONF_ORDER = ['code', 'model', 'rough', 'unknown'];
const weaker = (a, b) => CONF_ORDER[Math.max(CONF_ORDER.indexOf(a), CONF_ORDER.indexOf(b))];

// ───────────────────────────── small helpers ─────────────────────────────

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const clamp01 = x => Math.min(1, Math.max(0, x));
const sum = (list, f = x => x) => list.reduce((s, x) => s + f(x), 0);
const maxBy = (list, f) => list.reduce((best, x) => (best == null || f(x) > f(best) ? x : best), null);
const pc = (x, digits = 1) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(Math.abs(x) < 0.0995 ? digits : Math.min(digits, 1))}%`;
const times = x => `x${x >= 10 ? x.toFixed(1) : x.toFixed(2)}`;
const plural = (n, one, many = `${one}s`) => `${fmt(n)} ${n === 1 ? one : many}`;
const joinNames = (names, limit = 3) => (names.length <= limit ? names.join(', ') : `${names.slice(0, limit).join(', ')} and ${names.length - limit} more`);

/** Duration in words: 5400 -> "1 h 30 min". null / Infinity -> "unknown". */
export function formatDuration(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return 'unknown';
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return s <= 0 ? 'now' : `${s} s`;
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.round((s % 3600) / 60);
  // far out of reach (an account that barely started, a price many orders of magnitude away): years, never a raw number
  if (d >= 365) return d >= 36500 ? 'more than 100 years' : `over ${Math.floor(d / 365)} ${d >= 730 ? 'years' : 'year'}`;
  if (d) return h ? `${d} d ${h} h` : `${d} d`;
  if (h) return m && h < 20 ? `${h} h ${m === 60 ? 59 : m} min` : `${h} h`;
  return `${Math.max(1, Math.round(s / 60))} min`;
}

// ───────────────────────────── pure core: time, crafts, mode, chain, order, routes, Enemy Splitter ─────────────────────────────
// These functions take plain objects, so they can be tested without the game data.

/**
 * Real time needed for `baseSeconds` of work when timed boosts are available. A boost multiplies progress by
 * `factor` for `seconds`; boosts are used one after another, strongest first (boosts of different kinds that run
 * together are not multiplied here, so the result is a little pessimistic).
 * @param {number} baseSeconds  @param {{factor:number, seconds:number}[]} boosts
 * @returns {{seconds:number, saved:number, used:object[]}} used = the boosts that were started, in order
 */
export function timeWithBoosts(baseSeconds, boosts) {
  let left = Math.max(0, baseSeconds), real = 0;
  const used = [];
  for (const b of [...boosts].filter(x => x.factor > 1 && x.seconds > 0).sort((x, y) => y.factor - x.factor)) {
    if (left <= 0) break;
    used.push(b);
    const covers = b.seconds * b.factor;
    if (covers >= left) { real += left / b.factor; left = 0; } else { real += b.seconds; left -= covers; }
  }
  real += left;
  return { seconds: real, saved: Math.max(0, baseSeconds - real), used };
}

/**
 * How many times each item can be crafted from one shared stock, taking the items in the given order (first = most
 * wanted). `cap` limits an item.
 * @param {{id:string, requirements:{id:string, need:number}[], cap?:number}[]} items  @param {Object<string,number>} stock
 * @returns {{crafts:Object<string,number>, stock:Object<string,number>, limitedBy:Object<string,string|null>}}
 */
export function allocateCrafts(items, stock) {
  const left = { ...stock }, crafts = {}, limitedBy = {};
  for (const it of items) {
    let n = it.cap ?? Infinity, by = null;
    for (const r of it.requirements) {
      if (!(r.need > 0)) continue;
      const can = Math.floor((left[r.id] ?? 0) / r.need);
      if (can < n) { n = can; by = r.id; }
    }
    if (!Number.isFinite(n)) n = 0;
    crafts[it.id] = n; limitedBy[it.id] = by;
    for (const r of it.requirements) if (r.need > 0) left[r.id] = (left[r.id] ?? 0) - n * r.need;
  }
  return { crafts, stock: left, limitedBy };
}

/**
 * The cheapest way to finish one quest.
 * @param {{left:number, state:string, places?:{whereId:string, where:string, active?:number, offline?:number}[],
 *          instant?:{crafts:number, perCraft:number}|null,
 *          burst?:{crafts:number, seconds:number, whereId:string, where:string, name?:string}|null}} q
 *        rates are progress per second; burst = an item that pays `seconds` of offline progress at once at one
 *        place, `crafts` of them set aside for this quest (planBursts)
 * @param {object} [a] assumptions
 * @returns {{mode:'ready'|'craft'|'active'|'offline'|'rune'|'unknown', whereId:string|null, where:string|null, effortSeconds:number|null,
 *            activeSeconds:number|null, activeWhereId:string|null, activeWhere:string|null,
 *            offlineSeconds:number|null, offlineWhereId:string|null, offlineWhere:string|null,
 *            crafts:number, craftSeconds:number|null, leftAfterCrafts:number}}
 *   crafts = crafting actions used (they come first when they finish the quest or shorten it);
 *   activeSeconds / offlineSeconds = time for what is left after those crafts, at the best place for each;
 *   mode 'rune' = finished by `runes` bursts at whereId (offlineSeconds then is the time parked there without them).
 */
export function chooseMode(q, a = DEFAULT_ASSUMPTIONS) {
  const out = { mode: 'unknown', whereId: null, where: null, effortSeconds: null, activeSeconds: null, activeWhereId: null, activeWhere: null,
    offlineSeconds: null, offlineWhereId: null, offlineWhere: null, crafts: 0, craftSeconds: null, leftAfterCrafts: Math.max(0, q.left ?? 0), runes: 0 };
  if (q.state === 'ready' || !(q.left > 0)) return { ...out, mode: 'ready', effortSeconds: 0, leftAfterCrafts: 0 };
  let left = q.left;
  if (q.instant && q.instant.crafts > 0 && q.instant.perCraft > 0) {
    out.crafts = Math.min(q.instant.crafts, Math.ceil(left / q.instant.perCraft));
    out.craftSeconds = out.crafts * a.craftSeconds;
    left = Math.max(0, left - out.crafts * q.instant.perCraft);
    out.leftAfterCrafts = left;
  }
  const places = q.places ?? [];
  const act = maxBy(places.filter(p => p.active > 0), p => p.active), off = maxBy(places.filter(p => p.offline > 0), p => p.offline);
  if (act) { out.activeSeconds = left / act.active; out.activeWhereId = act.whereId; out.activeWhere = act.where; }
  if (off) { out.offlineSeconds = left / off.offline; out.offlineWhereId = off.whereId; out.offlineWhere = off.where; }
  const craft = out.craftSeconds ?? 0;
  if (left <= 0) return { ...out, mode: 'craft', whereId: 'craft', where: 'Crafting menu', effortSeconds: craft, activeSeconds: act ? 0 : null, offlineSeconds: off ? 0 : null };
  const effActive = act ? out.activeSeconds : Infinity, effOffline = off ? a.offlineHourCost * out.offlineSeconds : Infinity;
  if (!act && !off) return out;                                   // crafts shorten it, but nothing known finishes it
  const spot = q.burst && q.burst.crafts > 0 && q.burst.seconds > 0 ? places.find(p => p.whereId === q.burst.whereId && p.offline > 0) : null;
  if (spot) {
    const runes = Math.ceil(left / (spot.offline * q.burst.seconds)), effRune = runes * a.craftSeconds;
    if (runes <= q.burst.crafts && effRune <= Math.min(effActive, effOffline)) {
      return { ...out, mode: 'rune', whereId: spot.whereId, where: spot.where, runes, effortSeconds: craft + effRune, offlineSeconds: left / spot.offline, offlineWhereId: spot.whereId, offlineWhere: spot.where };
    }
  }
  if (effOffline < effActive) return { ...out, mode: 'offline', whereId: off.whereId, where: off.where, effortSeconds: craft + effOffline };
  return { ...out, mode: 'active', whereId: act.whereId, where: act.where, effortSeconds: craft + effActive };
}

/**
 * Where to use items that pay `burstSeconds` of offline progress at once (Temporal Runes), `crafts` of them.
 * Greedy: the (place, number of runes) with the most score finished per rune first; runes at one place add up, and
 * one rune serves every quest that moves offline there. A rune is only planned where it finishes at least one quest
 * with a score above zero.
 * @param {{id:string, name?:string, state:string, left:number, score?:number, places?:object[]}[]} quests
 * @returns {{assigned:Map<string,{whereId:string, where:string, runes:number}>, steps:{whereId:string, where:string, runes:number, total:number, finishes:string[]}[], used:number}}
 *          assigned[id].runes = runes at that place by the time the quest is finished
 */
export function planBursts(quests, crafts, burstSeconds) {
  const EPS = 1e-9, assigned = new Map(), steps = [], usedAt = new Map();
  let left = Math.max(0, Math.floor(crafts || 0));
  const pool = new Map(quests.filter(q => q.state === 'doable' && q.left > 0 && (q.chosen?.leftAfterCrafts ?? q.left) > 0).map(q => [q.id, q]));
  const need = (q, whereId) => { const r = (q.places ?? []).find(p => p.whereId === whereId)?.offline ?? 0; return r > 0 ? Math.ceil((q.chosen?.leftAfterCrafts ?? q.left) / (r * burstSeconds)) : Infinity; };
  while (left > 0 && burstSeconds > 0) {
    const spots = new Map();
    for (const q of pool.values()) for (const p of q.places ?? []) if (p.offline > 0 && p.whereId !== 'anywhere') spots.set(p.whereId, p.where);
    let best = null;
    for (const [whereId, where] of spots) {
      const have = usedAt.get(whereId) ?? 0;
      for (let n = 1; n <= left; n++) {
        const finishes = [...pool.values()].filter(q => need(q, whereId) <= have + n);
        if (!finishes.some(q => (q.score ?? 0) > 0)) continue;
        const value = sum(finishes, q => Math.max(q.score ?? 0, EPS)), cand = { whereId, where, runes: n, total: have + n, finishes, ratio: value / n };
        if (!best || cand.ratio > best.ratio * (1 + 1e-12) || (Math.abs(cand.ratio - best.ratio) <= best.ratio * 1e-12 && (finishes.length > best.finishes.length || (finishes.length === best.finishes.length && n < best.runes)))) best = cand;
      }
    }
    if (!best) break;
    usedAt.set(best.whereId, best.total); left -= best.runes;
    for (const q of best.finishes) { assigned.set(q.id, { whereId: best.whereId, where: best.where, runes: need(q, best.whereId) }); pool.delete(q.id); }
    steps.push({ whereId: best.whereId, where: best.where, runes: best.runes, total: best.total, finishes: best.finishes.map(q => q.id) });
  }
  return { assigned, steps, used: Math.max(0, Math.floor(crafts || 0)) - left };
}

/**
 * Score of every quest: worth per hour of effort, where a quest that gates others takes the best ratio it leads to
 * (its own effort plus the effort of every quest on the way). Other prerequisites of a quest further down the chain
 * are not added, so a chain score is optimistic.
 * @param {{id:string, worth:number, effortSeconds:number|null, requires?:string[]}[]} quests
 * @param {object} [a]
 * @returns {Map<string,{score:number, own:number, via:string|null, pathSeconds:number|null, steps:number, path:string[]}>}
 *          score / own in worth per hour; via = the quest whose reward gives the score (null = itself or nothing)
 */
export function chainScores(quests, a = DEFAULT_ASSUMPTIONS) {
  const byId = new Map(quests.map(q => [q.id, q])), children = new Map();
  for (const q of quests) for (const p of q.requires ?? []) if (byId.has(p)) (children.get(p) ?? children.set(p, []).get(p)).push(q.id);
  const effort = q => (q.effortSeconds == null || !Number.isFinite(q.effortSeconds) ? null : Math.max(q.effortSeconds, a.craftSeconds));
  const out = new Map();
  for (const q of quests) {
    const e0 = effort(q), own = e0 != null && q.worth > 0 ? q.worth / e0 * 3600 : 0;
    let best = { score: own, own, via: null, pathSeconds: e0, steps: 0, path: [q.id] };
    const walk = (id, seconds, path) => {
      for (const c of children.get(id) ?? []) {
        if (path.includes(c)) continue;
        const cq = byId.get(c), ce = effort(cq);
        if (ce == null) continue;
        const total = seconds + ce, next = [...path, c];
        if (cq.worth > 0 && cq.worth / total * 3600 > best.score) best = { score: cq.worth / total * 3600, own, via: c, pathSeconds: total, steps: next.length - 1, path: next };
        walk(c, total, next);
      }
    };
    if (e0 != null) walk(q.id, e0, [q.id]);
    out.set(q.id, best);
  }
  return out;
}

/**
 * The order of the "do these next" list: ready to claim, then quick wins, then by score; ties go to the shorter one.
 * Quests that are blocked, or whose effort is unknown, are left out.
 * @param {{id:string, name?:string, state:string, score:number, effortSeconds:number|null}[]} quests
 * @returns {string[]} quest ids, best first
 */
export function orderNext(quests, a = DEFAULT_ASSUMPTIONS, limit = 8) {
  const group = q => (q.state === 'ready' ? 0 : q.effortSeconds <= a.quickWinSeconds ? 1 : 2);
  return quests.filter(q => (q.state === 'ready' || q.state === 'doable') && q.effortSeconds != null && Number.isFinite(q.effortSeconds))
    .sort((x, y) => group(x) - group(y) || (y.score ?? 0) - (x.score ?? 0) || x.effortSeconds - y.effortSeconds || String(x.name ?? x.id).localeCompare(String(y.name ?? y.id), 'en'))
    .slice(0, limit).map(q => q.id);
}

/**
 * Groups quests that advance together.
 *   active routes   one dimension each. Greedy: the dimension that takes the most still-ungrouped quests (each at no
 *                   less than routeShare of its best rate) first; ties go to the higher total score.
 *   offline routes  one parking spot each, ranked by how much of the quests one offline session finishes
 *                   (score-weighted first, plain share second).
 *   craft route     every quest finished from the crafting menu.
 * Quests marked `anywhere` (counters that move wherever you play) ride along as `riders`. Quests finished by a
 * Temporal Rune (mode 'rune') are left out of the offline routes.
 * @param {{id:string, name:string, left:number, state:string, score?:number, anywhere?:boolean, places?:object[], chosen:object}[]} quests
 *        chosen = chooseMode(q)
 * @returns {{id:string, mode:'craft'|'active'|'offline', whereId:string, where:string, quests:{id:string,name:string,seconds:number,share?:number}[],
 *            riders:{id:string,name:string,seconds:number}[], seconds:number, firstSeconds:number, score:number}[]}
 */
export function buildRoutes(quests, a = DEFAULT_ASSUMPTIONS) {
  const open = quests.filter(q => q.state === 'doable' && q.left > 0), routes = [];
  const leftOf = q => q.chosen?.leftAfterCrafts ?? q.left;
  // a counter that moves "anywhere" has one place with whereId 'anywhere'
  const rateAt = (q, whereId, key) => ((q.places ?? []).find(p => p.whereId === whereId) ?? (q.places ?? []).find(p => p.whereId === 'anywhere'))?.[key] ?? 0;
  const bestRate = (q, key) => Math.max(0, ...(q.places ?? []).map(p => p[key] ?? 0));
  const member = (q, whereId, key) => ({ id: q.id, name: q.name, seconds: leftOf(q) / rateAt(q, whereId, key) });
  const finish = (r, key) => {
    r.quests.sort((x, y) => x.seconds - y.seconds);
    r.riders = open.filter(q => q.anywhere && q.chosen?.mode !== 'craft' && q.chosen?.mode !== 'rune' && rateAt(q, r.whereId, key) > 0 && leftOf(q) > 0).map(q => member(q, r.whereId, key)).sort((x, y) => x.seconds - y.seconds);
    r.seconds = Math.max(...r.quests.map(x => x.seconds)); r.firstSeconds = Math.min(...r.quests.map(x => x.seconds));
    return r;
  };
  // crafting menu
  const crafted = open.filter(q => q.chosen?.mode === 'craft');
  if (crafted.length) routes.push({ id: 'craft', mode: 'craft', whereId: 'craft', where: 'Crafting menu', quests: crafted.map(q => ({ id: q.id, name: q.name, seconds: q.chosen.craftSeconds ?? 0, crafts: q.chosen.crafts })),
    riders: [], seconds: Math.max(...crafted.map(q => q.chosen.craftSeconds ?? 0)), firstSeconds: Math.min(...crafted.map(q => q.chosen.craftSeconds ?? 0)), score: sum(crafted, q => q.score ?? 0) });
  // active play: greedy grouping by dimension
  let pool = open.filter(q => q.chosen?.mode === 'active' && !q.anywhere);
  while (pool.length) {
    const candidates = new Map();
    for (const q of pool) for (const p of q.places ?? []) if (p.active > 0 && !candidates.has(p.whereId)) candidates.set(p.whereId, p.where);
    let best = null;
    for (const [whereId, where] of candidates) {
      const members = pool.filter(q => rateAt(q, whereId, 'active') > 0 && rateAt(q, whereId, 'active') >= a.routeShare * bestRate(q, 'active'));
      const cand = { whereId, where, members, score: sum(members, q => q.score ?? 0), seconds: Math.max(0, ...members.map(q => leftOf(q) / rateAt(q, whereId, 'active'))) };
      if (!best || cand.members.length > best.members.length || (cand.members.length === best.members.length && (cand.score > best.score || (cand.score === best.score && cand.seconds < best.seconds)))) best = cand;
    }
    if (!best || !best.members.length) break;
    routes.push(finish({ id: `active:${best.whereId}`, mode: 'active', whereId: best.whereId, where: best.where, quests: best.members.map(q => member(q, best.whereId, 'active')), score: best.score }, 'active'));
    const taken = new Set(best.members.map(q => q.id));
    pool = pool.filter(q => !taken.has(q.id));
  }
  // offline: every parking spot, best first
  const session = a.offlineSessionHours * 3600, spots = new Map();
  for (const q of open) if (!q.anywhere && q.chosen?.mode !== 'craft' && q.chosen?.mode !== 'rune') for (const p of q.places ?? []) if (p.offline > 0) (spots.get(p.whereId) ?? spots.set(p.whereId, { where: p.where, members: [] }).get(p.whereId)).members.push(q);
  const offline = [...spots].map(([whereId, s]) => {
    const list = s.members.map(q => ({ ...member(q, whereId, 'offline'), q }));
    for (const m of list) m.share = Math.min(1, session / m.seconds);
    return finish({ id: `offline:${whereId}`, mode: 'offline', whereId, where: s.where, quests: list.map(({ q, ...m }) => m), score: sum(list, m => m.share * (m.q.score ?? 0)), coverage: sum(list, m => m.share) }, 'offline');
  }).sort((x, y) => y.score - x.score || y.coverage - x.coverage || x.seconds - y.seconds);
  return [...routes, ...offline];
}

/**
 * Is Enemy Splitter worth its 5 reserved USP right now?
 * It doubles in-play kill progress of regular quests (rule R4), so the farming time of the kill quests you do in play
 * halves. Its price is what the reserved USP would add in the stones (stonesGain, a fraction of souls income), paid for
 * as long as it stays on. Both sides are put in seconds: time saved against (stonesGain x time it stays on), which
 * treats an hour of farming saved like an hour of souls income. Kill quests that share a dimension are farmed
 * together, so each dimension counts once, by its longest quest.
 * @param {{active:boolean, multiplier:number, uspCost:number, spendable:number, stonesGain:number|null}} s
 * @param {{id:string, state:string, splitter?:boolean, chosen:object}[]} quests
 * @returns {{verdict:'keepOn'|'switchOn'|'switchOnNeedsUsp'|'switchOff'|'leaveOff', paysOff:boolean, affected:string[],
 *            farmingSecondsOn:number, farmingSecondsOff:number, savedSeconds:number, costSeconds:number}}
 */
export function splitterVerdict(s, quests) {
  const m = Math.max(1, s.multiplier || 1);
  const affected = quests.filter(q => q.state === 'doable' && q.splitter && q.chosen?.mode === 'active' && q.chosen.activeSeconds > 0);
  const perPlace = new Map();
  for (const q of affected) perPlace.set(q.chosen.activeWhereId, Math.max(perPlace.get(q.chosen.activeWhereId) ?? 0, q.chosen.activeSeconds));
  const now = sum([...perPlace.values()]);
  const on = s.active ? now : now / m, off = s.active ? now * m : now;
  const saved = off - on, cost = (s.stonesGain ?? 0) * on, paysOff = affected.length > 0 && m > 1 && saved > cost;
  const verdict = paysOff ? (s.active ? 'keepOn' : s.spendable >= s.uspCost ? 'switchOn' : 'switchOnNeedsUsp') : s.active ? 'switchOff' : 'leaveOff';
  return { verdict, paysOff, affected: affected.map(q => q.id), farmingSecondsOn: on, farmingSecondsOff: off, savedSeconds: saved, costSeconds: cost };
}

// ───────────────────────────── game index ─────────────────────────────

const INDEX = new WeakMap();
function gameIndex(game) {
  let ix = INDEX.get(game);
  if (ix) return ix;
  const keyOf = ref => { const b = ref ? game.get(ref) : null; return b ? b.description || b.name || null : null; };
  const enemies = new Map(game.all('Enemy').map(e => [e.id, e]));
  /** The enemy and every earlier evolution of it, itself first. */
  const ancestors = id => {
    const out = [];
    for (let e = enemies.get(id); e && !out.includes(e.id); e = e.evolutionBackward ? enemies.get(e.evolutionBackward.id) : null) out.push(e.id);
    return out;
  };
  const baseOf = id => { const a = ancestors(id); return a[a.length - 1] ?? id; };
  // permanent carriers of the "+ per unit" quest bonuses and of the temporary-item duration bonus
  const wanted = new Set([EFFECT.perKill, EFFECT.perBox, EFFECT.perCollectable, EFFECT.itemDuration]);
  const sources = {};
  for (const cls of ['Upgrade', 'AscensionSkill', 'Divinity', 'PermanentCraftableItem']) for (const o of game.all(cls)) {
    const k = keyOf(o.newBenefit?.benefit);
    if (wanted.has(k)) (sources[k] ??= []).push({ id: o.id, cls, name: game.label(o), value: num(o.newBenefit.value) });
  }
  const uot = game.get(ENEMY_SPLITTER_ID) ?? game.all('UpgradeOfTime').find(u => u.m_Name === 'Enemy Splitter') ?? null;
  const splitterUpgrade = uot?.upgrade ? game.get(uot.upgrade) : null;
  ix = {
    keyOf, enemies, ancestors, baseOf, sources,
    splitter: uot ? { id: uot.id, name: game.label(splitterUpgrade ?? uot), uspCost: num(uot.uspCost), multiplier: Math.max(1, Math.trunc(num(splitterUpgrade?.newBenefit?.value) || 1)) } : null,
    lootBoxes: new Map(game.all('LootBox').map(l => [l.m_Name, l])),
    quests: new Map(game.all('Quest').map(q => [q.id, q])),
  };
  INDEX.set(game, ix);
  return ix;
}

// ───────────────────────────── facts: what the other modules say about this save ─────────────────────────────

/** Runs fn; on failure adds a note and returns the fallback, so one broken source does not take the plan down. */
function safe(notes, what, fn, fallback) {
  try { return fn(); } catch (e) { notes.push(`${what} could not be read (${e?.message ?? e}); the plan goes on without it.`); return fallback; }
}

/** 1 + the sum of the active sources of a "+ per unit" bonus, each truncated to an integer like the game does. */
function unitBonus(ix, model, key) {
  const list = [];
  for (const s of ix.sources[key] ?? []) if (model.state.owned[s.id]) list.push({ name: s.name, value: Math.trunc(s.value) });
  for (const l of model.state.armory ?? []) if (l.key === key) list.push({ name: l.src?.name ?? 'Armory item', value: Math.trunc(num(l.value)) });
  return { total: 1 + sum(list, s => s.value), sources: list };
}

/** Kill rates of every unlocked dimension: per enemy in play (Rage kills spread like normal kills) and offline. */
function readRates(game, save, model, activity, ix, notes) {
  const dims = model.dimensions.filter(d => d.unlocked).map(d => {
    const r = expectedSoulsPerSecond(model, activity, { dimension: d.id });
    const per = r.perEnemy ?? [], small = sum(per, e => e.killsPerSecond), share = r.rageTimeShare ?? 0;
    const scale = small > 0 ? r.killsPerSecond / small : 0;
    const meta = e => ({ id: e.id, baseId: e.baseId, name: e.name, giant: !!e.giant, flying: !!e.flying, spiritual: !!e.spiritual, arrowImmune: !!e.arrowImmune,
      cantShiny: !!e.cantShiny, cantCrit: !!e.cantCrit, typeId: ix.enemies.get(e.id)?.type?.id ?? null, offline: 0 });
    const enemies = d.enemies.map((e, i) => ({ ...meta(e), rate: ((per.find(p => p.name === e.name) ?? per[i])?.killsPerSecond ?? 0) * scale }));
    if (d.giant) enemies.push({ ...meta(d.giant), giant: true, locked: !d.giant.unlocked, rate: d.giant.unlocked ? r.giantsPerSecond : 0 });
    return { id: d.id, name: d.name, current: !!d.current, enemies, kills: r.killsPerSecond + r.giantsPerSecond, smallKills: r.killsPerSecond,
      rageKills: Math.max(0, r.killsPerSecond - (1 - share) * small), offlineKills: 0 };
  });
  const og = safe(notes, 'The offline rules', () => offlineGuide(game, save), null);
  if (og) {
    const perSecond = num(og.killsPerHour) / 3600;
    for (const x of og.dimensions ?? []) {
      const d = dims.find(y => y.id === x.id);
      if (!d) continue;
      for (const e of x.enemies ?? []) {
        const t = d.enemies.find(y => y.name === e.name && !!y.giant === !!e.giant);
        if (t) { t.offline = perSecond * num(e.killShare) * (e.blocked ? 0 : num(e.share)); d.offlineKills += t.offline; }
      }
    }
  }
  return { dims, offlineKnown: !!og, offlineKillsPerHour: og ? num(og.killsPerHour) : null, offlineLoadout: og?.loadoutName ?? null };
}

/** Every evolution chain of the dimensions: per form whether it spawns now, and the upgrade that unlocks it. */
function readForms(game, save, notes) {
  const D = safe(notes, 'Dimensions', () => readDimensions(game, save), null);
  const forms = new Map(), maps = new Map();
  for (const m of D?.maps ?? []) {
    maps.set(m.id, { id: m.id, name: m.name, unlocked: m.unlocked !== false });
    for (const chain of [...(m.enemies ?? []), ...(m.giants ?? [])]) {
      const activeIndex = chain.forms.findIndex(f => f.active);
      chain.forms.forEach((f, index) => {
        const e = forms.get(f.id) ?? { id: f.id, name: f.name, giant: !!chain.giant, baseId: chain.baseId, index, activeIndex, activeName: chain.forms[activeIndex]?.name ?? null, maps: [], gates: [] };
        e.maps.push(maps.get(m.id));
        // what still has to be bought before this form spawns: every locked form up to it
        e.gates = chain.forms.slice(Math.max(0, activeIndex + 1), index + 1).filter(x => x.unlockUpgrade && x.unlockUpgrade.state !== 'owned').map(x => ({ formName: x.name, upgradeId: x.unlockUpgrade.id }));
        forms.set(f.id, e);
      });
    }
  }
  return { forms, maps };
}

/** Temporary items: what can be crafted now from the shared stock. */
function readCraftables(game, save, ix, notes) {
  const C = safe(notes, 'Crafting', () => readCrafting(game, save), null);
  const stock = {}, materialName = {};
  const items = (C?.temporary ?? []).filter(t => t.unlockedInSave !== false).map(t => {
    const requirements = (t.requirements ?? []).filter(r => r.kind === 'material').map(r => ({ id: r.id, name: r.name, need: num(r.need), have: num(r.have) }));
    for (const r of requirements) { stock[r.id] = r.have; materialName[r.id] = r.name; }
    const box = t.opensLootBox ? ix.lootBoxes.get(t.opensLootBox) ?? null : null;
    return { id: t.id, name: t.name, canCraft: !!t.canCraft, requirements, effectKey: t.effect?.key ?? null, value: num(t.effect?.value), effectText: t.effect?.text ?? game.loc(game.get(t.id)?.description) ?? '',
      durationSeconds: t.durationSec ?? null, instant: !!t.instant, givesArmoryItem: !!(box && (box.chestDrops ?? []).length), needsFreeArmorySlot: !!t.needsFreeArmorySlot,
      costText: requirements.map(r => `${fmt(r.need)} ${r.name}`).join(', ') };
  });
  const alone = it => (it.canCraft ? allocateCrafts([it], stock) : { crafts: { [it.id]: 0 }, limitedBy: {} });
  for (const it of items) { const x = alone(it); it.crafts = x.crafts[it.id]; it.limitedBy = x.limitedBy[it.id] ? materialName[x.limitedBy[it.id]] : null; }
  return { items, stock, materialName, known: !!C };
}

/** What the USP held by Enemy Splitter are worth in the stones, and whether it can be switched on. */
function readSplitter(game, save, ix, incomeAdapter, notes) {
  const def = ix.splitter;
  if (!def) return null;
  const out = { id: def.id, name: def.name, uspCost: def.uspCost, multiplier: def.multiplier, active: save.int.get(def.id) === 1, known: save.int.has(def.id), spendable: 0, stonesGain: null, stonesBasis: null, reset: null };
  safe(notes, 'The Stones of Time model', () => {
    const sm = buildStoneModel(game), st = resolveStones(game, save), as = assumptionsFromSave(game, save, { income: incomeAdapter });
    out.spendable = st.usp.spendable;
    out.reset = { costDivinityPoints: st.reset.costDivinityPoints, divinityPointsLeft: st.reset.divinityPointsLeft, affordable: !!st.reset.affordable, available: !!st.reset.available };
    const after = k => (k > 0 ? planSpend(sm, st.ranks, k, as.assumptions).after : planSpend(sm, st.ranks, 1, as.assumptions).before);
    const hi = out.active ? out.spendable + out.uspCost : out.spendable, lo = hi - out.uspCost;
    if (lo >= 0) { out.stonesGain = (1 + after(hi)) / (1 + after(lo)) - 1; out.stonesBasis = `Stones of Time model: your stones with ${fmt(hi)} more USP against ${fmt(lo)} more (playstyle shares: ${as.origin?.shares ?? 'default'})`; }
  }, null);
  return out;
}

/** Value of every locked evolution for Rage / active play / offline / coins, by its unlock upgrade id. */
function readEvolutionValues(game, save, notes) {
  const out = new Map();
  const plan = safe(notes, 'The armory plan', () => buildPlan(game, save), null);
  if (!plan) return out;
  for (const metric of ['rage', 'active', 'offline', 'coins']) {
    const o = safe(notes, `The dimension outlook for ${metric}`, () => dimensionOutlook(plan, { metric }), null);
    const rows = o?.scenarios?.runEnd?.dimensions ?? [];
    if (!o || o.dimensionFree || !rows.length) continue;
    const bestKey = o.scenarios.runEnd.best.owned, nameOf = k => rows.find(r => r.key === k)?.name ?? k;
    for (const d of o.drivers ?? []) {
      if (!d.upgrade?.id) continue;
      const touched = new Set(d.effect.map(e => e.dimension));
      const others = Math.max(0, ...rows.filter(r => !touched.has(r.key)).map(r => r.ownedVsBest ?? 0));
      const top = maxBy(d.effect, e => e.vsBestBefore), local = maxBy(d.effect, e => e.ratio);
      const afterBest = Math.max(others, top.vsBestBefore);
      const e = out.get(d.upgrade.id) ?? { evolution: d.evolution, metrics: {} };
      e.metrics[metric] = {
        gain: afterBest - 1, bestName: nameOf(bestKey), touchesBest: touched.has(bestKey), dimension: top.name, vsBest: top.vsBestBefore,
        localName: local.name, localRatio: local.ratio, worstRatio: Math.min(...d.effect.map(x => x.ratio)),
        becomesBest: d.flipsBestDimensionTo ? nameOf(d.flipsBestDimensionTo) : null, becomesBestWithIdealGear: d.flipsIdealDimensionTo ? nameOf(d.flipsIdealDimensionTo) : null,
      };
      out.set(d.upgrade.id, e);
    }
  }
  return out;
}

const METRIC_LABEL = { rage: 'Rage', active: 'active play', offline: 'offline', coins: 'coins' };

/** How Rage, active play and offline count when an evolution is valued. */
function readWeights(game, save, a, incomeAdapter, notes) {
  const norm = w => { const t = (w.rage ?? 0) + (w.active ?? 0) + (w.offline ?? 0); return t > 0 ? { rage: (w.rage ?? 0) / t, active: (w.active ?? 0) / t, offline: (w.offline ?? 0) / t } : { rage: 1 / 3, active: 1 / 3, offline: 1 / 3 }; };
  if (a.purposeWeights) return { weights: norm(a.purposeWeights), origin: 'set by hand' };
  const s = safe(notes, 'The income mix', () => sharesFromIncome(game, save, { income: incomeAdapter }), null);
  if (s?.ok) return { weights: norm({ rage: s.shares.rage, offline: s.shares.offline, active: s.bow }), origin: 'your income mix (income model; Chest Hunt and the other minigames left out)' };
  return { weights: norm({}), origin: 'equal weights (the income mix could not be read)' };
}

// ───────────────────────────── one quest: places, blockers, reward ─────────────────────────────

/** Is the quest's target (enemyToKill) satisfied by killing enemy e? Rule R3; asIf = pretend the target form spawns. */
const countsFor = (ix, targetId, e, asIf) => ix.ancestors(e.id).includes(targetId) || (asIf && ix.baseOf(targetId) === e.baseId);

/** Places of a kill quest: progress per second in play and offline for every unlocked dimension. */
function killPlaces(type, raw, c, unit, asIf) {
  const { ix, activity, D } = c, targetId = raw.enemyToKill?.id ?? null, typeId = raw.enemyType?.id ?? null, mapId = raw.map?.id ?? null;
  const bow = D.flags?.bow ? clamp01(activity.killShare?.bow ?? 0) : 0, dash = clamp01(activity.killShare?.windDash ?? 0), shiny = clamp01(num(D.shinyChance));
  const match = e => {
    if (type === TYPE.kill || type === TYPE.killArrows || type === TYPE.killCharacter) return !!targetId && countsFor(ix, targetId, e, asIf);
    if (type === TYPE.killType || type === TYPE.killTypeRage) return !!typeId && e.typeId === typeId;
    if (type === TYPE.killFlyers) return e.flying;
    if (type === TYPE.killGiants) return e.giant;
    return true;
  };
  const places = [];
  for (const d of c.rates.dims) {
    if (mapId && d.id !== mapId) continue;
    let active = 0, offline = 0, matched = 0, small = 0;
    for (const e of d.enemies) {
      const rate = asIf && e.locked ? 0 : e.rate;
      if (!e.giant) small += rate;
      if (!match(e)) continue;
      if (!e.giant) matched += rate;
      let r = rate;
      if (type === TYPE.killArrows) r = e.arrowImmune ? 0 : r * (e.spiritual ? 1 : bow);              // spiritual enemies only die to arrows
      if (type === TYPE.killWindDash || type === TYPE.killInMapWindDash) r = e.spiritual ? 0 : r * dash;
      if (type === TYPE.killShiny) r = e.cantShiny ? 0 : r * shiny;
      active += r;
      if (OFFLINE_KILL_TYPES.has(type)) offline += e.offline * (type === TYPE.killShiny ? (e.cantShiny ? 0 : shiny) : 1);
    }
    if (type === TYPE.killRage) active = d.rageKills;
    if (type === TYPE.killTypeRage) active = small > 0 ? d.rageKills * matched / small : 0;
    if (active > 0 || offline > 0) places.push({ whereId: d.id, where: d.name, active: active * unit, offline, perHourUnits: active * 3600 });
  }
  return places.sort((x, y) => y.active - x.active || y.offline - x.offline);
}

/** The upgrade that stands between the player and something, with the quest that gates it. */
function gateOf(c, upgradeId, kind, what) {
  const u = c.upgrades.get(upgradeId);
  const questReqs = (u?.missing ?? []).filter(m => m.kind === 'quest' && m.id), other = (u?.missing ?? []).filter(m => m.kind !== 'quest').map(m => m.text);
  const name = u?.name ?? what ?? 'an upgrade', cost = u?.currency === 'coins' ? u.effectiveCost ?? u.cost ?? null : null;
  const tail = `${questReqs.length ? `; first claim ${questReqs.map(m => `"${m.name}"`).join(', ')}` : ''}${cost != null ? `; ${fmt(cost)} coins${u.costCovered ? '' : ` (you hold ${fmt(c.coins)})`}` : ''}`;
  return { kind, upgradeId, name, cost, costCovered: u ? !!u.costCovered : null, questIds: questReqs.map(m => m.id), other,
    text: kind === 'bundle' ? `Quest bundle "${name}" is not bought${tail}` : `${what} does not spawn yet: buy "${name}"${tail}` };
}

/** Places, crafts, blockers and confidence of one quest. `q` comes from state/progress.js quests(). */
function questFacts(q, scope, event, c) {
  const { ix, a, D, activity } = c, raw = ix.quests.get(q.id) ?? {}, type = q.type;
  const boosted = scope === 'regular';                       // rules R4 and R6: event quests always get the plain amount
  const e = {
    id: q.id, name: q.name, text: q.text, type, scope, event: event ? { name: event.name, endsUnix: event.endsUnix, secondsLeft: event.endsUnix != null ? event.endsUnix - c.now : null } : null, tier: q.tier ?? 1,
    progress: q.progress, goal: q.goal, left: Math.max(0, q.goal - q.progress), state: q.state === 'ready' ? 'ready' : 'doable', blockedBy: [], requires: [],
    boosted, splitter: false, anywhere: false, unitKind: 'counter', giantTarget: false, unit: 1, places: [], instant: null, confidence: 'unknown', basis: '', notes: [],
    target: q.target ?? null, whereHint: (q.where ?? []).map(w => w.name),
  };
  const block = gate => { e.state = e.state === 'ready' ? 'ready' : 'blocked'; e.blockedBy.push(gate); for (const id of gate.questIds ?? []) if (!e.requires.includes(id)) e.requires.push(id); };
  if (q.bundle && !q.bundle.owned) block(gateOf(c, q.bundle.id, 'bundle'));
  if (scope === 'event') {
    const lower = (event?.quests ?? []).filter(x => (x.tier ?? 1) < e.tier && x.state !== 'claimed');
    if (lower.length) block({ kind: 'eventTier', questIds: lower.map(x => x.id), text: `Tier ${e.tier} of the event opens when every tier ${e.tier - 1} quest is claimed (${joinNames(lower.map(x => `"${x.name}"`))} still open)` });
  }
  const anywhere = (rate, confidence, basis) => { if (rate > 0) e.places = [{ whereId: 'anywhere', where: 'Anywhere in play', active: rate * e.unit, offline: 0 }]; e.anywhere = true; e.confidence = rate > 0 ? confidence : 'unknown'; e.basis = basis; };

  if (KILL_TYPES.has(type)) {
    e.unitKind = 'kill'; e.splitter = boosted; e.unit = boosted ? c.perKill.total * c.splitterNow : 1;
    const form = raw.enemyToKill ? c.forms.get(raw.enemyToKill.id) : null;
    e.giantTarget = type === TYPE.killGiants || !!form?.giant || !!ix.enemies.get(raw.enemyToKill?.id)?.isGiant;
    let asIf = false;
    if (form) {
      if (!form.maps.some(m => m.unlocked)) block({ kind: 'dimension', questIds: [], text: `${form.name} lives in ${joinNames(form.maps.map(m => m.name))}, which you have not unlocked` });
      if (form.index > form.activeIndex) {
        asIf = true;
        const what = form.activeIndex < 0 ? `The Giant ${form.name}` : `${form.name} (a later form of ${form.activeName})`;
        if (form.gates.length) for (const g of form.gates) block(gateOf(c, g.upgradeId, 'evolution', what)); else block({ kind: 'evolution', questIds: [], text: `${what} does not spawn yet` });
      } else if (form.index < form.activeIndex) e.notes.push(`${form.activeName} spawns now; it counts, because it is a later form of ${form.name}.`);
    }
    if (raw.map && c.maps.get(raw.map.id)?.unlocked === false) block({ kind: 'dimension', questIds: [], text: `${c.maps.get(raw.map.id).name} is locked` });
    e.places = killPlaces(type, raw, c, e.unit, asIf);
    e.confidence = e.places.length ? 'model' : 'unknown';
    e.basis = `${fmt(e.unit)} progress per kill in play${boosted ? '' : ' (event quest: no bonus applies)'}${OFFLINE_KILL_TYPES.has(type) ? ', 1 per kill offline' : '; does not move offline'}`;
    if (q.target?.character) e.notes.push(`Only kills made as ${q.target.character.name} count.`);
    if (type === TYPE.killArrows) e.notes.push('Only arrow kills count: shoot more and it goes faster than your usual bow share.');
  } else if (type === TYPE.crits) {
    const crit = clamp01(num(D.critChance)), critOff = clamp01(num(c.offlineCrit ?? D.critChance));
    e.places = c.rates.dims.map(d => ({ whereId: d.id, where: d.name, active: d.kills * crit, offline: d.offlineKills * critOff })).filter(p => p.active > 0 || p.offline > 0).sort((x, y) => y.active - x.active);
    e.anywhere = true; e.confidence = e.places.length ? 'model' : 'unknown';
    e.basis = `kills x critical chance (${pc(crit, 0).slice(1)} in play, ${pc(critOff, 0).slice(1)} with the offline loadout); offline criticals count`;
  } else if (type === TYPE.useRage) {
    const habit = activity.ragesPerHour != null ? activity.ragesPerHour / 3600 : clamp01(activity.rageUse ?? 0) / Math.max(1, num(D.rageCooldown));
    const rate = D.flags?.rageMode ? (a.focused ? Math.max(habit, 1 / Math.max(1, num(D.rageCooldown))) : habit) : 0;
    anywhere(rate, 'rough', `${fmt(rate * 3600, 1)} Rage Mode uses per hour (${a.focused ? 'the higher of your habit and one per cooldown' : 'your lifetime habit'})`);
    const pill = c.craft.items.find(i => i.name === RAGE_PILL_NAME && i.crafts > 0);
    if (pill) e.instant = { crafts: pill.crafts, perCraft: 1, itemId: pill.id, itemName: pill.name, kind: 'ragePill', parts: [{ name: pill.name, crafts: pill.crafts, requirements: pill.requirements }], text: `Each ${pill.name} (${pill.costText}) recharges Rage Mode at once: use Rage, take a pill, use it again. You can craft ${fmt(pill.crafts)}.` };
  } else if (type === TYPE.boost) {
    const B = D.boost ?? {}, step = Math.max(num(B.cooldown), 0.5);
    const habit = clamp01(activity.boostUse ?? 0) * num(B.activeShare || 1) / Math.max(0.5, Math.min(num(B.duration) || step, step));
    const rate = B.unlocked ? (a.focused ? 1 / step : habit) : 0;
    anywhere(rate, 'rough', a.focused ? `Boost on every cooldown (${fmt(step, 2)} s); at your usual pace about ${fmt(habit * 3600, 0)} per hour` : `your usual pace, about ${fmt(habit * 3600, 0)} Boosts per hour`);
  } else if (type === TYPE.boxes || type === TYPE.silverBoxes || type === TYPE.goldenBoxes || type === TYPE.boxCoins) {
    const hit = num(D.events?.boxesPerSecond) * clamp01(activity.boxHitFraction ?? 1), silver = clamp01(activity.silverBoxShare ?? 0), golden = clamp01(activity.goldenBoxShare ?? 0);
    // game code: a Golden box also counts for the Silver and the normal box quests
    const share = type === TYPE.goldenBoxes ? golden : type === TYPE.silverBoxes ? silver + golden : type === TYPE.boxCoins ? num(D.events?.probabilities?.coins) : 1;
    if (type !== TYPE.boxCoins) { e.unitKind = 'box'; e.unit = boosted ? c.perBox.total : 1; }
    anywhere(hit * share, 'rough', type === TYPE.boxCoins ? 'Random Boxes you hit x the chance of the Coins event' : `Random Boxes you hit${type === TYPE.boxes ? '' : ' x your lifetime share of this box kind'}`);
  } else if (type === TYPE.coins || type === TYPE.gems || GEM_OF_TYPE[type]) {
    const mv = movement(c.model, activity), gap = (COIN_PATTERN_GAP.min + COIN_PATTERN_GAP.max) / 2;
    const picked = mv.unitsPerSecond * (1 + num(D.coinSpawn)) / gap * num(D.coinsPerPattern) * clamp01(activity.coinPickupFraction ?? 1);
    const chances = D.gemChances ?? {}, anyGem = clamp01(sum(Object.values(chances), num));
    const share = type === TYPE.coins ? 1 - anyGem : type === TYPE.gems ? anyGem : clamp01(num(chances[GEM_OF_TYPE[type]]));
    e.unitKind = 'collectable'; e.unit = boosted ? c.perCollectable.total : 1;
    anywhere(picked * share, 'rough', 'coins spawned x the share you pick up x the gem chance (rough: gem rolls are simplified)');
  } else if (type === TYPE.chests) {
    const hunts = D.chestHunt?.unlocked ? (activity.chestHuntsPerHour != null ? activity.chestHuntsPerHour / 3600 : clamp01(activity.chestHuntUse ?? 0) / Math.max(1, num(D.chestHunt.keyInterval))) : 0;
    anywhere(hunts * num(activity.chestsOpenedPerHunt), 'rough', 'your Chest Hunts per hour x chests opened per hunt (assumed)');
  } else if (type === TYPE.climbs || type === TYPE.grapple) {
    const m = type === TYPE.climbs ? D.minigames?.ascendingHeights : D.minigames?.grappleRun, perHour = type === TYPE.climbs ? activity.ascendingHeightsPerHour : activity.grappleRunsPerHour;
    const habit = perHour != null ? perHour / 3600 : clamp01(activity.minigameUse ?? 0) / Math.max(1, num(m?.itemInterval));
    const rate = m?.unlocked ? (a.focused ? 1 / Math.max(1, num(m.itemInterval)) : habit) : 0;
    anywhere(rate, 'rough', `one item about every ${formatDuration(num(m?.itemInterval))} of play${a.focused ? ', every one taken and finished' : ', taken as often as you usually do'}; the run itself is not counted`);
    if (m && !m.unlocked) e.notes.push('This minigame is not unlocked.');
  } else if (type === TYPE.craft) {
    e.anywhere = true; e.unitKind = 'craft'; e.confidence = 'code'; e.basis = 'every crafted temporary item counts 1 (game code)';
    const best = maxBy(c.craft.items.filter(i => i.crafts > 0), i => i.crafts);
    if (best) e.instant = { crafts: best.crafts, perCraft: 1, itemId: best.id, itemName: best.name, kind: 'craftAny', parts: [{ name: best.name, crafts: best.crafts, requirements: best.requirements }],
      text: `Any temporary item counts. From your stock the most copies come from ${best.name} (${best.costText} each): ${fmt(best.crafts)}. Crafting something you want anyway counts just the same.` };
    else e.confidence = 'unknown';
  } else if (type === TYPE.armory) {
    e.anywhere = true; e.unitKind = 'craft';
    const chests = c.craft.items.filter(i => i.givesArmoryItem && i.crafts > 0).sort((x, y) => y.crafts - x.crafts);
    const alloc = allocateCrafts(chests, c.craft.stock), total = sum(chests, i => alloc.crafts[i.id]);
    if (total > 0) {
      e.instant = { crafts: total, perCraft: 1, itemId: chests[0].id, itemName: chests[0].name, kind: 'armoryChest', needsFreeArmorySlot: chests.some(i => i.needsFreeArmorySlot),
        parts: chests.filter(i => alloc.crafts[i.id] > 0).map(i => ({ name: i.name, crafts: alloc.crafts[i.id], requirements: i.requirements })),
        text: `Every Armory item you receive counts. Crafted chests give one each: ${chests.filter(i => alloc.crafts[i.id] > 0).map(i => `${i.name} x${fmt(alloc.crafts[i.id])} (${i.costText} each)`).join(', ')}.` };
    }
    const rate = c.armoryRate;
    if (rate > 0) e.places = [{ whereId: 'anywhere', where: 'Anywhere in play', active: rate, offline: 0 }];
    e.confidence = total > 0 ? 'code' : rate > 0 ? 'rough' : 'unknown';
    e.basis = `crafted chests count at once; in play about ${fmt(rate * 3600, 2)} items per hour from Chest Hunt and Ascending Heights chests (Bonus Stage chests not counted)`;
  } else {
    e.anywhere = true; e.basis = 'no rate in the model for this quest type';
  }
  return e;
}

/** What the quest's reward is worth. souls / coins are fractions of income (null = no number). */
function rewardValue(q, c) {
  const r = q.reward;
  if (!r) return { kind: 'none', id: null, name: null, cost: null, costCovered: null, souls: null, coins: null, worth: 0, indicative: false, text: 'No reward in the game data.', short: '', details: [], warnings: [] };
  const u = c.upgrades.get(r.id), key = u?.effect?.key ?? null, cost = u?.currency === 'coins' ? u.effectiveCost ?? u.cost ?? null : r.effectiveCost ?? r.cost ?? null;
  const base = { id: r.id, name: r.name, cost, costCovered: u ? !!u.costCovered : null, effectText: u?.effect?.text ?? '', souls: null, coins: null, worth: 0, indicative: false, details: [], warnings: [] };
  if (key === EFFECT.bundle) {
    const inside = c.bundleQuests.get(r.id) ?? [];
    return { ...base, kind: 'bundle', text: `Opens the quest bundle "${r.name}"${inside.length ? `: ${plural(inside.length, 'more quest')}` : ''}.`, short: `opens the bundle "${r.name}"`, inside: inside.map(x => x.id) };
  }
  const ev = c.evolutions.get(r.id);
  if (key === EFFECT.evolution || ev) {
    const M = ev?.metrics ?? {}, w = c.weights;
    const gains = Object.entries(M).filter(([, m]) => m.gain > 5e-4), local = Object.entries(M).filter(([, m]) => Math.abs(m.localRatio - 1) > 5e-3);
    const souls = sum(['rage', 'active', 'offline'], m => (w[m] ?? 0) * Math.max(0, M[m]?.gain ?? 0)), coins = Math.max(0, M.coins?.gain ?? 0);
    const details = Object.entries(M).map(([m, x]) => `${METRIC_LABEL[m]}: ${x.localName} ${times(x.localRatio)}${x.gain > 5e-4 ? `, your best dimension gains ${pc(x.gain)}` : x.touchesBest ? '' : ` (${pc(x.vsBest - 1)} against ${x.bestName}, your best)`}`);
    const warnings = Object.entries(M).filter(([, m]) => m.gain < -5e-4).map(([m, x]) => `Buying it LOWERS your best ${METRIC_LABEL[m]} dimension (${x.bestName}) by ${pc(-x.gain).slice(1)}. Claiming the quest is safe; the upgrade is optional.`);
    for (const [m, x] of Object.entries(M)) if (x.becomesBestWithIdealGear && !x.becomesBest && !(x.gain > 5e-4)) details.push(`With ideal gear, ${x.becomesBestWithIdealGear} would become your best ${METRIC_LABEL[m]} dimension.`);
    const place = local.length ? maxBy(local, ([, m]) => m.localRatio)[1].localName : null;
    const text = gains.length ? `Evolution ${ev?.evolution ?? r.name}: ${gains.map(([m, x]) => `${pc(x.gain)} ${METRIC_LABEL[m]} in your best dimension${x.becomesBest ? ` (${x.becomesBest} becomes the best)` : ` (${x.dimension})`}`).join(', ')}.`
      : local.length ? `Evolution ${ev?.evolution ?? r.name}: ${place} gets ${local.filter(([, m]) => m.localName === place).map(([m, x]) => `${METRIC_LABEL[m]} ${times(x.localRatio)}`).join(', ')}, but your best dimensions stay ahead.`
      : `Evolution ${ev?.evolution ?? r.name}: no change the armory model can see.`;
    return { ...base, kind: 'evolution', souls, coins, worth: souls + c.a.coinWeight * coins, text, short: gains.length ? gains.map(([m, x]) => `${pc(x.gain)} ${METRIC_LABEL[m]}`).join(', ') : `evolution ${ev?.evolution ?? r.name}`, details, warnings, metrics: M };
  }
  // any other upgrade: the advisor re-evaluates the income model with it
  // (a purchase as advisor.js listPurchases would build it; only kind, effectKey and apply matter for the valuation)
  const purchase = { id: `upgrade:${r.id}`, kind: 'upgrade', refId: r.id, name: r.name, cost, baseCost: cost, discounted: false, currency: 'coins', state: 'locked', blockedBy: [], effectKey: key, effectText: base.effectText, note: null, apply: { own: [r.id] } };
  const v = key ? safe(c.softNotes, `The value of "${r.name}"`, () => evaluatePurchase(c.model, purchase, c.activity), null) : null;
  const tidy = x => (x == null || Math.abs(x) < 1e-6 ? 0 : x);
  const souls = v?.gainSouls == null ? null : tidy(v.gainSouls), coins = v?.gainCoins == null ? null : tidy(v.gainCoins);
  const parts = [souls > 0 ? `${pc(souls)} souls` : null, coins > 0 ? `${pc(coins)} coins` : null].filter(Boolean);
  const localText = !parts.length && v?.local?.gainSouls > 1e-6 ? `${pc(v.local.gainSouls)} souls in ${v.local.name} only` : null;
  return { ...base, kind: 'upgrade', souls, coins, worth: Math.max(0, souls ?? 0) + c.a.coinWeight * Math.max(0, coins ?? 0), indicative: !!v?.indicative,
    text: parts.length ? `Upgrade "${r.name}": ${parts.join(', ')}${v.indicative ? ' (depends on how you play)' : ''}.` : `Upgrade "${r.name}": ${base.effectText || 'effect not in the data'}${localText ? ` (${localText})` : ' No income number in the model.'}`,
    short: parts.length ? parts.join(', ') : localText ?? `"${r.name}"`, details: v?.summary ? [v.summary] : [], bucket: v?.bucket ?? 'unvalued' };
}

// ───────────────────────────── the plan ─────────────────────────────

const CACHE = new WeakMap();

/**
 * The quest plan for one save.
 * @param {object} game indexGame(...)  @param {object} save indexSave(...)
 * @param {{now?:number, limit?:number, assumptions?:object, activity?:object}} [opts]
 *        now = unix seconds (default: the moment the save was written), decides which events run;
 *        limit = length of `next` (default 8); assumptions = overrides of DEFAULT_ASSUMPTIONS;
 *        activity = overrides of the play style (engine/income.js defaultActivity fields)
 * @returns {{next:object[], routes:object[], quests:object[], helpers:object, counts:object, headline:string,
 *            assumptions:object, assumptionInfo:object, weights:object, rules:object[], confidence:object, notes:string[]}}
 *   next[i]   { questId, name, where, whereId, etaSeconds, confidence, unlocks:[text], valueText, helper, route, reason,
 *               mode, offlineSeconds, crafts, runes, coveredBy, how, text, progress, goal, score, scope, warnings:[text] }
 *             etaSeconds = active play time, crafting actions included; null when the quest only moves offline.
 *             mode: 'ready' claim it | 'craft' crafting menu | 'rune' craft Temporal Runes at whereId | 'active' play
 *             at whereId | 'offline' park at whereId with the game closed (see offlineSeconds).
 *   routes[i] { id, mode:'craft'|'rune'|'active'|'offline', whereId, where, quests:[{id,name,seconds}], riders, seconds, firstSeconds, text }
 *   quests[i] the full record of one open quest (questFacts + rewardValue): state 'ready' | 'doable' | 'blocked',
 *             blockedBy, requires, places, chosen (chooseMode), value, worth, score, leadsTo, opens, downstream, helper,
 *             how, unlocks, valueText, reason, warnings, routeId ...
 *   helpers   { enemySplitter, perKill, items, bestCrafts, necklaces, temporalRune, runePlan, durationFactor, ... }
 */
export function questPlan(game, save, opts = {}) {
  const key = JSON.stringify([opts.now ?? null, opts.limit ?? null, opts.assumptions ?? null, opts.activity ?? null]);
  const hit = CACHE.get(save);
  if (hit?.game === game && hit.results.has(key)) return hit.results.get(key);
  const result = computePlan(game, save, opts);
  if (hit?.game === game) hit.results.set(key, result); else CACHE.set(save, { game, results: new Map([[key, result]]) });
  return result;
}

function computePlan(game, save, opts) {
  const a = { ...DEFAULT_ASSUMPTIONS, ...(opts.assumptions ?? {}) }, notes = [], softNotes = [];
  const ix = gameIndex(game);
  const model = buildIncomeModel(game, save, { scene: game.scene });
  const activity = resolveActivity(game, save, opts.activity ?? {}, { model }).activity;
  const D = model.derived;
  const now = opts.now ?? (num(model.state.lastPlayed) || Date.now() / 1000);
  const incomeAdapter = incomeAdapterFrom({ evaluateDivinitySet, divinities: readDivinities });

  const Q = readQuests(game, save, { now });
  const U = safe(notes, 'Upgrades', () => readUpgrades(game, save), { items: [] });
  const upgrades = new Map(U.items.map(u => [u.id, u]));
  const rates = readRates(game, save, model, activity, ix, notes);
  const { forms, maps } = readForms(game, save, notes);
  const craft = readCraftables(game, save, ix, notes);
  const drops = safe(notes, 'Armory drop sources', () => dropGuide(game, save), null);
  const perKill = unitBonus(ix, model, EFFECT.perKill), perBox = unitBonus(ix, model, EFFECT.perBox), perCollectable = unitBonus(ix, model, EFFECT.perCollectable);
  const durationSources = [...(ix.sources[EFFECT.itemDuration] ?? []).filter(s => model.state.owned[s.id]), ...(model.state.armory ?? []).filter(l => l.key === EFFECT.itemDuration).map(l => ({ name: l.src?.name, value: num(l.value) }))];
  const durationFactor = durationSources.reduce((p, s) => p * (1 + s.value / 100), 1);
  const splitter = readSplitter(game, save, ix, incomeAdapter, notes);
  const splitterNow = splitter?.active ? splitter.multiplier : 1;
  const { weights, origin: weightsOrigin } = readWeights(game, save, a, incomeAdapter, notes);
  const offlineCrit = safe(notes, 'The offline loadout', () => loadoutModel(model, 'offline').derived.critChance, D.critChance);
  // Armory items per second of play from chests that roll: Chest Hunt (chance per hunt) and Ascending Heights (chance per climb)
  const huntsPerSecond = D.chestHunt?.unlocked ? (activity.chestHuntsPerHour != null ? activity.chestHuntsPerHour / 3600 : clamp01(activity.chestHuntUse ?? 0) / Math.max(1, num(D.chestHunt.keyInterval))) : 0;
  const climbsPerSecond = D.minigames?.ascendingHeights?.unlocked ? (activity.ascendingHeightsPerHour != null ? activity.ascendingHeightsPerHour / 3600 : clamp01(activity.minigameUse ?? 0) / Math.max(1, num(D.minigames.ascendingHeights.itemInterval))) : 0;
  const src = id => (drops?.sources ?? []).find(s => s.id === id && s.active);
  const armoryRate = num(src('chestHunt')?.perRun) * huntsPerSecond + num(src('ascendingHeights')?.chance) / 100 * climbsPerSecond;

  const bundleQuests = new Map();
  for (const q of Q.regular) if (q.bundle?.id && q.state !== 'claimed') (bundleQuests.get(q.bundle.id) ?? bundleQuests.set(q.bundle.id, []).get(q.bundle.id)).push(q);
  const c = { game, ix, a, model, activity, D, now, rates, forms, maps, craft, upgrades, perKill, perBox, perCollectable, splitterNow, offlineCrit, armoryRate, weights, bundleQuests, softNotes, byId: new Map(),
    coins: num(U.coins ?? model.state.coins), freeArmorySlots: drops?.slots?.free ?? null, evolutions: readEvolutionValues(game, save, notes) };

  // 1. every open quest: regular ones, and the quests of events that run now
  const events = Q.events.filter(ev => ev.active);
  const open = [...Q.regular.filter(q => q.state !== 'claimed').map(q => [q, 'regular', null]), ...events.flatMap(ev => ev.quests.filter(q => q.state !== 'claimed').map(q => [q, 'event', ev]))];
  const entries = open.map(([q, scope, ev]) => {
    const e = questFacts(q, scope, ev, c);
    e.value = rewardValue(q, c);
    e.worth = e.value.worth;
    return e;
  });
  const byId = c.byId;
  for (const e of entries) byId.set(e.id, e);
  const choose = () => { for (const e of entries) { e.chosen = chooseMode(e, a); e.effortSeconds = e.chosen.effortSeconds; } };
  const score = () => { const S = chainScores(entries, a); for (const e of entries) e.score = S.get(e.id).score; return S; };

  // 2. modes and scores; then the Temporal Runes you can craft go where they finish the most score, and both are redone
  choose();
  let scores = score();
  const runeItem = craft.items.find(i => i.effectKey === EFFECT.offlineRewards) ?? null;
  const runePlan = a.useTemporalRunes && runeItem?.crafts > 0 ? planBursts(entries, runeItem.crafts, runeItem.value * 3600) : { assigned: new Map(), steps: [], used: 0 };
  if (runePlan.assigned.size) {
    for (const [id, x] of runePlan.assigned) byId.get(id).burst = { crafts: x.runes, seconds: runeItem.value * 3600, whereId: x.whereId, where: x.where, name: runeItem.name };
    choose();
    scores = score();
  }
  for (const e of entries) {
    const s = scores.get(e.id);
    e.ownScore = s.own;
    const t = s.via ? byId.get(s.via) : null;
    e.leadsTo = t ? { questId: t.id, name: t.name, steps: s.steps, pathSeconds: s.pathSeconds, short: t.value.short, path: s.path.slice(1).map(id => byId.get(id)?.name ?? id) } : null;
    e.opens = entries.filter(x => x.requires.includes(e.id)).map(x => ({ questId: x.id, name: x.name }));
    // the best rewards anywhere below this quest
    const seen = new Set([e.id]), below = [];
    for (let layer = e.opens.map(x => x.questId); layer.length;) {
      const nextLayer = [];
      for (const id of layer) if (!seen.has(id)) { seen.add(id); below.push(byId.get(id)); nextLayer.push(...entries.filter(x => x.requires.includes(id)).map(x => x.id)); }
      layer = nextLayer;
    }
    e.downstream = below.filter(x => x.worth > 0).sort((x, y) => y.worth - x.worth).slice(0, 3).map(x => ({ questId: x.id, name: x.name, short: x.value.short }));
  }
  // a "Craft Temporary Items" quest is covered by the Armory chests crafted for another quest (rule R7)
  const chestQuests = entries.filter(e => e.state === 'doable' && e.instant?.kind === 'armoryChest' && e.chosen.mode === 'craft');
  const chestCrafts = Math.max(0, ...chestQuests.map(e => e.chosen.crafts));
  for (const e of entries) if (e.type === TYPE.craft && e.state === 'doable' && e.chosen.mode === 'craft' && chestCrafts >= e.left) {
    e.coveredBy = { crafts: chestCrafts, quests: chestQuests.map(x => x.name) };
    Object.assign(e.chosen, { crafts: 0, craftSeconds: 0, effortSeconds: 0 }); e.effortSeconds = 0;
  }

  // 3. routes; counters that move in every dimension follow the best parking spot
  const built = buildRoutes(entries, a);
  const topOffline = built.find(r => r.mode === 'offline');
  for (const e of entries) {
    if (!(e.anywhere && e.chosen.mode === 'offline' && topOffline)) continue;
    const here = e.places.find(p => p.whereId === topOffline.whereId), best = Math.max(...e.places.map(p => p.offline ?? 0));
    if (here?.offline >= 0.9 * best) Object.assign(e.chosen, { whereId: here.whereId, where: here.where, offlineWhereId: here.whereId, offlineWhere: here.where, offlineSeconds: e.chosen.leftAfterCrafts / here.offline });
    e.anyDimension = Math.min(...e.places.filter(p => p.offline > 0).map(p => p.offline)) >= 0.9 * best;
  }

  // 4. helpers, texts, the short list
  const helpers = buildHelpers(c, entries, splitter, durationFactor, durationSources, runePlan, byId);
  const runeRoutes = runePlan.steps.map(st => ({ id: `rune:${st.whereId}:${st.total}`, mode: 'rune', whereId: st.whereId, where: st.where, runes: st.runes, total: st.total,
    quests: st.finishes.map(id => ({ id, name: byId.get(id).name, seconds: 0 })), riders: [], seconds: st.runes * a.craftSeconds, firstSeconds: st.runes * a.craftSeconds, score: sum(st.finishes, id => byId.get(id).score ?? 0) }));
  const routes = [...built.filter(r => r.mode === 'craft'), ...runeRoutes, ...built.filter(r => r.mode !== 'craft')].map(r => describeRoute(r, byId, a, helpers));
  for (const e of entries) {
    e.helper = helperText(e, helpers);
    const r = routes.find(x => x.mode === e.chosen.mode && x.mode !== 'craft' && x.whereId === e.chosen.whereId && (x.quests.some(m => m.id === e.id) || (x.riders ?? []).some(m => m.id === e.id)))
      ?? (e.anywhere && e.chosen.mode === 'active' ? null : routes.find(x => x.mode === e.chosen.mode && x.mode !== 'craft' && x.quests.some(m => m.id === e.id)));
    const mates = r ? r.quests.filter(m => m.id !== e.id).map(m => m.name) : [];
    e.routeId = r?.id ?? null;
    e.route = r && mates.length ? `${r.mode === 'offline' ? `Parked in ${r.where}` : r.mode === 'rune' ? `The same Temporal Rune in ${r.where}` : r.where}: also ${r.mode === 'rune' ? 'finishes' : 'advances'} ${joinNames(mates.map(n => `"${n}"`))}` : null;
    describeQuest(e, c, helpers);
  }
  const next = orderNext(entries, a, opts.limit ?? 8).map(id => toNext(byId.get(id)));

  const count = s => entries.filter(e => e.state === s).length;
  const counts = { open: entries.length, ready: count('ready'), doable: count('doable'), blocked: count('blocked'), unknownTime: entries.filter(e => e.state === 'doable' && e.effortSeconds == null).length,
    events: events.map(ev => ({ name: ev.name, endsUnix: ev.endsUnix, secondsLeft: ev.endsUnix != null ? ev.endsUnix - now : null, open: ev.quests.filter(q => q.state !== 'claimed').length })) };
  notes.push(...new Set(softNotes));
  notes.push('Times are for each quest alone, from your state in this save. Quests of one route advance together, so a route takes as long as its slowest quest.');
  notes.push('Kill rates assume your usual play (share of enemies killed, Boost and Rage use from your lifetime counters). Play only for the quest and it goes faster.');
  notes.push('A reward is an upgrade you still have to buy with Coins after you claim the quest; the price is in the "unlocks" line.');
  notes.push(`An evolution counts by how much it lifts your BEST dimension, weighted ${pc(weights.rage, 0).slice(1)} Rage, ${pc(weights.active, 0).slice(1)} active play, ${pc(weights.offline, 0).slice(1)} offline (${weightsOrigin}). Other upgrades are valued by the income model of active play.`);
  if (runePlan.steps.length) notes.push('Temporal Rune: the rule is read from the game code (12 hours of offline rewards at once, quest kills included) and has not been checked in play. The rune still pays its offline souls, at the rate of the dimension you stand in.');
  if (events.length) notes.push('Event quests: the set upgrade of a tier is not mapped; the plan only checks that the tier below is claimed.');
  notes.push('Daily and weekly quests are not planned here: they change every day and pay eggs, not upgrades.');
  const first = next[0];
  return {
    generatedFor: { now, saveWrittenAt: num(model.state.lastPlayed) || null },
    headline: first ? `${first.name}: ${first.where}${first.mode === 'offline' ? ` (about ${formatDuration(first.offlineSeconds)} offline)` : first.mode !== 'rune' && first.etaSeconds ? ` (about ${formatDuration(first.etaSeconds)})` : ''}. ${first.valueText}` : 'No open quest can be worked on right now.',
    next, routes, quests: entries, helpers, counts,
    assumptions: a, assumptionInfo: ASSUMPTION_INFO, weights: { ...weights, origin: weightsOrigin }, rules: RULES, confidence: CONFIDENCE, notes,
  };
}

/** Helper section: per-kill bonuses, craftable helpers with what one craft saves, the Temporal Rune, Enemy Splitter. */
function buildHelpers(c, entries, splitter, durationFactor, durationSources, runePlan, byId) {
  const { craft, D, perKill, perBox, perCollectable } = c, items = [];
  const boosted = entries.filter(e => e.state === 'doable' && e.boosted);
  const usedBy = pred => boosted.filter(pred).map(e => e.id);
  for (const it of craft.items) {
    const base = { id: it.id, name: it.name, crafts: it.crafts, canCraft: it.canCraft, limitedBy: it.limitedBy, costText: it.costText, effectText: it.effectText };
    const seconds = it.durationSeconds != null ? it.durationSeconds * durationFactor : null;
    if (it.effectKey === EFFECT.perKill && seconds) {
      const factor = (perKill.total + Math.trunc(it.value)) / perKill.total;
      items.push({ ...base, kind: 'perKill', seconds, factor, savesSeconds: seconds * (factor - 1), helps: usedBy(e => e.unitKind === 'kill'),
        text: `+${fmt(Math.trunc(it.value))} progress per kill for ${formatDuration(seconds)}: kill quests move ${times(factor)} as fast, so one craft saves about ${formatDuration(seconds * (factor - 1))} of farming. Not for event quests, not offline.` });
    } else if (it.effectKey === EFFECT.giantSpawn && seconds) {
      const factor = (1 + num(D.giantSpawn) + it.value / 100) / (1 + num(D.giantSpawn));
      items.push({ ...base, kind: 'giants', seconds, factor, savesSeconds: seconds * (factor - 1), helps: entries.filter(e => e.state === 'doable' && e.giantTarget).map(e => e.id),
        text: `Giants appear ${times(factor)} as often for ${formatDuration(seconds)}: one craft saves about ${formatDuration(seconds * (factor - 1))} on a Giant quest. Works for event quests too (it adds Giants, not progress).` });
    } else if (it.effectKey === EFFECT.perBox && seconds) {
      const factor = (perBox.total + Math.trunc(it.value)) / perBox.total;
      items.push({ ...base, kind: 'boxes', seconds, factor, savesSeconds: seconds * (factor - 1), helps: usedBy(e => e.unitKind === 'box'), text: `+${fmt(Math.trunc(it.value))} progress per Random Box for ${formatDuration(seconds)} (regular box quests only).` });
    } else if (it.effectKey === EFFECT.perCollectable && seconds) {
      const factor = (perCollectable.total + Math.trunc(it.value)) / perCollectable.total;
      items.push({ ...base, kind: 'collectables', seconds, factor, savesSeconds: seconds * (factor - 1), helps: usedBy(e => e.unitKind === 'collectable'), text: `+${fmt(Math.trunc(it.value))} progress per coin or gem picked up for ${formatDuration(seconds)} (regular pick-up quests only).` });
    } else if (it.effectKey === EFFECT.offlineRewards) {
      items.push({ ...base, kind: 'offline', hours: it.value, seconds: it.value * 3600, factor: null, savesSeconds: null, helps: entries.filter(e => e.state === 'doable' && e.chosen.offlineSeconds != null).map(e => e.id),
        text: `Pays ${fmt(it.value)} hours of offline rewards at once, in the dimension you stand in. Offline kills count for quests (1 per kill) and offline criticals count too, event quests included.` });
    } else if (it.name === RAGE_PILL_NAME) {
      items.push({ ...base, kind: 'rage', seconds: null, factor: null, savesSeconds: null, helps: entries.filter(e => e.state === 'doable' && e.type === TYPE.useRage).map(e => e.id), text: 'Recharges Rage Mode at once: one more "Use Rage Mode" without waiting for the cooldown.' });
    }
  }
  // the best use of the shared stock for the kill staffs: most farming saved per craft first
  const staffs = items.filter(i => i.kind === 'perKill' && i.canCraft).sort((x, y) => y.savesSeconds - x.savesSeconds);
  const itemById = new Map(craft.items.map(i => [i.id, i]));
  const alloc = allocateCrafts(staffs.map(s => itemById.get(s.id)), craft.stock);
  const pick = s => ({ id: s.id, name: s.name, seconds: s.seconds, factor: s.factor, savesSeconds: s.savesSeconds });
  const bestCrafts = staffs.map(s => ({ ...pick(s), crafts: alloc.crafts[s.id] })).filter(x => x.crafts > 0);
  const necklaces = items.filter(i => i.kind === 'giants' && i.crafts > 0).map(s => ({ ...pick(s), crafts: s.crafts }));
  const rune = items.find(i => i.kind === 'offline') ?? null;

  let enemySplitter = null;
  if (splitter) {
    // the verdict is taken on the kill quests this plan gives a reason to farm (score above zero); the rest is shown for reference
    const v = splitterVerdict(splitter, entries.filter(e => e.score > 0)), all = splitterVerdict(splitter, entries);
    const kill = entries.filter(e => e.unitKind === 'kill' && e.state === 'doable');
    const unaffected = kill.filter(e => !all.affected.includes(e.id)).map(e => ({ questId: e.id, name: e.name,
      why: !e.boosted ? 'event quest: it always gets 1 per kill' : e.chosen.mode === 'rune' ? 'finished by a Temporal Rune: offline kills count once' : e.chosen.mode === 'offline' ? 'planned offline: kills made while the game is closed count once' : e.chosen.mode === 'unknown' ? 'no kill rate known' : 'nothing left to farm in play' }));
    const price = splitter.stonesGain != null ? `the ${fmt(splitter.uspCost)} USP it holds would add about ${pc(splitter.stonesGain)} souls in your stones` : `it holds ${fmt(splitter.uspCost)} USP`;
    const on = formatDuration(v.farmingSecondsOn), off = formatDuration(v.farmingSecondsOff), n = v.affected.length;
    const which = `${n === 1 ? 'The kill quest' : `The ${fmt(n)} kill quests`} worth farming in play (${joinNames(v.affected.map(id => `"${byId.get(id).name}"`))})`;
    const others = all.affected.length > n ? ` All ${fmt(all.affected.length)} open kill quests together: about ${formatDuration(all.farmingSecondsOn)} with it, ${formatDuration(all.farmingSecondsOff)} without.` : '';
    const need = splitter.reset && !splitter.active && splitter.spendable < splitter.uspCost
      ? ` You have ${fmt(splitter.spendable)} spendable USP and it needs ${fmt(splitter.uspCost)}: switch another Upgrade of Time off, or do an Ultra Reset of the stones (${fmt(splitter.reset.costDivinityPoints)} Divinity Points; you have ${fmt(splitter.reset.divinityPointsLeft)} free).` : '';
    const idle = all.affected.length ? ` If you farm the other kill quests anyway (${fmt(all.affected.length)} open, about ${formatDuration(all.farmingSecondsOn)} with it, ${formatDuration(all.farmingSecondsOff)} without), it is worth having on for that.` : '';
    const text = {
      keepOn: `Keep Enemy Splitter on while you farm kill quests in play. ${which} take about ${on} with it and ${off} without. Its price: ${price}; over those ${on} that is worth about ${formatDuration(v.costSeconds)} of income.${others}`,
      switchOn: `Switch Enemy Splitter on before you farm kill quests in play (free). ${which} take about ${on} with it and ${off} without. Its price: ${price}; over those ${on} that is worth about ${formatDuration(v.costSeconds)} of income.${others}`,
      switchOnNeedsUsp: `Enemy Splitter would pay off: ${which} take about ${on} with it and ${off} without. But it is off.${need}`,
      switchOff: n ? `Switch Enemy Splitter off: it saves about ${formatDuration(v.savedSeconds)} of kill-quest farming, less than what its USP are worth (${price}).`
        : `Switch Enemy Splitter off for now: no kill quest in this plan is worth farming in play for its reward, and ${price}.${idle} Switching is free both ways.`,
      leaveOff: `Leave Enemy Splitter off: ${n ? 'the time it would save is worth less than its USP in the stones' : 'no kill quest in this plan is worth farming in play for its reward'}.${n ? '' : idle}${need}`,
    }[v.verdict];
    enemySplitter = { ...splitter, ...v, all: { affected: all.affected, farmingSecondsOn: all.farmingSecondsOn, farmingSecondsOff: all.farmingSecondsOff }, text, unaffected,
      doesNothingFor: ['Event quests: they always get 1 per kill.', 'Kills made while the game is closed, Temporal Runes included.', 'Quests that are not kill quests: Boost, Rage Mode uses, criticals, crafting, Armory items, boxes, pick-ups.'] };
  }
  return {
    enemySplitter,
    perKill: { ...perKill, splitter: c.splitterNow, inPlay: perKill.total * c.splitterNow, text: `A kill in play adds ${fmt(perKill.total * c.splitterNow)} to regular kill quests: 1${perKill.sources.map(s => ` + ${fmt(s.value)} (${s.name})`).join('')}${c.splitterNow > 1 ? `, x${fmt(c.splitterNow)} (Enemy Splitter)` : ''}. Offline kills and event quests add 1.` },
    items, bestCrafts, necklaces, temporalRune: rune, runePlan: { used: runePlan.used, steps: runePlan.steps },
    durationFactor, durationSources: durationSources.map(s => ({ name: s.name, value: s.value })),
    stockNote: 'Craft counts are per item from your current stock. Items that share a material compete for it: the three quest staffs all need Wood.',
  };
}

/** One sentence on what speeds a quest up, or null. */
function helperText(e, H) {
  if (e.state !== 'doable' || e.chosen.mode === 'ready' || e.chosen.mode === 'craft') return null;
  const parts = [], S = H.enemySplitter, ch = e.chosen, rune = H.temporalRune;
  if (ch.mode === 'rune') return `One ${rune.name} is ${fmt(rune.hours)} hours of offline kills at once (${rune.costText}; you can craft ${fmt(rune.crafts)}). It still pays its offline souls, at the rate of ${ch.where}.`;
  if (e.unitKind === 'kill' && !e.boosted) parts.push('Event quest: Enemy Splitter, per-kill bonuses and quest staffs do not apply.');
  if (e.unitKind === 'kill' && ch.activeSeconds > 0 && ch.mode === 'active') {
    const base = ch.activeSeconds, boosts = [];
    if (e.boosted) {
      if (S) parts.push(S.active ? `Enemy Splitter is on (x${fmt(S.multiplier)}, already in the time).` : `Enemy Splitter is off: with it about ${formatDuration(base / S.multiplier)}.`);
      for (const s of H.bestCrafts) for (let i = 0; i < s.crafts; i++) boosts.push(s);
    }
    if (e.giantTarget) for (const s of H.necklaces) for (let i = 0; i < s.crafts; i++) boosts.push(s);
    const w = timeWithBoosts(base, boosts);
    if (w.used.length && w.saved > 60) {
      const n = new Map();
      for (const b of w.used) n.set(b.name, (n.get(b.name) ?? 0) + 1);
      parts.push(`Craft ${[...n].map(([name, k]) => `${name} x${fmt(k)}`).join(', ')} while you farm: about ${formatDuration(w.seconds)} instead of ${formatDuration(base)}.`);
    }
  }
  if (rune && rune.crafts > 0 && ch.offlineSeconds > 0) {
    const need = Math.ceil(ch.offlineSeconds / rune.seconds);
    parts.push(need <= rune.crafts ? `${plural(need, rune.name)} would finish it at once while you stand in ${ch.offlineWhere} (you can craft ${fmt(rune.crafts)}; this plan ${H.runePlan.used ? `already uses ${fmt(H.runePlan.used)} elsewhere` : 'uses none'}).`
      : `A ${rune.name} adds ${fmt(Math.min(100, rune.seconds / ch.offlineSeconds * 100), 0)}% of it at once while you stand in ${ch.offlineWhere}.`);
  }
  if (e.instant?.kind === 'ragePill' && ch.crafts > 0) parts.push(`${plural(ch.crafts, e.instant.itemName)} skip that many cooldowns.`);
  return parts.length ? parts.join(' ') : null;
}

function describeRoute(r, byId, a, H) {
  const names = joinNames(r.quests.map(m => `"${m.name}"`), 4), rune = H.temporalRune;
  if (r.mode === 'craft') return { ...r, text: `Crafting menu: ${names}. No farming, only materials.` };
  if (r.mode === 'rune') return { ...r, text: `Go to ${r.where} and craft ${plural(r.runes, rune.name)}${r.total > r.runes ? ' more' : ''}: ${names} ${r.quests.length === 1 ? 'is' : 'are'} done at once.` };
  if (r.mode === 'active') return { ...r, text: `Play in ${r.where}: ${r.quests.length === 1 ? names : `${names} advance together`}. First done in about ${formatDuration(r.firstSeconds)}${r.quests.length > 1 ? `, all in about ${formatDuration(r.seconds)}` : ''}.` };
  const night = a.offlineSessionHours * 3600, done = r.quests.filter(m => m.seconds <= night).length;
  return { ...r, sessionSeconds: night, text: `Close the game while standing in ${r.where}: ${names}. One ${fmt(a.offlineSessionHours)} h session finishes ${done} of ${r.quests.length}; all need about ${formatDuration(r.seconds)}.${r.riders.length ? ` Also moving offline: ${joinNames(r.riders.map(m => `"${m.name}"`))}.` : ''}` };
}

/** Materials for `crafts` crafting actions, taken from the instant's parts in order. */
function billOf(instant, crafts) {
  const total = new Map();
  let left = crafts;
  for (const part of instant?.parts ?? []) {
    const n = Math.min(left, part.crafts);
    left -= n;
    for (const r of part.requirements) if (n > 0 && r.need > 0) total.set(r.name, (total.get(r.name) ?? 0) + n * r.need);
  }
  return [...total].map(([name, n]) => `${fmt(n)} ${name}`).join(', ');
}

/** Texts of one quest for a screen: how, unlocks, value, warnings, reason. */
function describeQuest(e, c, H) {
  const ch = e.chosen, v = e.value, a = c.a, rune = H.temporalRune;
  const rate = p => (p ? `about ${fmt(p * 3600, p * 3600 < 10 ? 1 : 0)} progress per hour` : '');
  const place = key => (e.places ?? []).find(p => p.whereId === (key === 'active' ? ch.activeWhereId : ch.offlineWhereId));
  const bill = ch.crafts ? billOf(e.instant, ch.crafts) : '';
  const crafting = ch.crafts ? `${e.instant.text}${bill ? ` ${plural(ch.crafts, 'craft')} use ${bill}.` : ''}` : '';
  const inPlay = ch.activeSeconds != null ? ` In play it would take about ${formatDuration(ch.activeSeconds)}${ch.activeWhereId !== 'anywhere' ? ` in ${ch.activeWhere}` : ''}.` : '';
  e.how = e.state === 'ready' ? 'The goal is reached: claim it in the Quests panel.'
    : e.state === 'blocked' ? `Not available yet. ${e.blockedBy.map(b => b.text).join('. ')}.`
    : ch.mode === 'craft' ? (e.coveredBy ? `Nothing extra to do: the ${fmt(e.coveredBy.crafts)} Armory chests you craft for ${joinNames(e.coveredBy.quests.map(n => `"${n}"`))} count here too (any crafted temporary item does).` : crafting)
    : ch.mode === 'rune' ? `Go to ${ch.where} and craft ${plural(ch.runes, rune.name)} (${rune.costText} each): ${fmt(rune.hours)} hours of offline kills are paid at once, ${rate(place('offline')?.offline)}, so about ${fmt((place('offline')?.offline ?? 0) * rune.seconds * ch.runes, 0)} in total. Without a rune: about ${formatDuration(ch.offlineSeconds)} parked there.${inPlay}`
    : ch.mode === 'active' ? `${crafting ? `${crafting} Then ` : ''}${ch.activeWhereId === 'anywhere' ? (crafting ? 'play anywhere' : 'Play anywhere') : `${crafting ? 'play' : 'Play'} in ${ch.activeWhere}`}: ${rate(place('active')?.active)} (${e.basis}).`
    : ch.mode === 'offline' ? `Close the game while standing in ${ch.offlineWhere}${e.anyDimension ? ' (any dimension is about as good)' : ''}: ${rate(place('offline')?.offline)} offline (${e.basis}).${inPlay}`
    : `No rate is known for this quest type${e.whereHint.length ? `; the target appears in ${joinNames(e.whereHint)}` : ''}.`;
  e.offlineNote = e.state !== 'doable' || ch.mode === 'craft' || ch.mode === 'ready' ? null
    : ch.offlineSeconds != null ? `Also moves offline: about ${formatDuration(ch.offlineSeconds)} parked in ${ch.offlineWhere}.` : 'Does not move while the game is closed.';
  const cost = v.cost != null ? ` (${fmt(v.cost)} coins${v.costCovered === false ? `, you hold ${fmt(c.coins)}` : ''})` : '';
  e.unlocks = v.kind === 'none' ? [] : [`${v.kind === 'bundle' ? 'Quest bundle' : v.kind === 'evolution' ? 'Evolution upgrade' : 'Upgrade'} "${v.name}"${cost}`];
  if (e.opens.length) e.unlocks.push(`Opens ${plural(e.opens.length, 'quest')}: ${joinNames(e.opens.map(x => `"${x.name}"`), 4)}`);
  if (e.downstream.length) e.unlocks.push(`Best rewards further down: ${e.downstream.map(x => `"${x.name}" (${x.short})`).join(', ')}`);
  e.valueText = `${v.text}${e.leadsTo ? ` Leads to "${e.leadsTo.name}" (${e.leadsTo.short}).` : ''}`;
  e.warnings = [...(v.warnings ?? [])];
  if (e.event?.secondsLeft != null) {
    const need = ch.mode === 'offline' ? ch.offlineSeconds : ch.mode === 'active' ? ch.activeSeconds : 0;
    e.warnings.push(`Event "${e.event.name}" ends in ${formatDuration(e.event.secondsLeft)}${need != null && need > e.event.secondsLeft ? ': not enough time left at this pace' : ''}.`);
  }
  if (e.instant?.needsFreeArmorySlot && ch.crafts > 0) e.warnings.push(`Each crafted chest needs a free Armory slot${c.freeArmorySlots != null ? ` (you have ${fmt(c.freeArmorySlots)})` : ''}: break items as you go.`);
  if (v.kind !== 'none' && v.costCovered === false && e.state !== 'blocked') e.warnings.push(`You cannot pay for "${v.name}" yet: ${fmt(v.cost)} coins, you hold ${fmt(c.coins)}.`);
  const step = ch.mode === 'rune' ? H.runePlan.steps.find(st => st.finishes.includes(e.id)) : null;
  const lead = step ? maxBy(step.finishes.map(id => c.byId.get(id)), x => x.score ?? 0) : null;
  const effort = ch.mode === 'craft' ? (e.coveredBy ? 'no extra work' : plural(ch.crafts, 'craft')) : ch.mode === 'rune' ? plural(ch.runes, rune.name) : ch.mode === 'offline' ? `about ${formatDuration(ch.offlineSeconds)} offline` : ch.mode === 'active' ? `about ${formatDuration((ch.craftSeconds ?? 0) + ch.activeSeconds)} of play` : '';
  e.reason = e.state === 'ready' ? 'Goal reached: claim it.'
    : e.state === 'blocked' ? e.blockedBy[0]?.text ?? 'Blocked.'
    : e.effortSeconds == null ? 'The model has no rate for this quest type.'
    : lead && lead.id !== e.id ? `Free with the ${rune.name} you craft for "${lead.name}": the same ${fmt(rune.hours)} hours of offline kills finish this one too.`
    : e.effortSeconds <= a.quickWinSeconds ? `Quick win: ${effort}${e.worth > 0 ? ` for ${v.short}` : e.leadsTo ? `, and it opens the way to "${e.leadsTo.name}" (${e.leadsTo.short})` : ''}.`
    : e.leadsTo && !(e.ownScore >= e.score) ? `Gate: it opens the way to "${e.leadsTo.name}" (${e.leadsTo.short}), ${plural(e.leadsTo.steps, 'quest')} further on; ${effort}.`
    : e.worth > 0 ? `${v.short} for ${effort}.`
    : `No income gain the model can price; ${effort}.`;
}

function toNext(e) {
  const ch = e.chosen;
  const where = ch.mode === 'ready' ? 'Quests panel: claim it' : ch.mode === 'offline' ? `Offline: park in ${ch.offlineWhere}${e.anyDimension ? ' (any dimension works)' : ''}`
    : ch.mode === 'rune' ? `${ch.where}: craft ${ch.runes === 1 ? 'a' : fmt(ch.runes)} ${e.burst?.name ?? 'Temporal Rune'}${ch.runes === 1 ? '' : 's'} there` : ch.where ?? 'Anywhere in play';
  const eta = ch.mode === 'ready' ? 0 : ch.mode === 'craft' || ch.mode === 'rune' ? ch.effortSeconds : ch.activeSeconds != null ? (ch.craftSeconds ?? 0) + ch.activeSeconds : null;
  return { questId: e.id, name: e.name, where, whereId: ch.mode === 'ready' ? 'claim' : ch.whereId, etaSeconds: eta, confidence: ch.mode === 'craft' ? 'code' : e.confidence,
    unlocks: e.unlocks, valueText: e.valueText, helper: e.helper, route: e.route, reason: e.reason,
    mode: ch.mode, offlineSeconds: ch.offlineSeconds, crafts: ch.crafts, runes: ch.runes, coveredBy: e.coveredBy ?? null, how: e.how, text: e.text, progress: e.progress, goal: e.goal, score: e.score, scope: e.scope, warnings: e.warnings };
}
