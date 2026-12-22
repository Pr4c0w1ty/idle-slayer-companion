// View: What to buy next (the purchase advisor). Rendering only: every gain, price, ranking, time estimate and its
// reliability comes from engine/advisor.js and engine/income.js. The only arithmetic here is presentation (shares of a
// wallet or of a total, measured against modelled as a ratio, durations as text).
// Gains are RELATIVE (a fraction of the expected souls or coin income) and always carry the engine's confidence tag.
// Settings in ctx.state: goal ('souls' | 'coins' | 'balanced'), currency (tab of the full ranking), locked (bool: list
// locked purchases too), kind (kind filter of the ranking), activity { field: value } (the player's own changes to the
// activity profile, engine field names), recent (bool: use the habits measured between two snapshots), useMeasured
// (bool, default on: time estimates use the measured income), windowTime (time of the snapshot the measurement starts
// from; null = chosen automatically; the snapshots live in core/historyStore.js), assumptions / settings
// (changes to I.DEFAULT_ASSUMPTIONS / A.ADVISOR_DEFAULTS), rebuildMinutes (how long the player needs to rebuild after
// an ascension; absent = the engine's default), open { key: bool } (expanded sections),
// rank:* / partial:* / unvalued:* / equipTable / termTable (table memory),
// tab ('advice' | 'whatif'), cart (the "What if" cart: engine/whatIf.js changes), cartKind (filter of its search box),
// topN / topCurrency (the "advisor's top N" shortcut).
import { h, page, card, grid, stat, badge, note, tabs, dataTable, bar, kv, spacer, empty, fmt, pct } from './ui.js';
import * as A from '../engine/advisor.js';
import * as I from '../engine/income.js';
import * as W from '../engine/whatIf.js';
import { measure, snapshotsFor } from '../core/historyStore.js';
import { analyzeIntervals, calibrate, KIND_LABEL as HISTORY_KIND } from '../engine/history.js';
import { playProfile } from '../engine/divinities.js';

const TITLE = 'What to buy next';
const LEAD = 'The best purchase for each currency right now, what to save for, and the full ranking behind it. '
  + 'Every gain is a relative change of your expected income, with a confidence tag: a guide, not a guarantee.';

const CHEAP_SHOWN = 4;            // "also cheap" purchases listed per currency before the rest is folded
const PARTIAL_SHOWN = 3;          // "depends on how you play" purchases listed per currency in the short answer
const WHY_LINES = 3;              // multiplier changes spelled out per purchase
const MAX_JOBS = 8;               // valuations kept per save
const SEARCH_SHOWN = 8;           // "What if": search results listed under the box
const TOP_CHOICES = [3, 5, 10];   // "What if": sizes of the "advisor's top N" shortcut
const CART_STEP_KINDS = new Set(['equipment', 'stone', 'soulUpgrade', 'armoryLevel']);   // cart items with a count

// What a purchase is scored on (A.ADVISOR_DEFAULTS.basis).
const BASES = [
  { id: 'day', label: 'Your whole day', what: 'active play and the closed game, weighted by your hours' },
  { id: 'active', label: 'Active play only', what: 'kills while you play; purchases that only work while the game is closed score nothing' },
];
const GOALS = [
  { id: 'souls', label: 'Souls', what: () => 'ranked by the gain in souls' },
  { id: 'coins', label: 'Coins', what: () => 'ranked by the gain in coins' },
  { id: 'balanced', label: 'Balanced', what: s => `ranked by souls gain + ${fmt(s.coinWeight)} × coin gain (coins only help souls through later purchases)` },
];
const UNIT = { coins: 'Coins', sp: 'Slayer Points', usp: 'Ultra Slayer Points', dp: 'Divinity Points', materials: 'Coins', jewels: 'Jewels of Soul' };
const UNIT_ONE = { coins: 'Coin', sp: 'Slayer Point', usp: 'Ultra Slayer Point', dp: 'Divinity Point', materials: 'Coin', jewels: 'Jewel of Soul' };
const KIND_LABEL = { upgrade: 'Upgrade', equipment: 'Equipment level', ascension: 'Ascension Upgrade', divinity: 'Divinity', stoneRank: 'Stone of Time',
  upgradeOfTime: 'Upgrade of Time', craftable: 'Permanent item (crafted)', soulUpgrade: 'Soul upgrade enhancement' };
const KIND_PLURAL = { upgrade: 'Upgrades', equipment: 'Equipment levels', ascension: 'Ascension Upgrades', divinity: 'Divinities', stoneRank: 'Stones of Time',
  upgradeOfTime: 'Upgrades of Time', craftable: 'Permanent items (crafted)', soulUpgrade: 'Soul upgrade enhancements' };
const CLASS_LABEL = { Upgrade: 'upgrade', AscensionSkill: 'ascension', Divinity: 'divinity', PermanentCraftableItem: 'crafted item',
  TemporaryCraftableItem: 'crafted item (temporary)', StoneOfTime: 'Stone of Time', Armory: 'Armory item' };
// Confidence tags of the engine (income.js EFFECT_RULES): label, badge colour, meaning.
const CONF = {
  D: ['D · code', 'good', 'the rule was read directly from the game\'s code'],
  G: ['G · code, gaps', 'good', 'the rule was read from the game\'s code, with gaps'],
  C2: ['C2 · 2 sources', 'info', 'two independent sources agree (wiki, community sheets, game data)'],
  S1: ['S1 · 1 source', 'warn', 'one source only (the wiki or a community sheet)'],
  INF: ['INF · inferred', 'warn', 'inferred, or it rests on how you play'],
  UNK: ['UNK · unknown', 'bad', 'unknown'],
};
const CONF_ORDER = Object.keys(CONF);
// How a rule of the engine combines its sources, in words (income.js, EFFECT_RULES documentation).
const RULE_TEXT = {
  product: 'every source is its own factor ×(1 + value%)', productDecrease: 'every source is its own factor ×(1 − value%)',
  productPerEquipment: 'every source is its own factor ×(1 + value%), for one equipment piece',
  productPerEnemyType: 'every source is its own factor ×(1 + value%), for one element',
  productPerMap: 'every source is its own factor ×(1 + value%), in one location', productPerEnemy: 'every source is its own factor ×(1 + value%), for one enemy',
  sum: 'the values add up', count: '+1 per source',
  sumPerAchievement: 'the values add up; one factor ×(1 + sum% × achievements)', productPerAchievement: 'every source is its own factor ×(1 + value% × achievements)',
  perLevelEvery: 'the values add up; one factor ×(1 + level × sum%) per equipment piece', perLevelOne: 'every source is its own factor ×(1 + level of its piece × value%)',
  sumPerDay: 'the values add up; one factor ×(1 + sum% × days played, capped)', sumPerMinionLevel: 'the values of one minion add up; one factor ×(1 + level × sum%) per minion',
  sumPerTotalSP: 'the values add up; one factor ×(1 + sum% × Total Slayer Points)', replace: 'replaces an enemy with its evolution', flag: 'unlocks something',
  stoneOvercharge: 'multiplies the values of one Stone of Time', discount: 'lowers prices', discountBelow: 'lowers prices up to a threshold', divide: 'divides prices',
};
// Order and headings of the model terms on screen (two-part term ids; everything else goes to "Other terms").
const TERM_GROUPS = [
  { title: 'Souls: the shared chain (every kill; the same factors apply to offline and minigame souls)', ids: ['souls.generic', 'souls.achievements', 'souls.equipmentLevels', 'souls.soulReaper'] },
  { title: 'Souls: each kill', ids: ['souls.inGame', 'souls.critChance', 'souls.critMultiplier', 'souls.shiny'] },
  { title: 'Kill methods (their weight depends on how you play)', ids: ['souls.bow', 'souls.windDash', 'souls.giants', 'souls.rage'] },
  { title: 'Spawns, Boost and Rage Mode', prefix: 'rates.' },
  { title: 'Random Events', prefix: 'events.' },
  { title: 'CpS', prefix: 'cps.' },
  { title: 'Coins', prefix: 'coins.' },
  { title: 'Minigames', prefix: 'minigames.' },
  { title: 'Other souls terms', prefix: 'souls.' },
];
const COIN_PARTS = [
  ['extremeCoins', 'Extreme Coins', 'a share of your coin record per event: lumps, not a steady flow'],
  ['rage', 'Rage Mode', 'pick-ups and kill coins while in Rage'],
  ['chestHunt', 'Chest Hunt coin tokens', 'depends on the chests you open per hunt'],
  ['pickups', 'Coin and gem pick-ups', 'Frenzy coins included'],
  ['enemies', 'Coins from kills', null],
  ['luckyCoins', 'Lucky Coins event', null],
  ['passive', 'CpS', 'with the CpS and Equipment Bonus events as mean multipliers'],
];
// Activity fields: label, input type and hint per engine field (I.defaultActivity()); unknown fields get a plain input.
const ACTIVITY_META = {
  dimension: { label: 'Where you play', type: 'choice' },
  boostUse: { label: 'Boost cooldowns you use', type: 'pct', hint: '0% = never, 100% = on every cooldown' },
  speedFactor: { label: 'Mean run speed (× base speed)', type: 'num', min: 0.1, max: 20, step: 0.1, auto: 'speed', hint: 'empty = from the Boost model and the Boost use above' },
  killsDuringBoost: { label: 'Kills made while the Boost runs', type: 'pct', auto: 'boostKills', hint: 'empty = from the Boost model' },
  killFraction: { label: 'Spawned enemies you kill', type: 'pct' },
  giantKillFraction: { label: 'Spawned Giants you kill', type: 'pct' },
  rageUse: { label: 'Rage Mode cooldowns you use', type: 'pct' },
  ragesPerHour: { label: 'Rage Mode uses per hour', type: 'num', min: 0, max: 600, step: 0.5, hint: 'empty = from the cooldown and the share above' },
  soulsBonusUptime: { label: 'Time a Souls Bonus event runs', type: 'pct', auto: 'uptime', hint: 'empty = from the Random Box model and the boxes you hit' },
  boxHitFraction: { label: 'Random Boxes you hit', type: 'pct' },
  silverBoxShare: { label: 'Random Boxes that are Silver', type: 'pct' },
  goldenBoxShare: { label: 'Random Boxes that are Golden', type: 'pct' },
  coinPickupFraction: { label: 'Spawned coins and gems you pick up', type: 'pct' },
  coimboMean: { label: 'Mean Coimbo multiplier', type: 'num', min: 1, max: 1000, step: 0.1, hint: 'above 1 only with the Armory skill Coimbo Mode' },
  chestHuntUse: { label: 'Chest Hunt keys you take', type: 'pct' },
  chestHuntsPerHour: { label: 'Chest Hunts per hour', type: 'num', min: 0, max: 120, step: 0.5, hint: 'empty = from the key interval and the share above' },
  chestsOpenedPerHunt: { label: 'Chests opened per Chest Hunt', type: 'num', min: 0, max: 30, step: 1, hint: 'safe chests opened before the hunt ends' },
  ragePickupFraction: { label: 'Coins spawned in Rage Mode you collect', type: 'pct', hint: '100% with the magnet; lower without it' },
  minigameUse: { label: 'Soul Climbing Boots / Soul Grapple Cape you take and finish', type: 'pct' },
  ascendingHeightsPerHour: { label: 'Ascending Heights runs per hour', type: 'num', min: 0, max: 120, step: 0.5, hint: 'empty = from the item interval and the share above' },
  grappleRunsPerHour: { label: 'Grapple Runs per hour', type: 'num', min: 0, max: 120, step: 0.5, hint: 'empty = from the item interval and the share above' },
  grappleRunFinishSeconds: { label: 'Usual finish time of a Grapple Run (seconds)', type: 'num', min: 1, max: 600, step: 1, hint: 'a faster finish gives a higher multiplier' },
  grappleRunMultiplier: { label: 'Grapple Run multiplier', type: 'num', min: 1, max: 1000, step: 1, hint: 'empty = from the finish time' },
  grappleRunTokenShare: { label: 'Grapple Run tokens you collect', type: 'pct' },
};
// Advanced settings: the switches of the income model and the choices of the advisor (defaults come from the engine).
const ASSUMPTION_META = {
  calibration: { label: 'Calibration: a manual fudge factor on souls per kill', type: 'num', min: 0.001, max: 1000, step: 0.1,
    hint: '1 = none (the default). It scales souls per second and the time estimates for Slayer Points; it never changes the order of purchases. Change it only if you measured your own income.' },
  boostKillMultiplier: { label: 'Boost Kill multiplier', type: 'num', min: 1, max: 20, step: 1, hint: 'game code: ×2' },
  augmentedBoostKillMultiplier: { label: 'Boost Kill with Augmented Boost Kill', type: 'num', min: 1, max: 20, step: 1, hint: 'game code: ×4 (the wiki says ×3)' },
  windDashStacksWithBoostKill: { label: 'A Wind Dash kill during the Boost gets both multipliers', type: 'bool', hint: 'game code: yes' },
  soulReaperCountsUnclaimed: { label: 'Soul Reaper counts pending Slayer Points', type: 'bool', hint: 'game code: no, claimed points only' },
  includeTemporaryItems: { label: 'Count temporary crafted items whose timer is running', type: 'bool' },
  dayCap: { label: 'Cap of the CpS per day played bonus (days)', type: 'num', min: 0, max: 100000, step: 1 },
};
const SETTING_META = {
  coinWeight: { label: 'Balanced goal: weight of the coin gain', type: 'num', min: 0, max: 10, step: 0.05, hint: 'score = souls gain + weight × coin gain' },
  cheapFraction: { label: '"Also cheap": at most this share of what you have', type: 'pct' },
  basis: { label: 'Purchases are scored on', type: 'choice', options: BASES.map(b => ({ value: b.id, label: b.label })), hint: 'the same choice as "Counted over" at the top' },
  bulkLevels: { label: 'Equipment: levels in the bulk step', type: 'num', min: 2, max: 1000, step: 1, integer: true },
};

let focusKey = null;       // field that should get focus after the redraw (e.g. Tab after typing a value)
let byDay = true;          // the engine's basis for this render: purchases scored per day (true) or on active play alone
const search = { query: '' };   // "What if": text of the search box; kept across redraws, not across visits

// The engine memoises models and rankings; this only remembers which valuations of the current save are ready (so a
// redraw fills in at once) and the last answer to the same question (shown while a new save is being valued).
const memo = { game: null, save: null, jobs: new Map(), token: 0, last: null };

// ---------------------------------------------------------------------------------------------------------------
// Formatting and small building blocks
// ---------------------------------------------------------------------------------------------------------------

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const small = (...c) => h('div', { class: 'muted', style: { fontSize: '12px' } }, c);
const muted = text => h('span', { class: 'muted' }, text);
const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;
const arrows = text => String(text).replaceAll(' -> ', ' → ');
const times = (x, digits = 2) => `×${fmt(x, digits)}`;
const percent = (x, digits = 1) => `${fmt(x * 100, digits)}%`;
const isObject = x => !!x && typeof x === 'object' && !Array.isArray(x);
const same = (a, b) => a === b || (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) < 1e-9);
/** Evaluation fields of a row: ranking entries keep them in `evaluation`, whatNext rows carry them directly. */
const ev = e => e.evaluation ?? e;
/** Relative gain as text: more decimals for tiny gains, none for huge ones; null = the engine gives no number. */
const gainText = x => (x == null ? '–' : !Number.isFinite(x) ? '∞' : Math.abs(x) < 1e-12 ? '0%' : pct(x, Math.abs(x) < 0.001 ? 4 : Math.abs(x) >= 10 ? 0 : 2));
const gainSpan = (x, indicative = false) => h('span', { class: x == null || Math.abs(x) < 1e-12 ? 'muted' : x > 0 ? 'good' : 'bad',
  title: x == null ? 'The engine gives no number for this' : indicative ? 'Indicative: depends on how you play' : null }, indicative && x ? '≈ ' : '', gainText(x));
