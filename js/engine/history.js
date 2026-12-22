// History and self-calibration: what a list of save snapshots says about the account over time, and how well the
// income model matches what the game really paid. Pure ES module, no dependencies besides engine/income.js; runs in
// the browser and in Node. Storage lives in core/historyStore.js; this file only computes.
//
// THE RECORD (one per changed save; `capture(game, save)`)
//   { ...snapshot v1 of income.js (v, time, totalSP, unclaimedSP, slayerPoints, coins, lifetimeCoins, map, counters),
//     h: 1                 format of the additions below
//     acct: 'a1b2c3d4'     which account the record belongs to: a hash of the save's "Started Date" (the moment the
//                          account was created). Not one of the private save values, and it never leaves this computer
//                          unless the player exports the history file.
//     x: { coinRecord }    extra totals for the timeline (coin record of the current ascension)
//     m: { ... } }         what the income model said at that moment, as "unit values" (see modelValues)
//   A record is a superset of the v1 snapshot, so income.js incomeFromSnapshots / activityFromSnapshots accept it.
//   No private save value (Owner Id, Nexus Code, Nexus Name, Soul Resonance) is read here.
//
// MEASURED INCOME (income.js incomeFromSnapshots)
//   Souls are reconstructed from the Slayer Points earned (Total + pending only grow inside one Ultra Ascension, and
//   an ascension only moves pending to Total, so the sum is continuous across ascensions). Coins are the growth of
//   the game's Lifetime Coins counter. Both count everything the game paid: kills, offline, minigames, minions, quests.
//
// PREDICTED INCOME FOR THE SAME INTERVAL
//   The save does not record time played, so a prediction "per second" would mostly test a guess about how long the
//   player was active. Instead the prediction is built from what the counters say happened in the interval:
//     souls = normal kills x souls per kill + Giants x souls per Giant + Rage uses x souls per Rage use
//             + offline kills x souls per offline kill + Chest Hunts / Ascending Heights / Grapple Runs x souls per run
//     coins = online seconds x mean CpS + normal kills x (pick-ups + kill coins per kill) + Rage uses x coins per use
//             + boxes x (Lucky Coins + Extreme Coins per box) + minigame runs x coins per run + offline seconds x rate
//   Every "per something" value is stored in the record at capture time (record.m), because it cannot be rebuilt
//   later without the save. Box tiers (Silver / Golden) are applied from what the interval's counters show.
//   The prediction is made twice, with the unit values of the older and of the newer record: `low` .. `high`, and
//   their geometric mean as the single figure. measured / predicted is the interval's ratio.
//
// WHAT COUNTS AS COMPARABLE (strict on purpose)
//   not measured at all   another account; an Ultra Ascension in between (the Slayer Point totals restart); a counter
//                         that can only grow went down (an older or different save was loaded): status 'break'
//   measured, but NOT used for calibration ("calibrates: false", with the reasons listed):
//     - an ascension happened inside the interval: Soul Reaper jumps with the claimed Slayer Points and the equipment
//       is reset, so the model before and after differ and the moment of the ascension inside the interval is unknown
//     - the model moved by more than x1.5 between the two records (purchases inside the interval)
//     - model values missing on either side, or made by another version of the model or of this file
//     - too short (under 2 minutes), fewer than 20 Slayer Points earned, or nothing the model prices happened
//   Calibration = measured / predicted per kind of activity, over the intervals that pass all of the above.
//
// KIND OF AN INTERVAL: the part of the prediction that carries at least half of the predicted souls:
//   'offline' (game closed), 'active' (normal kills and Giants), 'rage' (Rage Mode), 'minigames' (Chest Hunt soul
//   tokens, Ascending Heights, Grapple Run), otherwise 'mixed'; 'idle' when nothing happened. Without model values the
//   counters alone decide between 'offline', 'active' and 'idle'.
//
// NOT MODELLED, so it shows up as measured income above the prediction: Bonus Stage rewards, minions, quests, daily
// bonuses, the Jewels of Soul coin purchase. Intervals that contain a Bonus Stage are flagged (`unmodelled`).

import { snapshot, incomeFromSnapshots, buildIncomeModel, resolveActivity, expectedSoulsPerSecond, expectedCoinsPerSecond,
  expectedOfflineSoulsPerSecond, expectedOfflineCoinsPerSecond, expectedMinigameIncome, BOX_TIER_MULTIPLIER } from './income.js';

// ───────────────────────────── constants ─────────────────────────────

/** Format of the additions to the v1 snapshot (h) and of the model block (m.v). Raise MODEL_VALUES_VERSION when modelValues changes. */
export const RECORD_VERSION = 1;
export const MODEL_VALUES_VERSION = 1;

/** Counters of the v1 snapshot (income.js readState). All of them only grow inside one account. */
export const COUNTER_KEYS = Object.freeze(['enemiesSlayed', 'arrowKills', 'windDashKills', 'giantsSlayed', 'idleKills', 'randomBoxes', 'silverBoxes',
  'goldenBoxes', 'rageModes', 'chestHunts', 'bonusStages', 'boosts', 'ascensions', 'ultraAscensions', 'ascendingHeights', 'grappleRuns', 'collectables']);

/** Shape of record.m: group -> field -> 1 (a number) or 3 (one number per box mix: normal, Silver, Golden). server.py mirrors this table. */
export const MODEL_SHAPE = Object.freeze({
  souls: { kill: 1, giant: 1, rage: 1, offline: 1, chestHunt: 1, ascendingHeights: 1, grappleRun: 1 },
  event: { uptime: 1, multiplier: 1, silver: 1, golden: 1 },
  coins: { second: 3, kill: 3, rage: 3, lucky: 3, extreme: 3, chestHunt: 3, ascendingHeights: 3, grappleRun: 3, offline: 1 },
  per: { idleKill: 1, rage: 1, rageKills: 1, killsPerSecond: 1, boxesPerSecond: 1 },
  rate: { souls: 1, coins: 1, offlineSouls: 1, offlineCoins: 1 },
});

/**
 * Thinning: how many snapshots survive, by age (seconds, measured from the newest snapshot of the account). One
 * snapshot is kept per slot of `every` seconds (the first one of the slot). Thinning a thinned list changes nothing,
 * so the browser and the copy on disk settle on the same list.
 * Roughly 72 + 84 + 96 + 76 snapshots for the last three months, then 52 per year.
 */