/** A share between 0 and 1 as text ("0.16%", "78%"). */
const shareText = x => (!(x > 0) ? '0%' : x < 0.0001 ? 'under 0.01%' : `${(x * 100).toFixed(x < 0.1 ? 2 : x > 0.99 && x < 1 ? 1 : 0)}%`);
/** Measured against modelled, as a factor. */
const factorText = (a, b) => (a > 0 && b > 0 ? times(a / b, a / b >= 100 ? 0 : 2) : '–');

/** Seconds as a rough duration. */
function duration(s) {
  if (s == null || !Number.isFinite(s)) return '–';
  if (s < 90) return `${Math.max(1, Math.round(s))} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${(s / 3600).toFixed(1)} h`;
  if (s < 86400 * 90) return `${(s / 86400).toFixed(1)} days`;
  if (s < 86400 * 365 * 3) return `${(s / 86400 / 30.44).toFixed(1)} months`;
  const years = s / 86400 / 365.25;
  return years > 1000 ? 'over 1,000 years' : `${fmt(years, 1)} years`;
}
const clock = unix => new Date(unix * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function confBadge(tag, why) {
  const c = CONF[tag] ?? [tag ?? '?', '', ''];
  return h('span', { title: [c[2], why].filter(Boolean).join('. ') }, badge(c[0], c[1]));
}
/** Confidence badge of a purchase; the tooltip names the rule of its effect type and where that rule comes from. */
function purchaseConf(e) {
  const rule = e.effectKey ? I.EFFECT_RULES[e.effectKey] : null;
  return confBadge(ev(e).confidence, rule ? `Rule of this effect (${rule.basis}): ${rule.source}` : null);
}

/** Static table (no sorting). */
function plainTable(cols, rows, { emptyText, tall = true } = {}) {
  if (!rows.length && emptyText) return empty(emptyText);
  return h('div', { class: 'table-wrap', style: tall ? { maxHeight: 'none' } : null }, h('table', { class: 'data' },
    h('thead', null, h('tr', null, cols.map(c => h('th', { class: c.num ? 'num' : '', style: c.width ? { width: c.width } : null }, c.title)))),
    h('tbody', null, rows.map(r => h('tr', null, cols.map(c => h('td', { class: c.num ? 'num' : '' }, c.render(r))))))));
}

/** Collapsible section remembered in ctx.state.open[key]. */
function fold(ctx, key, summary, defaultOpen, ...body) {
  const mem = isObject(ctx.state.open) ? ctx.state.open : (ctx.state.open = {});
  const isOpen = typeof mem[key] === 'boolean' ? mem[key] : defaultOpen;
  return h('details', { open: isOpen, ontoggle: e => { if (e.target.open !== isOpen) { mem[key] = e.target.open; ctx.rerender(); } } },
    h('summary', null, summary), isOpen ? h('div', { style: { marginTop: '10px' } }, body) : null);
}

/** A section that failed shows a short inline error; the rest of the screen keeps working. */
function safe(what, fn) {
  try { return fn(); } catch (e) {
    console.error(e);
    return note([h('strong', null, `${what}: `), `could not be calculated for this save (${e?.message ?? e}).`], 'bad');
  }
}

const kindLabel = e => (e.kind === 'divinity' && e.dark ? 'Dark Divinity' : KIND_LABEL[e.kind] ?? e.kind);

/** The multiplier changes behind a purchase (the engine's explanation lines), or its summary when no term changes. */
function whyText(e) {
  const lines = ev(e).explanation ?? [];
  if (!lines.length) return ev(e).summary ?? '';
  const more = lines.length - WHY_LINES;
  return `${lines.slice(0, WHY_LINES).map(l => arrows(l.text)).join('; ')}${more > 0 ? ` (+${more} more)` : ''}`;
}

/** True when the engine has no time, or does not vouch for the one it has. */
const timeUnsure = e => !e.affordable && (e.timeToAfford == null || (e.timeToAfford > 0 && !e.timeIsReliable));

/** When the purchase becomes affordable: the time only when the engine calls it reliable, its reason otherwise (tooltip). */
function whenNode(e) {
  if (e.affordable) return h('span', { class: 'good' }, 'now');
  const why = e.timeReason ?? null;
  if (e.currency === 'jewels' && e.cost > (e.wallet ?? 0)) return h('span', { class: 'accent', title: why }, `${fmt(e.cost - (e.wallet ?? 0))} more ${e.cost - (e.wallet ?? 0) === 1 ? 'Jewel' : 'Jewels'}`);
  if (e.timeToAfford === 0) {
    const text = e.state === 'locked' ? 'once unlocked' : e.currency === 'sp' ? 'after ascending' : e.currency === 'usp' ? 'after an Ultra Ascension' : 'requirement missing';
    return h('span', { class: e.state === 'locked' ? 'muted' : 'accent', title: why }, text);
  }
  if (timeUnsure(e)) return h('span', { class: 'muted', title: why ?? 'The model cannot tell' }, e.timeToAfford == null ? 'no estimate' : 'no reliable estimate');
  return h('span', { title: [e.timeBasis === 'observed' ? 'From your measured income' : 'From the income model', why].filter(Boolean).join('. ') },
    `≈ ${duration(e.timeToAfford)}`, e.timeBasis === 'observed' ? muted(' measured') : null);
}

/** Coin purchases: how long the added coin income needs to pay the price back (the engine's `payback`). */
function paybackNode(e, income) {
  if (e.payback == null) return null;
  const rough = income && !income.coinsReliable;
  return h('div', { class: 'muted', style: { fontSize: '12px' }, title: `Cost divided by the coins per second it adds, at the coin income used for time estimates${rough ? '. Rough: that income is not reliable (see "Coin income by source")' : ''}` },
    `pays back ≈ ${duration(e.payback)}${rough ? ' (rough)' : ''}`);
}

function costCell(e, extra) {
  const have = e.wallet ?? 0;
  const cover = !(e.cost > 0) ? (e.currency === 'materials' ? 'materials only' : 'free')
    : have >= e.cost ? `${shareText(e.cost / have)} of your ${UNIT[e.currency]}` : `you have ${shareText(have / e.cost)} of it`;
  return h('div', { style: { whiteSpace: 'normal', minWidth: '88px', maxWidth: '116px', marginLeft: 'auto' } },
    h('div', { title: e.discounted && e.baseCost != null ? `Price before your discounts: ${fmt(e.baseCost)}` : null }, e.cost > 0 ? fmt(e.cost) : '–'),
    e.cost > 0 ? bar(Math.min(have, e.cost), e.cost, have >= e.cost ? 'good' : '') : null,
    small(cover), extra ?? null);
}

/** Gain per cost against the best affordable valued purchase of the same currency (the engine's relativeEfficiency). */
function perCostCell(e, extra) {
  const rel = e.relativeEfficiency;
  if (rel == null) return [muted('–'), extra ?? null];
  const text = Math.abs(rel - 1) < 0.005 ? 'best' : rel > 1000 ? '≫ best' : rel > 1 ? `${times(rel, 1)} best` : rel <= 0 ? '0' : rel < 0.01 ? '<1% of best' : `${Math.round(rel * 100)}% of best`;
  return h('div', { title: `Gain per ${UNIT_ONE[e.currency] ?? 'unit'}: ${fmt(e.efficiency)}` }, h('div', { class: rel >= 0.995 ? 'good' : '' }, text), bar(clamp(rel, 0, 1), 1, rel >= 0.995 ? 'good' : ''), extra ?? null);
}

/** Soul upgrade enhancements are ranked per day (active play and the closed game mixed by the play profile). */
const perDay = e => byDay && ev(e).gainSoulsPerDay != null;
/** The gain a row is ranked on: per day under the play profile, or from kills in active play (the engine's basis). */
const soulsOf = e => (perDay(e) ? ev(e).gainSoulsPerDay : ev(e).gainSouls), coinsOf = e => (perDay(e) ? ev(e).gainCoinsPerDay : ev(e).gainCoins);
const approx = e => !!(ev(e).indicative || (perDay(e) && ev(e).dependsOnSplit));
const gainsCell = e => (perDay(e) ? [
  h('div', { title: 'Souls per day under your split between active play and the closed game' }, muted('souls / day '), gainSpan(ev(e).gainSoulsPerDay, ev(e).indicative)),
  h('div', { style: { fontSize: '12px' }, title: 'Active play: kills, Rage Mode and minigames. Closed: the game closed in your current location' }, muted('active '), gainSpan(ev(e).gainActiveSouls ?? ev(e).gainSouls), muted(' · closed '), gainSpan(ev(e).gainOfflineSouls)),
  h('div', null, muted('coins / day '), gainSpan(ev(e).gainCoinsPerDay, ev(e).indicative)),
] : [
  h('div', null, muted('souls '), gainSpan(ev(e).gainSouls, ev(e).indicative)),
  h('div', null, muted('coins '), gainSpan(ev(e).gainCoins, ev(e).indicative)),
]);

/** One step of an equipment piece as a short line (used under the piece's best step). */
function stepLine(s, pieceName) {
  const label = s.name.startsWith(`${pieceName}: `) ? s.name.slice(pieceName.length + 2) : s.name;
  return h('li', null, `${label}: ${fmt(s.cost)} `, whenNode(s), perDay(s) ? ' · souls / day ' : ' · souls ', gainSpan(soulsOf(s), approx(s)), perDay(s) ? ' · coins / day ' : ' · coins ', gainSpan(coinsOf(s), approx(s)));
}

/**
 * Name, kind, effect, the multipliers that change, materials, blockers and notes of a purchase.
 * conf: show the confidence badge here; steps: list the other steps of an equipment piece (whatNext rows);
 * reason: spell out why there is no (reliable) time.
 */
function purchaseCell(e, { why = true, conf = false, steps = false, reason = false } = {}) {
  const need = (e.materials ?? []).filter(m => m.need > 0);
  const pieceName = e.name.split(':')[0], others = steps && e.steps ? e.steps.filter(s => s.id !== e.id) : [];
  return [
    h('div', null, h('strong', null, e.name), e.state === 'locked' ? [' ', badge('locked', 'bad')] : null, e.discounted ? [' ', badge('discounted', 'good')] : null),
    h('div', { class: 'muted', style: { fontSize: '12px' } }, conf ? [purchaseConf(e), ' '] : null, kindLabel(e), e.effectText && e.kind !== 'equipment' && e.kind !== 'stoneRank' ? ` · ${e.effectText}` : ''),
    why && whyText(e) ? small(whyText(e)) : null,
    others.length ? h('ul', { class: 'muted', style: { margin: '3px 0 0', paddingLeft: '16px', fontSize: '12px' } }, others.map(s => stepLine(s, pieceName))) : null,
    need.length ? small('Materials: ', need.map((m, i) => [i ? ', ' : '', h('span', { class: m.have >= m.need ? 'good' : 'bad' }, `${m.name} ${fmt(m.have)}/${fmt(m.need)}`)])) : null,
    e.blockedBy?.length ? h('div', { class: 'warn', style: { fontSize: '12px' } }, `Blocked by: ${e.blockedBy.join('; ')}`) : null,
    reason && !e.affordable && e.timeReason && (timeUnsure(e) || e.timeToAfford === 0 || e.currency === 'usp' || e.currency === 'materials') ? small(`When: ${e.timeReason}`) : null,
    e.note ? small(e.note) : null,
  ];
}

/**
 * The engine's reasons for missing or unreliable times among some rows. A reason can quote the row's own numbers, so
 * reasons that differ only in numbers are shown once (the first row's wording); every row has its own in the tooltip.
 */
function timeReasons(rows) {
  const byPattern = new Map();
  for (const e of rows) if (timeUnsure(e) && e.timeReason) { const key = e.timeReason.replace(/[\d.,]+/g, '#'); if (!byPattern.has(key)) byPattern.set(key, e.timeReason); }
  return byPattern.size ? h('div', { style: { marginTop: '4px' } }, small(h('strong', null, 'Why some times are missing: '), [...byPattern.values()].join(' '),
    ' (Hover a "no estimate" cell for that purchase\'s own reason.)')) : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Settings: changes to the engine's defaults, kept in ctx.state and sanitised on every render
// ---------------------------------------------------------------------------------------------------------------

/** A stored value coerced to the field's type and range; undefined when it cannot be used. */
function sanitize(def, value) {
  if (def.type === 'bool') return typeof value === 'boolean' ? value : undefined;
  if (def.type === 'choice') return def.options.some(o => o.value === value) ? value : undefined;
  if (value === null) return def.optional ? null : undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const x = def.type === 'pct' ? clamp(value, 0, 1) : clamp(value, def.min ?? -Infinity, def.max ?? Infinity);
  return def.integer ? Math.round(x) : x;
}

/** Changes to a frozen defaults object of the engine (stored in ctx.state[key]): only real, valid differences are kept. */
function changedDefaults(ctx, key, defaults, meta) {
  const store = isObject(ctx.state[key]) ? ctx.state[key] : (ctx.state[key] = {});
  // fields in the order of `meta` (the labelled ones first), then whatever else the engine has
  // (a default that is neither a number nor a switch has a field only when `meta` describes one: the per-part
  // calibration of the income model is set from the history, not typed in)
  const keys = [...Object.keys(meta).filter(k => k in defaults), ...Object.keys(defaults).filter(k => !(k in meta) && ['number', 'boolean'].includes(typeof defaults[k]))];
  const fields = keys.map(k => ({ key: k, type: typeof defaults[k] === 'boolean' ? 'bool' : 'num', label: k, ...(meta[k] ?? {}) }));
  for (const k of Object.keys(store)) {
    const f = fields.find(x => x.key === k), value = f ? sanitize(f, store[k]) : undefined;
    if (value === undefined || same(value, defaults[k])) delete store[k]; else store[k] = value;
  }
  return { fields, store, defaults, values: { ...store }, all: { ...defaults, ...store } };
}

/** Fields of the activity profile, in the engine's order (kill shares as two inputs: the sword takes the rest). */
function activityFields(model) {
  const here = model.dimensions.find(d => d.current);
  const places = [{ value: 'best', label: 'Best location (most souls per second in the model)' }, { value: 'current', label: `Current location${here ? ` (${here.name})` : ''}` },
    ...model.dimensions.filter(d => d.unlocked).map(d => ({ value: d.id, label: d.name }))];
  const defaults = I.defaultActivity(), fields = [];
  for (const [key, value] of Object.entries(defaults)) {
    if (key === 'killShare') {
      fields.push({ key, part: 'bow', id: 'killShare.bow', label: 'Kills made with the Bow', type: 'pct', hint: 'share of small-enemy kills; the sword takes what the Bow and Wind Dash leave' },
        { key, part: 'windDash', id: 'killShare.windDash', label: 'Kills made with Wind Dash', type: 'pct' });
    } else if (key === 'dimension') fields.push({ key, id: key, ...ACTIVITY_META.dimension, options: places });
    else fields.push({ key, id: key, label: key, type: 'num', optional: value === null, ...(ACTIVITY_META[key] ?? {}) });
  }
  return fields;
}

/**
 * The activity profile on screen: the save-derived profile (I.resolveActivity), optionally the habits measured
 * between two snapshots, then the player's own changes. `changes` (ctx.state.activity) holds only valid values that
 * differ from what the profile would be without them.
 */
function effectiveActivity(ctx, model, recent) {
  const st = ctx.state, opts = { model };
  const changes = isObject(st.activity) ? st.activity : (st.activity = {});
  const fields = activityFields(model);
  const under = I.resolveActivity(ctx.game, ctx.save, recent ?? {}, opts);          // without the player's own changes
  for (const key of Object.keys(changes)) {
    const base = under.activity[key];
    if (key === 'killShare') {
      const k = changes.killShare, num = x => typeof x === 'number' && Number.isFinite(x);
      if (!isObject(k) || !num(k.bow) || !num(k.windDash)) { delete changes[key]; continue; }
      const bow = clamp(k.bow, 0, 1), windDash = clamp(k.windDash, 0, 1 - bow);
      if (same(bow, base.bow) && same(windDash, base.windDash)) delete changes[key];
      else changes[key] = { sword: Math.max(0, 1 - bow - windDash), bow, windDash };
      continue;
    }
    const f = fields.find(x => x.key === key), value = f ? sanitize(f, changes[key]) : undefined;
    if (value === undefined || same(value, base)) delete changes[key]; else changes[key] = value;
  }
  const overrides = { ...(recent ?? {}), ...changes };
  const resolved = Object.keys(overrides).length ? I.resolveActivity(ctx.game, ctx.save, overrides, opts) : under;
  return {
    ...resolved, fields, changes, overrides, under,
    valueOf: f => (f.part ? resolved.activity.killShare[f.part] : resolved.activity[f.key]),
    /** 'changed' (the player's own value) | 'recent' (measured between snapshots) | 'save' | 'model' | 'default' */
    originOf: f => (f.key in changes ? 'changed' : resolved.origin[f.key] === 'manual' ? 'recent' : resolved.origin[f.key] ?? 'default'),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Measured income: the save now against earlier snapshots of it (I.snapshot, I.incomeFromSnapshots)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Measures the income from each earlier snapshot of this account (the app's history store) to the save on screen.
 * @returns {{now: object|null, windows: {from: object, result: object}[], chosen: object|null, auto: boolean}}
 */
function measurement(ctx) {
  const st = ctx.state;
  // the app's history store (core/historyStore.js) keeps the snapshots; this screen only picks the window
  const m = measure(ctx.game, ctx.save, ctx.source, { windowTime: st.windowTime ?? undefined });
  if (m.auto) st.windowTime = null;
  delete st.snaps;                 // the list this screen kept before the shared history existed
  return m;
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Buy now / save for
// ---------------------------------------------------------------------------------------------------------------

function walletLine(v, c, cur) {
  const S = v.model.state;
  if (c === 'materials') return `Permanent items are crafted from materials, often plus Coins. You have ${fmt(cur.wallet)} Coins.`;
  if (c === 'sp') return `You have ${fmt(cur.wallet)} Slayer Points to spend and ${fmt(S.unclaimedSP)} pending (claimed when you ascend); time estimates count both.`;
  if (c === 'usp') return `You have ${plural(cur.wallet, 'unspent Ultra Slayer Point', 'unspent Ultra Slayer Points')}.`;
  if (c === 'jewels') return `You have ${plural(cur.wallet, 'Jewel of Soul', 'Jewels of Soul')}. ${byDay ? 'Half of these enhancements only work while the game is closed, so the per-day view matters here.'
    : 'Half of these enhancements only work while the game is closed: they score nothing while "Active play only" is chosen.'}`;
  return `You have ${fmt(cur.wallet)} ${UNIT[c]}.`;
}

function uspPlan(v, cur, ranked) {
  const plan = cur.plan;
  if (!plan) return null;
  const stoneName = key => ((ranked?.ranked ?? []).find(e => e.id === `stone:${key}`)?.name ?? key).split(':')[0];
  const parts = [...(plan.upgrades ?? []).map(u => `${u.name} (${fmt(u.uspCost)} USP)`),
    ...Object.entries(plan.add ?? {}).filter(([, n]) => n > 0).map(([key, n]) => `+${fmt(n)} ${stoneName(key)}`)];
  return note([
    h('strong', null, `Joint plan for your ${fmt(plan.usp)} unspent USP: `),
    plan.feasible && parts.length ? [parts.join(', '), ' for ', gainSpan(plan.gain), ' souls. '] : 'no plan could be built. ',
    'Stone ranks and Upgrades of Time share the same points, and their gains come from the Stones of Time model: compare them with each other, not with other currencies. ',
    h('a', { href: '#stones', onclick: e => { e.preventDefault(); v.ctx.navigate('stones'); } }, 'Open Stones of Time →'),
  ], plan.feasible ? 'good' : 'warn');
}

function currencyCard(v, c, cur, ranked) {
  const { ctx, settings } = v, income = v.income;
  const rows = [], counts = cur.counts ?? { ranked: 0, partial: 0, unvalued: 0 };
  const cheap = cur.buyNow.filter(b => b.id !== cur.bestNow?.id);
  if (cur.bestNow) rows.push({ tag: 'Buy now', kind: 'good', e: cur.bestNow });
  for (const b of cheap.slice(0, CHEAP_SHOWN)) rows.push({ tag: 'Also cheap', kind: '', e: b });
  if (cur.saveFor) rows.push({ tag: 'Save for', kind: 'accent', e: cur.saveFor });
  for (const b of cur.partialNow.slice(0, PARTIAL_SHOWN)) rows.push({ tag: 'Depends on how you play', kind: 'warn', e: b });
  if (cur.lockedBest) rows.push({ tag: 'Worth unlocking', kind: 'info', e: cur.lockedBest });

  const s = cur.saveFor;
  const headline = cur.bestNow ? ['Buy now: ', h('span', { class: 'good' }, cur.bestNow.name)]
    : s ? ['Nothing worth buying is affordable. Save for: ', h('span', { class: 'accent' }, s.name), s.timeToAfford > 0 && s.timeIsReliable ? ` (≈ ${duration(s.timeToAfford)})` : '',
      c === 'jewels' && s.cost > cur.wallet ? ` (${fmt(s.cost)} Jewels of Soul: ${fmt(s.cost - cur.wallet)} more)` : '']
      : counts.ranked + counts.partial + counts.unvalued === 0 ? 'Nothing left to buy here.'
        : 'No purchase with a clear gain for this goal.';
  const other = !rows.length && counts.partial + counts.unvalued > 0
    ? small(`${plural(counts.partial, 'purchase depends', 'purchases depend')} on how you play and ${plural(counts.unvalued, 'has', 'have')} no income effect of ${counts.unvalued === 1 ? 'its' : 'their'} own: see the full ranking below.`) : null;
  return card(cur.label,
    h('div', { style: { fontSize: '16px', fontWeight: '600', margin: '2px 0 4px' } }, headline),
    small(walletLine(v, c, cur)),
    other,
    rows.length ? h('div', { style: { marginTop: '10px' } }, plainTable([
      { title: 'Purchase and what changes', width: '48%', render: r => [h('div', { style: { marginBottom: '3px' } }, badge(r.tag, r.kind)), purchaseCell(r.e, { steps: true, reason: true })] },
      { title: 'Cost', num: true, render: r => costCell(r.e, r.e.affordable ? null : h('div', { style: { fontSize: '12px' } }, whenNode(r.e))) },
      { title: 'Gain', num: true, render: r => gainsCell(r.e) },
      { title: 'Gain per cost', num: true, render: r => perCostCell(r.e, paybackNode(r.e, income)) },
      { title: 'Confidence', render: r => purchaseConf(r.e) },
    ], rows)) : null,
    cheap.length > CHEAP_SHOWN ? h('div', { style: { marginTop: '8px' } }, fold(ctx, `cheap:${c}`, `${plural(cheap.length - CHEAP_SHOWN, 'more cheap purchase', 'more cheap purchases')} (each at most ${percent(settings.all.cheapFraction, 0)} of what you have)`, false,
      plainTable([
        { title: 'Purchase', render: b => [h('strong', null, b.name), b.steps?.length > 1 ? small(`${fmt(b.steps.length)} step options: see Equipment levels`) : null] },
        { title: 'Cost', num: true, render: b => fmt(b.cost) },
        { title: byDay ? 'Souls / day' : 'Souls', num: true, render: b => gainSpan(soulsOf(b), approx(b)) },
        { title: byDay ? 'Coins / day' : 'Coins', num: true, render: b => gainSpan(coinsOf(b), approx(b)) },
        { title: 'Gain per cost', num: true, render: b => perCostCell(b) },
        { title: 'Confidence', render: b => purchaseConf(b) },
      ], cheap.slice(CHEAP_SHOWN)))) : null,
    c === 'usp' ? uspPlan(v, cur, ranked) : null);
}

/** Slayers Lounge cashier: shown only while a permanent item is left to buy (A.loungeNext is null otherwise). */
function loungeCard(v) {
  const next = A.loungeNext(v.ctx.game, v.ctx.save);
  if (!next) return null;
  const first = next.items[0];
  return card('Slayers Lounge cashier',
    h('div', { style: { fontSize: '16px', fontWeight: '600', margin: '2px 0 4px' } }, 'Buy next: ', h('span', { class: 'accent' }, first.name), first.chips != null ? ` (${fmt(first.chips)} Slayer Chips)` : ''),
    small(first.gives ? `${first.gives} ` : '', next.reason),
    next.items.length > 1 ? small('Then: ', next.items.slice(1).map(x => `${x.name}${x.chips != null ? ` (${fmt(x.chips)} chips)` : ''}`).join(', '), '.') : null,
    small(next.note));
}

/** A currency with nothing left to buy and nothing listed gets no card (Jewels of Soul once every enhancement is bought). */
const hasPurchases = cur => { const n = cur?.counts; return !n || n.ranked + n.partial + n.unvalued > 0; };

function nextSection(v, data, stale) {
  if (data.nextError) return note([h('strong', null, 'Buy now / save for: '), `could not be calculated for this save (${data.nextError.message ?? data.nextError}).`], 'bad');
  const cards = A.CURRENCIES.filter(c => data.next.currencies[c] && (c !== 'jewels' || hasPurchases(data.next.currencies[c])))
    .map(c => safe(A.CURRENCY_LABELS[c] ?? c, () => currencyCard(v, c, data.next.currencies[c], data.ranking?.currencies[c])));
  return h('div', { class: 'grid' },
    stale ? note('The save changed: updating the valuation…') : null,
    cards,
    safe('Slayers Lounge cashier', () => loungeCard(v)),
    small(byDay ? 'Gains are per day: income in active play and with the game closed, weighted by your hours ("Counted over" at the top). A purchase that only works while the game is closed has no gain in active play and still counts here; "≈" marks a gain that moves with those hours. '
      : 'Gains are changes of the income from kills in active play; purchases that only work while the game is closed score nothing in this view. ',
    'Gain per cost compares a purchase with the best one you can pay for now in the same currency ("best" = that one; when nothing is affordable, the best one whose requirements are met). Currencies are never compared with each other. ',
      'An equipment piece appears once, as its best step, with its other steps listed under it. Coin gains are changes of the coin income that scales with purchases (Extreme Coins follow your coin record).'));
}

// ---------------------------------------------------------------------------------------------------------------
// 1b. When to ascend (A.ascensionAdvice)
// ---------------------------------------------------------------------------------------------------------------

const REBUILD_FIELD = { key: 'rebuildMinutes', id: 'rebuildMinutes', label: 'Minutes you need to rebuild after ascending', type: 'num', min: 0, max: 1440, step: 5 };
const hoursText = x => (x >= 1 ? `${fmt(x, 1)} h` : `${Math.max(1, Math.round(x * 60))} min`);
/** Pending Slayer Points as a share of the claimed ones ("9.7%", "15%"). */
const ratioText = x => (!Number.isFinite(x) ? '–' : `${+(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`);

function ascendSection(v, data) {
  if (data.ascendError) return note([h('strong', null, 'When to ascend: '), `could not be calculated for this save (${data.ascendError.message ?? data.ascendError}).`], 'bad');
  const { ctx } = v, st = ctx.state, a = data.ascend;
  if (!a) return null;
  const { now, optimal, verdict, inputs, community } = a, go = verdict.action === 'ascend now';
  const fresh = a.wouldBuy.filter(x => !x.affordableWithoutAscending), already = a.wouldBuy.filter(x => x.affordableWithoutAscending);
  const scale = Math.max(now.ratio, optimal.ratio, community.high) || 1;
  const rebuildOrigin = inputs.rebuildOrigin === 'manual'
    ? h('span', { class: 'row', style: { gap: '6px', flexWrap: 'nowrap' } }, badge('changed', 'accent'), resetButton(REBUILD_FIELD.label, () => v.commit(() => { delete st.rebuildMinutes; })))
    : inputs.rebuildOrigin === 'save' ? h('span', { title: 'The time you have spent in the current ascension (kills of this ascension at the model\'s kill rate)' }, badge('from save', 'info')) : badge('default');
  const setRebuild = x => v.commit(() => { if (typeof x === 'number' && Number.isFinite(x)) st.rebuildMinutes = clamp(x, REBUILD_FIELD.min, REBUILD_FIELD.max); else delete st.rebuildMinutes; });
  const rowNow = r => (r.rebuildMinutes === Math.round(inputs.rebuildMinutes));
  const basis = now.soulsBasis === 'observed' ? 'your measured income' : now.soulsBasis === 'manual' ? 'the income you set' : 'the model, active play';
  const target = a.target;
  return h('div', { class: 'grid' },
    card('When to ascend',
      h('div', { style: { fontSize: '16px', fontWeight: '600', margin: '2px 0 6px' } },
        verdict.action === 'ascend now' ? h('span', { class: 'good' }, 'Ascend now.')
          : now.pending > 0 ? ['Keep going until pending is about ', h('span', { class: 'accent' }, ratioText(verdict.untilRatio)), ' of your claimed Slayer Points',
            verdict.secondsToReach > 0 ? ` (≈ ${duration(verdict.secondsToReach)} more)` : '', '.'] : 'Keep going: no pending Slayer Points yet.'),
      h('p', { style: { margin: '0 0 10px', maxWidth: '100ch' } }, verdict.reason, ' ', confBadge(a.confidence.overall, 'the rules are from the game\'s code; the rebuild time and your income are assumptions')),
      grid('auto',
        stat('Pending now', ratioText(now.ratio), [`${fmt(now.pending)} pending against ${fmt(now.claimed)} claimed`, bar(now.ratio, scale, go ? 'good' : '')]),
        stat('Best moment for you (model)', optimal.ratio > 0 ? `≈ ${ratioText(optimal.ratio)}` : 'as soon as possible', [optimal.ratio > 0 ? `one cycle ≈ ${duration(optimal.cycleSeconds)} at ${basis}` : 'with no rebuild time every point is worth claiming at once',
          optimal.ratio > 0 ? bar(optimal.ratio, scale) : null]),
        stat('Ascending now gives', pct(now.soulsGainFromAscending, 2), ['souls, from Soul Reaper counting the pending points',
          fresh.length ? h('div', null, `plus ${pct(a.gainFromPurchasesNow, 2)} from what the points buy`) : null])),
      h('div', { style: { height: '12px' } }),
      grid('c2',
        h('div', null,
          h('h3', { style: { margin: '0 0 8px' } }, 'How long you need to rebuild decides it'),
          h('div', { class: 'row', style: { marginBottom: '8px' } },
            h('label', { class: 'row' }, muted('Minutes until your equipment is back after ascending'), control(REBUILD_FIELD, Math.round(inputs.rebuildMinutes * 10) / 10, setRebuild)), rebuildOrigin),
          plainTable([
            { title: 'Rebuild takes', render: r => h('span', { style: { whiteSpace: 'nowrap' } }, r.rebuildMinutes === 0 ? 'no time' : duration(r.rebuildMinutes * 60), rowNow(r) ? [' ', badge(inputs.rebuildOrigin === 'manual' ? 'your setting' : 'used now', 'accent')] : null) },
            { title: 'Ascend at', num: true, render: r => (r.optimalRatio > 0 ? `≈ ${ratioText(r.optimalRatio)}` : 'at once') },
            { title: 'One cycle', num: true, render: r => (r.cycleHours > 0 ? hoursText(r.cycleHours) : '–') },
            { title: `You, at ${ratioText(now.ratio)}`, render: r => (now.pending > 0 && now.ratio >= r.optimalRatio ? h('span', { class: 'good' }, 'ascend') : muted('not yet')) },
          ], a.sensitivity),
          small('"Ascend at" is pending Slayer Points as a share of the claimed ones. The last column compares your pending share with that row.'),
          small(`Right after an ascension the model puts your souls income at ${shareText(inputs.startShare)} of the full build (equipment back to its retained levels, coin upgrades re-bought in the first minutes), rising evenly to 100% over the rebuild time: ${inputs.lostSeconds > 0 ? `about ${duration(inputs.lostSeconds)} of income` : 'no income'} lost per ascension.`),
          small(a.notes?.[0] ?? '')),
        h('div', null,
          h('h3', { style: { margin: '0 0 8px' } }, 'What ascending now buys'),
          fresh.length ? plainTable([
            { title: 'Ascension Upgrade', render: x => [h('strong', null, x.name), small(arrows(x.summary ?? ''))] },
            { title: 'Cost', num: true, render: x => fmt(x.cost) },
            { title: 'Souls', num: true, render: x => gainSpan(x.gainSouls, x.indicative) },
          ], fresh) : h('p', { style: { margin: '0 0 6px' } }, 'Nothing new: the pending points do not reach another Ascension Upgrade with a souls gain. The gain is the Soul Reaper bonus alone (',
            gainSpan(now.soulsGainFromAscending), ' souls).'),
          already.length ? small(`You can already afford without ascending: ${already.map(x => x.name).join(', ')}.`) : null,
          target ? small(`Next one that needs more: ${target.name} (souls ${gainText(target.gainSouls)}) at pending ${ratioText(target.ratioNeeded)} of claimed, ≈ ${duration(target.secondsToReach)} away: `,
            target.worthWaiting ? h('span', { class: 'accent' }, 'worth waiting for.') : 'not worth delaying the ascension for.') : null,
          h('h3', { style: { margin: '14px 0 6px' } }, 'Community rule of thumb'),
          h('div', null, community.rule, ' ', community.agrees ? badge('agrees with the model', 'good') : badge('differs for you', 'warn')),
          small(community.text))),
      h('div', { style: { height: '10px' } }),
      fold(ctx, 'ascendAssumptions', 'What this assumes, and Ultra Ascension', true,
        grid('c2',
          h('div', null,
            h('div', { class: 'row', style: { marginBottom: '6px' } }, muted('Confidence:'), h('span', null, 'rules ', confBadge(a.confidence.rules)), h('span', null, 'rebuild time ', confBadge(a.confidence.rebuild)), h('span', null, 'overall ', confBadge(a.confidence.overall))),
            h('ul', { style: { margin: '0', paddingLeft: '18px' } }, a.assumptions.map(t => h('li', null, t))),
            small(`Rules used: the next Slayer Point costs ${a.rules.pointCost}; Soul Reaper: ${a.rules.soulReaper}. An ascension resets: ${a.rules.ascensionResets}.`)),
          h('div', null,
            h('strong', null, 'Ultra Ascension'),
            a.ultraFacts ? kv([
              ['Pending Ultra Slayer Points', fmt(a.ultraFacts.pendingUltraSlayerPoints)],
              a.ultraFacts.slayerPointsToNext != null ? ['Slayer Points to the next one', `${fmt(a.ultraFacts.slayerPointsToNext)}${a.ultraFacts.nextCostSlayerPoints != null ? ` of ${fmt(a.ultraFacts.nextCostSlayerPoints)}` : ''}`] : null,
              ['Rule', a.ultraFacts.rule],
            ]) : null,
            small(a.ultraReason, ' ', h('a', { href: '#stones', onclick: e => { e.preventDefault(); ctx.navigate('stones'); } }, 'Open Stones of Time →')))))));
}

// ---------------------------------------------------------------------------------------------------------------
// 2. The full ranking
// ---------------------------------------------------------------------------------------------------------------

const searchText = e => `${e.name} ${kindLabel(e)} ${e.effectText ?? ''} ${(e.blockedBy ?? []).join(' ')}`;

function rankingTab(v, c, cur) {
  const { ctx } = v, st = ctx.state, income = v.income;
  const showLocked = st.locked === true, keep = e => (showLocked || e.state === 'available') && (!st.kind || st.kind === 'all' || e.kind === st.kind);
  const all = [...cur.ranked, ...cur.partial, ...cur.unvalued];
  if (!all.length) return empty(`Nothing to buy with ${A.CURRENCY_LABELS[c]} right now.`);
  const kinds = [...new Set(all.map(e => e.kind))];
  if (st.kind && st.kind !== 'all' && !kinds.includes(st.kind)) st.kind = 'all';
  const hidden = all.filter(e => e.state === 'locked').length;
  const ranked = cur.ranked.map((e, i) => ({ ...e, rank: i + 1 })).filter(keep), partial = cur.partial.filter(keep), unvalued = cur.unvalued.filter(keep);
  const purchaseCol = { key: 'name', title: 'Purchase and what changes', width: '38%', value: searchText, render: e => purchaseCell(e, { conf: true }) };
  const costCol = { key: 'cost', title: 'Cost', num: true, value: e => e.cost, render: e => costCell(e) };
  const timeCol = { key: 'time', title: 'When', num: true, value: e => (e.affordable ? 0 : e.timeIsReliable ? e.timeToAfford : null), render: e => whenNode(e) };
  return h('div', null,
    h('div', { class: 'row', style: { marginBottom: '10px' } },
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: showLocked, onchange: e => { st.locked = e.target.checked; ctx.rerender(); } }),
        `Include locked purchases (${fmt(hidden)}) and what blocks them`),
      kinds.length > 1 ? h('label', { class: 'row' }, muted('Show'), h('select', { onchange: e => { st.kind = e.target.value; ctx.rerender(); } },
        [{ value: 'all', label: 'everything' }, ...kinds.map(k => ({ value: k, label: KIND_PLURAL[k] ?? k }))].map(o => h('option', { value: o.value, selected: (st.kind ?? 'all') === o.value }, o.label)))) : null,
      spacer(), muted(walletLine(v, c, cur))),

    h('h3', { style: { margin: '6px 0 8px' } }, `Ranked by gain per cost (${fmt(ranked.length)})`),
    dataTable([
      { key: 'rank', title: '#', value: e => e.rank, render: e => muted(fmt(e.rank)) },
      purchaseCol, costCol,
      ...(byDay && c !== 'usp' ? [
        { key: 'souls', title: 'Souls per day', num: true, value: e => soulsOf(e), render: e => [gainSpan(soulsOf(e), approx(e)),
          perDay(e) ? small('active ', gainSpan(e.evaluation.gainActiveSouls ?? e.evaluation.gainSouls), ' · closed ', gainSpan(e.evaluation.gainOfflineSouls)) : null] },
        { key: 'coins', title: 'Coins per day', num: true, value: e => coinsOf(e), render: e => gainSpan(coinsOf(e), approx(e)) },
      ] : [
        { key: 'souls', title: 'Souls', num: true, value: e => e.evaluation.gainSouls, render: e => gainSpan(e.evaluation.gainSouls) },
        { key: 'coins', title: 'Coins', num: true, value: e => e.evaluation.gainCoins, render: e => gainSpan(e.evaluation.gainCoins) },
      ]),
      { key: 'eff', title: 'Gain per cost', num: true, value: e => e.relativeEfficiency, render: e => perCostCell(e) },
      timeCol,
      ...(c === 'coins' ? [{ key: 'payback', title: 'Pays back', num: true, value: e => e.payback, render: e => (e.payback == null ? muted('–')
        : h('span', { title: `Cost divided by the coins per second it adds, at the coin income used for time estimates${income && !income.coinsReliable ? '. Rough: that income is not reliable' : ''}` }, `≈ ${duration(e.payback)}`, income && !income.coinsReliable ? muted(' ?') : null)) }] : []),
    ], ranked, { ctx, stateKey: `rank:${c}`, search: true, limit: 60, emptyText: showLocked ? 'No purchase here has a gain the model can state outright.' : 'Nothing with a clear gain can be bought now. Tick "Include locked purchases" to see what is worth unlocking.' }),
    small('Purchases you can make now come first, then locked ones; inside each group the order is gain per cost for the chosen goal. Click a column to sort. The badge under a name is the confidence of the rule behind it. "When" is the time until you can afford it, shown only when the engine calls the estimate reliable.'),
    timeReasons(ranked),

    h('h3', { style: { margin: '18px 0 8px' } }, `Depends on how you play (${fmt(partial.length)})`),
    partial.length ? [
      small('The gain of these rests on behaviour the save does not record (which kills you make, Rage, Boost, events), or the model has no term for the effect. Numbers are indicative; the last column shows how they move.'),
      h('div', { style: { height: '6px' } }),
      dataTable([
        purchaseCol, costCol,
        { key: 'gain', title: 'Indicative gain', num: true, value: e => e.score, render: e => (e.evaluation.gainSouls == null && e.evaluation.gainCoins == null ? muted('no number') : gainsCell(e)) },
        { key: 'why', title: 'Why it is not ranked, and how much it moves', value: e => e.evaluation.summary, render: e => [
          e.evaluation.gainSouls == null ? e.evaluation.summary : 'Depends on how you play.',
          e.evaluation.sensitivity.length ? h('ul', { style: { margin: '4px 0 0', paddingLeft: '16px', fontSize: '12px' } }, e.evaluation.sensitivity.map(s => h('li', null, `${s.what}: `,
            'souls ', gainSpan(s.gainSouls), Math.abs(s.gainCoins) > 1e-12 ? [', coins ', gainSpan(s.gainCoins)] : null))) : null,
          e.evaluation.local ? small(`Inside ${e.evaluation.local.name} alone: souls ${gainText(e.evaluation.local.gainSouls)}.`) : null] },
      ], partial, { ctx, stateKey: `partial:${c}`, search: partial.length > 8, limit: 40 }),
    ] : small('None.'),

    h('h3', { style: { margin: '18px 0 8px' } }, `No income effect of their own (${fmt(unvalued.length)})`),
    unvalued.length ? [
      small('Unlocks, convenience, materials, Armory supply and quests. They can still be worth buying; this screen just has no number for them.'),
      h('div', { style: { height: '6px' } }),
      dataTable([
        { key: 'name', title: 'Purchase', width: '38%', value: searchText, render: e => purchaseCell(e, { why: false }) },
        costCol,
        { ...timeCol, num: false },
        { key: 'why', title: 'Why there is no number', value: e => e.evaluation.summary, render: e => muted(e.evaluation.summary) },
      ], unvalued, { ctx, stateKey: `unvalued:${c}`, search: unvalued.length > 8, limit: 40 }),
      timeReasons(unvalued),
    ] : small('None.'));
}

function rankingSection(v, data) {
  if (data.error) return note([h('strong', null, 'The full ranking: '), `could not be calculated for this save (${data.error.message ?? data.error}).`], 'bad');
  const { ranking } = data, n = ranking.counts;
  const list = A.CURRENCIES.filter(c => ranking.currencies[c] && (c !== 'jewels' || hasPurchases(ranking.currencies[c]))).map(c => {
    const cur = ranking.currencies[c], total = cur.counts.ranked + cur.counts.partial + cur.counts.unvalued;
    return { id: c, title: `${cur.label} (${fmt(total)})`, render: () => safe(cur.label, () => rankingTab(v, c, cur)) };
  });
  return h('div', null,
    small(`${plural(n.total, 'purchase', 'purchases')} listed: ${fmt(n.valued)} with a gain the model can state, ${fmt(n.partial)} that depend on how you play, ${fmt(n.unvalued)} without an income effect of their own.`),
    h('div', { style: { height: '8px' } }),
    tabs(v.ctx, 'currency', list));
}

// ---------------------------------------------------------------------------------------------------------------
// 3. Equipment levels: one row per piece with its step options (from the flat ranking)
// ---------------------------------------------------------------------------------------------------------------

function equipmentSection(v, data) {
  if (data.error) return note([h('strong', null, 'Equipment levels: '), 'not available because the ranking failed.'], 'bad');
  const { ctx, model, settings } = v, cur = data.ranking.currencies.coins, income = data.ranking.income;
  const steps = [...(cur?.ranked ?? []), ...(cur?.partial ?? []), ...(cur?.unvalued ?? [])].filter(e => e.kind === 'equipment');
  if (!steps.length) return empty('No equipment piece is unlocked yet.');
  const pieces = new Map(model.derived.cpsPieces.map(p => [p.id, p])), rows = new Map();
  steps.forEach((e, i) => {
    const r = rows.get(e.refId) ?? { id: e.refId, name: pieces.get(e.refId)?.name ?? e.name.split(':')[0], level: pieces.get(e.refId)?.level ?? null, order: i };
    if (e.id.endsWith(':milestone')) r.milestone = e; else if (e.levels === 1) { r.one = e; r.order = i; } else r.bulk = e;
    rows.set(e.refId, r);
  });
  const list = [...rows.values()].sort((a, b) => a.order - b.order);
  const pick = steps.find(e => e.affordable && e.score > 0), cheapest = list.reduce((m, r) => (r.one && (!m || r.one.cost < m.cost) ? r.one : m), null);
  const step = (e, label) => (!e ? muted('–') : h('div', { style: { whiteSpace: 'normal', maxWidth: '190px', marginLeft: 'auto' } },
    label ? h('div', { style: { fontSize: '12px' } }, label) : null,
    h('div', { class: e.affordable ? 'good' : '', title: e.affordable ? 'You can pay for it now' : 'Not affordable yet' }, fmt(e.cost),
      e.affordable ? null : [' ', h('span', { style: { fontSize: '12px' } }, whenNode(e))]),
    h('div', { style: { fontSize: '12px' } }, muted(perDay(e) ? 'souls / day ' : 'souls '), gainSpan(soulsOf(e), approx(e))),
    h('div', { style: { fontSize: '12px' } }, muted(perDay(e) ? 'coins / day ' : 'coins '), gainSpan(coinsOf(e), approx(e)))));
  return h('div', null,
    note(pick ? [h('strong', null, 'Best level to buy now: '), `${pick.name} for ${fmt(pick.cost)} Coins (${perDay(pick) ? 'per day: ' : ''}souls `, gainSpan(soulsOf(pick), approx(pick)), ', coins ', gainSpan(coinsOf(pick), approx(pick)), ').']
      : [h('strong', null, 'No level is affordable right now. '), cheapest ? ['Cheapest: ', cheapest.name, ` for ${fmt(cheapest.cost)} Coins (`, whenNode(cheapest), ').'] : null], pick ? 'good' : ''),
    dataTable([
      { key: 'name', title: 'Piece', value: r => r.name, render: r => h('strong', null, r.name) },
      { key: 'level', title: 'Level', num: true, value: r => r.level, render: r => (r.level == null ? '–' : fmt(r.level)) },
      { key: 'one', title: 'Next level', num: true, value: r => r.one?.cost, render: r => step(r.one) },
      { key: 'bulk', title: `${fmt(list.find(r => r.bulk)?.bulk.levels ?? settings.all.bulkLevels)} levels`, num: true, value: r => r.bulk?.cost, render: r => step(r.bulk) },
      { key: 'milestone', title: 'To the next upgrade threshold', num: true, value: r => r.milestone?.cost, render: r => (r.milestone
        ? step(r.milestone, r.milestone.name.startsWith(`${r.name}: `) ? r.milestone.name.slice(r.name.length + 2) : r.milestone.name) : muted('no threshold ahead')) },
      { key: 'eff', title: 'Next level: gain per cost', num: true, value: r => r.one?.relativeEfficiency, render: r => (r.one ? perCostCell(r.one, paybackNode(r.one, income)) : muted('–')) },
    ], list, { ctx, stateKey: 'equipTable', limit: 60 }),
    small('A price in green is affordable now. Order: gain per cost of the next level for the chosen goal ("best" = the best purchase you can pay for now with Coins). "To the next upgrade threshold" is the price of the levels plus the upgrade that unlocks there, and the gain of both together. Prices grow 15% per level.'),
    timeReasons(steps),
    small(data.ranking.coinsToSouls?.note ?? ''));
}

// ---------------------------------------------------------------------------------------------------------------
// 4. Your income: model against measurement, coin income by source, the multipliers term by term
// ---------------------------------------------------------------------------------------------------------------

function incomeTiles(v, data) {
  const { model, souls, coins, measured } = v, income = data?.ranking?.income ?? null;
  const part = x => (souls.perSecond > 0 ? percent(x / souls.perSecond, 0) : '–');
  const m = measured.chosen?.result ?? null;
  return grid('c4',
    stat('Expected souls per second from kills', fmt(souls.perSecond), [`${fmt(souls.low)} to ${fmt(souls.high)} (Boost never / always used) · in ${souls.name || '–'}`,
      h('div', null, `small enemies ${part(souls.parts.small)} · Giants ${part(souls.parts.giants)} · Rage Mode ${part(souls.parts.rage)}`),
      income?.soulsActivePerSecond > souls.perSecond ? h('div', null, `with Chest Hunt soul tokens and minigame chests: ${fmt(income.soulsActivePerSecond)}`) : null,
      income?.offline?.soulsPerSecond > 0 ? h('div', null, `offline${income.offline.location ? ` in ${income.offline.location}` : ''}: ${fmt(income.offline.soulsPerSecond)}`) : null,
      h('div', { style: { marginTop: '4px' } }, confBadge(souls.confidence, 'spawn rates are from the game\'s code, the habits are assumptions'))]),
    stat('Expected coins per second', fmt(coins.perSecond), [`in ${coins.name || '–'} · ${fmt(coins.scalablePerSecond)} without Extreme Coins`,
      income?.coinsActivePerSecond > coins.perSecond ? h('div', null, `with minigame chests: ${fmt(income.coinsActivePerSecond)}`) : null,
      income && income.coinsLumpShare > 0.5 ? h('div', { class: 'warn' }, `${shareText(income.coinsLumpShare)} comes in lumps: a mean, not a steady flow`) : null,
      h('div', { style: { marginTop: '4px' } }, confBadge(coins.confidence, 'mean event rates; stacked events pay far more'))]),
    stat('Slayer Points per hour (model)', income ? fmt(income.slayerPointsPerHour) : '…', `active play, everything the model counts · the next Slayer Point costs ${fmt(model.derived.spCostNext)} souls`),
    stat('Measured souls per second', m ? fmt(m.soulsPerSecond) : '–', m ? [`over the last ${duration(m.seconds)} · ${fmt(m.slayerPointsPerHour)} Slayer Points per hour`,
      h('div', null, `${factorText(m.soulsPerSecond, souls.perSecond)} the model: everything the game paid, not only kills`)] : 'no earlier save to compare with yet (see "Your income")'));
}

/** Modelled coin income broken into its sources, with what the engine says about its reliability. */
function coinPartsCard(v, data) {
  const income = data?.ranking?.income ?? null;
  if (!income) return card('Coin income by source (model)', small('Valuing…'));
  const total = income.coinsPerSecond, parts = income.coinsParts ?? {};
  const rows = [...COIN_PARTS.filter(([key]) => key in parts), ...Object.keys(parts).filter(k => !COIN_PARTS.some(([key]) => key === k)).map(k => [k, k, null])]
    .map(([key, label, hint]) => ({ label, hint, value: parts[key] })).sort((a, b) => b.value - a.value);
  const lumpy = income.coinsLumpShare > 0.5, used = income.usedForTime ?? {};
  return card('Coin income by source (model)',
    plainTable([
      { title: 'Source', render: r => [r.label, r.hint ? small(r.hint) : null] },
      { title: 'Coins per second', num: true, render: r => fmt(r.value) },
      { title: 'Share', num: true, render: r => [total > 0 ? shareText(r.value / total) : '–', bar(r.value, total)] },
    ], rows),
    h('div', { style: { marginTop: '8px' } }, kv([
      ['Total', `${fmt(total)} per second in ${income.coinsDimension || '–'}`],
      ['Scales with purchases', [`${fmt(income.coinsScalablePerSecond)} per second`, small('everything except Extreme Coins; coin gains of purchases are changes of this part')]],
      income.coinsLumpIntervalSeconds != null ? ['Extreme Coins', `one about every ${duration(income.coinsLumpIntervalSeconds)}`] : null,
      income.coinsWalletSeconds != null ? ['Your Coins at this rate', `${duration(income.coinsWalletSeconds)} of income`] : null,
      ['Used for time estimates', `${fmt(used.coinsPerSecond)} per second (${used.coinsBasis === 'observed' ? 'measured' : 'model'})`],
    ])),
    lumpy ? note([h('strong', null, 'Coin income is dominated by lumps. '), `${shareText(income.coinsLumpShare)} of the modelled coin income is Extreme Coins, which pay a share of your coin record in one go. `,
      'The mean rate says little about how long a purchase takes: it is really "one or two Extreme Coins away".'], 'warn') : null,
    !income.coinsReliable ? small(used.coinsBasis === 'observed' ? 'The measured coin income is not reliable yet (too short a window): coin times are not shown.'
      : 'The engine does not vouch for coin times from this model; each purchase says why. A measurement over a few minutes of play replaces it.') : null);
}

function measuredCard(v) {
  const { ctx, measured, souls, coins, observed } = v, st = ctx.state;
  const wins = measured.windows, chosen = measured.chosen;
  const restart = h('button', { class: 'small', title: 'Every snapshot the app keeps, the growth of the account and how well the model matches it', onclick: () => ctx.navigate('history') }, 'Open History');
  const how = small('Every time this screen sees a new save it keeps a small record of it (time, Slayer Points, coins, counters: no account data). The difference between two records is what the game really paid in between, from every source. ',
    'Souls are reconstructed from the Slayer Points earned; coins come from the game\'s Lifetime Coins counter.');
  if (!wins.length) {
    return card('Modelled against measured income',
      h('p', { style: { margin: '0 0 6px' } }, 'No measurement yet: this is the only save seen so far (or the last one is less than a minute old).'),
      how, small('Keep the game running and come back in a few minutes.'));
  }
  const events = r => { const c = r.counters; return [c.rageModes ? plural(c.rageModes, 'Rage Mode', 'Rage Modes') : null, c.chestHunts ? plural(c.chestHunts, 'Chest Hunt', 'Chest Hunts') : null,
    c.bonusStages ? plural(c.bonusStages, 'Bonus Stage', 'Bonus Stages') : null, c.randomBoxes ? plural(c.randomBoxes, 'Random Box', 'Random Boxes') : null,
    c.idleKills ? `${fmt(c.idleKills)} idle kills` : null, c.ascensions ? plural(c.ascensions, 'Ascension', 'Ascensions') : null].filter(Boolean).join(', ') || '–'; };
  return card('Modelled against measured income',
    kv([['Model (active play)', `${fmt(souls.perSecond)} souls per second · ${fmt(coins.perSecond)} coins per second`],
      ['Used for time estimates', observed ? `measured over ${duration(observed.seconds)}: ${fmt(observed.soulsPerSecond)} souls per second${observed.coinsPerSecond ? ` · ${fmt(observed.coinsPerSecond)} coins per second` : ''}` : 'the model']]),
    h('div', { style: { height: '8px' } }),
    plainTable([
      { title: 'Window', render: w => [h('strong', null, duration(w.result.seconds)), small(`since ${clock(w.from.time)}`), w === chosen && observed ? badge('used', 'accent') : null] },
      { title: 'Souls per second', num: true, render: w => [fmt(w.result.soulsPerSecond), small(`${factorText(w.result.soulsPerSecond, souls.perSecond)} the model`)] },
      { title: 'Coins per second', num: true, render: w => (w.result.coinsPerSecond == null ? h('span', { class: 'muted', title: 'Not comparable in this window (the wallet went down and there is no Lifetime Coins counter)' }, '–')
        : [fmt(w.result.coinsPerSecond), small(`${factorText(w.result.coinsPerSecond, coins.perSecond)} the model${w.result.coinsBasis === 'wallet' ? ' · net of spending' : ''}`)]) },
      { title: 'Slayer Points per hour', num: true, render: w => fmt(w.result.slayerPointsPerHour) },
      { title: 'Kills', num: true, render: w => [fmt(w.result.kills), w.result.soulsPerKill != null ? small(`${fmt(w.result.soulsPerKill)} souls each`) : null] },
      { title: 'Also in this window', render: w => h('span', { style: { fontSize: '12px' } }, events(w.result)) },
      { title: '', render: w => (w === chosen ? null : h('button', { class: 'small', title: 'Use this window for the time estimates', onclick: () => { st.windowTime = w.from.time; st.useMeasured = true; ctx.rerender(); } }, 'Use')) },
    ], wins, { tall: wins.length <= 8 }),
    h('div', { class: 'row', style: { margin: '10px 0 6px' } },
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.useMeasured !== false, onchange: e => { st.useMeasured = e.target.checked; ctx.rerender(); } }),
        'Use the measured income for the time-to-afford estimates'),
      !measured.auto ? h('button', { class: 'small', onclick: () => { st.windowTime = null; ctx.rerender(); } }, 'Choose the window automatically') : null,
      spacer(), restart),
    how,
    small('The measurement counts everything: kills, offline gains, minigames, minions, quests, events. The model covers active play only, so a measured figure well above the model means most of that income comes from sources it does not cover, or from stacked events.'));
}

/** The sources of one or more terms, per term and effect type, each group with its rule and that rule's confidence. */
function sourcesBody(terms, titleOf) {
  const strength = s => Math.abs(s.factor != null ? s.factor - 1 : s.value ?? 0);
  const blocks = [];
  for (const t of terms) {
    const groups = new Map();
    for (const s of t.sources) { if (!groups.has(s.key)) groups.set(s.key, []); groups.get(s.key).push(s); }
    for (const [key, list] of groups) {
      const rule = I.EFFECT_RULES[key];
      blocks.push(h('div', { style: { marginBottom: '10px' } },
        h('div', null, terms.length > 1 ? [h('strong', null, titleOf(t)), ' '] : null, confBadge(rule?.confidence ?? t.confidence, rule ? `${rule.basis}: ${rule.source}` : null), ' ',
          muted(`${RULE_TEXT[list[0].rule] ?? list[0].rule}${rule ? ` · ${rule.basis}` : ''}`)),
        h('table', { style: { borderCollapse: 'collapse', marginTop: '3px' } }, h('tbody', null, [...list].sort((x, y) => strength(y) - strength(x)).map(s => h('tr', null,
          h('td', { style: { padding: '1px 14px 1px 0', border: '0' } }, s.name, ' ', muted(`(${CLASS_LABEL[s.cls] ?? s.cls})`)),
          h('td', { class: 'num', style: { padding: '1px 14px 1px 0', border: '0' } }, s.value != null ? fmt(s.value, 4) : '', s.per ? muted(` per ${s.per}${s.count != null ? ` × ${fmt(s.count)}` : ''}`) : null),
          h('td', { class: 'num', style: { padding: '1px 0', border: '0' } }, s.factor != null ? times(s.factor, 4) : '')))))));
    }
  }
  return h('div', { style: { maxHeight: '320px', overflow: 'auto', fontSize: '12px', textAlign: 'left', whiteSpace: 'normal' } }, blocks);
}