export const THIN_TIERS = Object.freeze([
  { maxAge: 6 * 3600, every: 300 },          // last 6 hours: one per 5 minutes
  { maxAge: 2 * 86400, every: 1800 },        // last 2 days: one per half hour
  { maxAge: 14 * 86400, every: 3 * 3600 },   // last 2 weeks: one per 3 hours
  { maxAge: 90 * 86400, every: 86400 },      // last 3 months: one per day
  { maxAge: Infinity, every: 7 * 86400 },    // older: one per week
]);
/** Snapshots on both sides of an ascension or of an offline period are kept regardless of the slots for this long. */
export const PIN_AGE = 14 * 86400;
/** Hard cap per account; above it the snapshot whose neighbours are closest together goes first. */
export const MAX_RECORDS = 600;

/** What an interval needs before it is used for calibration (see the header). */
export const CALIBRATION_RULES = Object.freeze({ minSeconds: 120, minSlayerPoints: 20, maxDrift: 1.5 });
/** Share of the predicted souls one part needs to name the interval. */
export const KIND_SHARE = 0.5;
/** Fewest boxes in an interval before its own Silver / Golden shares replace the lifetime shares. Same as income.js OBSERVED_ACTIVITY_MIN.boxes. */
export const MIN_BOXES_FOR_TIERS = 10;
/** Quality of a calibration factor: 'good' needs this many intervals, this much time and a middle half within the spread. */
export const QUALITY_RULES = Object.freeze({ good: { n: 5, seconds: 3600, spread: 1.5 }, fair: { n: 3 } });
/** A factor within this distance of 1 reads as "the model matches". */
export const MATCH_TOLERANCE = 0.1;
/** Measured coins this many times the prediction are reported as a burst. */
export const BURST_RATIO = 100;
/** Windows for "measured income from an earlier snapshot to now" (the rules views/advisor.js used with its own list). */
export const WINDOW_RULES = Object.freeze({ minSeconds: 60, goodMin: 300, goodMax: 7200, maxAge: 3 * 86400, limit: 20, step: 1.3 });

export const KINDS = Object.freeze(['offline', 'active', 'rage', 'minigames']);
export const KIND_LABEL = Object.freeze({ offline: 'Game closed', active: 'Active play', rage: 'Rage-heavy play', minigames: 'Minigames', mixed: 'Mixed play',
  idle: 'No activity', ultraAscension: 'Ultra Ascension', break: 'Not one timeline' });
/** Which parts of the souls prediction belong to which kind. */
const SOUL_PART_KIND = Object.freeze({ kills: 'active', giants: 'active', rage: 'rage', offline: 'offline', chestHunt: 'minigames', ascendingHeights: 'minigames', grappleRun: 'minigames' });

// ───────────────────────────── small helpers ─────────────────────────────

const num = Number.isFinite;
const isObject = x => x != null && typeof x === 'object' && !Array.isArray(x);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
/** Names stored in a record (location ids): short and plain, the same rule server.py applies. */
const NAME = /^[A-Za-z0-9_ .-]{0,64}$/;
const round7 = v => (num(v) ? Number(v.toPrecision(7)) : 0);
const geo = (a, b) => (a === b ? a : a > 0 && b > 0 ? Math.sqrt(a) * Math.sqrt(b) : (a + b) / 2);
const sum = list => list.reduce((s, v) => s + v, 0);
function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** FNV-1a, 32 bit, as 8 hex digits. Only used to turn the account's start date into a short key. */
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 0x01000193); }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * A stable key for the account a save belongs to, made from "Started Date" only (when the account was created).
 * '0' when the save has no start date. Two accounts started in the same second would share a key; the timeline
 * checks (counters that go down) still split them.
 * @param {object} save indexSave(...)
 */
export function accountKey(save) {
  const started = save?.num ? save.num('Started Date', 0) : 0;
  return started > 0 ? fnv1a(String(started)) : '0';
}

// ───────────────────────────── the record ─────────────────────────────

/**
 * What the income model says at this moment, as values per event, so that a later interval can be predicted from its
 * counters without the save:
 *   souls   per normal small-enemy kill, per Giant, per Rage Mode use (all three WITHOUT the Souls Bonus event), per
 *           offline kill, per Chest Hunt (its Slayer Points at the current price), per Ascending Heights, per Grapple Run
 *   event   Souls Bonus: share of time it runs, its multiplier for a normal box, and the lifetime Silver / Golden shares
 *   coins   [normal, Silver, Golden box]: per online second (CpS with the mean event factors), per normal kill
 *           (pick-ups and kill coins), per Rage use, per box (Lucky Coins; Extreme Coins), per minigame run; and per
 *           offline second
 *   per     seconds per offline kill, seconds and kills per Rage use, the model's kills and boxes per second of play
 *   rate    the headline figures other screens use: souls and coins per second of active play under the lifetime
 *           habits of the save (minigames included as in engine/advisor.js), and the offline rates
 * Everything is for the location the player stands in (m.dim), not for the best one, because that is where the
 * interval's kills were made.
 */
export function modelValues(game, save) {
  const model = buildIncomeModel(game, save), D = model.derived;
  const { activity } = resolveActivity(game, save, {}, { model });
  const here = { dimension: 'current' }, noRage = { ...activity, ragesPerHour: 0 };
  const hasRage = !!(D.flags?.rageMode && D.rageMultiplier > 0 && D.rageDuration > 0);
  const allRage = hasRage ? { ...activity, ragesPerHour: 3600 / D.rageDuration } : null;     // Rage for the whole hour
  const run = expectedSoulsPerSecond(model, noRage, here), rage = allRage ? expectedSoulsPerSecond(model, allRage, here) : null;
  const factor = run.event?.factor > 0 ? run.event.factor : 1;
  const lifetimeTier = 1 + (activity.silverBoxShare ?? 0) * (BOX_TIER_MULTIPLIER.silver - 1) + (activity.goldenBoxShare ?? 0) * (BOX_TIER_MULTIPLIER.golden - 1);
  const offline = expectedOfflineSoulsPerSecond(model), offlineCoins = expectedOfflineCoinsPerSecond(model);
  const minigames = expectedMinigameIncome(model, activity, { priceAll: true });
  const per = (value, count) => (count > 0 && num(value) ? value / count : 0);

  const mixes = [[0, 0], [1, 0], [0, 1]].map(([silverBoxShare, goldenBoxShare]) => ({ ...activity, silverBoxShare, goldenBoxShare }));
  const coins = { second: [], kill: [], rage: [], lucky: [], extreme: [], chestHunt: [], ascendingHeights: [], grappleRun: [], offline: round7(offlineCoins.perSecond) };
  for (const mix of mixes) {
    const c0 = expectedCoinsPerSecond(model, { ...mix, ragesPerHour: 0 }, here);
    const c1 = allRage ? expectedCoinsPerSecond(model, { ...mix, ragesPerHour: allRage.ragesPerHour }, here) : null;
    const boxes = (D.events?.boxesPerSecond ?? 0) * (c0.events?.hit ?? 1);
    const mg = expectedMinigameIncome(model, mix, { priceAll: true }).parts;
    coins.second.push(round7(c0.passive));
    coins.kill.push(round7(per(c0.pickups + c0.enemies, run.killsPerSecond)));
    coins.rage.push(round7(c1 ? c1.rage * D.rageDuration : 0));
    coins.lucky.push(round7(per(c0.lucky, boxes)));
    coins.extreme.push(round7(per(c0.omg, boxes)));
    coins.chestHunt.push(round7(mg.chestHunt.coinsPerRun));
    coins.ascendingHeights.push(round7(mg.ascendingHeights.coinsPerRun));
    coins.grappleRun.push(round7(mg.grappleRun.coinsPerRun));
  }
  const headline = expectedSoulsPerSecond(model, activity), headlineCoins = expectedCoinsPerSecond(model, activity);
  return {
    v: MODEL_VALUES_VERSION, model: model.version ?? 0, dim: String(run.dimension ?? ''),
    souls: {
      kill: round7(per(run.parts.small, run.killsPerSecond) / factor), giant: round7(per(run.parts.giants, run.giantsPerSecond) / factor),
      rage: round7(rage ? rage.parts.rage * D.rageDuration / factor : 0), offline: round7(offline.soulsPerKill),
      chestHunt: round7(minigames.parts.chestHunt.soulsPerRun), ascendingHeights: round7(minigames.parts.ascendingHeights.soulsPerRun), grappleRun: round7(minigames.parts.grappleRun.soulsPerRun),
    },
    event: { uptime: round7(run.event?.uptime ?? 0), multiplier: round7((run.event?.meanMultiplier ?? 1) / lifetimeTier), silver: round7(activity.silverBoxShare ?? 0), golden: round7(activity.goldenBoxShare ?? 0) },
    coins,
    per: { idleKill: round7(offline.killInterval), rage: round7(hasRage ? D.rageDuration : 0), rageKills: round7(rage ? rage.killsPerSecond * D.rageDuration : 0),
      killsPerSecond: round7(run.killsPerSecond), boxesPerSecond: round7((D.events?.boxesPerSecond ?? 0) * (activity.boxHitFraction ?? 1)) },
    // the same sums engine/advisor.js uses for its time estimates: kills + minigame souls; coins without counting Chest Hunt twice
    rate: { souls: round7(headline.perSecond + minigames.soulsPerSecond), coins: round7(headlineCoins.perSecond + minigames.coinsPerSecond - minigames.parts.chestHunt.coinsPerSecond),
      offlineSouls: round7(offline.perSecond), offlineCoins: round7(offlineCoins.perSecond) },
  };
}

/**
 * The history record of a save: the v1 snapshot plus the account key, the extra totals and the model's unit values.
 * Returns null for a save without a "Last Played Date". When the model cannot be evaluated the record is still
 * returned, without `m`: it measures income but predicts nothing.
 * @param {object} game indexGame(...)  @param {object} save indexSave(...)
 */
export function capture(game, save) {
  const snap = snapshot(game, save);
  if (!(snap.time > 0)) return null;
  const record = { ...snap, h: RECORD_VERSION, acct: accountKey(save), x: { coinRecord: save.num('Current Ascension Coins Record', 0) } };
  try { record.m = modelValues(game, save); } catch { /* the snapshot alone still measures income */ }
  return sanitizeRecord(record);
}

function sanitizeModel(m) {
  if (!isObject(m) || m.v !== MODEL_VALUES_VERSION || !num(m.model)) return null;
  const out = { v: m.v, model: m.model, dim: typeof m.dim === 'string' && NAME.test(m.dim) ? m.dim : '' };
  for (const [group, fields] of Object.entries(MODEL_SHAPE)) {
    if (!isObject(m[group])) return null;
    out[group] = {};
    for (const [field, size] of Object.entries(fields)) {
      const value = m[group][field];
      if (size === 1) { if (!num(value) || value < 0) return null; out[group][field] = value; }
      else { if (!Array.isArray(value) || value.length !== size || !value.every(v => num(v) && v >= 0)) return null; out[group][field] = [...value]; }
    }
  }
  return out;
}

/**
 * A clean copy of a record with only the known fields, or null when it is not a usable record. Used for everything
 * that comes from outside: browser storage, an imported file, the local server. A broken model block is dropped and
 * the snapshot kept.
 */
export function sanitizeRecord(x) {
  if (!isObject(x) || x.v !== 1 || !num(x.time) || !(x.time > 0) || x.time > 1e11) return null;
  const out = { v: 1, time: x.time };
  for (const k of ['totalSP', 'unclaimedSP', 'slayerPoints', 'coins', 'lifetimeCoins']) {
    const value = x[k] ?? (k === 'slayerPoints' || k === 'lifetimeCoins' ? 0 : NaN);       // the first three are required
    if (!num(value) || value < 0) return null;
    out[k] = value;
  }
  out.map = typeof x.map === 'string' && NAME.test(x.map) ? x.map : null;
  if (!isObject(x.counters)) return null;
  out.counters = {};
  for (const k of COUNTER_KEYS) { const value = x.counters[k]; if (value !== undefined) { if (!num(value) || value < 0) return null; out.counters[k] = value; } }
  out.h = RECORD_VERSION;
  out.acct = typeof x.acct === 'string' && /^[0-9a-f]{1,16}$/.test(x.acct) ? x.acct : '0';
  out.x = { coinRecord: num(x.x?.coinRecord) && x.x.coinRecord >= 0 ? x.x.coinRecord : 0 };
  const m = sanitizeModel(x.m);
  if (m) out.m = m;
  return out;
}

/** Records of several lists as one list: cleaned, oldest first, one per (account, time). Later lists win a tie only when they carry model values the earlier one lacks. */
export function mergeRecords(...lists) {
  const byKey = new Map();
  for (const list of lists) for (const raw of Array.isArray(list) ? list : []) {
    const r = sanitizeRecord(raw);
    if (!r) continue;
    const key = `${r.acct}|${r.time}`, have = byKey.get(key);
    if (!have || (!have.m && r.m)) byKey.set(key, r);
  }
  return [...byKey.values()].sort((a, b) => a.time - b.time || (a.acct < b.acct ? -1 : a.acct > b.acct ? 1 : 0));
}