/** A term's value as the engine reads it (term.kind, term.value, term.unit). */
function termValue(t) {
  if (t.kind === 'info' || t.value == null) return muted('owned');
  const text = t.kind === 'factor' || t.kind === 'share' ? times(t.value) : t.kind === 'chance' ? percent(t.value) : t.kind === 'time' ? `${fmt(t.value, 1)} s` : fmt(t.value);
  const unit = !t.unit || ['x', 'probability', 'seconds'].includes(t.unit) ? null : t.unit.replace(/^x /, '');
  return [text, unit ? h('div', { class: 'muted', style: { fontSize: '12px', whiteSpace: 'normal' } }, unit) : null];
}

function modelSection(v) {
  const { ctx, model, souls } = v, D = model.derived, used = new Set();
  // names of what a term is tied to: an equipment piece, a location, an enemy
  const names = new Map(D.cpsPieces.map(p => [p.id, p.name]));
  for (const d of model.dimensions) { names.set(d.id, d.name); for (const e of [...d.enemies, d.giant].filter(Boolean)) names.set(e.baseId, e.name); }
  const targetOf = t => { const key = t.id.split('.').slice(2).join('.'); return key ? names.get(key) ?? (ctx.game.get(key) ? ctx.game.label(ctx.game.get(key)) : key) : ''; };
  const titleOf = t => `${t.label}${targetOf(t) ? `: ${targetOf(t)}` : ''}`;
  const general = Object.values(model.terms).filter(t => t.id.split('.').length === 2 && t.kind !== 'info');
  const groups = TERM_GROUPS.map(g => {
    const terms = g.ids ? g.ids.map(id => model.terms[id]).filter(Boolean) : general.filter(t => t.id.startsWith(g.prefix) && !used.has(t.id));
    for (const t of terms) used.add(t.id);
    return { title: g.title, terms };
  }).filter(g => g.terms.length);
  // "N sources" opens a full-width row under the multiplier (plain DOM toggle: nothing to recompute)
  const line = t => {
    const n = t.sources.length, cells = [h('td', null, t.label), h('td', { class: 'num' }, termValue(t)), h('td', null, confBadge(t.confidence))];
    if (!n) return h('tr', null, cells, h('td', null, muted('–')));
    let body = null;
    const detail = h('tr', { style: { display: 'none' } }, h('td', { colSpan: 4, style: { background: 'var(--bg)' } }));
    const button = h('button', { class: 'small', 'aria-expanded': 'false', onclick: () => {
      const open = detail.style.display === 'none';
      if (open && !body) detail.firstChild.append(body = sourcesBody([t], titleOf));
      detail.style.display = open ? '' : 'none';
      button.setAttribute('aria-expanded', String(open));
      button.textContent = `${open ? '▾' : '▸'} ${plural(n, 'source', 'sources')}`;
    } }, `▸ ${plural(n, 'source', 'sources')}`);
    return [h('tr', null, cells, h('td', null, button)), detail];
  };
  const chain = h('div', { class: 'table-wrap', style: { maxHeight: 'none' } }, h('table', { class: 'data' },
    h('thead', null, h('tr', null, ['Multiplier', 'Your value', 'Confidence of the rule', 'Where it comes from'].map((t, i) => h('th', { class: i === 1 ? 'num' : '', style: i === 0 ? { width: '36%' } : null }, t)))),
    h('tbody', null, groups.map(g => [h('tr', null, h('td', { colSpan: 4, class: 'accent', style: { fontWeight: '600', background: 'var(--panel2)' } }, g.title)), g.terms.map(line)]))));
  const rest = Object.values(model.terms).filter(t => !used.has(t.id)).map(t => ({ term: t, label: t.label, target: targetOf(t) }));
  const best = souls.byDimension[0]?.perSecond ?? 0;
  return h('div', { class: 'grid' },
    card(null,
      h('div', { class: 'row', style: { marginBottom: '10px', gap: '18px' } },
        h('span', null, muted('Souls Bonus (the shared chain) '), h('strong', null, times(D.soulBonus))),
        h('span', null, muted('CpS '), h('strong', null, fmt(D.cps))),
        h('span', null, muted('Coin value '), h('strong', null, fmt(D.coinValue))),
        h('span', null, muted('Boost Kill '), h('strong', null, times(D.boostKill, 0)))),
      chain,
      small('Each row is one term of the game\'s formulas with your current value, as the engine reads it. Click "sources" to see what feeds it; the badge is the confidence of the rule that combines them.')),
    fold(ctx, 'places', `Souls per second by location under your activity profile (${fmt(souls.byDimension.length)})`, false, plainTable([
      { title: 'Location', render: r => [r.name, model.dimensions.find(d => d.id === r.dimension)?.current ? [' ', badge('you are here', 'info')] : null] },
      { title: 'Souls per second', num: true, render: r => fmt(r.perSecond) },
      { title: 'Against the best', num: true, render: r => [best > 0 ? percent(r.perSecond / best, 0) : '–', bar(r.perSecond, best, r.perSecond === best ? 'good' : '')] },
      { title: 'Small enemies', num: true, render: r => (r.perSecond > 0 ? percent(r.parts.small / r.perSecond, 0) : '–') },
      { title: 'Giants', num: true, render: r => (r.perSecond > 0 ? percent(r.parts.giants / r.perSecond, 0) : '–') },
      { title: 'Rage Mode', num: true, render: r => (r.perSecond > 0 ? percent(r.parts.rage / r.perSecond, 0) : '–') },
      { title: 'Kills per second', num: true, render: r => fmt(r.killsPerSecond) },
    ], souls.byDimension), small('Kills in active play only. Map events, event skins and Elemental Locks are not applied, so a location that is boosted right now can be better than shown.')),
    fold(ctx, 'terms', `Other terms: single locations, elements, enemies, gems and equipment pieces, unlocks and discounts (${fmt(rest.length)})`, false, dataTable([
      { key: 'label', title: 'Term', value: r => r.label },
      { key: 'target', title: 'Applies to', value: r => r.target },
      { key: 'value', title: 'Value', num: true, value: r => r.term.value, render: r => termValue(r.term) },
      { key: 'conf', title: 'Confidence', value: r => CONF_ORDER.indexOf(r.term.confidence), render: r => confBadge(r.term.confidence) },
      { key: 'sources', title: 'Where it comes from', value: r => r.term.sources.length, render: r => h('details', null, h('summary', null, plural(r.term.sources.length, 'source', 'sources')),
        h('div', { style: { minWidth: '320px', marginTop: '6px' } }, sourcesBody([r.term], titleOf))) },
    ], rest, { ctx, stateKey: 'termTable', search: true, limit: 60 })));
}