const byAccount = records => {
  const groups = new Map();
  for (const r of records) { const k = r.acct ?? '0'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  for (const list of groups.values()) list.sort((a, b) => a.time - b.time);
  return groups;
};

/** Two neighbouring snapshots with an ascension, an Ultra Ascension or an offline period between them. */
function isBoundary(a, b) {
  const d = k => (b.counters?.[k] ?? 0) - (a.counters?.[k] ?? 0);
  return d('ascensions') !== 0 || d('ultraAscensions') !== 0 || d('idleKills') !== 0;
}

/**
 * Drops snapshots so the history can run for months: dense for the recent past, sparse for the old (THIN_TIERS).
 * Always kept: the oldest and the newest snapshot of every account, both sides of an Ultra Ascension, and for
 * PIN_AGE both sides of an ascension or an offline period (they make clean intervals for the calibration).
 * @param {object[]} records  @param {{tiers?: object[], pinAge?: number, max?: number}} [opts]
 * @returns {object[]} oldest first
 */
export function thin(records, opts = {}) {
  const tiers = opts.tiers ?? THIN_TIERS, pinAge = opts.pinAge ?? PIN_AGE, max = Math.max(2, opts.max ?? MAX_RECORDS), out = [];
  for (const list of byAccount(records).values()) {
    const newest = list[list.length - 1].time, pinned = new Set([0, list.length - 1]);
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1], b = list[i];
      const ultra = (b.counters?.ultraAscensions ?? 0) !== (a.counters?.ultraAscensions ?? 0);
      if (ultra || (newest - a.time <= pinAge && isBoundary(a, b))) { pinned.add(i - 1); pinned.add(i); }
    }
    const seen = new Set();
    const keep = list.filter((r, i) => {
      const age = newest - r.time, t = tiers.findIndex(x => age <= x.maxAge), tier = tiers[t < 0 ? tiers.length - 1 : t];
      const key = `${tier.every}:${Math.floor(r.time / tier.every)}`, first = !seen.has(key);
      seen.add(key);
      return first || pinned.has(i);
    });
    while (keep.length > max) {
      let drop = 1;
      for (let i = 2; i < keep.length - 1; i++) if (keep[i + 1].time - keep[i - 1].time < keep[drop + 1].time - keep[drop - 1].time) drop = i;
      keep.splice(drop, 1);
    }
    out.push(...keep);
  }
  return out.sort((a, b) => a.time - b.time);
}

// ───────────────────────────── intervals ─────────────────────────────

/** The prediction of one interval with the unit values of one record. `d` = counter differences, `shares` = [normal, Silver, Golden] or null. */
function predictWith(m, d, seconds, shares) {
  const kills = Math.max(0, d.enemiesSlayed ?? 0), giants = clamp(d.giantsSlayed ?? 0, 0, kills), rages = Math.max(0, d.rageModes ?? 0);
  // kills made in Rage cannot be told apart in the counters: the model's kills per Rage use are taken out of the small kills
  const rageKills = Math.min(kills - giants, rages * m.per.rageKills), normal = kills - giants - rageKills;
  const idle = Math.max(0, d.idleKills ?? 0), offlineSeconds = Math.min(seconds, idle * m.per.idleKill), onlineSeconds = seconds - offlineSeconds;
  const boxes = Math.max(0, d.randomBoxes ?? 0), run = k => Math.max(0, d[k] ?? 0);
  const w = shares ?? [Math.max(0, 1 - m.event.silver - m.event.golden), m.event.silver, m.event.golden];
  const tier = w[0] + BOX_TIER_MULTIPLIER.silver * w[1] + BOX_TIER_MULTIPLIER.golden * w[2];
  const event = 1 + m.event.uptime * (m.event.multiplier * tier - 1);                  // income.js soulsEventFactor
  const mix = a => a[0] * w[0] + a[1] * w[1] + a[2] * w[2];
  const S = m.souls, C = m.coins;
  return {
    offlineSeconds, onlineSeconds, normalKills: normal, rageKills, eventFactor: event,
    souls: { kills: normal * S.kill * event, giants: giants * S.giant * event, rage: rages * S.rage * event, offline: idle * S.offline,
      chestHunt: run('chestHunts') * S.chestHunt, ascendingHeights: run('ascendingHeights') * S.ascendingHeights, grappleRun: run('grappleRuns') * S.grappleRun },
    coins: { passive: onlineSeconds * mix(C.second), kills: normal * mix(C.kill), rage: rages * mix(C.rage), lucky: boxes * mix(C.lucky), extreme: boxes * mix(C.extreme),
      chestHunt: run('chestHunts') * mix(C.chestHunt), ascendingHeights: run('ascendingHeights') * mix(C.ascendingHeights), grappleRun: run('grappleRuns') * mix(C.grappleRun),
      offline: offlineSeconds * C.offline },
  };
}

function combine(ends, key) {
  const totals = ends.map(e => sum(Object.values(e[key]))), parts = {};
  for (const k of Object.keys(ends[0][key])) parts[k] = ends.length === 2 ? geo(ends[0][key][k], ends[1][key][k]) : ends[0][key][k];
  const low = Math.min(...totals), high = Math.max(...totals);
  return { total: sum(Object.values(parts)), low, high, drift: low > 0 ? high / low : high > 0 ? Infinity : 1, parts };
}

const usableModel = m => !!m && m.v === MODEL_VALUES_VERSION;

/**
 * One interval between two records (older first).
 * @returns {{
 *   from: number, to: number, seconds: number,
 *   status: 'ok'|'break', boundary: null|'account'|'ultraAscension'|'timeline', reason: string|null,
 *   kind: string, kindShare: number|null,                 see KIND_LABEL; share of the predicted souls behind the kind
 *   counters: object,                                     differences of the counters
 *   ascensions: number, offlineSeconds: number|null, onlineSeconds: number|null, rageSeconds: number|null,
 *   boxShares: number[]|null,                             [normal, Silver, Golden] measured in the interval, when it had enough boxes
 *   measured: { slayerPoints, souls, soulsPerSecond, coins: number|null, coinsPerSecond: number|null } | null,
 *   predicted: { souls: {total, low, high, drift, parts}, coins: {total, low, high, drift, parts} } | null,
 *   ratio: { souls: number|null, coins: number|null },    measured / predicted
 *   headline: { soulsPerSecond, coinsPerSecond } | null,  what other screens showed for active play (mean of both records)
 *   unmodelled: string[],                                 things that happened and the model does not price
 *   calibrates: boolean, why: string[]                    used for calibration, or the reasons it is not
 * }}
 */