// ---------------------------------------------------------------------------------------------------------------
// 5. How you play, and the advanced settings
// ---------------------------------------------------------------------------------------------------------------

/** Input for one field. value: current value; set(x): store a new one (undefined = back to the original). */
function control(f, value, set, placeholder) {
  const fk = `f:${f.id ?? f.key}`;
  if (f.type === 'bool') return h('input', { type: 'checkbox', checked: !!value, 'data-fk': fk, 'aria-label': f.label, onchange: e => set(e.target.checked) });
  if (f.type === 'choice') {
    return h('select', { 'data-fk': fk, 'aria-label': f.label, style: { display: 'block', marginTop: '4px', maxWidth: '100%' }, onchange: e => set(e.target.value) },
      f.options.map(o => h('option', { value: o.value, selected: o.value === value }, o.label)));
  }
  const scale = f.type === 'pct' ? 100 : 1;
  const input = h('input', { type: 'number', value: value == null ? '' : Number((value * scale).toFixed(3)), min: f.type === 'pct' ? 0 : f.min, max: f.type === 'pct' ? 100 : f.max,
    step: f.type === 'pct' ? 1 : f.step ?? 1, placeholder: placeholder ?? null, style: { width: '92px' }, 'data-fk': fk, 'aria-label': f.label,
    onchange: e => { const n = Number(e.target.value); set(e.target.value === '' ? (f.optional ? null : undefined) : Number.isFinite(n) ? n / scale : undefined); } });
  return f.type === 'pct' ? h('span', { style: { whiteSpace: 'nowrap' } }, input, ' %') : input;
}