export function analyzeInterval(a, b) {
  const seconds = b.time - a.time, d = {};
  for (const k of COUNTER_KEYS) d[k] = (b.counters?.[k] ?? 0) - (a.counters?.[k] ?? 0);
  const out = { from: a.time, to: b.time, seconds, status: 'ok', boundary: null, reason: null, kind: 'idle', kindShare: null, counters: d,
    ascensions: Math.max(0, d.ascensions), offlineSeconds: null, onlineSeconds: null, rageSeconds: null, boxShares: null,
    measured: null, predicted: null, ratio: { souls: null, coins: null }, headline: null, unmodelled: [], calibrates: false, why: [] };
  const stop = (boundary, kind, reason) => Object.assign(out, { status: 'break', boundary, kind, reason, why: [reason] });
  if ((a.acct ?? '0') !== (b.acct ?? '0')) return stop('account', 'break', 'The two snapshots belong to different accounts.');
  if (d.ultraAscensions !== 0) return stop('ultraAscension', 'ultraAscension', 'An Ultra Ascension lies between the two snapshots: the Slayer Point totals start again, so nothing is measured across it.');
  const backwards = COUNTER_KEYS.filter(k => d[k] < 0);
  const base = incomeFromSnapshots(a, b);
  if (backwards.length || !base.comparable || (a.lifetimeCoins > 0 && b.lifetimeCoins < a.lifetimeCoins)) {
    return stop('timeline', 'break', backwards.length ? `A counter that only grows went down (${backwards[0]}): an older or a different save was loaded.` : `Not comparable: ${base.reason ?? 'Lifetime Coins went down'}.`);
  }
  out.measured = { slayerPoints: base.slayerPoints, souls: base.souls, soulsPerSecond: base.soulsPerSecond, coins: base.coins, coinsPerSecond: base.coinsPerSecond };
  const boxes = Math.max(0, d.randomBoxes);
  if (boxes >= MIN_BOXES_FOR_TIERS) {
    const golden = clamp(d.goldenBoxes / boxes, 0, 1), silver = clamp(d.silverBoxes / boxes, 0, 1 - golden);
    out.boxShares = [1 - silver - golden, silver, golden];
  }
  if (d.bonusStages > 0) out.unmodelled.push('bonusStages');

  const ends = [a, b].filter(r => usableModel(r.m));
  const sameModel = ends.length === 2 && a.m.model === b.m.model;
  if (ends.length) {
    const predictions = ends.map(r => predictWith(r.m, d, seconds, out.boxShares));
    out.predicted = { souls: combine(predictions, 'souls'), coins: combine(predictions, 'coins') };
    out.offlineSeconds = sum(predictions.map(p => p.offlineSeconds)) / predictions.length;
    out.onlineSeconds = seconds - out.offlineSeconds;
    out.rageSeconds = Math.min(out.onlineSeconds, Math.max(0, d.rageModes) * sum(ends.map(r => r.m.per.rage)) / ends.length);
    out.headline = { soulsPerSecond: ends.length === 2 ? geo(a.m.rate.souls, b.m.rate.souls) : ends[0].m.rate.souls, coinsPerSecond: ends.length === 2 ? geo(a.m.rate.coins, b.m.rate.coins) : ends[0].m.rate.coins };
    const P = out.predicted.souls, byKind = {};
    for (const [part, value] of Object.entries(P.parts)) byKind[SOUL_PART_KIND[part]] = (byKind[SOUL_PART_KIND[part]] ?? 0) + value;
    const [top, topValue] = Object.entries(byKind).sort((x, y) => y[1] - x[1])[0];
    if (P.total > 0) { out.kindShare = topValue / P.total; out.kind = out.kindShare >= KIND_SHARE ? top : 'mixed'; }
    if (P.total > 0 && out.measured.souls > 0) out.ratio.souls = out.measured.souls / P.total;
    if (out.predicted.coins.total > 0 && out.measured.coins > 0) out.ratio.coins = out.measured.coins / out.predicted.coins.total;
  } else {
    // counters only: no unit values to weigh the parts with
    out.kind = d.enemiesSlayed > 0 ? (d.idleKills > 10 * d.enemiesSlayed ? 'offline' : 'active') : d.idleKills > 0 ? 'offline' : 'idle';
  }

  const R = CALIBRATION_RULES, why = out.why;
  if (out.ascensions > 0) why.push(`${out.ascensions === 1 ? 'An ascension' : `${out.ascensions} ascensions`} inside the interval: the model before and after differ, and the moment is unknown.`);
  if (ends.length < 2) why.push('The model\'s values are missing for one of the two snapshots.');
  else if (!sameModel) why.push('The two snapshots were valued by different versions of the model.');
  if (seconds < R.minSeconds) why.push('Shorter than two minutes.');
  if (out.measured.slayerPoints < R.minSlayerPoints) why.push('Too few Slayer Points were earned to measure souls from.');
  if (out.predicted && !(out.predicted.souls.total > 0)) why.push('Nothing the model prices happened.');
  if (out.predicted && ends.length === 2 && out.predicted.souls.drift > R.maxDrift && out.ascensions === 0) why.push('The model changed by more than half inside the interval (purchases, another location).');
  out.calibrates = why.length === 0;
  return out;
}

/** All intervals between neighbouring records of one account (records oldest first; other accounts are ignored via `acct`). */
export function analyzeIntervals(records, acct = null) {
  const list = records.filter(r => acct == null || (r.acct ?? '0') === acct).sort((a, b) => a.time - b.time), out = [];
  for (let i = 1; i < list.length; i++) if (list[i].time > list[i - 1].time) out.push(analyzeInterval(list[i - 1], list[i]));
  return out;
}

/**
 * Neighbouring intervals of the same kind as one row, for display: measured and predicted amounts add up, the ratio
 * is the ratio of the sums. An interval with an ascension inside, a break, or a different kind starts a new row.
 * @returns {Array} same fields as an interval, plus `intervals` (how many were merged) and `calibrating` (how many of them calibrate)
 */
export function episodes(intervals) {
  const out = [];
  const mergeable = (e, i) => e.status === 'ok' && i.status === 'ok' && e.kind === i.kind && e.ascensions === 0 && i.ascensions === 0 && e.to === i.from && !!e.predicted === !!i.predicted;
  const addParts = (into, from) => { for (const [k, v] of Object.entries(from)) into[k] = (into[k] ?? 0) + v; };
  for (const i of intervals) {
    const e = out[out.length - 1];
    if (!e || !mergeable(e, i)) {
      out.push({ ...i, counters: { ...i.counters }, measured: i.measured ? { ...i.measured } : null, why: [...i.why], unmodelled: [...i.unmodelled],
        predicted: i.predicted ? { souls: { ...i.predicted.souls, parts: { ...i.predicted.souls.parts } }, coins: { ...i.predicted.coins, parts: { ...i.predicted.coins.parts } } } : null,
        ratio: { ...i.ratio }, intervals: 1, calibrating: i.calibrates ? 1 : 0 });
      continue;
    }
    for (const k of COUNTER_KEYS) e.counters[k] += i.counters[k];
    for (const k of ['slayerPoints', 'souls']) e.measured[k] += i.measured[k];
    e.measured.coins = e.measured.coins == null || i.measured.coins == null ? null : e.measured.coins + i.measured.coins;
    if (e.predicted) for (const key of ['souls', 'coins']) {
      const P = e.predicted[key], Q = i.predicted[key];
      P.total += Q.total; P.low += Q.low; P.high += Q.high; P.drift = Math.max(P.drift, Q.drift); addParts(P.parts, Q.parts);
    }
    for (const k of ['offlineSeconds', 'onlineSeconds', 'rageSeconds']) e[k] = e[k] == null || i[k] == null ? null : e[k] + i[k];
    if (e.headline && i.headline) for (const k of ['soulsPerSecond', 'coinsPerSecond']) e.headline[k] = (e.headline[k] * e.seconds + i.headline[k] * i.seconds) / (e.seconds + i.seconds);
    e.to = i.to; e.seconds += i.seconds; e.intervals += 1; e.calibrating += i.calibrates ? 1 : 0;
    e.calibrates = e.calibrating === e.intervals;
    for (const u of i.unmodelled) if (!e.unmodelled.includes(u)) e.unmodelled.push(u);
    for (const w of i.why) if (!e.why.includes(w)) e.why.push(w);
    e.boxShares = null; e.kindShare = null;
    e.measured.soulsPerSecond = e.measured.souls / e.seconds;
    e.measured.coinsPerSecond = e.measured.coins == null ? null : e.measured.coins / e.seconds;
    e.ratio.souls = e.predicted?.souls.total > 0 && e.measured.souls > 0 ? e.measured.souls / e.predicted.souls.total : null;
    e.ratio.coins = e.predicted?.coins.total > 0 && e.measured.coins > 0 ? e.measured.coins / e.predicted.coins.total : null;
  }
  return out;
}

// ───────────────────────────── calibration ─────────────────────────────

function factorOf(samples, robust = true) {
  // samples: [{ measured, predicted, seconds }]; robust: the median of the ratios once there are enough of them
  const ok = samples.filter(s => s.measured > 0 && s.predicted > 0);
  if (!ok.length) return { factor: null, pooled: null, low: null, high: null, n: 0, seconds: 0, quality: 'none' };
  const ratios = ok.map(s => s.measured / s.predicted).sort((x, y) => x - y);
  const pooled = sum(ok.map(s => s.measured)) / sum(ok.map(s => s.predicted)), seconds = sum(ok.map(s => s.seconds));
  // a few intervals: the pooled ratio; from three on: the median, which one lucky Random Event cannot move
  const factor = robust && ok.length >= QUALITY_RULES.fair.n ? quantile(ratios, 0.5) : pooled;
  const q1 = quantile(ratios, 0.25), q3 = quantile(ratios, 0.75), G = QUALITY_RULES.good;
  // when the ratio of the sums is the factor, it also has to agree with the typical interval to count as good
  const median = quantile(ratios, 0.5), agrees = robust || Math.max(pooled / median, median / pooled) <= G.spread;
  const quality = ok.length >= G.n && seconds >= G.seconds && q3 / q1 <= G.spread && agrees ? 'good' : ok.length >= QUALITY_RULES.fair.n ? 'fair' : 'weak';
  return { factor, pooled, low: ratios[0], high: ratios[ratios.length - 1], n: ok.length, seconds, quality };
}

/**
 * Calibration from analysed intervals: measured / predicted per kind of activity, over the intervals that calibrate.
 *   factor   above 1 = the player earns more than the model shows (the model is pessimistic), below 1 = less
 *            souls: the median of the intervals' ratios from 3 intervals on (the ratio of the sums before that);
 *            coins: always the ratio of the sums (`pooled`)
 *   quality  'good' (at least 5 intervals, an hour in total, the middle half of the ratios within x1.5; for coins the
 *            ratio of the sums must also be within x1.5 of the median), 'fair' (at least 3 intervals), 'weak' (1 or 2), 'none'
 * `soulsPerKill` is the factor for income.js assumptions.calibration (ONE souls-per-kill multiplier): the 'active'
 * factor when its quality is at least 'fair', otherwise 1 with the reason.
 * @returns {{byKind: Record<string, {souls: object, coins: object}>, overall: {souls: object, coins: object},
 *            soulsPerKill: {value: number, basis: string}, used: number, skipped: number}}
 */
export function calibrate(intervals) {
  const usable = intervals.filter(i => i.calibrates && i.predicted);
  const samples = (list, key) => list.map(i => ({ measured: i.measured[key] ?? 0, predicted: i.predicted[key].total, seconds: i.seconds }));
  // coins are paid in rare large lumps (Extreme Coins, token payouts under stacked events): a median would describe
  // the many intervals without a lump, so coins use the ratio of the sums
  const of = list => ({ souls: factorOf(samples(list, 'souls')), coins: factorOf(samples(list, 'coins'), false) });
  const byKind = {};
  for (const kind of KINDS) byKind[kind] = of(usable.filter(i => i.kind === kind));
  const active = byKind.active.souls;
  const soulsPerKill = active.factor != null && active.quality !== 'weak'
    ? { value: active.factor, basis: `measured over ${active.n} intervals of active play (${active.quality})` }
    : { value: 1, basis: active.n ? 'only one or two intervals of active play so far: not applied' : 'no clean interval of active play yet' };
  return { byKind, overall: of(usable), soulsPerKill, used: usable.length, skipped: intervals.filter(i => i.status === 'ok').length - usable.length };
}

// ───────────────────────────── measured income to now ─────────────────────────────