const resetButton = (label, onclick) => h('button', { title: 'Restore the original value', 'aria-label': `Restore ${label}`, style: { padding: '0 7px' }, onclick }, '↺');
const fieldTable = rows => h('table', { class: 'data', style: { tableLayout: 'fixed' } },
  h('colgroup', null, ['46%', '28%', '26%'].map(width => h('col', { style: { width } }))), h('tbody', null, rows));

function activitySection(v) {
  const { ctx, eff, measured } = v, st = ctx.state, k = eff.activity.killShare;
  const setField = (f, x) => v.commit(() => {
    if (f.part) {
      if (typeof x !== 'number') { delete eff.changes.killShare; return; }
      const next = { ...k, [f.part]: clamp(x, 0, 1) };
      next.windDash = Math.min(next.windDash, 1 - next.bow);              // the Bow share wins; the sword takes the rest
      eff.changes.killShare = { sword: Math.max(0, 1 - next.bow - next.windDash), bow: next.bow, windDash: next.windDash };
    } else if (x === undefined) delete eff.changes[f.key];
    else eff.changes[f.key] = x;
  });
  const auto = f => (!f.optional ? null : f.auto === 'speed' ? `auto: ${fmt(v.movement.speedFactor)}` : f.auto === 'boostKills' ? `auto: ${fmt(v.movement.killsDuringBoost * 100, 0)}`
    : f.auto === 'uptime' ? `auto: ${fmt(v.souls.event.uptime * 100, 1)}` : 'auto');
  const origin = f => {
    const o = eff.originOf(f);
    if (o === 'changed') return h('span', { class: 'row', style: { justifyContent: 'flex-end', gap: '6px', flexWrap: 'nowrap' } }, badge('changed', 'accent'), resetButton(f.label, () => v.commit(() => { delete eff.changes[f.key]; })));
    return o === 'recent' ? badge('recent play', 'good') : o === 'save' ? badge('from save', 'info') : o === 'model' ? badge('from the model') : badge('default');
  };
  const count = o => eff.fields.filter(f => eff.originOf(f) === o).length;
  const row = f => h('tr', null,
    h('td', { colSpan: f.type === 'choice' ? 2 : 1 }, f.label, f.type === 'choice' ? control(f, eff.valueOf(f), x => setField(f, x)) : null, f.hint ? small(f.hint) : null,
      f.part === 'windDash' ? small(`Sword: ${percent(k.sword)} of kills`) : null),
    f.type === 'choice' ? null : h('td', { class: 'num' }, control(f, eff.valueOf(f), x => setField(f, x), auto(f))),
    h('td', { class: 'num' }, origin(f)));
  const half = Math.ceil(eff.fields.length / 2), own = Object.keys(eff.changes).length;
  const rec = v.recent, recentKeys = rec ? Object.keys(rec.activity) : [];
  const labelOf = key => (key === 'killShare' ? 'Kill shares by weapon' : ACTIVITY_META[key]?.label ?? key);
  return h('div', null,
    note([
      h('strong', null, 'What this changes. '),
      'Purchases that act on shared multipliers (general souls, souls per achievement, Soul Reaper, criticals, CpS) rank the same whatever you enter here: their gain does not depend on how you play. ',
      'Purchases tied to the Bow, Wind Dash, Boost, Giants, Rage Mode, spawn rates or Random Events do depend on it, and so do the absolute figures (souls and coins per second, time to afford). ',
      'The save records lifetime counters, not time played, so some habits start from defaults: the badge next to each field says where its value comes from.',
    ]),
    card(null,
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.recent === true && recentKeys.length > 0, disabled: !recentKeys.length, onchange: e => { st.recent = e.target.checked; ctx.rerender(); } }),
        h('strong', null, 'Use my recent play'), recentKeys.length ? ` instead of the lifetime habits from the save (measured over the last ${duration(rec.seconds)})` : ' instead of the lifetime habits from the save'),
      recentKeys.length ? small(`Read from the two saves of the measurement window: ${recentKeys.map(labelOf).join('; ')}. Everything else stays as it is.`)
        : small(measured.chosen ? 'Not available for this window. ' : 'Needs an earlier save to compare with (see "Your income"). ', (rec?.notes ?? []).join(' ')),
      recentKeys.length ? (rec.notes ?? []).map(t => small(t)) : null),
    h('div', { class: 'row', style: { margin: '10px 0' } },
      badge(`from save: ${count('save')}`, 'info'), count('recent') ? badge(`recent play: ${count('recent')}`, 'good') : null, badge(`default: ${count('default')}`), badge(`from the model: ${count('model')}`),
      own ? badge(`changed: ${own}`, 'accent') : null,
      spacer(),
      own ? h('button', { onclick: () => v.commit(() => { st.activity = {}; }) }, 'Reset my changes') : null),
    grid('c2', card(null, fieldTable(eff.fields.slice(0, half).map(row))), card(null, fieldTable(eff.fields.slice(half).map(row)))),
    eff.notes.length ? h('div', { style: { marginTop: '8px' } }, [...new Set(eff.notes)].map(t => small(t))) : null);
}

function advancedSection(v) {
  const { ctx, asm, settings } = v;
  const changed = Object.keys(asm.store).length + Object.keys(settings.store).length;
  const rows = group => group.fields.map(f => {
    const value = group.all[f.key], isChanged = f.key in group.store;
    const set = x => v.commit(() => { const clean = x === undefined ? undefined : sanitize(f, x); if (clean === undefined || same(clean, group.defaults[f.key])) delete group.store[f.key]; else group.store[f.key] = clean; });
    return h('tr', null,
      h('td', null, f.key === 'calibration' ? h('strong', null, f.label) : f.label, f.hint ? small(f.hint) : null),
      h('td', { class: 'num' }, control(f, value, set)),
      h('td', { class: 'num' }, isChanged ? h('span', { class: 'row', style: { justifyContent: 'flex-end', gap: '6px', flexWrap: 'nowrap' } }, badge('changed', 'accent'),
        resetButton(f.label, () => v.commit(() => { delete group.store[f.key]; }))) : badge('default')));
  });
  return fold(ctx, 'advanced', `Advanced: model switches and advisor settings${changed ? ` (${fmt(changed)} changed)` : ''}`, false,
    h('div', { class: 'row', style: { marginBottom: '10px' } },
      muted('The defaults follow the game\'s code. Change them to see how much a result depends on them.'), spacer(),
      changed ? h('button', { onclick: () => v.commit(() => { ctx.state.assumptions = {}; ctx.state.settings = {}; }) }, 'Reset the advanced settings') : null),
    grid('c2', card('Income model', fieldTable(rows(asm))), card('Advisor', fieldTable(rows(settings)))));
}

// ---------------------------------------------------------------------------------------------------------------
// 6. Caveats
// ---------------------------------------------------------------------------------------------------------------

function caveats(v, data) {
  const { ctx, model } = v;
  const rules = Object.values(I.EFFECT_RULES), n = tag => rules.filter(r => r.confidence === tag).length;
  const go = (id, text) => h('a', { href: `#${id}`, onclick: e => { e.preventDefault(); ctx.navigate(id); } }, text);
  const engineNotes = [...new Set([...(data?.ranking?.notes ?? []), ...model.notes])], scope = data?.ranking?.income?.scope ?? null;
  return h('div', { class: 'grid' },
    note([
      h('div', null, h('strong', null, 'Still not in the model: '), 'Bonus Stage rewards, the tokens collected during a Grapple Run, minions, quest rewards, the Jewels of Soul coin purchase, map events and event skins, Elemental Locks, Random Events that are running right now. ',
        byDay ? 'Purchases are ranked on income per day: kills, Rage Mode and minigames in active play and the closed game, weighted by the hours of your play profile (derived roughly from your lifetime kills). Chest Hunt tokens,'
          : 'Purchases are ranked on income from kills in active play. Chest Hunt tokens,',
        ' the Ascending Heights and Grapple Run chests, coin events, Rage Mode coins, Lucky Coins and Extreme Coins are counted only as mean rates, and offline income is a separate figure: ',
        'a player who opens a Chest Hunt or enters Rage Mode while several events are stacked earns far more than the mean. The engine\'s own wording is under "Engine notes" below.'),
      h('div', { style: { marginTop: '6px' } }, h('strong', null, 'How far off it can be: '),
        'when the engine was checked against real play, souls measured in active play were about 3 times the model\'s figure, and one burst of coins after an Ascension could not be explained by it. ',
        'So read souls per second, coins per second and model-based times as rough. Relative gains of purchases, and so their order, are far more reliable; the measurement on this screen is the reality check for the absolute figures.'),
      h('div', { style: { marginTop: '6px' } }, h('strong', null, 'Where the rules come from: '),
        `the model knows ${fmt(rules.length)} effect types. ${fmt(n('D'))} follow the game's own code read directly (D), ${fmt(n('G'))} code read with gaps (G); the rest come from the wiki, community sheets or the game data `,
        `(C2: ${fmt(n('C2'))}, S1: ${fmt(n('S1'))}, INF: ${fmt(n('INF'))}, UNK: ${fmt(n('UNK'))}). ${fmt(rules.filter(r => !r.modelled).length)} effect types have no term in the model: purchases with those get no number.`),
      h('div', { style: { marginTop: '6px' } }, h('strong', null, 'More detail elsewhere: '), 'Stone of Time ranks and Upgrades of Time are valued by the Stones of Time model with its own playstyle shares: plan them on ',
        go('stones', 'Stones of Time'), '. Armory items are not purchases here; what is equipped right now counts in the multipliers. Loadouts are on ', go('armory', 'Armory'), '.'),
    ], 'warn'),
    card('Confidence tags', kv(CONF_ORDER.map(tag => [badge(CONF[tag][0], CONF[tag][1]), CONF[tag][2]]))),
    engineNotes.length ? fold(ctx, 'notes', `Engine notes (${fmt(engineNotes.length)})`, false, card(null, scope ? h('p', { style: { margin: '0 0 8px' } }, h('strong', null, 'Scope of the income figures: '), scope, '.') : null,
      h('ul', { style: { margin: '0', paddingLeft: '18px' } }, engineNotes.map(t => h('li', null, t))))) : null);
}

// ---------------------------------------------------------------------------------------------------------------
// 7. What if: a cart of hypothetical changes (engine/whatIf.js). The cart lives in ctx.state.cart.
// ---------------------------------------------------------------------------------------------------------------

const UNIT_SHORT = { coins: 'Coins', sp: 'SP', usp: 'USP', dp: 'DP', jewels: 'Jewels' };
const amountText = (c, x) => `${fmt(x)} ${Math.abs(x) === 1 ? UNIT_ONE[c] ?? UNIT[c] ?? c : UNIT[c] ?? c}`;
/** A relative change that may be "from nothing to something". */
const changeSpan = (x, indicative = false) => (x === Infinity ? h('span', { class: 'good' }, 'new') : gainSpan(x, indicative));

/** When the whole cart is affordable, in a few words (the engine's times and their reliability). */
function cartWhen(sim) {
  if (!sim.costs.currencies.length && !sim.costs.materials.length) return 'costs nothing';
  if (sim.affordable) return h('span', { class: 'good' }, 'affordable now');
  if (sim.timeToAfford === 0) return h('span', { class: 'accent' }, 'covered once you ascend');
  if (sim.timeToAfford != null && sim.timeIsReliable) return ['affordable in about ', h('span', { class: 'accent' }, duration(sim.timeToAfford))];
  return h('span', { class: 'warn', title: sim.timeReasons.join(' ') }, sim.timeToAfford != null ? `not affordable yet (model: about ${duration(sim.timeToAfford)}, not reliable)` : 'not affordable yet, no time estimate');
}

/** The headline of a cart: what it gives, what it costs, when it can be paid. */
function cartHeadline(sim) {
  const valued = sim.items.some(i => i.status === 'modelled' || i.status === 'nothing'), H = sim.headline;
  const gains = [];
  if (valued) gains.push([changeSpan(H.souls), ' souls per day'], [changeSpan(H.coins), ' coins per day']);
  if (sim.stones) gains.push([changeSpan(sim.stones.gain), ' souls in the Stones of Time model']);
  if (!gains.length) gains.push([h('span', { class: 'muted' }, 'No modelled effect')]);
  const price = sim.costs.currencies.map(c => (c.total < 0 ? `${amountText(c.currency, -c.total)} freed` : amountText(c.currency, c.total)));
  if (sim.costs.materials.length) price.push('materials');
  return h('div', { style: { fontSize: '17px', fontWeight: '600', margin: '2px 0 6px', lineHeight: '1.45' } },
    gains.map((g, i) => [i ? (i === gains.length - 1 ? ' and ' : ', ') : null, g]),
    price.length ? [' for ', price.join(' + ')] : null, ': ', cartWhen(sim), '.');
}

/** What one cart item adds, given the rest of the cart. */
function cartContribution(it, count) {
  if (it.status === 'invalid') return h('span', { title: it.problem }, badge('left out', 'bad'));
  if (it.status === 'unmodelled') return h('span', { title: it.statusText ?? '' }, badge('no modelled effect', 'warn'));
  if (it.status === 'stones') return [h('div', { title: 'Its gain in the Stones of Time model, given the other stone items of the cart' }, muted('stones model '), changeSpan(it.stones.marginal))];
  if (!it.marginal) return muted('in the total');
  if (it.status === 'nothing') return h('span', { class: 'muted', title: it.statusText ?? '' }, 'adds nothing here');
  const m = it.marginal;
  return h('div', { style: { whiteSpace: 'normal', maxWidth: '170px', marginLeft: 'auto' } },
    h('div', { style: { whiteSpace: 'nowrap' } }, muted('souls / day '), changeSpan(m.souls.perDay, it.indicative)),
    h('div', { style: { whiteSpace: 'nowrap' } }, muted('coins / day '), changeSpan(m.coins.perDay, it.indicative)),
    count > 1 && it.share >= 0.005 ? small(`${shareText(Math.min(1, it.share))} of what the cart adds to souls`) : null,
    m.souls.perDay < 0 ? small('lowers your souls') : null);
}

function whatIfSection(v) {
  const { ctx } = v, st = ctx.state;
  const cart = (st.cart = W.normalizeCart(st.cart));
  const opts = { activity: v.eff.overrides, assumptions: v.assumptions, ...(v.observed ? { observed: v.observed } : {}) };
  const catalogue = W.listChanges(ctx.game, ctx.save, opts), sim = W.simulate(ctx.game, ctx.save, cart, opts);
  const inCart = new Set(cart.map(W.changeKey));
  const setCart = (next, focus = null) => { st.cart = W.normalizeCart(next); focusKey = focus; ctx.rerender(); };
  const without = key => cart.filter(c => W.changeKey(c) !== key);
  const setCount = (it, n) => { const max = it.max ?? 1, k = clamp(Math.round(Number(n) || 1), 1, max); setCart(cart.map(c => (W.changeKey(c) === it.key ? { ...c, n: k } : c)), `cart:${it.key}`); };

  // search box: results are redrawn in place while typing; the screen is redrawn only when the cart changes
  const kinds = W.CHANGE_KINDS.filter(k => catalogue.some(c => c.kind === k));
  if (!kinds.includes(st.cartKind)) st.cartKind = 'all';
  const results = h('div');
  const drawResults = () => {
    const words = String(search.query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean), kind = st.cartKind;
    const at = c => { const i = c.name.toLowerCase().indexOf(words[0]); return i < 0 ? 1e6 : i; };          // a match in the name before a match in the description
    if (!words.length && kind === 'all') { results.replaceChildren(small(`${fmt(catalogue.length)} things can be added: upgrades, equipment levels, Ascension Upgrades, crafted items, Divinities (on or off), Stone of Time ranks, Upgrades of Time, soul upgrade enhancements, Armory item levels and loadouts.`)); return; }
    const hits = catalogue.filter(c => (kind === 'all' || c.kind === kind) && words.every(w => c.search.includes(w)))
      .sort((a, b) => (a.state === 'locked') - (b.state === 'locked') || (words.length ? at(a) - at(b) || a.name.length - b.name.length : 0));
    results.replaceChildren(hits.length ? h('div', { class: 'table-wrap', style: { maxHeight: 'none', marginTop: '8px' } }, h('table', { class: 'data' }, h('tbody', null, hits.slice(0, SEARCH_SHOWN).map(c => {
      const key = W.changeKey(c.change), has = inCart.has(key) && (c.kind !== 'loadout' || cart.some(x => x.kind === 'loadout' && x.id === c.change.id && x.to === c.change.to));
      return h('tr', null,
        h('td', null, h('strong', null, c.name), ' ', badge(c.label), c.state === 'locked' ? [' ', h('span', { title: c.blockedBy.join('; ') }, badge('locked', 'bad'))] : null, c.detail ? small(c.detail) : null),
        h('td', { class: 'num', style: { whiteSpace: 'nowrap' } }, c.cost == null || !c.currency ? muted('free') : c.cost < 0 ? `frees ${fmt(-c.cost)} ${UNIT_SHORT[c.currency]}` : `${fmt(c.cost)} ${UNIT_SHORT[c.currency]}`, c.max > 1 ? muted(' each') : null),
        h('td', { class: 'num' }, h('button', { class: 'small', disabled: has, onclick: () => setCart([...(c.kind === 'loadout' ? without(key) : cart), c.change], 'whatif-search') }, has ? 'In the cart' : 'Add')));
    })))) : empty('Nothing matches.'),
    hits.length > SEARCH_SHOWN ? small(`${fmt(hits.length - SEARCH_SHOWN)} more: type more of the name.`) : null);
  };
  drawResults();
  const searchBox = h('input', { type: 'search', placeholder: 'Search what to add: an upgrade, a piece of equipment, a Divinity, a stone, an Armory item…', value: search.query ?? '', 'data-fk': 'whatif-search', 'aria-label': 'Search what to add to the cart',
    style: { flex: '1 1 260px', minWidth: '0' }, oninput: e => { search.query = e.target.value; drawResults(); } });

  // shortcut: the advisor's first picks (the ranking is computed on demand and cached by the engine)
  const topCurrencies = ['all', ...A.CURRENCIES.filter(c => c !== 'materials')];
  if (!topCurrencies.includes(st.topCurrency)) st.topCurrency = 'all';
  const loadTop = n => {
    const ranking = A.rankPurchases(ctx.game, ctx.save, v.opts);
    setCart(W.advisorTop(ranking, { n, ...(st.topCurrency === 'all' ? {} : { currency: st.topCurrency }) }).changes);
  };
  const stepper = it => (CART_STEP_KINDS.has(it.kind) && it.valid ? h('span', { class: 'row', style: { gap: '4px', flexWrap: 'nowrap', justifyContent: 'flex-end' } },
    h('button', { class: 'small', disabled: it.n <= 1, 'aria-label': `One less: ${it.name}`, onclick: () => setCount(it, it.n - 1) }, '−'),
    h('input', { type: 'number', value: it.n, min: 1, max: it.max, step: 1, style: { width: '64px' }, 'data-fk': `cart:${it.key}`, 'aria-label': `Count: ${it.name}`, onchange: e => setCount(it, e.target.value) }),
    h('button', { class: 'small', disabled: it.n >= it.max, 'aria-label': `One more: ${it.name}`, onclick: () => setCount(it, it.n + 1) }, '+')) : muted('–'));
  const milestone = it => (it.kind === 'equipment' && it.milestone && (it.n !== it.milestone.levels || !inCart.has(`purchase:upgrade:${it.milestone.upgradeId}`))
    ? h('div', { style: { marginTop: '4px' } }, h('button', { class: 'small', title: 'Sets the levels to the next upgrade threshold and adds that upgrade to the cart',
      onclick: () => setCart([...cart.map(c => (W.changeKey(c) === it.key ? { ...c, n: it.milestone.levels } : c)), { kind: 'purchase', id: `upgrade:${it.milestone.upgradeId}` }]) }, `${fmt(it.milestone.levels)} levels + ${it.milestone.upgradeName}`)) : null);
  const itemCost = it => (it.costs.length ? it.costs.map(c => h('div', { style: { whiteSpace: 'nowrap' }, title: c.discountedByCart ? `Without the price reduction in this cart: ${fmt(c.listCost)}` : null },
    c.amount < 0 ? `frees ${fmt(-c.amount)} ${UNIT_SHORT[c.currency]}` : `${fmt(c.amount)} ${UNIT_SHORT[c.currency]}`, c.mode === 'reserve' ? muted(' reserved') : null)) : muted(it.materials.length ? 'materials' : 'free'));
  const valuedCount = sim.items.filter(i => i.status === 'modelled').length;

  const B = sim.before, Z = sim.after, X = sim.deltas;
  const line = (label, b, a, d, hint) => ({ label, hint, before: b, after: a, change: d });
  const soulsRows = [
    line('Kills while running', B.souls.running, Z.souls.running, X.souls.running), line('Rage Mode', B.souls.rage, Z.souls.rage, X.souls.rage),
    line('Chest Hunt soul tokens', B.souls.chestHunt, Z.souls.chestHunt, X.souls.chestHunt), line('Ascending Heights', B.souls.ascendingHeights, Z.souls.ascendingHeights, X.souls.ascendingHeights),
    line('Grapple Run', B.souls.grappleRun, Z.souls.grappleRun, X.souls.grappleRun),
    line('All active play', B.souls.active, Z.souls.active, X.souls.active, 'souls per second of active play, each source at your usual pace'),
    line('Game closed', B.souls.offline, Z.souls.offline, X.souls.offline, 'souls per second while the game is closed, in your current location'),
    line('Total per day', B.souls.perDay, Z.souls.perDay, X.souls.perDay, `${fmt(sim.profile.activeHoursPerDay, 1)} h of active play and ${fmt(sim.profile.offlineHoursPerDay, 1)} h closed`),
  ];
  const coinRows = [
    line('Coins in active play', B.coins.active, Z.coins.active, X.coins.active, 'the part that scales with purchases plus the minigame chests'),
    ...(Z.coins.scalable != null ? [line('Of that: the advisor\'s coin figure', B.coins.scalable, Z.coins.scalable, X.coins.scalable, 'everything except Extreme Coins and minigame chests')] : []),
    line('Coins while closed', B.coins.offline, Z.coins.offline, X.coins.offline), line('Total per day', B.coins.perDay, Z.coins.perDay, X.coins.perDay, 'active play and the closed game at the same hours'),
  ];
  const incomeTable = rows => plainTable([
    { title: 'Source (per second)', width: '40%', render: r => [r.label, r.hint ? small(r.hint) : null] },
    { title: 'Now', num: true, render: r => fmt(r.before) },
    { title: 'With the cart', num: true, render: r => fmt(r.after) },
    { title: 'Change', num: true, render: r => changeSpan(r.change) },
  ], rows);

  return h('div', { class: 'grid' },
    card('Your cart',
      h('div', { class: 'row' }, searchBox,
        h('select', { 'aria-label': 'Kind of change', onchange: e => { st.cartKind = e.target.value; drawResults(); } },
          [{ value: 'all', label: 'everything' }, ...kinds.map(k => ({ value: k, label: W.CHANGE_LABELS[k] }))].map(o => h('option', { value: o.value, selected: st.cartKind === o.value }, o.label)))),
      results,
      h('div', { class: 'row', style: { margin: '12px 0 0' } },
        muted('Or load the advisor\'s top'), TOP_CHOICES.map(n => h('button', { class: 'small', title: `Replaces the cart with the first ${n} purchases the advisor ranks (requirements met, gain above zero)`, onclick: () => loadTop(n) }, String(n))),
        muted('of'), h('select', { 'aria-label': 'Currency of the advisor\'s picks', onchange: e => { st.topCurrency = e.target.value; } },
          topCurrencies.map(c => h('option', { value: c, selected: st.topCurrency === c }, c === 'all' ? 'every currency' : A.CURRENCY_LABELS[c]))),
        spacer(), cart.length ? h('button', { class: 'small', onclick: () => setCart([]) }, 'Empty the cart') : null),
      cart.length ? h('div', { style: { marginTop: '12px' } }, plainTable([
        { title: 'In the cart', width: '44%', render: it => [
          h('div', null, h('strong', null, it.name), ' ', badge(it.label), it.state === 'locked' && !it.unlockedByCart && it.valid ? [' ', badge('locked', 'bad')] : null, it.unlockedByCart ? [' ', badge('unlocked by the cart', 'good')] : null),
          it.effectText ? small(it.effectText) : null,
          it.statusText && it.status !== 'nothing' ? h('div', { class: it.status === 'invalid' ? 'bad' : 'muted', style: { fontSize: '12px' } }, it.statusText) : null,
          it.state === 'locked' && !it.unlockedByCart && it.blockedBy.length ? h('div', { class: 'warn', style: { fontSize: '12px' } }, `Needs: ${it.blockedBy.join('; ')}`) : null,
          it.note ? small(it.note) : null, milestone(it)] },
        { title: 'How many', num: true, render: stepper },
        { title: 'Cost', num: true, render: itemCost },
        { title: 'What it adds', num: true, render: it => cartContribution(it, valuedCount) },
        { title: '', render: it => h('button', { class: 'small', title: 'Remove from the cart', 'aria-label': `Remove ${it.name}`, onclick: () => setCart(without(it.key)) }, '✕') },
      ], sim.items)) : null,
      cart.length > 1 ? small('"What it adds" compares the cart with the cart without that item, because effects multiply and interact: the parts need not add up to the total.') : null),

    cart.length ? card('Result',
      cartHeadline(sim),
      sim.warnings.map(t => note(t, 'warn')),
      grid('auto',
        stat('Souls per day', changeSpan(X.souls.perDay), `${fmt(B.souls.perDay)} → ${fmt(Z.souls.perDay)}`),
        stat('Active play', changeSpan(X.souls.active), ['kills ', changeSpan(X.souls.running), ' · Rage ', changeSpan(X.souls.rage), ' · minigames ', changeSpan(X.souls.minigames)]),
        stat('Game closed', changeSpan(X.souls.offline), `${fmt(B.souls.offline)} → ${fmt(Z.souls.offline)} souls per second`),
        stat('Coins per day', changeSpan(X.coins.perDay), ['active ', changeSpan(X.coins.active), ' · closed ', changeSpan(X.coins.offline)]),
        sim.stones ? stat('Stones of Time model', changeSpan(sim.stones.gain), 'souls, by its own play-style shares: not part of the other figures') : null),
      h('div', { style: { height: '10px' } }),
      fold(ctx, 'whatIfDetails', 'Details: income by activity, costs, what this assumes', false,
        h('h3', { style: { margin: '0 0 6px' } }, 'Souls'), incomeTable(soulsRows),
        h('h3', { style: { margin: '14px 0 6px' } }, 'Coins'), incomeTable(coinRows),
        h('h3', { style: { margin: '14px 0 6px' } }, 'Cost'),
        sim.costs.currencies.length ? plainTable([
          { title: 'Currency', render: c => [c.label, c.note ? small(c.note) : null] },
          { title: 'Cart', num: true, render: c => (c.total < 0 ? `frees ${fmt(-c.total)}` : fmt(c.total)) },
          { title: 'You have', num: true, render: c => fmt(c.wallet) },
          { title: 'When', render: c => (c.affordable ? h('span', { class: 'good' }, 'now') : c.timeToAfford === 0 ? h('span', { class: 'accent' }, 'once you ascend')
            : [c.timeToAfford != null && c.timeIsReliable ? `≈ ${duration(c.timeToAfford)}` : h('span', { class: 'warn' }, c.timeToAfford != null ? `≈ ${duration(c.timeToAfford)}, not reliable` : 'no estimate'),
              c.timeReason ? small(c.timeReason) : null]) },
        ], sim.costs.currencies) : small('Nothing to pay.'),
        sim.costs.materials.length ? small('Materials: ', sim.costs.materials.map((m, i) => [i ? ', ' : '', m.need == null ? m.name : h('span', { class: m.have >= m.need ? 'good' : 'bad' }, `${m.name} ${fmt(m.have ?? 0)}/${fmt(m.need)}`)]), '.') : null,
        sim.costs.notes.map(t => small(t)),
        sim.notes.length ? [h('h3', { style: { margin: '14px 0 6px' } }, 'Notes'), h('ul', { style: { margin: '0', paddingLeft: '18px' } }, sim.notes.map(t => h('li', null, t)))] : null,
        h('h3', { style: { margin: '14px 0 6px' } }, 'What this assumes'),
        h('ul', { style: { margin: '0', paddingLeft: '18px' } }, Object.values(sim.assumptions).filter(t => typeof t === 'string').map(t => h('li', null, t))))) : note('The cart is empty. Add something above to see what it would change before you spend anything.'),

    fold(ctx, 'whatIfLimits', `What cannot be simulated (${fmt(sim.unsupported.length)})`, false,
      h('ul', { style: { margin: '0', paddingLeft: '18px' } }, sim.unsupported.map(u => h('li', null, h('strong', null, `${u.what}: `), u.why))),
      small('An item marked "no modelled effect" is something the income model has no term for (an unlock, convenience, drops, quests). It is not a zero gain.')));
}