/**
 * Measured income from each earlier record to `now` (the record or v1 snapshot of the save on screen; it does not
 * have to be stored). The same rules views/advisor.js applied to its own list: windows of the same account and
 * Ultra Ascension, at least a minute long, not older than three days, shortest first; `chosen` is the window the
 * player picked (opts.windowTime = time of its start) or, automatically, the longest one between 5 minutes and 2
 * hours, else the shortest longer than that, else the longest there is. At most `limit` windows are returned, each
 * at least `step` times longer than the one before.
 * @returns {{now: object, windows: {from: object, result: object}[], chosen: {from: object, result: object}|null, auto: boolean}}
 */
export function measureWindows(records, now, opts = {}) {
  const W = { ...WINDOW_RULES, ...opts };
  if (!now || !(now.time > 0)) return { now: now ?? null, windows: [], chosen: null, auto: true };
  const sameAccount = r => now.acct == null || r.acct == null || r.acct === now.acct;
  let windows = (records ?? []).filter(r => r && r.v === 1 && r.time < now.time && now.time - r.time <= W.maxAge && sameAccount(r))
    .sort((a, b) => b.time - a.time).map(from => ({ from, result: incomeFromSnapshots(from, now) }))
    .filter(w => w.result.comparable && w.result.seconds >= W.minSeconds && w.result.soulsPerSecond > 0);          // shortest first
  const picked = windows.find(w => w.from.time === opts.windowTime) ?? null;
  const good = windows.filter(w => w.result.seconds >= W.goodMin && w.result.seconds <= W.goodMax);
  const auto = good[good.length - 1] ?? windows.find(w => w.result.seconds > W.goodMax) ?? windows[windows.length - 1] ?? null;
  const chosen = picked ?? auto;
  if (windows.length > W.limit) {
    let last = 0;
    windows = windows.filter((w, i) => { const keep = w === chosen || i === windows.length - 1 || w.result.seconds >= last * W.step; if (keep) last = w.result.seconds; return keep; });
    while (windows.length > W.limit) windows.splice(windows.findIndex((w, i) => i > 0 && w !== chosen), 1);
  }
  return { now, windows, chosen, auto: !picked };
}

/** The `observed` object engine/advisor.js rankPurchases and ascensionAdvice accept, from a window of measureWindows; null without one. */
export function observedFrom(window) {
  const r = window?.result;
  if (!r || !(r.soulsPerSecond > 0)) return null;
  return { soulsPerSecond: r.soulsPerSecond, ...(r.coinsPerSecond > 0 ? { coinsPerSecond: r.coinsPerSecond } : {}), seconds: r.seconds, from: window.from.time, to: window.from.time + r.seconds };
}

// ───────────────────────────── timeline ─────────────────────────────

/**
 * The account's totals over time, for charts.
 *   points: one per record: { time, sp (Total + pending), totalSP (claimed), pendingSP, unspentSP, coins (wallet), lifetimeCoins, coinRecord,
 *           ascensions, ultraAscensions, kills, idleKills, modelSouls, modelCoins (the model's headline rates, or null), run }
 *           `run` numbers the stretches without a break (another Ultra Ascension, or an older save loaded): draw one line per run
 *   marks:  [{ time, kind: 'ascension'|'ultraAscension', count }] at the first record after the event
 */
export function timeline(records, acct = null) {
  const list = records.filter(r => acct == null || (r.acct ?? '0') === acct).sort((a, b) => a.time - b.time), points = [], marks = [];
  let run = 0;
  list.forEach((r, i) => {
    const prev = list[i - 1], c = r.counters ?? {};
    if (prev) {
      const d = k => (c[k] ?? 0) - (prev.counters?.[k] ?? 0);
      if (d('ultraAscensions') !== 0 || COUNTER_KEYS.some(k => d(k) < 0)) run += 1;
      if (d('ultraAscensions') > 0) marks.push({ time: r.time, kind: 'ultraAscension', count: d('ultraAscensions') });
      else if (d('ascensions') > 0) marks.push({ time: r.time, kind: 'ascension', count: d('ascensions') });
    }
    points.push({ time: r.time, sp: r.totalSP + r.unclaimedSP, totalSP: r.totalSP, pendingSP: r.unclaimedSP, unspentSP: r.slayerPoints ?? 0, coins: r.coins, lifetimeCoins: r.lifetimeCoins ?? 0,
      coinRecord: r.x?.coinRecord ?? 0, ascensions: c.ascensions ?? 0, ultraAscensions: c.ultraAscensions ?? 0, kills: c.enemiesSlayed ?? 0, idleKills: c.idleKills ?? 0,
      modelSouls: usableModel(r.m) ? r.m.rate.souls : null, modelCoins: usableModel(r.m) ? r.m.rate.coins : null, run });
  });
  return { points, marks };
}

// ───────────────────────────── findings ─────────────────────────────

const times = f => (f >= 10 ? String(Math.round(f)) : f >= 3 ? String(Math.round(f * 2) / 2) : f.toFixed(1)).replace(/\.0$/, '');
const span = seconds => (seconds >= 2 * 86400 ? `${Math.round(seconds / 86400)} days` : seconds >= 2 * 3600 ? `${Math.round(seconds / 3600)} hours` : seconds >= 3600 ? '1 hour' : `${Math.max(1, Math.round(seconds / 60))} min`);
const basisText = F => `${F.n} ${F.n === 1 ? 'interval' : 'intervals'}, ${span(F.seconds)} in total`;
const QUALITY_NOTE = { good: '', fair: ' A fair sample: the figure can still move.', weak: ' A first hint only: one or two intervals are not enough to trust it.' };

/** One sentence pair about a factor. `what` = 'Game closed', 'Rage-heavy play' ... */
function factorFinding(id, what, F, unit) {
  const finding = factorSentence(id, what, F, unit);
  // one or two intervals are a hint, not a verdict: the tone is taken down a step
  if (F.quality === 'weak') finding.tone = { good: 'info', bad: 'warn' }[finding.tone] ?? finding.tone;
  return finding;
}
function factorSentence(id, what, F, unit) {
  const f = F.factor, off = Math.abs(f - 1);
  if (off <= MATCH_TOLERANCE) {
    return { id, tone: 'good', factor: f, quality: F.quality, title: `${what}: the model matches what you earn (within ${off <= 0.05 ? 5 : 10}%)`,
      text: `Measured ${unit} are ${f.toFixed(2)} times the model's figure over ${basisText(F)}.${QUALITY_NOTE[F.quality]}` };
  }
  if (f > 1) {
    const strong = f >= 2;
    return { id, tone: strong ? 'bad' : 'warn', factor: f, quality: F.quality,
      title: strong ? `${what}: the model shows less than ${f >= 3 ? `a ${f >= 10 ? 'tenth' : f >= 5 ? 'fifth' : 'third'}` : 'half'} of what you really earn` : `${what}: you earn about ${Math.round((f - 1) * 100)}% more than the model shows`,
      text: `Measured ${unit} are ${times(f)} times the model's figure over ${basisText(F)}, so estimates on other screens are pessimistic for this kind of play.${QUALITY_NOTE[F.quality]}` };
  }
  return { id, tone: f <= 0.5 ? 'bad' : 'warn', factor: f, quality: F.quality, title: `${what}: you earn about ${Math.round(f * 100)}% of what the model shows`,
    text: `Measured ${unit} are ${f.toFixed(2)} times the model's figure over ${basisText(F)}, so estimates on other screens are optimistic for this kind of play.${QUALITY_NOTE[F.quality]}` };
}

/**
 * Two or three plain-language findings, most useful first:
 *   1. per kind of activity with a calibration factor: the largest mismatch, then the best match
 *   2. the measured income right now against the figure other screens use (when a window exists)
 *   3. a coin burst (measured coins BURST_RATIO times the prediction or more), with what happened in that interval
 * Without any calibrating interval the first finding says what is missing. Each finding: { id, tone: 'good'|'warn'|
 * 'bad'|'info', title, text, from?, to? } (from / to: unix seconds of the interval it talks about, for the view to print).
 */
export function findings({ intervals, calibration, observed, latest }) {
  const out = [], rank = { good: 3, fair: 2, weak: 1, none: 0 };
  const perKind = KINDS.map(kind => ({ kind, F: calibration.byKind[kind].souls })).filter(x => x.F.factor != null)
    .map(x => factorFinding(`souls.${x.kind}`, KIND_LABEL[x.kind], x.F, 'souls'));
  if (perKind.length) {
    const byMismatch = [...perKind].sort((a, b) => Math.abs(Math.log(b.factor)) - Math.abs(Math.log(a.factor)) || rank[b.quality] - rank[a.quality]);
    out.push(byMismatch[0]);
    const best = byMismatch[byMismatch.length - 1];
    if (best !== byMismatch[0]) out.push(best);
  } else {
    const ok = intervals.filter(i => i.status === 'ok'), withAscension = ok.filter(i => i.ascensions > 0).length;
    out.push({ id: 'calibration.none', tone: 'info', title: 'No clean interval to check the model against yet',
      text: ok.length
        ? `${ok.length} ${ok.length === 1 ? 'interval was' : 'intervals were'} measured, but none can test the model${withAscension ? ` (${withAscension} of them ${withAscension === 1 ? 'contains' : 'contain'} an ascension, which changes the model half-way)` : ''}. Keep the app open while you play: it saves a snapshot every few minutes, and intervals without an ascension inside are compared with the model.`
        : 'Income is measured between two snapshots of the same Ultra Ascension. Keep the app open while you play and they will appear.' });
  }
  if (observed && latest?.m && latest.m.rate.souls > 0) {
    const f = observed.soulsPerSecond / latest.m.rate.souls, off = Math.abs(f - 1);
    out.push({ id: 'rate.now', tone: off <= MATCH_TOLERANCE ? 'good' : 'info', factor: f, from: observed.from, to: observed.to,
      title: off <= MATCH_TOLERANCE ? 'Your recent pace matches the active-play estimate on other screens'
        : f > 1 ? `Recently you earned souls ${times(f)} times faster than the active-play estimate on other screens` : `Recently you earned souls at ${Math.round(f * 100)}% of the active-play estimate on other screens`,
      text: `Measured over the last ${span(observed.seconds)} of wall-clock time (everything counted: kills, Rage, minigames, time away). The estimate assumes your lifetime habits in the best location. Screens that use your measured income already correct for this.` });
  }
  const burst = intervals.filter(i => i.status === 'ok' && i.ratio.coins >= BURST_RATIO).sort((a, b) => b.measured.coins - a.measured.coins)[0];
  if (burst) {
    const c = burst.counters, happened = [[c.grappleRuns, 'Grapple Run'], [c.chestHunts, 'Chest Hunt'], [c.ascendingHeights, 'Ascending Heights run'], [c.bonusStages, 'Bonus Stage'], [c.rageModes, 'Rage Mode use'], [c.ascensions, 'ascension']]
      .filter(([n]) => n > 0).map(([n, name]) => `${n} ${name}${n === 1 ? '' : 's'}`);
    out.push({ id: 'coins.burst', tone: 'warn', factor: burst.ratio.coins, from: burst.from, to: burst.to,
      title: `A coin burst the model does not explain: ${times(burst.ratio.coins)} times its figure`,
      text: `In ${span(burst.seconds)} the Lifetime Coins counter grew far beyond the model's mean. ${happened.length ? `In that interval: ${happened.join(', ')}.` : 'The counters show no minigame in that interval.'} Coin income comes in bursts (token payouts while several Random Events are stacked); with denser snapshots the interval narrows down to the payout that caused it.` });
  }
  return out.slice(0, 3);
}

// ───────────────────────────── everything at once ─────────────────────────────

/**
 * The whole analysis of one account's records, for the History screen.
 * @param {object[]} records records of any accounts, any order
 * @param {{acct?: string, now?: object, windowTime?: number}} [opts]  acct: the account to analyse (default: the one of the newest record);
 *   now: the record of the save on screen (default: the newest stored record)
 * @returns {{acct, records, timeline, intervals, episodes, calibration, windows, observed, findings, latest,
 *            span: {from, to, seconds}|null, counts: {records, intervals, calibrating, breaks}}}
 */
export function analyze(records, opts = {}) {
  const all = mergeRecords(records), acct = opts.acct ?? opts.now?.acct ?? all[all.length - 1]?.acct ?? '0';
  const list = all.filter(r => r.acct === acct), intervals = analyzeIntervals(list);
  const latest = opts.now ?? list[list.length - 1] ?? null;
  const calibration = calibrate(intervals), windows = measureWindows(list, latest, { windowTime: opts.windowTime }), observed = observedFrom(windows.chosen);
  return {
    acct, records: list, timeline: timeline(list), intervals, episodes: episodes(intervals), calibration, windows, observed, latest,
    findings: list.length >= 2 ? findings({ intervals, calibration, observed, latest }) : [],
    span: list.length ? { from: list[0].time, to: list[list.length - 1].time, seconds: list[list.length - 1].time - list[0].time } : null,
    counts: { records: list.length, intervals: intervals.length, calibrating: calibration.used, breaks: intervals.filter(i => i.status === 'break').length },
  };
}