// ---------------------------------------------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------------------------------------------

function controls(v) {
  const { ctx, eff, goal, settings } = v, own = Object.keys(eff.changes).length, recent = eff.fields.some(f => eff.originOf(f) === 'recent');
  return card(null,
    h('div', { class: 'row' },
      h('strong', null, 'Goal'),
      GOALS.map(g => h('button', { class: g.id === goal ? 'active' : '', title: g.what(settings.all), 'aria-pressed': String(g.id === goal), onclick: () => { ctx.state.goal = g.id; ctx.rerender(); } }, g.label)),
      muted(GOALS.find(g => g.id === goal).what(settings.all)),
      spacer(),
      own ? badge(`activity profile: ${own} changed`, 'accent') : recent ? badge('activity profile: recent play', 'good') : badge('activity profile: from your save', 'info'),
      h('button', { class: 'small', onclick: () => {
        const go = () => document.getElementById('advisor-activity')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        if (document.getElementById('advisor-activity')) go(); else { ctx.state.tab = 'advice'; ctx.rerender(); setTimeout(go, 80); }   // the section lives on the Advice tab
      } }, 'How you play ↓')),
    h('div', { class: 'row', style: { marginTop: '10px' } },
      h('strong', null, 'Counted over'),
      BASES.map(b => h('button', { class: b.id === v.basis ? 'active' : '', title: b.what, 'aria-pressed': String(b.id === v.basis),
        onclick: () => { if (b.id === A.ADVISOR_DEFAULTS.basis) delete settings.store.basis; else settings.store.basis = b.id; ctx.rerender(); } }, b.label)),
      muted(v.basis === 'day' && v.profile ? `${BASES[0].what}: ${fmt(v.profile.activeHoursPerDay, 1)} h of active play and ${fmt(v.profile.offlineHoursPerDay, 1)} h closed per day` : BASES.find(b => b.id === v.basis).what)),
    calibrationLine(v));
}

/**
 * One line, only when the player's history supports a calibration: which kinds of play are scaled by measured income,
 * by how much, a link to the History screen and the switch (ctx.state.useCalibration, default on).
 */
function calibrationLine(v) {
  const { ctx, calibration: c } = v;
  if (!c?.any) return null;
  const on = ctx.state.useCalibration !== false;
  return h('div', { class: 'row', style: { marginTop: '8px', fontSize: '12px' } },
    h('label', { class: 'check', title: 'Scales each kind of play in the model by what your snapshots measured. It changes how much each kind weighs, and so the order of purchases.' },
      h('input', { type: 'checkbox', checked: on, onchange: e => { ctx.state.useCalibration = e.target.checked; ctx.rerender(); } }), on ? 'Calibrated from your history:' : 'Calibration from your history is off:'),
    muted(c.applied.map(x => `${HISTORY_KIND[x.kind] ?? x.kind} ${times(x.factor)} (${x.quality}, ${plural(x.n, 'interval', 'intervals')})`).join(' · ')),
    h('a', { href: '#history', onclick: e => { e.preventDefault(); ctx.navigate('history'); } }, 'History →'));
}

/** The per-part calibration this account's stored snapshots support (engine/history.js, A.calibrationFromHistory). Never breaks the screen. */
function historyCalibration(ctx) {
  let result = A.calibrationFromHistory(null);
  try {
    const records = snapshotsFor(ctx.save), key = `${records.length}:${records[records.length - 1]?.time ?? 0}`;
    if (memo.calibrationFor === ctx.save && memo.calibrationKey === key && memo.calibration) return memo.calibration;
    result = A.calibrationFromHistory(calibrate(analyzeIntervals(records)));
    memo.calibrationFor = ctx.save; memo.calibrationKey = key; memo.calibration = result;
  } catch (e) { console.error(e); }
  return result;
}

/** The two halves of the screen: the advice, and the "What if" cart. */
function tabBar(ctx, tab) {
  return h('div', { class: 'tabs', style: { marginTop: '14px' } }, [['advice', 'Advice'], ['whatif', 'What if']].map(([id, title]) =>
    h('button', { class: id === tab ? 'active' : '', 'aria-pressed': String(id === tab), onclick: () => { ctx.state.tab = id; ctx.rerender(); } }, title)));
}

/** Gives the focus back to the field that had it before the redraw (see v.commit and the "What if" cart). */
function restoreFocus(root) {
  if (!focusKey) return;
  const key = focusKey;
  focusKey = null;
  setTimeout(() => {
    const el = [...root.querySelectorAll('[data-fk]')].find(x => x.dataset.fk === key);
    if (el && root.isConnected) el.focus({ preventScroll: true });
  }, 0);
}

/** The measurement must never break the screen: a failure just means "no measurement". */
function safeMeasurement(ctx) {
  try { return measurement(ctx); } catch (e) { console.error(e); return { now: null, windows: [], chosen: null, auto: true }; }
}

export default {
  id: 'advisor', title: TITLE,
  render(ctx) {
    const st = ctx.state;
    if (memo.game !== ctx.game || memo.save !== ctx.save) { memo.game = ctx.game; memo.save = ctx.save; memo.jobs = new Map(); }
    const goal = GOALS.some(g => g.id === st.goal) ? st.goal : (st.goal = 'souls');
    let v;
    try {
      const asm = changedDefaults(ctx, 'assumptions', I.DEFAULT_ASSUMPTIONS, ASSUMPTION_META);
      const settings = changedDefaults(ctx, 'settings', A.ADVISOR_DEFAULTS, SETTING_META);
      const measured = safeMeasurement(ctx);                     // also makes sure the save on screen is in the history store
      // measured / modelled souls per kind of play, when the history has enough clean intervals (today usually none)
      const calibration = historyCalibration(ctx);
      const assumptions = calibration.any && st.useCalibration !== false ? { ...asm.values, calibrationByPart: calibration.calibrationByPart } : asm.values;
      const model = I.buildIncomeModel(ctx.game, ctx.save, { assumptions });
      const basis = settings.all.basis === 'active' ? 'active' : 'day';
      byDay = basis === 'day';
      // habits measured between the two saves of the chosen window, offered as "my recent play"
      let recent = null;
      try { recent = measured.chosen ? I.activityFromSnapshots(measured.chosen.from, measured.now) : null; } catch (e) { console.error(e); }
      const useRecent = st.recent === true && recent && Object.keys(recent.activity).length > 0;
      const eff = effectiveActivity(ctx, model, useRecent ? recent.activity : null);
      const m = measured.chosen?.result ?? null;
      const observed = m && st.useMeasured !== false ? { soulsPerSecond: m.soulsPerSecond, ...(m.coinsPerSecond > 0 ? { coinsPerSecond: m.coinsPerSecond } : {}), seconds: m.seconds } : null;
      v = {
        ctx, model, asm, assumptions, calibration, basis, profile: playProfile(ctx.game, ctx.save, eff.activity), settings, eff, goal, measured, recent, observed, income: null,
        souls: I.expectedSoulsPerSecond(model, eff.activity), coins: I.expectedCoinsPerSecond(model, eff.activity), movement: I.movement(model, eff.activity),
        // A setting changed: store it, remember the focused field (after Tab that is already the next one), redraw.
        commit(change) {
          change();
          setTimeout(() => {
            const el = document.activeElement;
            focusKey = el && el.dataset && el.dataset.fk ? el.dataset.fk : null;
            ctx.rerender();
          }, 0);
        },
      };
    } catch (e) {
      console.error(e);
      return page(TITLE, LEAD, note([h('strong', null, 'The income model could not be built from this save: '), String(e?.message ?? e)], 'bad'));
    }
    const { asm, settings, eff, observed } = v;
    // one valuation = one call of the engine with these options (the engine caches it per model and options)
    const opts = { goal, assumptions: v.assumptions, activity: eff.overrides, ...settings.values, ...(observed ? { observed } : {}) };
    // optKey: the player's choices (the same question for another save); jobKey: one valuation of this save
    if (!(typeof st.rebuildMinutes === 'number' && Number.isFinite(st.rebuildMinutes) && st.rebuildMinutes >= REBUILD_FIELD.min && st.rebuildMinutes <= REBUILD_FIELD.max)) delete st.rebuildMinutes;
    const rebuild = st.rebuildMinutes ?? null;
    const optKey = JSON.stringify([goal, v.assumptions, settings.values, eff.changes, st.recent === true, st.useMeasured !== false, st.windowTime ?? null, rebuild]), jobKey = JSON.stringify([opts, rebuild]);
    v.opts = opts;

    const tab = st.tab === 'whatif' ? 'whatif' : (st.tab = 'advice');
    if (tab === 'whatif') {
      ++memo.token;                                              // a valuation still pending for the Advice tab must not draw into a screen that is gone
      const root = page(TITLE, LEAD, controls(v), tabBar(ctx, tab),
        h('p', { class: 'lead', style: { margin: '-4px 0 12px' } }, 'Try changes before you spend anything: put them in the cart and see your income before and after, what the cart costs, and which items carry the gain.'),
        safe('What if', () => whatIfSection(v)));
      restoreFocus(root);
      return root;
    }

    const incomeH = h('div', { class: 'grid' }), nextH = h('div'), ascendH = h('div'), rankH = h('div'), equipH = h('div'), caveatH = h('div');
    const apply = (data, stale) => {
      v.income = data?.ranking?.income ?? null;
      incomeH.replaceChildren(safe('Income', () => incomeTiles(v, data)), safe('Coin income by source', () => coinPartsCard(v, data)));
      caveatH.replaceChildren(safe('Notes', () => caveats(v, data)));
      if (!data) return;
      nextH.replaceChildren(safe('Buy now / save for', () => nextSection(v, data, stale)));
      ascendH.replaceChildren(...[safe('When to ascend', () => ascendSection(v, data))].filter(Boolean));
      rankH.replaceChildren(safe('The full ranking', () => rankingSection(v, data)));
      equipH.replaceChildren(safe('Equipment levels', () => equipmentSection(v, data)));
    };
    const token = ++memo.token;
    if (memo.jobs.has(jobKey)) apply(memo.jobs.get(jobKey), false);
    else {
      apply(null, false);
      if (memo.last && memo.last.optKey === optKey) apply(memo.last.data, true);        // the same question for the previous save: show it until the new answer is ready
      else {
        nextH.replaceChildren(note('Valuing every purchase against your income model…'));
        ascendH.replaceChildren(note('Working out when to ascend…'));
        rankH.replaceChildren(note('Ranking…'));
        equipH.replaceChildren(note('Ranking…'));
      }
      setTimeout(() => {                                         // after the first paint: the ranking takes about half a second
        if (token !== memo.token) return;                        // a newer render took over
        const data = { ranking: null, next: null, ascend: null, error: null, nextError: null, ascendError: null };
        try { data.ranking = A.rankPurchases(ctx.game, ctx.save, opts); } catch (e) { console.error(e); data.error = e; }
        try { data.next = A.whatNext(ctx.game, ctx.save, { ...opts, ...(data.ranking ? { ranking: data.ranking } : {}) }); } catch (e) { console.error(e); data.nextError = e; }
        try {
          data.ascend = A.ascensionAdvice(ctx.game, ctx.save, { activity: eff.overrides, assumptions: v.assumptions, ...(observed ? { observed } : {}), ...(rebuild != null ? { rebuildMinutes: rebuild } : {}) });
        } catch (e) { console.error(e); data.ascendError = e; }
        if (memo.save === ctx.save) {
          if (memo.jobs.size >= MAX_JOBS) memo.jobs.clear();
          memo.jobs.set(jobKey, data);
          memo.last = { optKey, data };
        }
        const finish = () => {
          if (token !== memo.token) return;
          const el = document.activeElement;                     // do not pull a table from under someone typing in its search box
          if (el && el.tagName === 'INPUT' && el.type === 'search' && (rankH.contains(el) || equipH.contains(el))) { el.addEventListener('blur', () => setTimeout(finish, 100), { once: true }); return; }
          apply(data, false);
        };
        finish();
      }, 30);
    }

    const root = page(TITLE, LEAD,
      controls(v),
      tabBar(ctx, tab),
      h('h2', null, 'Buy now / save for'),
      nextH,
      h('h2', null, 'When to ascend'),
      ascendH,
      h('h2', null, 'The full ranking'),
      rankH,
      h('h2', null, 'Equipment levels'),
      h('p', { class: 'lead', style: { margin: '-4px 0 10px' } }, 'This is where most Coins go. Per piece: the next level, a bulk step, and the levels up to the next upgrade threshold.'),
      equipH,
      h('h2', null, 'Your income'),
      h('p', { class: 'lead', style: { margin: '-4px 0 10px' } }, 'What the model expects in active play, where the coins come from, and what your saves show you really earned.'),
      incomeH,
      h('div', { style: { height: '14px' } }),
      safe('Measured income', () => measuredCard(v)),
      h('h2', null, 'Your income model'),
      h('p', { class: 'lead', style: { margin: '-4px 0 10px' } }, 'Your current multipliers, term by term. A purchase is valued by applying it here and evaluating the whole model again.'),
      safe('Your income model', () => modelSection(v)),
      h('h2', { id: 'advisor-activity' }, 'How you play'),
      safe('How you play', () => activitySection(v)),
      h('div', { style: { height: '14px' } }),
      safe('Advanced settings', () => advancedSection(v)),
      h('h2', null, 'What to keep in mind'),
      caveatH);

    restoreFocus(root);
    return root;
  },
};
