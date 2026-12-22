// Session plan: ONE ordered checklist for this play session, merged from the advice of the other engines.
// Pure ES module, no dependencies; runs in the browser and in Node.
//
// WHAT IT ANSWERS
//   buildSessionPlan(inputs)   phases -> steps ("do this, in this order"), a short "saving for" list, the conflicts
//                              between engines it resolved (with the numbers that decided them), the duplicates it
//                              merged and one line of context from the snapshot history
//   gather(key, game, save)    the facts of ONE section (one slow engine call), so a screen can compute the sections
//                              one by one and rebuild the plan in place after each: buildSessionPlan takes any subset
//   sessionPlan(game, save)    everything at once (tests, Node)
//   isTicked / toggleTick / pruneTicks   the player's ticks. A tick belongs to a step id plus the signature of the save
//                              facts that produced the step, so it cannot outlive the advice it was made on.
//
// NOTHING IS VALUED HERE. Every figure in a step is a figure of another engine (stones.js, questPlan.js, armoryPlan.js,
// advisor.js, divinities.js, mechanics.js, history.js) or a plain ratio / product of two of them, named where it is
// made. This module only decides what goes where, what is said once and which of two contradicting advices wins.
//
// HOW CONTRADICTIONS ARE SETTLED (each one leaves an entry in plan.resolved: { topic, chose, over, because })
//   C1  Upgrades of Time. stones.js values upgrades in souls and cannot price Enemy Splitter, so its best re-pick
//       switches it off; questPlan.js wants it on while kill quests are farmed in play. Both are put in the quest
//       plan's own unit (splitterVerdict: an hour of farming saved counts like an hour of souls income), with the real
//       alternative as the price: time saved = farmingSecondsOff - farmingSecondsOn against
//       (gain of the re-pick) x farmingSecondsOn. Enemy Splitter only counts kills in play and switching an Upgrade of
//       Time is free both ways (game code, questPlan.js R9 / stones.js), so when it pays off the answer is a sequence:
//       keep it on while you farm, re-pick before you close the game. When it does not pay off: re-pick now.
//       With Enemy Splitter off and the quest plan asking for it, the same comparison uses what switching it on costs
//       (stones.forSplitter.loss).
//   C2  Spendable USP. Stone ranks cannot be taken back without an Ultra Reset, so USP the postponed re-pick (or
//       Enemy Splitter) needs are not spent on ranks now.
//   C3  An upgrade the stones model cannot price (Minigames Master ...) is never switched off "for free": the step
//       says it has no value in the model, what it does, and what the best re-pick gives with it kept on.
//   C4  Coins before an ascension. When ascensionAdvice says "ascend now", Coin purchases are left out: an ascension
//       sets Coins to 0 and puts equipment back to its kept levels (game code). The Ascend phase then comes before
//       Play; quick steps that use the current build (Temporal Rune, loadouts) stay in front of it.
//   C5  Armory swaps. A swap that gives up a line the Armory model does not count is the player's call, never a step.
//       When that line is "quest progress per kill" and the plan farms kill quests in play, the numbers decide:
//       extra farming time without the item (questPlan perKill) against the swap's gain over that time.
//   C6  Dimensions. Different engines name different "best" dimensions (quest routes, Rage Mode / active play,
//       offline parking, Temporal Rune). The plan puts them in sequence: rune, quest routes by the quest plan's score,
//       the best dimension for souls in play, the parking spot last. A parking spot only a quest wants is weighed
//       against the offline souls it costs; when the numbers cannot settle it, the step says so (step.call).
//   C7  A Divinity set that removes a minigame while a quest of that minigame is open, or while its loadout would be
//       fixed: the quest is named in the step (player's call), the loadout step is dropped.
// HOW DUPLICATES ARE MERGED (plan.merged: { topic, kept, dropped })
//   USP purchases of advisor.js are the stones plan; a Divinity the advisor would activate is part of the Divinity
//   set; quests ready in questPlan.js and in progress.js are claimed once; crafted chests shared by several quests
//   are crafted once; a quest route in the best dimension for souls is one step, not two; the reward of a quest is
//   quoted with the advisor's per-day figure when the advisor values that upgrade (one number for one upgrade).

import { fmt } from '../core/game.js';
import * as P from '../state/progress.js';
import * as S from './stones.js';
import { buildPlan, loadoutReport, dimensionOutlook, PURPOSE_INFO } from './armoryPlan.js';
import { questPlan, formatDuration, ENEMY_SPLITTER_ID, CONFIDENCE as QUEST_CONFIDENCE } from './questPlan.js';
import { rankPurchases, whatNext, loungeNext, ascensionAdvice } from './advisor.js';
import { divinityAdvice } from './divinities.js';
import { offlineGuide, portalForecast } from './mechanics.js';
import { analyze, accountKey } from './history.js';

// ───────────────────────────── constants ─────────────────────────────

/** Phases in their usual order. With "ascend now" the Ascend phase moves in front of Play (rule C4). */
export const PHASES = Object.freeze([
  Object.freeze({ id: 'before', title: 'Before you play' }),
  Object.freeze({ id: 'buy', title: 'Buy' }),
  Object.freeze({ id: 'play', title: 'Play' }),
  Object.freeze({ id: 'ascend', title: 'Ascend' }),
  Object.freeze({ id: 'close', title: 'Before you close the game' }),
]);

/**
 * The sections of facts, in the order a screen should compute them (quick ones first; the quest plan warms the caches
 * of the Armory and offline engines; the purchase ranking is the slowest). `what` names the part of the plan that
 * waits for the section.
 */
export const SECTIONS = Object.freeze([
  Object.freeze({ key: 'progress', what: 'rewards to claim' }),
  Object.freeze({ key: 'stones', what: 'Upgrades of Time' }),
  Object.freeze({ key: 'offline', what: 'offline parking' }),
  Object.freeze({ key: 'ascension', what: 'ascension timing' }),
  Object.freeze({ key: 'quests', what: 'the quest plan' }),
  Object.freeze({ key: 'armory', what: 'loadouts' }),
  Object.freeze({ key: 'divinities', what: 'Divinities' }),
  Object.freeze({ key: 'advisor', what: 'purchases' }),
]);
/** Optional section: the snapshot history (needs opts.records; never keeps the plan waiting). */
export const HISTORY_SECTION = 'history';

/** A re-pick of Upgrades of Time is offered when it beats spending the spare USP by this much (the stones engine's own "clearly worth it"). */
export const CLEAR_GAIN = S.RESET_GAIN_CLEAR;
/** Upper bound of the USP plan (the joint optimiser needs about 0.2 s for 300 USP). [choice] */
export const MAX_PLAN_USP = 300;
/** Armory swaps under 0.5% are noise, not worth opening the Armory for. [choice, as on the old Start screen] */
export const MIN_SWAP_GAIN = 0.005;
/** A single purchase under 0.05% souls per day is not a step of its own (cheap equipment levels get one line together). [choice] */
export const NEGLIGIBLE_GAIN = 0.0005;
/** A different Divinity set is a step from +5% souls per day. [choice] */
export const MIN_DIVINITY_GAIN = 0.05;
/** Moving to another dimension before closing is a step from 1.2 times the offline souls. [choice] */
export const MIN_OFFLINE_RATIO = 1.2;
/** Besides the set you wear and the Idle Loadout: this many other loadouts get their own step, the rest share one line. [choice: keeps the list short] */
export const MAX_LOADOUT_STEPS = 2;
/** Anywhere-quests ("use Rage Mode", "Boost" ...) with their own step. [choice] */
export const MAX_SIDE_QUESTS = 3;

/** Quest types (questPlan.js) that need a minigame to appear, by the Divinity bucket of that minigame (divinities.js BUCKETS). */
export const MINIGAME_QUEST_TYPES = Object.freeze({
  chestHunt: Object.freeze(['Chest Hunt Chests']),
  ascendingHeights: Object.freeze(['Complete Ascending Heights']),
  grappleRun: Object.freeze(['Complete Grapple Runs']),
});
/** Loadout metrics (armoryPlan.js) by the same buckets. */
const MINIGAME_METRIC = Object.freeze({ chest: 'chestHunt', chestCoins: 'chestHunt', ascendingHeights: 'ascendingHeights', grappleRun: 'grappleRun' });
const MINIGAME_NAME = Object.freeze({ chestHunt: 'Chest Hunt', ascendingHeights: 'Ascending Heights', grappleRun: 'Grapple Run' });
/** Quest types the text "Minigame completion Quests" of an Upgrade of Time refers to (the two "Complete ..." types). [reading of the effect text] */
const COMPLETION_QUEST_TYPES = Object.freeze(['Complete Ascending Heights', 'Complete Grapple Runs']);

/** Confidence tags as the app shows them, strongest first: D game code, G code with gaps, C2 two sources, S1 one source, INF inferred, UNK unknown. */
const CONF_ORDER = ['D', 'G', 'C2', 'S1', 'INF', 'UNK'];
/** The weakest of several tags (unknown tags count as INF). */
export const weakest = (...tags) => tags.filter(Boolean).map(t => (t === 'I' ? 'INF' : CONF_ORDER.includes(t) ? t : 'INF'))
  .reduce((a, b) => (CONF_ORDER.indexOf(b) > CONF_ORDER.indexOf(a) ? b : a), 'D');
/** questPlan.js time confidence -> tag: crafts are counted from the code, rates rest on the player's habits. */
const QUEST_TAG = Object.freeze({ code: 'D', model: 'INF', rough: 'INF', unknown: 'UNK' });

// ───────────────────────────── small helpers ─────────────────────────────

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const plural = (n, one, many = `${one}s`) => (n === 1 ? one : many);
/** "A", "A and B", "A, B and C" */
export const listOf = items => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const quoted = names => listOf(names.map(n => `"${n}"`));
/** Quest names of a route: the first few by name, the rest as a count, so an account with dozens of open quests still gets one readable line. */
const quotedShort = (names, limit = 3) => (names.length <= limit ? quoted(names) : `${names.slice(0, limit).map(n => `"${n}"`).join(', ')} and ${fmt(names.length - limit)} more quests`);
const shortList = (names, limit = 3) => (names.length <= limit ? listOf(names) : `${names.slice(0, limit).join(', ')} and ${fmt(names.length - limit)} more`);
/** Fraction as a signed percentage in as few digits as it needs: 0.55 -> "+55%", 0.1217 -> "+12.2%", 0.00009 -> "+0.009%". */
export function percent(x, signed = true) {
  if (x == null || !Number.isFinite(x)) return 'n/a';
  const a = Math.abs(x) * 100, text = a.toFixed(a < 0.1 ? 3 : a < 100 ? 1 : 0).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  return `${x < 0 ? '-' : signed ? '+' : ''}${text}%`;
}
const share = x => `${Math.round(x * 100)}%`;
const times = x => `${x >= 10 ? x.toFixed(0) : x.toFixed(1)} times`;
const sig = (...parts) => parts.flat(Infinity).map(p => (p == null ? '' : String(p))).join('|');
const upper = s => (s ? s[0].toUpperCase() + s.slice(1) : s);
const lower = s => (s ? s[0].toLowerCase() + s.slice(1) : s);
const noDot = s => String(s ?? '').replace(/\.$/, '');

// ───────────────────────────── facts: one engine call per section ─────────────────────────────

function progressFacts(game, save, opts) {
  const now = opts.now ?? Date.now() / 1000, sum = opts.summary ?? P.summary(game, save, { now });
  const resets = sum.resets ?? {};
  // a Daily / Weekly Quest whose reset time has passed is gone in the game: the save is older than the reset
  const stale = q => (q.scope === 'daily' || q.scope === 'weekly') && resets[q.scope]?.nextResetUnix != null && resets[q.scope].nextResetUnix <= now;
  return {
    questsReady: (sum.questsReady ?? []).filter(q => !stale(q)).map(q => ({ id: q.id, name: q.name, scope: q.scope, text: q.text ?? '', reward: q.reward?.name ?? null })),
    affordable: (sum.freeValue ?? []).filter(e => e.kind !== 'questReady' && e.kind !== 'upgradeOfTime')
      .map(e => ({ id: e.id, kind: e.kind, name: e.name, cost: e.effectiveCost ?? e.cost ?? null, text: e.text ?? '' })),
  };
}

/**
 * Stones of Time and Upgrades of Time with the stones engine's own accounting (the Stones of Time screen shows the
 * same plans): keep = spend the spendable USP, nothing switched off; repick = active upgrades may be switched off
 * (free, no reset); keeping[id] = the best re-pick that keeps the dropped upgrade `id` on; reset = Ultra Reset verdict;
 * forSplitter = what switching Enemy Splitter on would take when it is off (loss = souls lost while it replaces the
 * upgrades that make room for it, from jointValue with the same ranks).
 */
function stonesFacts(game, save) {
  const model = S.buildStoneModel(game);
  if (!model.stones.length) return null;
  const st = S.resolveStones(game, save);
  const spendable = Math.max(0, Math.round(st.usp.spendable ?? st.usp.unspent) || 0), k = Math.min(spendable, MAX_PLAN_USP);
  const base = S.assumptionsFromSave(game, save), a = base.assumptions;
  const values = S.upgradeOfTimeValues(game, save, a), byKey = new Map(values.map(u => [u.key, u]));
  const stoneName = key => model.byKey?.[key]?.name ?? key;
  const ranksOf = add => model.stones.filter(x => add?.[x.key] > 0).map(x => ({ key: x.key, name: x.name, add: add[x.key] }));
  const brief = u => { const v = byKey.get(u.key) ?? {}; return { id: u.id, key: u.key, name: u.name, uspCost: u.uspCost, value: u.value ?? v.value ?? 0, status: v.status ?? u.status ?? null, confirmed: !!v.confirmed, effect: v.effect || v.description || '' }; };
  const tagOf = plan => weakest(...plan.upgrades.map(u => { const v = byKey.get(u.key); return v?.status === 'data' && v.confirmed ? 'D' : v?.source === 'estimate' ? 'INF' : 'S1'; }), Object.values(plan.add ?? {}).some(n => n > 0) ? 'S1' : null);
  const joint = (assumptions, mode) => S.planSpendJoint(model, st.ranks, k, assumptions, { mode });
  const including = keys => ({ ...a, upgradesOfTime: { ...a.upgradesOfTime, include: [...(a.upgradesOfTime?.include ?? []), ...keys] } });

  let keep = null;
  if (k > 0) {
    const p = joint(a, 'keep');
    if (p.feasible !== false && (p.upgrades.length || ranksOf(p.add).length)) {
      keep = { gain: p.gain, usp: k, upgrades: p.upgrades.map(brief), ranks: ranksOf(p.add), confidence: tagOf(p),
        first: (p.steps ?? []).map(x => (x.type === 'upgrade' ? x.name : x.type === 'rank' ? `${stoneName(x.stone)} to rank ${fmt(x.toRank)}` : null)).filter(Boolean) };
    }
  }
  let repick = null;
  const rp = joint(a, 'repick');
  if (rp.feasible !== false && rp.dropped.length) {
    const keeping = {};
    for (const u of rp.dropped) {
      try {
        const q = joint(including([u.key]), 'repick');
        if (q.feasible !== false) keeping[u.id] = { gain: q.gain, activate: q.upgrades.map(x => x.name), dropped: q.dropped.map(x => x.name), ranks: ranksOf(q.add) };
      } catch { /* the variant is optional */ }
    }
    repick = { gain: rp.gain, needsSpare: Math.max(0, num(rp.uspUsed) - num(rp.uspRefunded)), dropped: rp.dropped.map(brief), activate: rp.upgrades.map(brief), ranks: ranksOf(rp.add), keeping, confidence: tagOf(rp) };
  }
  let reset = null;
  try {
    const advice = S.resetAdvice(model, st.ranks, a, { unspent: k, divinityPoints: st.reset.divinityPointsLeft, resetAvailable: st.reset.available, totalUsp: st.usp.total, presets: [], catchUp: false });
    const verdict = advice.current?.verdict;
    if (verdict?.worthIt === true) {
      const c = verdict.basis === 'joint' ? advice.current.joint : advice.current.stones;
      reset = { gain: c.reset.gain, price: verdict.price, affordable: verdict.affordable !== false, unallocated: advice.divinityPoints ?? null,
        moves: model.stones.filter(x => c.reset.delta?.[x.key]).map(x => `${x.name} ${c.reset.delta[x.key] > 0 ? '+' : '-'}${fmt(Math.abs(c.reset.delta[x.key]))}`) };
    }
  } catch { reset = null; }
  // Enemy Splitter off: the cheapest way to make room for it, and what that costs in souls while it lasts
  let forSplitter = null;
  const splitter = model.upgradesOfTime.find(u => u.id === ENEMY_SPLITTER_ID);
  if (splitter && !byKey.get(splitter.key)?.active) {
    try {
      const q = joint(including([splitter.key]), 'repick');
      if (q.feasible !== false) {
        const factors = q.dropped.every(u => model.upgradesOfTime.find(x => x.key === u.key)?.kind === 'factor');
        let loss = (1 + num(q.before)) / (1 + num(q.after)) - 1;
        if (factors) {
          const active = { ...a.upgradesOfTime.active, [splitter.key]: true };
          for (const u of q.dropped) active[u.key] = false;
          loss = (1 + S.jointValue(model, st.ranks, a)) / (1 + S.jointValue(model, st.ranks, { ...a, upgradesOfTime: { ...a.upgradesOfTime, active } })) - 1;
        }
        forSplitter = { feasible: true, dropped: q.dropped.map(brief), loss: Math.max(0, loss) };
      } else forSplitter = { feasible: false, dropped: [], loss: null };
    } catch { forSplitter = null; }
  }
  return { spendable, planned: k, keep, repick, reset, forSplitter, sharesFromIncome: !!base.origin?.shares && base.origin.shares !== 'default',
    unvaluedInactive: values.filter(u => u.status === 'unvalued' && !u.active && u.available).length };
}

function questFacts(game, save, opts) {
  const q = questPlan(game, save, opts.now != null ? { now: Math.floor(opts.now / 3600) * 3600 } : {});
  const H = q.helpers ?? {};
  return {
    next: q.next, routes: q.routes,
    helpers: { enemySplitter: H.enemySplitter ?? null, perKill: H.perKill ? { total: H.perKill.total, sources: H.perKill.sources } : null,
      temporalRune: H.temporalRune ? { name: H.temporalRune.name, hours: H.temporalRune.hours, crafts: H.temporalRune.crafts, costText: H.temporalRune.costText } : null, runePlan: H.runePlan ?? null },
    quests: q.quests.map(e => ({ id: e.id, name: e.name, text: e.text, type: e.type, state: e.state, scope: e.scope, worth: e.worth, score: e.score, progress: e.progress, goal: e.goal,
      reason: e.reason, valueText: e.valueText, helper: e.helper, warnings: e.warnings ?? [], short: e.value?.short ?? null, souls: e.value?.souls ?? null, coins: e.value?.coins ?? null,
      rewardId: e.value?.id ?? null, rewardName: e.value?.name ?? null, rewardCost: e.value?.cost ?? null, rewardCovered: e.value?.costCovered ?? null,
      mode: e.chosen?.mode ?? null, activeSeconds: e.chosen?.activeSeconds ?? null, offlineSeconds: e.chosen?.offlineSeconds ?? null, whereId: e.chosen?.whereId ?? null, crafts: e.chosen?.crafts ?? 0,
      splitter: !!e.splitter, unitKind: e.unitKind ?? null, item: e.instant?.itemName ?? null, itemKind: e.instant?.kind ?? null, confidence: e.confidence ?? null })),
    confidenceText: q.confidence ?? QUEST_CONFIDENCE,
  };
}

function armoryFacts(game, save) {
  const plan = buildPlan(game, save);
  if (!plan.armory?.items?.length) return { loadouts: [], play: null };
  const nameOf = key => plan.ctx.dimensions.find(d => d.key === key)?.name ?? key;
  const item = it => (it ? { uid: it.uid, name: it.name, level: it.level } : null);
  const loadouts = loadoutReport(plan).map(r => {
    const metric = typeof r.purpose.metric === 'string' ? r.purpose.metric : null;
    return { id: r.id, name: r.name, kind: r.kind, metric, label: r.purpose.label, what: (metric && PURPOSE_INFO[metric]?.what) || r.purpose.label,
      dimension: r.dimension ?? null, dimensionName: r.dimension ? nameOf(r.dimension) : null, vsBestOwned: r.vsBestOwned,
      swaps: r.swaps.map(s => ({ slot: s.slot, from: item(s.from), to: item(s.to), gain: s.gain, givesUp: s.givesUp ?? [] })) };
  });
  // where the set you wear earns most today (the purpose armoryPlan reads from the equipped set), and every dimension against it
  let play = null;
  const worn = plan.loadouts.find(l => l.kind === 'equipped');
  if (worn?.purpose) {
    const o = dimensionOutlook(plan, { metric: worn.purpose.metric }), now = o.scenarios?.current;
    if (now && !o.dimensionFree && now.best?.owned) {
      const top = now.dimensions.find(d => d.key === now.best.owned)?.owned ?? 0;
      const metric = typeof worn.purpose.metric === 'string' ? worn.purpose.metric : null;
      play = { label: (metric && PURPOSE_INFO[metric]?.label) || worn.purpose.label, what: (metric && PURPOSE_INFO[metric]?.what) || worn.purpose.label,
        best: { id: now.best.owned, name: now.best.ownedName ?? nameOf(now.best.owned) },
        relative: Object.fromEntries(now.dimensions.map(d => [d.key, top > 0 ? d.owned / top : 0])) };
    }
  }
  return { loadouts, play };
}

/**
 * The purchase ranking, per day (advisor.js default basis): gain = gainSoulsPerDay when the advisor gives one, else the
 * gain in active play. rewards = every upgrade the ranking values, by upgrade id, so a quest's reward is quoted with
 * the same number as on the purchase screen.
 */
function advisorFacts(game, save) {
  const ranking = rankPurchases(game, save, { goal: 'souls' }), next = whatNext(game, save, { goal: 'souls', ranking });
  const row = r => (r ? { id: r.id, kind: r.kind, refId: r.refId, name: r.name, cost: r.cost, wallet: r.wallet, affordable: r.affordable, effectText: r.effectText ?? '', materials: r.materials ?? null,
    gain: r.gainSoulsPerDay ?? r.gainSouls ?? null, perDay: r.gainSoulsPerDay != null, gainSouls: r.gainSouls ?? null,
    confidence: r.confidence, timeToAfford: r.timeToAfford, timeIsReliable: !!r.timeIsReliable } : null);
  const currencies = {}, rewards = {};
  for (const [key, cur] of Object.entries(next.currencies)) currencies[key] = { label: cur.label, wallet: cur.wallet, bestNow: row(cur.bestNow), saveFor: row(cur.saveFor), buyNow: (cur.buyNow ?? []).map(row) };
  for (const cur of Object.values(ranking.currencies ?? {})) {
    for (const e of [...(cur.ranked ?? []), ...(cur.partial ?? [])]) {
      const g = e.evaluation?.gainSoulsPerDay;
      if (e.kind === 'upgrade' && g != null && g > 0 && !rewards[e.refId]) rewards[e.refId] = { gain: g, confidence: e.evaluation.confidence ?? null, indicative: !!e.evaluation.indicative };
    }
  }
  let lounge = null;
  try { lounge = loungeNext(game, save); } catch { lounge = null; }
  const pr = next.profile ?? ranking.profile ?? null;
  return { currencies, rewards, lounge, basis: next.basis ?? ranking.basis ?? null,
    profile: pr ? { activeHoursPerDay: pr.activeHoursPerDay, offlineHoursPerDay: pr.offlineHoursPerDay } : null };
}

function ascensionFacts(game, save) {
  const a = ascensionAdvice(game, save);
  return { action: a.verdict?.action ?? null, reason: a.verdict?.reason ?? '', untilRatio: a.verdict?.untilRatio ?? null, secondsToReach: a.verdict?.secondsToReach ?? null,
    claimed: a.now.claimed, pending: a.now.pending, ratio: a.now.ratio, soulsGain: a.now.soulsGainFromAscending, optimalRatio: a.optimal?.ratio ?? null,
    rebuildMinutes: a.inputs?.rebuildMinutes ?? null, rebuildOrigin: a.inputs?.rebuildOrigin ?? 'default', startShare: a.inputs?.startShare ?? null,
    wouldBuy: (a.wouldBuy ?? []).map(x => ({ id: x.id, name: x.name, cost: x.cost, gainSouls: x.gainSouls, affordableWithoutAscending: !!x.affordableWithoutAscending })),
    gainFromPurchasesNow: a.gainFromPurchasesNow ?? 0, resets: a.rules?.ascensionResets ?? '', confidence: a.confidence?.overall ?? 'INF' };
}

/** The best Divinity set for souls per day, reduced to the switches the engine values (the others are only counted). */
function divinityFacts(game, save) {
  const v = divinityAdvice(game, save, { goal: 'souls' }), best = v.best?.mix;
  if (v.system?.enabled === false || !best || best.feasible === false) return { enabled: v.system?.enabled !== false, set: null };
  const valued = new Set((v.values ?? []).filter(x => !x.void).map(x => x.id));
  const aside = new Set([...(best.freed ?? []), ...(best.voidDropped ?? [])].map(x => x.id));
  const named = list => (list ?? []).filter(x => valued.has(x.id) && !aside.has(x.id)).map(x => ({ id: x.id, name: x.name }));
  const on = named(best.switchOn), off = named(best.switchOff), buckets = best.gain?.buckets ?? {};
  const parts = new Map();
  for (const dv of v.dark ?? []) if ([...on, ...off].some(x => x.id === dv.id)) for (const part of dv.reasonParts ?? []) if (!parts.has(part.input)) parts.set(part.input, part.text);
  return { enabled: true, set: {
    gain: best.gain?.totals?.soulsPerDay ?? best.gain?.score ?? null, coinsPerDay: best.gain?.totals?.coinsPerDay ?? null, on, off,
    freed: (best.freed ?? []).length, idle: (best.voidDropped ?? []).length, keepAllGain: v.best.mixKeepingAll?.gain?.score ?? null,
    // a bucket at -100% = that minigame no longer appears with this set
    removes: Object.keys(MINIGAME_QUEST_TYPES).filter(b => buckets[b] != null && buckets[b] <= -1 + 1e-9), inputs: [...parts.values()] } };
}

function offlineFacts(game, save) {
  const g = offlineGuide(game, save);
  let portal = null;
  try { portal = portalForecast(game, save); } catch { portal = null; }
  const dim = d => (d ? { id: d.id, name: d.name, relative: d.relative, portalStep: d.portalStep ?? null } : null);
  return { best: dim(g.best), current: dim(g.current), gain: g.gain, dimensions: (g.dimensions ?? []).map(dim), canChoosePortal: !!g.canChoosePortal,
    basis: g.basis, loadoutName: g.loadoutName ?? null, confidence: g.confidence ?? 'G',
    portal: portal ? { unlocked: portal.unlocked !== false, ready: portal.cooldown?.ready ?? null, left: portal.cooldown?.left ?? null, seconds: portal.cooldown?.seconds ?? null } : null };
}

function historyFacts(game, save, opts) {
  const records = opts.records ?? [];
  if (records.length < 2) return { count: records.length, findings: [] };
  const A = analyze(records, { acct: accountKey(save) });
  return { count: A.counts?.records ?? A.records.length, findings: (A.findings ?? []).map(f => ({ id: f.id, tone: f.tone, title: f.title, quality: f.quality ?? null })) };
}

const GATHER = { progress: progressFacts, stones: stonesFacts, offline: offlineFacts, quests: questFacts, armory: armoryFacts, ascension: ascensionFacts, advisor: advisorFacts, divinities: divinityFacts, history: historyFacts };

/**
 * The facts of one section. Throws what the engine behind it throws.
 * @param {string} key  one of SECTIONS[].key, or 'history'
 * @param {object} game indexGame(...)  @param {object} save indexSave(...)
 * @param {{now?:number, summary?:object, records?:object[]}} [opts] now = unix seconds (which events run, which Daily
 *        Quests are stale; default: the save's own time for the quest plan); summary = a progress.summary() result to
 *        reuse; records = this account's snapshots for 'history'
 */
export function gather(key, game, save, opts = {}) {
  const fn = GATHER[key];
  if (!fn) throw new Error(`sessionPlan.gather: no section "${key}"`);
  return fn(game, save, opts);
}

/** Every section, each in its own try / catch: { key: { value } | { error } }. 'history' only with opts.records. */
export function gatherAll(game, save, opts = {}) {
  const out = {};
  for (const key of [...SECTIONS.map(s => s.key), ...(opts.records ? [HISTORY_SECTION] : [])]) {
    try { out[key] = { value: gather(key, game, save, opts) }; } catch (error) { out[key] = { error }; }
  }
  return out;
}

// ───────────────────────────── the plan ─────────────────────────────

function newStep(id, phase, fields) {
  return { id, sig: '', phase, do: '', why: '', gain: null, confidence: null, confidenceNote: null, target: null, details: [], call: null, sources: [], seconds: null, ...fields };
}

/** Text of an Upgrade of Time move: what to switch off, what to activate, which ranks to add. */
function moveText(plan) {
  const off = plan.dropped.map(u => u.name), on = plan.activate.map(u => `${u.name} (${fmt(u.uspCost)} USP)`), ranks = plan.ranks.map(r => `${r.name} +${fmt(r.add)}`);
  return [off.length ? `switch off ${listOf(off)}` : null, on.length ? `activate ${listOf(on)}` : null, ranks.length ? `add ${listOf(ranks)}` : null].filter(Boolean).join(', ');
}

function splitterOnStep(sp, farming) {
  return newStep('uot:splitter', 'before', { sig: sig('on', sp.affected), do: `Switch Enemy Splitter on (${fmt(sp.uspCost)} USP) before you farm kill quests`,
    why: `It doubles kill-quest progress in play: ${farming} take about ${formatDuration(sp.farmingSecondsOn)} with it, ${formatDuration(sp.farmingSecondsOff)} without. Switching is free both ways.`,
    confidence: 'INF', target: 'quests', sources: ['quests'] });
}

/**
 * Rules C1-C3: what to do with the USP, the Upgrades of Time and Enemy Splitter.
 * @returns {{now, close, buy, saving:object[], resolved:object[], merged:object[], splitterOn:boolean|null}}
 *          now / close / buy = a step for that phase or null; splitterOn = Enemy Splitter state while this plan farms
 */
function decideUsp(st, quests) {
  const sp = quests?.helpers?.enemySplitter ?? null, byId = new Map((quests?.quests ?? []).map(q => [q.id, q]));
  const out = { now: null, close: null, buy: null, saving: [], resolved: [], merged: [], splitterOn: sp ? !!sp.active : null };
  const affectedNames = () => (sp?.affected ?? []).map(id => byId.get(id)?.name).filter(Boolean);
  const farming = () => `the ${sp.affected.length === 1 ? 'kill quest' : `${fmt(sp.affected.length)} kill quests`} this plan farms in play${affectedNames().length ? ` (${quoted(affectedNames())})` : ''}`;
  const model = 'per the Stones of Time model';
  if (!st) {
    if (sp && !sp.active && sp.verdict === 'switchOn' && sp.farmingSecondsOn > 0) { out.now = splitterOnStep(sp, farming()); out.splitterOn = true; }
    return out;
  }
  const keep = st.keep, repick = st.repick && st.repick.gain >= (keep?.gain ?? 0) + CLEAR_GAIN ? st.repick : null;
  const reset = st.reset && st.reset.affordable ? st.reset : null;
  // the option with the largest gain; ties go to the less invasive one (listed first)
  const best = [keep && { id: 'keep', gain: keep.gain }, repick && { id: 'repick', gain: repick.gain }, reset && { id: 'reset', gain: reset.gain }].filter(Boolean)
    .reduce((b, o) => (!b || o.gain > b.gain ? o : b), null);

  const keepStep = () => newStep('usp:spend', 'buy', {
    sig: sig(keep.upgrades.map(u => u.id), keep.ranks.map(r => `${r.key}+${r.add}`)),
    do: `Spend ${fmt(keep.usp)} spendable USP: ${listOf([...keep.upgrades.map(u => `${u.name} (${fmt(u.uspCost)} USP)`), ...keep.ranks.map(r => `${r.name} +${fmt(r.add)}`)])}`,
    gain: { value: keep.gain, text: `${percent(keep.gain)} souls` }, why: `${model}.${keep.first.length > 1 ? ` Buy first: ${keep.first.slice(0, 3).join(', then ')}.` : ''}`,
    confidence: keep.confidence ?? 'S1', target: 'stones', sources: ['stones'] });
  // C3: an upgrade the model cannot price is not "free" to switch off
  const unvaluedCall = plan => {
    const lines = [];
    for (const u of plan.dropped) {
      if (u.status !== 'unvalued' || (sp && u.id === sp.id)) continue;
      const kept = plan.keeping?.[u.id];
      const open = /minigame completion quests/i.test(u.effect) ? (quests?.quests ?? []).filter(q => q.state !== 'blocked' && COMPLETION_QUEST_TYPES.includes(q.type)).map(q => q.name) : [];
      lines.push(`${u.name} has no value in the model, which is not the same as no value${u.effect ? `: "${noDot(u.effect)}"` : ''}${open.length ? ` (open now: ${quoted(open)})` : ''}.`
        + `${kept ? ` With it kept on, the best re-pick gives ${percent(kept.gain)} instead of ${percent(plan.gain)}.` : ''} Your call.`);
    }
    return lines.length ? lines.join(' ') : null;
  };
  const repickStep = (phase, why, extra = {}) => newStep('uot:repick', phase, {
    sig: sig(repick.dropped.map(u => u.id), '>', repick.activate.map(u => u.id), repick.ranks.map(r => `${r.key}+${r.add}`)),
    do: `Re-pick Upgrades of Time: ${moveText(repick)}`, gain: { value: repick.gain, text: `${percent(repick.gain)} souls` }, why,
    call: unvaluedCall(repick), confidence: repick.confidence ?? 'S1', target: 'stones', sources: ['stones'], ...extra });

  if (best?.id === 'repick') {
    const dropsSplitter = !!sp && repick.dropped.some(u => u.id === sp.id);
    if (dropsSplitter && sp.active && sp.verdict === 'keepOn' && sp.farmingSecondsOn > 0) {
      // C1: both sides in the quest plan's unit. repick.gain is what waiting for the re-pick costs per second of income.
      const saved = sp.savedSeconds, cost = repick.gain * sp.farmingSecondsOn;
      const on = formatDuration(sp.farmingSecondsOn), off = formatDuration(sp.farmingSecondsOff);
      const numbers = `Enemy Splitter doubles the progress of ${farming()}: about ${on} with it, ${off} without. Having it on for those ${on} instead of the re-pick costs ${percent(repick.gain, false)} of your souls income over that time, about ${formatDuration(cost)} of income`;
      if (saved > cost) {
        out.close = repickStep('close', `${model}, for the time you are away. Enemy Splitter only counts kills in play, and switching is free both ways: switch back when you farm kill quests again.`,
          { sources: ['stones', 'quests'], confidence: weakest(repick.confidence, 'INF') });
        out.resolved.push({ topic: 'Upgrades of Time: Enemy Splitter or the re-pick', chose: `Enemy Splitter stays on while you farm kill quests; ${moveText(repick)} before you close the game`,
          over: `Re-pick now (${percent(repick.gain)} souls ${model})`,
          because: `${numbers}, less than the ${formatDuration(saved)} of farming it saves (the quest plan counts an hour of farming saved like an hour of income). It does nothing while the game is closed and switching is free, so the re-pick waits until you stop playing.` });
        if (keep && st.spendable - keep.usp < repick.needsSpare) {
          // C2: ranks cannot be taken back, and the postponed re-pick needs these USP
          const what = listOf([...keep.upgrades.map(u => u.name), ...keep.ranks.map(r => `${r.name} +${fmt(r.add)}`)]);
          out.saving.push({ id: 'usp:hold', text: `Keep your ${fmt(st.spendable)} spendable USP: the re-pick before closing needs ${st.spendable === 1 ? 'it' : `${fmt(repick.needsSpare)} of them`}`, target: 'stones' });
          out.resolved.push({ topic: 'Spendable USP', chose: `Keep ${fmt(st.spendable)} USP for the re-pick (${percent(repick.gain)} souls)`, over: `${what} now (${percent(keep.gain)} souls)`,
            because: 'Stone ranks cannot be taken back without an Ultra Reset, and the re-pick needs these USP next to the ones it frees.' });
        } else if (keep) out.buy = keepStep();
      } else {
        out.now = repickStep('before', `${model}, no reset needed. The kill quests of this plan then take about ${off} of play instead of ${on}.`, { sources: ['stones', 'quests'], confidence: weakest(repick.confidence, 'INF') });
        out.splitterOn = false;
        out.resolved.push({ topic: 'Upgrades of Time: Enemy Splitter or the re-pick', chose: `Re-pick now: ${moveText(repick)}`, over: `Keep Enemy Splitter on for ${farming()}`,
          because: `${numbers}, more than the ${formatDuration(saved)} of farming it saves (the quest plan counts an hour of farming saved like an hour of income).` });
      }
    } else {
      out.now = repickStep('before', `${model}, no reset needed. Switching an upgrade off is free.`);
      if (dropsSplitter) {
        out.splitterOn = false;
        if (sp.verdict === 'switchOff') out.merged.push({ topic: 'Enemy Splitter', kept: 'Re-pick Upgrades of Time', dropped: 'the quest plan\'s "switch Enemy Splitter off" (the same move)' });
      }
    }
  } else if (best?.id === 'reset') {
    out.now = newStep('uot:reset', 'before', { sig: sig(reset.price, reset.moves), do: 'Ultra Reset the stones and place all USP again',
      gain: { value: reset.gain, text: `${percent(reset.gain)} souls` },
      why: `${model}; costs ${fmt(reset.price)} Divinity Points${reset.unallocated != null ? ` (you have ${fmt(reset.unallocated)} unallocated)` : ''}.${reset.moves.length ? ` Rank changes: ${reset.moves.join(', ')}.` : ''}`,
      confidence: 'S1', target: 'stones', sources: ['stones'] });
  } else if (best?.id === 'keep') out.buy = keepStep();
  if (st.reset && !st.reset.affordable && st.reset.gain > (best?.gain ?? 0)) {
    out.saving.push({ id: 'usp:reset', text: `Ultra Reset of the stones (${percent(st.reset.gain)} souls): ${fmt(st.reset.price)} Divinity Points${st.reset.unallocated != null ? `, you have ${fmt(st.reset.unallocated)} unallocated` : ''}`, target: 'stones' });
  }

  // Enemy Splitter is off and the quest plan asks for it
  if (sp && !sp.active && !out.now && sp.farmingSecondsOn > 0) {
    if (sp.verdict === 'switchOn') {
      out.now = splitterOnStep(sp, farming());
      out.splitterOn = true;
      if (out.buy && st.spendable - keep.usp < sp.uspCost) {
        out.resolved.push({ topic: 'Spendable USP', chose: `Enemy Splitter (${fmt(sp.uspCost)} USP) while you farm kill quests`, over: `${out.buy.do} (${percent(keep.gain)} souls)`,
          because: `It saves about ${formatDuration(sp.savedSeconds)} of farming; the USP it holds are worth about ${formatDuration(sp.costSeconds)} of income over that time (quest plan). Ranks cannot be taken back, Enemy Splitter can.` });
        out.buy = null;
      }
    } else if (sp.verdict === 'switchOnNeedsUsp' && st.forSplitter?.feasible && st.forSplitter.dropped.length) {
      const f = st.forSplitter, cost = f.loss * sp.farmingSecondsOn, names = listOf(f.dropped.map(u => u.name));
      const numbers = `${farming()} take about ${formatDuration(sp.farmingSecondsOn)} with Enemy Splitter and ${formatDuration(sp.farmingSecondsOff)} without; ${names} off costs ${percent(f.loss, false)} of your souls income meanwhile, about ${formatDuration(cost)} of income`;
      if (sp.savedSeconds > cost) {
        out.now = newStep('uot:splitter', 'before', { sig: sig('swap', f.dropped.map(u => u.id)), do: `Switch off ${names} and switch on Enemy Splitter while you farm kill quests`,
          why: `It saves about ${formatDuration(sp.savedSeconds)} of farming and costs about ${formatDuration(cost)} of souls income. Leave the other USP unspent.`,
          confidence: 'INF', target: 'stones', sources: ['stones', 'quests'] });
        out.close = newStep('uot:back', 'close', { sig: sig('back', f.dropped.map(u => u.id)), do: `Switch Enemy Splitter off and ${names} back on`,
          gain: { value: f.loss, text: `${percent(f.loss)} souls` }, why: `${model}, for the time you are away: Enemy Splitter does nothing while the game is closed.`, confidence: 'S1', target: 'stones', sources: ['stones', 'quests'] });
        out.splitterOn = true;
        out.buy = null;
        out.resolved.push({ topic: 'Upgrades of Time: Enemy Splitter or the re-pick', chose: `Enemy Splitter on while you farm kill quests, ${names} back on before you close the game`, over: `Leave ${names} on all the time`,
          because: `${upper(numbers)}, less than the ${formatDuration(sp.savedSeconds)} of farming saved. Switching is free both ways.` });
      } else {
        out.resolved.push({ topic: 'Upgrades of Time: Enemy Splitter or the re-pick', chose: `Leave Enemy Splitter off and ${names} on`, over: 'Switch Enemy Splitter on for the kill quests (quest plan)',
          because: `${upper(numbers)}, more than the ${formatDuration(sp.savedSeconds)} of farming it would save.` });
      }
    }
  }
  return out;
}

/** Rule C5 and the loadout steps. Returns { steps: [{loadout, step}], resolved }. */
function loadoutSteps(armory, quests, removed, splitterOn) {
  const steps = [], resolved = [], more = [];
  const sp = quests?.helpers?.enemySplitter ?? null, perKill = quests?.helpers?.perKill ?? null;
  // how long this plan farms kill quests in play, in the Enemy Splitter state the plan ends up with
  const farmSeconds = sp && sp.affected?.length ? (sp.active && splitterOn === false ? sp.farmingSecondsOff : !sp.active && splitterOn ? sp.farmingSecondsOn : sp.active ? sp.farmingSecondsOn : sp.farmingSecondsOff) : 0;
  const order = lo => (lo.kind === 'equipped' ? 0 : lo.kind !== 'auto' ? 3 : lo.metric === 'offline' ? 1 : 2);
  const rows = [];
  for (const lo of armory.loadouts ?? []) {
    const minigame = MINIGAME_METRIC[lo.metric];
    if (minigame && removed.includes(minigame)) {
      if (lo.swaps.some(s => s.gain >= MIN_SWAP_GAIN)) resolved.push({ topic: lo.name, chose: 'Leave it as it is', over: 'Put better items in',
        because: `The Divinity set of this plan removes ${MINIGAME_NAME[minigame]}, so this loadout would not be used.` });
      continue;
    }
    const good = lo.swaps.filter(s => s.gain >= MIN_SWAP_GAIN && s.to);
    const clean = good.filter(s => !s.givesUp.length);
    let call = good.filter(s => s.givesUp.length);
    if (lo.kind === 'equipped' && perKill && farmSeconds > 0) {
      for (const s of [...call]) {
        const src = s.from ? perKill.sources.find(x => x.name === s.from.name || x.name.startsWith(`${s.from.name} +`)) : null;
        if (!src || !(perKill.total - src.value > 0)) continue;
        // C5: without the item a kill adds (total - value) instead of total, so the farming takes total / (total - value) as long
        const extra = farmSeconds * (perKill.total / (perKill.total - src.value) - 1), cost = s.gain * farmSeconds;
        if (extra > cost) {
          call = call.filter(x => x !== s);
          resolved.push({ topic: `${s.from.name} in the set you wear`, chose: `Keep ${s.from.name} on while you farm kill quests`, over: `Swap it for ${s.to.name} +${fmt(s.to.level)} (${percent(s.gain)} ${lo.what})`,
            because: `It adds ${fmt(src.value)} of the ${fmt(perKill.total)} quest progress per kill: without it the kill quests of this plan take about ${formatDuration(extra)} longer, against ${percent(s.gain, false)} more souls over ${formatDuration(farmSeconds)} (about ${formatDuration(cost)} of income).` });
        }
      }
    }
    if (clean.length) rows.push({ lo, clean, call, top: Math.max(...clean.map(s => s.gain)) });
  }
  rows.sort((a, b) => order(a.lo) - order(b.lo) || b.top - a.top);
  const own = [...rows.filter(r => order(r.lo) < 2), ...rows.filter(r => order(r.lo) === 2).slice(0, MAX_LOADOUT_STEPS)];
  for (const r of rows) {
    if (!own.includes(r)) { more.push(r); continue; }
    const { lo, clean, call } = r, name = lo.kind === 'equipped' ? 'The set you wear' : lo.name;
    steps.push({ loadout: lo, step: newStep(`loadout:${lo.id}`, lo.metric === 'offline' ? 'close' : 'before', {
      sig: sig(clean.map(s => `${s.slot}:${s.from?.uid ?? ''}>${s.to.uid}`)),
      do: `${name}: put in ${listOf(clean.map(s => `${s.to.name} +${fmt(s.to.level)}`))}`,
      gain: { value: r.top, text: '' },
      why: `${listOf(clean.map(s => `${s.slot} ${percent(s.gain)}`))} ${lo.what}${clean.length > 1 ? ', each swap on its own' : ''}.`,
      call: call.length ? `${fmt(call.length)} more ${plural(call.length, 'swap gives', 'swaps give')} up a line the Armory model does not count (${listOf(call.map(s => s.slot))}): your call.` : null,
      confidence: 'S1', target: 'armory', sources: ['armory'] }) });
  }
  if (more.length) {
    const top = Math.max(...more.map(r => r.top));
    steps.push({ loadout: null, step: newStep('loadout:more', 'before', {
      sig: sig(more.map(r => [r.lo.id, r.clean.map(s => `${s.slot}:${s.to.uid}`)])),
      do: `${fmt(more.length)} more ${plural(more.length, 'loadout has', 'loadouts have')} better items you own: ${shortList(more.map(r => r.lo.name), 4)}`,
      gain: { value: top, text: '' }, why: `Single swaps of up to ${percent(top)}; the Armory screen lists them slot by slot.`,
      confidence: 'S1', target: 'armory', sources: ['armory'] }) });
  }
  return { steps, resolved };
}

/**
 * The session plan from whatever sections are known.
 * @param {Object<string,{value?:object,error?:*}|undefined>} inputs  section key -> { value } (gather's result) or { error };
 *        a missing key = not computed yet: the steps that need it are held back and named in `pending`
 * @returns {{phases:object[], steps:object[], savingFor:object[], resolved:object[], merged:object[], context:object|null,
 *            pending:string[], errors:object[], complete:boolean}}
 *   phases[i]   { id, title, steps, waiting:[text], errors:[{what, message}], hints:[{text, target}] } in the order to follow
 *   steps[i]    { id, sig, phase, do, why, gain:{value, text}|null, confidence, confidenceNote, target, details:[text],
 *                 call, sources:[section], seconds }
 *               do = one imperative line; why = one short sentence (gain.text comes in front of it when not empty);
 *               confidence = D | G | C2 | S1 | INF | UNK; target = id of the screen with the details; call = a trade-off
 *               the numbers cannot settle (the player's call) or null; seconds = play time when the step has one
 *   savingFor   [{ id, text, target }] purchases that are not affordable yet
 *   resolved    [{ topic, chose, over, because }] contradictions between engines and the numbers that decided them
 *   merged      [{ topic, kept, dropped }] the same advice from two engines, said once
 *   context     { text, tone, target } one line from the snapshot history, or null
 */
export function buildSessionPlan(inputs = {}) {
  const F = {}, state = {};
  for (const key of [...SECTIONS.map(s => s.key), HISTORY_SECTION]) {
    const x = inputs[key];
    state[key] = x == null ? 'pending' : x.error ? 'error' : 'ok';
    F[key] = state[key] === 'ok' ? x.value ?? null : null;
  }
  const what = key => SECTIONS.find(s => s.key === key)?.what ?? key;
  const message = key => String(inputs[key].error?.message ?? inputs[key].error);
  const pending = SECTIONS.map(s => s.key).filter(k => state[k] === 'pending');
  const errors = SECTIONS.map(s => s.key).filter(k => state[k] === 'error').map(k => ({ section: k, what: what(k), message: message(k) }));
  const steps = [], savingFor = [], resolved = [], merged = [], waiting = {}, phaseErrors = {}, hints = {};
  /** A block runs when every section it must have is there and none of the ones it is de-conflicted with is still on its way. */
  const ready = (phase, must, also = []) => {
    const wait = [...must, ...also].filter(k => state[k] === 'pending');
    for (const k of must) if (state[k] === 'error') (phaseErrors[phase] ??= new Map()).set(k, { what: what(k), message: message(k) });
    for (const k of wait) (waiting[phase] ??= new Set()).add(what(k));
    return !wait.length && must.every(k => state[k] === 'ok' && F[k]);
  };
  const add = step => { if (step) steps.push(step); return step; };

  const quests = F.quests, questById = new Map((quests?.quests ?? []).map(q => [q.id, q]));
  const ascendNow = F.ascension?.action === 'ascend now';
  /** What a quest's reward is worth: the advisor's per-day figure for that upgrade when it has one, else the quest plan's own. */
  const gainOfQuest = q => {
    const r = q?.rewardId ? F.advisor?.rewards?.[q.rewardId] : null;
    if (r?.gain > 0) return { value: r.gain, text: `${percent(r.gain)} souls per day` };
    return q?.souls > 0 ? { value: q.souls, text: `${percent(q.souls)} souls` } : q?.coins > 0 ? { value: q.coins, text: `${percent(q.coins)} coins` } : null;
  };
  const rewardOf = q => (q?.rewardName && gainOfQuest(q) ? `for the upgrade "${q.rewardName}", the reward of "${q.name}". ` : '');
  /** Why a quest is worth doing: its reward with one number (gainOfQuest) when it has one, else the quest plan's own sentence. */
  const whyQuest = (q, n = null) => (rewardOf(q) || (q?.reason ?? n?.reason ? `${q?.reason ?? n.reason} ` : ''));
  /** What comes after the quest: the reward is an upgrade that still has to be bought with Coins. */
  const thenBuy = q => (q?.rewardName && q.rewardCost != null && q.rewardCovered !== false ? `Then claim "${q.name}" and buy "${q.rewardName}" (${fmt(q.rewardCost)} Coins).` : null);
  /** The sentence of the quest plan's helper text that says what to craft while farming. */
  const craftHint = q => String(q?.helper ?? '').split(/(?<=\.)\s+/).find(x => x.startsWith('Craft ')) ?? null;

  // ── Upgrades of Time, USP and Enemy Splitter (C1-C3): decided once, used by three phases
  let usp = null;
  const uspReady = state.stones !== 'pending' && state.quests !== 'pending' && (state.stones === 'ok' || state.quests === 'ok');
  if (uspReady) { usp = decideUsp(F.stones, quests); resolved.push(...usp.resolved); merged.push(...usp.merged); savingFor.push(...usp.saving); }
  const splitterOn = usp ? usp.splitterOn : quests?.helpers?.enemySplitter?.active ?? null;

  // ── Before you play ────────────────────────────────────────────────────────────────────────────────────────
  // 1. rewards to claim: progress.js knows every scope; questPlan.js repeats the regular ones
  if (ready('before', [], ['progress', 'quests']) && (state.progress === 'ok' || state.quests === 'ok')) {
    const fromProgress = F.progress?.questsReady ?? [], seen = new Set(fromProgress.map(q => q.id));
    const fromPlan = (quests?.next ?? []).filter(n => n.mode === 'ready');
    const extra = fromPlan.filter(n => !seen.has(n.questId)).map(n => ({ id: n.questId, name: n.name, scope: 'quest', text: '', reward: questById.get(n.questId)?.rewardName ?? null }));
    if (fromPlan.some(n => seen.has(n.questId))) merged.push({ topic: 'Quests to claim', kept: 'one "claim" step', dropped: 'the same quests listed by the quest plan' });
    const all = [...fromProgress, ...extra];
    if (all.length) {
      const label = q => (q.scope === 'daily' ? `the Daily Quest "${q.text || q.name}"` : q.scope === 'weekly' ? `the Weekly Quest "${q.text || q.name}"` : `"${q.name}"`);
      const rewards = all.filter(q => q.reward).map(q => `"${q.reward}"`);
      add(newStep('claim', 'before', { sig: sig(all.map(q => q.id).sort()), do: all.length <= 2 ? `Claim ${listOf(all.map(label))}` : `Claim ${fmt(all.length)} finished quests: ${shortList(all.map(label))}`,
        why: rewards.length ? `The goal is reached. ${plural(rewards.length, 'It unlocks the upgrade', 'They unlock the upgrades')} ${shortList(rewards)}.` : 'The goal is reached: the reward is waiting.',
        confidence: 'D', target: 'quests', sources: ['progress', 'quests'].filter(k => state[k] === 'ok') }));
    }
  }
  // 2. Upgrades of Time now
  if (!uspReady) ready('before', state.quests === 'error' ? ['stones'] : [], ['stones', 'quests']);
  else if (state.stones === 'error') ready('before', ['stones']);
  add(usp?.now);
  // 3. the Divinity set (C7)
  let removed = [];
  if (ready('before', ['divinities'], ['quests'])) {
    const d = F.divinities.set;
    if (d && d.gain >= MIN_DIVINITY_GAIN && (d.on.length || d.off.length)) {
      removed = d.removes ?? [];
      const flips = [d.on.length ? `switch on ${listOf(d.on.map(x => x.name))}` : null, d.off.length ? `switch off ${listOf(d.off.map(x => x.name))}` : null].filter(Boolean).join(', ');
      const hit = removed.flatMap(b => (quests?.quests ?? []).filter(q => q.state === 'doable' && MINIGAME_QUEST_TYPES[b].includes(q.type)).map(q => ({ q, b })));
      const calls = hit.map(({ q, b }) => `This set removes ${MINIGAME_NAME[b]}, so "${q.name}"${q.activeSeconds > 0 ? ` (about ${formatDuration(q.activeSeconds)} of play left)` : ''} stops moving: finish it first if you want its reward. Dark Divinities can be switched back.`);
      add(newStep('divinities', 'before', { sig: sig(d.on.map(x => x.id).sort(), '>', d.off.map(x => x.id).sort()), do: `Change your Divinities: ${flips}`,
        gain: { value: d.gain, text: `${percent(d.gain)} souls per day` },
        why: `per the income model${d.coinsPerDay != null && Math.abs(d.coinsPerDay) >= 0.01 ? `, with ${percent(d.coinsPerDay)} coins per day` : ''}.${d.freed ? ` The points come from switching off ${fmt(d.freed)} Dark ${plural(d.freed, 'Divinity', 'Divinities')} without an income number (your choice which)${d.keepAllGain > 0 ? `; keeping them all still gives ${percent(d.keepAllGain)}` : ''}.` : ''}`,
        details: d.inputs.length ? [`Depends on how you play: ${d.inputs.slice(0, 3).join('; ')}${d.inputs.length > 3 ? `; and ${fmt(d.inputs.length - 3)} more` : ''}.`] : [],
        call: calls.length ? calls.join(' ') : null, confidence: 'INF', target: 'divinities', sources: ['divinities'] }));
    }
  }
  // 4. the Temporal Rune and the crafting menu (quest plan). The rune pays with the build you have now, so it stays in front of an ascension.
  const hasRune = (quests?.helpers?.runePlan?.steps ?? []).some(g => g.finishes.some(id => questById.has(id)));
  if (ready('before', ['quests'], ['offline', 'advisor'])) {
    const rune = quests.helpers?.temporalRune, next = quests.next ?? [];
    for (const group of quests.helpers?.runePlan?.steps ?? []) {
      const members = group.finishes.map(id => questById.get(id)).filter(Boolean);
      if (!members.length) continue;
      const lead = [...members].sort((a, b) => num(b.score) - num(a.score))[0];
      const rel = F.offline?.dimensions?.find(x => x.id === group.whereId)?.relative, best = F.offline?.best;
      add(newStep(`rune:${group.whereId}`, 'before', { sig: sig(group.runes, group.finishes.slice().sort()),
        do: `Go to ${group.where} and craft ${fmt(group.runes)} ${rune?.name ?? 'Temporal Rune'}${group.runes === 1 ? '' : 's'} there`,
        gain: gainOfQuest(lead),
        why: `${rewardOf(lead)}${group.runes === 1 ? 'The rune pays' : 'The runes pay'} ${fmt(num(rune?.hours) * group.runes)} hours of offline kills at once, which finishes ${quoted(members.map(q => q.name))}.`,
        details: [thenBuy(lead), rel != null && best && best.id !== group.whereId ? `The rune also pays its offline souls at the rate of ${group.where}, ${share(rel)} of ${best.name}'s: you go there for the quests.` : null].filter(Boolean),
        confidence: weakest(...members.map(q => QUEST_TAG[q.confidence] ?? 'INF')), confidenceNote: quests.confidenceText?.model ?? null, target: 'quests', sources: ['quests'] }));
    }
    // crafted chests: one batch serves every quest that counts Armory items or crafted items
    const crafting = next.filter(n => n.mode === 'craft'), groups = new Map();
    for (const n of crafting.filter(x => !x.coveredBy)) {
      const q = questById.get(n.questId), item = q?.item ?? 'item';
      const g = groups.get(item) ?? groups.set(item, { item, crafts: 0, entries: [] }).get(item);
      g.crafts = Math.max(g.crafts, num(n.crafts)); g.entries.push({ n, q });
    }
    for (const n of crafting.filter(x => x.coveredBy)) {
      // a quest that rides on another batch belongs to the batch of the quests that cover it
      const host = [...groups.values()].find(g => g.entries.some(e => n.coveredBy.quests?.includes(e.n.name)));
      if (host) host.entries.push({ n, q: questById.get(n.questId) });
    }
    for (const g of groups.values()) {
      if (!(g.crafts > 0)) continue;
      const lead = g.entries.find(e => gainOfQuest(e.q)) ?? g.entries[0], names = g.entries.map(e => e.n.name);
      if (names.length > 1) merged.push({ topic: `Crafting ${g.item}`, kept: `one batch of ${fmt(g.crafts)}`, dropped: `separate crafting for ${quoted(names)} (every crafted item counts for all of them)` });
      add(newStep(`craft:${g.item}`, 'before', { sig: sig(g.crafts, g.entries.map(e => e.n.questId).sort()), do: `Craft ${fmt(g.crafts)} ${g.item}`, gain: gainOfQuest(lead.q),
        why: `${rewardOf(lead.q)}No farming, only materials: it finishes ${quoted(names)}.`,
        details: [thenBuy(lead.q), ...new Set(g.entries.flatMap(e => e.n.warnings ?? []))].filter(Boolean), confidence: 'D', confidenceNote: quests.confidenceText?.code ?? null, target: 'quests', sources: ['quests'], seconds: Math.max(...g.entries.map(e => num(e.n.etaSeconds))) }));
    }
  }
  // 5. loadouts (C5, C7); the Idle Loadout belongs to the last phase unless a Temporal Rune pays with it now
  if (ready('before', ['armory'], ['quests', 'divinities', 'stones'])) {
    const L = loadoutSteps(F.armory, quests, removed, splitterOn);
    resolved.push(...L.resolved);
    for (const { loadout, step } of L.steps) {
      if (loadout?.metric === 'offline' && hasRune) { step.phase = 'before'; step.early = true; step.why += ' The Temporal Rune pays offline rewards with this loadout, so fix it first.'; }
      add(step);
    }
  }

  // ── Buy ────────────────────────────────────────────────────────────────────────────────────────────────────
  add(usp?.buy);
  if (ready('buy', ['advisor'], ['ascension', 'stones', 'divinities', 'progress', 'quests'])) {
    const A = F.advisor, cur = key => A.currencies?.[key] ?? null, worth = r => !!r && r.gain >= NEGLIGIBLE_GAIN;
    const gainText = r => `${percent(r.gain)} souls${r.perDay ? ' per day' : ''}`;
    const price = (r, unit) => `${fmt(r.cost)} ${unit}${r.materials?.length ? ` + ${r.materials.map(m => `${fmt(m.need)} ${m.name}`).join(', ')}` : ''}`;
    const buyStep = (key, r, unit, verb = 'Buy') => newStep(`buy:${key}`, 'buy', { sig: sig(r.id), refId: r.refId, do: `${verb} ${r.name} (${price(r, unit)})`,
      gain: { value: r.gain, text: gainText(r) },
      why: `the best buy for your ${A.currencies[key].label}${r.effectText && r.kind !== 'equipment' ? `: ${noDot(r.effectText)}` : ''}.`, confidence: r.confidence, target: 'advisor', sources: ['advisor'] });
    const save = (key, r, unit, extra = '') => savingFor.push({ id: `save:${key}`, target: 'advisor', confidence: r.confidence,
      text: `${fmt(Math.max(0, r.cost - num(r.wallet)))} more ${unit} for ${r.name} (${gainText(r)})${r.timeIsReliable && r.timeToAfford > 0 ? `, about ${formatDuration(r.timeToAfford)} of play` : ''}${extra}` });
    // Coins (C4)
    const coins = cur('coins');
    if (coins) {
      const cheap = (coins.buyNow ?? []).filter(r => r.kind === 'equipment' && !worth(r));
      if (ascendNow) {
        if (coins.bestNow) resolved.push({ topic: 'Coins before an ascension', chose: 'Ascend first, spend Coins after it', over: `Buy ${coins.bestNow.name} now${worth(coins.bestNow) ? ` (${gainText(coins.bestNow)})` : ''}`,
          because: `The ascension is due now${F.ascension.resets ? `. What it resets: ${F.ascension.resets}` : ''}. So what Coins buy now is gone a moment later.` });
      } else {
        if (worth(coins.bestNow)) add(buyStep('coins', coins.bestNow, 'Coins'));
        if (cheap.length) add(newStep('buy:coins:levels', 'buy', { sig: sig(cheap.length), do: `Buy the cheap equipment levels: ${fmt(cheap.length)} ${plural(cheap.length, 'piece has', 'pieces have')} one within reach`,
          why: `Each adds less than ${percent(NEGLIGIBLE_GAIN, false)} souls, so they are not listed one by one; the best per Coin is ${cheap[0].name}.`, confidence: cheap[0].confidence, target: 'advisor', sources: ['advisor'] }));
        if (worth(coins.saveFor)) save('coins', coins.saveFor, 'Coins');
      }
    }
    // Slayer Points
    const sp = cur('sp');
    if (sp) {
      if (worth(sp.bestNow)) add(buyStep('sp', sp.bestNow, 'SP'));
      if (worth(sp.saveFor)) {
        const afterAscension = ascendNow && F.ascension.wouldBuy.some(x => x.id === sp.saveFor.id && !x.affordableWithoutAscending);
        if (afterAscension) merged.push({ topic: 'Slayer Points', kept: `"Then buy ${sp.saveFor.name}" after the ascension`, dropped: 'the same upgrade as something to save for' });
        else save('sp', sp.saveFor, 'Slayer Points', ascendNow && F.ascension.pending > 0 ? ` (the ascension brings ${fmt(F.ascension.pending)} of them)` : '');
      }
    }
    // Ultra Slayer Points: the stones plan is the same purchase with the Upgrades of Time counted in
    const us = cur('usp');
    if (us?.bestNow && state.stones === 'ok') merged.push({ topic: 'Ultra Slayer Points', kept: 'the Stones of Time plan (ranks and Upgrades of Time together)', dropped: `"${us.bestNow.name}" from the purchase ranking` });
    else if (us?.bestNow && worth(us.bestNow)) add(buyStep('usp', us.bestNow, 'USP'));
    // Divinity Points: a Divinity the ranking would activate is a switch of the Divinity set
    const dp = cur('dp'), set = F.divinities?.set, setStep = steps.some(s => s.id === 'divinities');
    if (dp && worth(dp.bestNow)) {
      if (setStep) merged.push({ topic: 'Divinity Points', kept: 'the Divinity set of this plan', dropped: `"${dp.bestNow.name}" from the purchase ranking${set.on.some(x => x.id === dp.bestNow.refId) ? ' (it is part of the set)' : ' (the set uses the points better)'}` });
      else add(buyStep('dp', dp.bestNow, 'Divinity Points', dp.bestNow.kind === 'divinity' ? 'Activate' : 'Buy'));
    }
    if (dp && worth(dp.saveFor) && !setStep) save('dp', dp.saveFor, 'Divinity Points');
    // permanent items to craft, Jewels of Soul
    const mat = cur('materials');
    if (mat && worth(mat.bestNow)) add(buyStep('materials', mat.bestNow, 'Coins', 'Craft'));
    const jw = cur('jewels');
    if (jw) {
      if (worth(jw.bestNow)) add(buyStep('jewels', jw.bestNow, 'Jewels of Soul'));
      if (worth(jw.saveFor)) save('jewels', jw.saveFor, 'Jewels of Soul');
    }
    // things the wallet covers that the income model gives no number for (progress.js), each said once
    const taken = new Set(steps.map(s => s.refId).filter(Boolean));
    const KIND = { upgrade: ['upgrade', 'upgrades', 'Coins', 'upgrades'], ascension: ['Ascension Upgrade', 'Ascension Upgrades', 'SP', 'ascension'], divinity: ['Divinity', 'Divinities', 'Divinity Points', 'divinities'], craft: ['permanent item', 'permanent items', 'Coins', 'crafting'] };
    for (const [kind, [one, many, unit, target]] of Object.entries(KIND)) {
      if (kind === 'upgrade' && ascendNow) continue;   // C4
      const list = (F.progress?.affordable ?? []).filter(e => e.kind === kind && !taken.has(e.id));
      if (!list.length) continue;
      const verb = kind === 'craft' ? 'Craft' : kind === 'divinity' ? 'Unlock' : 'Buy', valued = list.map(e => A.rewards?.[e.id]?.gain ?? 0), top = Math.max(...valued);
      add(newStep(`afford:${kind}`, 'buy', { sig: sig(list.map(e => e.id).sort()),
        do: list.length === 1 ? `${verb} the ${one} ${list[0].name}${list[0].cost != null ? ` (${fmt(list[0].cost)} ${unit})` : ''}` : `${verb} ${fmt(list.length)} ${many} you can afford: ${shortList(list.map(e => e.name))}`,
        gain: top > 0 ? { value: top, text: `${list.length > 1 ? 'up to ' : ''}${percent(top)} souls per day` } : null,
        why: `${list.length === 1 && list[0].text ? `${noDot(list[0].text)}. ` : ''}You can pay for ${list.length === 1 ? 'it' : 'them'} now${top > 0 ? '.' : `; the income model has no number for ${list.length === 1 ? 'it' : 'them'}.`}`,
        confidence: top > 0 ? 'INF' : 'UNK', target, sources: ['progress'] }));
    }
    // Slayers Lounge cashier (nothing when everything is bought)
    const lounge = A.lounge;
    if (lounge?.items?.length) {
      const it = lounge.items[0], cost = [it.chips != null ? `${fmt(it.chips)} Slayer Chips` : null, it.jewels != null ? `${fmt(it.jewels)} Jewels of Soul` : null].filter(Boolean).join(' or ');
      add(newStep('lounge', 'buy', { sig: sig(it.id), do: `Slayers Lounge: buy ${it.name} next${cost ? ` (${cost})` : ''}`,
        why: `${it.gives ? `${noDot(it.gives)}. ` : ''}${lounge.reason} ${lounge.note}`, confidence: 'G', target: 'mechanics', sources: ['advisor'] }));
    }
  }

  // ── Play ───────────────────────────────────────────────────────────────────────────────────────────────────
  let leavesIn = null;   // the dimension the Play phase ends in
  if (ready('play', ['quests'], ['armory', 'stones', 'advisor', 'offline'])) {
    const sp = quests.helpers?.enemySplitter ?? null, play = F.armory?.play ?? null, next = quests.next ?? [];
    const wanted = new Set(next.filter(n => n.mode === 'active' && n.whereId && n.whereId !== 'anywhere').map(n => n.questId));
    const routes = (quests.routes ?? []).filter(r => r.mode === 'active' && (r.score > 0 || r.quests.some(m => wanted.has(m.id)))).sort((a, b) => num(b.score) - num(a.score));
    const slower = id => (sp && sp.active && splitterOn === false && sp.affected?.includes(id) ? sp.multiplier : 1);
    routes.forEach((r, i) => {
      const members = r.quests.map(m => ({ ...m, q: questById.get(m.id), seconds: m.seconds * slower(m.id) })), seconds = Math.max(...members.map(m => m.seconds));
      const lead = members.map(m => m.q).filter(Boolean).sort((a, b) => num(b.score) - num(a.score))[0] ?? null;
      const usesSplitter = !!sp && members.some(m => sp.affected?.includes(m.id));
      const isBest = !!play && play.best.id === r.whereId, rel = play?.relative?.[r.whereId];
      if (isBest) merged.push({ topic: `Where to play: ${r.where}`, kept: 'one step', dropped: `"${r.where} is your best dimension for ${play.label}" as a separate advice` });
      add(newStep(`play:${r.whereId}`, 'play', { sig: sig(r.quests.map(m => m.id).sort()), seconds,
        do: `${i === 0 ? 'Play' : 'Then play'} in ${r.where} until ${quotedShort(members.map(m => m.name))} ${members.length === 1 ? 'is' : 'are'} done (about ${formatDuration(seconds)})`,
        gain: gainOfQuest(lead),
        why: `${whyQuest(lead)}${usesSplitter ? (splitterOn === false ? `Without Enemy Splitter this is ${fmt(sp.multiplier)} times the quest plan's time. ` : 'Enemy Splitter stays on for this. ') : ''}${isBest ? `${r.where} is also your best dimension for ${play.label}.` : ''}`.trim(),
        details: [splitterOn !== false ? craftHint(lead) : null, thenBuy(lead), !isBest && rel != null && play ? `While you are there you earn about ${share(rel)} of the ${play.what} of ${play.best.name}.` : null].filter(Boolean),
        confidence: weakest(...members.map(m => QUEST_TAG[m.q?.confidence] ?? 'INF')), confidenceNote: quests.confidenceText?.model ?? null, target: 'quests', sources: ['quests', ...(play ? ['armory'] : [])] }));
      leavesIn = { id: r.whereId, name: r.where };
    });
    if (routes.length && play && routes[0].whereId !== play.best.id) {
      const first = routes[0], rel = play.relative?.[first.whereId], endsInBest = routes.some(r => r.whereId === play.best.id);
      resolved.push({ topic: 'Where to play', chose: `${listOf(routes.map(r => r.where))}${endsInBest ? '' : `, then ${play.best.name}`}${routes.length > 1 || !endsInBest ? ', in that order' : ''}`,
        over: `${play.best.name} from the start (best dimension for ${play.label})`,
        because: `Quest routes with a reward the model can price come first, by the quest plan's score (reward per hour of effort): a quest is done once, souls keep coming.${rel != null ? ` ${first.where} gives about ${share(rel)} of the ${play.what} of ${play.best.name} meanwhile.` : ''}` });
    }
    // the best dimension for souls in play, unless the last route already ends there
    if (play && (!leavesIn || leavesIn.id !== play.best.id)) {
      const here = F.offline?.current, rel = here ? play.relative?.[here.id] : null;
      add(newStep('play:best', 'play', { sig: sig(play.best.id), do: `${routes.length ? 'Then play' : 'Play'} in ${play.best.name}`,
        why: `It is your best dimension for ${play.label} with the items you own${!routes.length && here && here.id !== play.best.id && rel != null ? `; ${here.name}, where the save has you, gives about ${share(rel)} of it` : ''}.`,
        confidence: 'S1', target: 'armory', sources: ['armory'] }));
      leavesIn = { id: play.best.id, name: play.best.name };
    }
    // quests that move anywhere in play
    const side = next.filter(n => n.mode === 'active' && (!n.whereId || n.whereId === 'anywhere')).slice(0, MAX_SIDE_QUESTS);
    for (const n of side) {
      const q = questById.get(n.questId), crafts = num(n.crafts);
      add(newStep(`side:${n.questId}`, 'play', { sig: sig(n.questId, crafts), seconds: n.etaSeconds,
        do: `While you play: finish "${n.name}"${q?.text ? ` (${noDot(q.text)}: ${fmt(n.progress)} / ${fmt(n.goal)})` : ''}`,
        gain: gainOfQuest(q), why: `${whyQuest(q, n)}${n.etaSeconds > 0 && rewardOf(q) ? `About ${formatDuration(n.etaSeconds)} of play. ` : ''}${crafts > 0 && q?.item ? `Craft ${fmt(crafts)} ${q.item}${crafts === 1 ? '' : 's'} as you go${n.helper ? `: ${lower(n.helper)}` : '.'}` : ''}`.trim(),
        details: [thenBuy(q), ...(n.warnings ?? []).slice(0, 1)].filter(Boolean), confidence: QUEST_TAG[n.confidence] ?? 'INF', confidenceNote: quests.confidenceText?.[n.confidence] ?? null, target: 'quests', sources: ['quests'] }));
    }
    hints.play = [{ text: 'When a Chest Hunt starts: the opening order', target: 'mechanics' }];
  }

  // ── Ascend ─────────────────────────────────────────────────────────────────────────────────────────────────
  if (ready('ascend', ['ascension'], ['quests', 'armory', 'offline', 'advisor', 'divinities', 'stones'])) {
    const a = F.ascension, origin = { save: 'the time you have spent in this ascension', manual: 'your setting', default: 'a default' }[a.rebuildOrigin] ?? 'a default';
    const rebuild = a.rebuildMinutes != null ? ` It rests on a rebuild of about ${fmt(Math.round(a.rebuildMinutes))} min after an ascension (${origin}).` : '';
    if (ascendNow) {
      const bought = a.wouldBuy.filter(x => !x.affordableWithoutAscending);
      add(newStep('ascend', 'ascend', { sig: sig('now', a.claimed), do: 'Ascend now', gain: { value: a.soulsGain, text: `${percent(a.soulsGain)} souls` },
        why: `through Soul Reaper: pending Slayer Points are ${percent(a.ratio, false)} of claimed and your best moment is about ${percent(a.optimalRatio, false)}.${bought.length && a.gainFromPurchasesNow > 0 ? ` The points then buy ${listOf(bought.map(x => x.name))} (${percent(a.gainFromPurchasesNow)} souls).` : ''}${rebuild}`,
        details: steps.some(s => s.phase === 'before' && (s.id.startsWith('rune:') || s.id.startsWith('loadout:'))) ? ['Do the steps above first: they use the build you have now.'] : [],
        confidence: a.confidence, target: 'advisor', sources: ['ascension'] }));
      for (const x of bought) add(newStep(`ascend:buy:${x.id}`, 'ascend', { sig: sig(x.id), do: `Then buy ${x.name} (${fmt(x.cost)} SP)`, gain: { value: x.gainSouls, text: `${percent(x.gainSouls)} souls` },
        why: 'The Slayer Points of this ascension pay for it.', confidence: a.confidence, target: 'advisor', sources: ['ascension'] }));
    } else if (a.action === 'keep going' && a.pending > 0 && a.untilRatio != null && a.secondsToReach > 0) {
      add(newStep('ascend', 'ascend', { sig: sig('later', a.claimed), seconds: a.secondsToReach, do: `Ascend at about ${percent(a.untilRatio, false)} pending Slayer Points: about ${formatDuration(a.secondsToReach)} more`,
        why: `You are at ${percent(a.ratio, false)} of claimed now; ascending earlier spends too much of the time rebuilding.${rebuild}`, confidence: a.confidence, target: 'advisor', sources: ['ascension'] }));
    }
  }

  // ── Before you close the game ──────────────────────────────────────────────────────────────────────────────
  add(usp?.close);
  if (ready('close', ['offline'], ['quests', 'armory', 'stones', 'advisor'])) {
    const g = F.offline, best = g.best, rel = id => g.dimensions.find(d => d.id === id)?.relative ?? null;
    if (best && g.current && g.portal?.unlocked !== false) {
      const from = leavesIn && rel(leavesIn.id) != null ? leavesIn : g.current, fromRel = rel(from.id);
      const how = g.canChoosePortal ? 'you pick the dimension in the portal yourself (Portal Dominum)' : best.portalStep != null ? `it is ${best.portalStep === 1 ? 'your next portal' : `${fmt(best.portalStep)} portals away in your queue`}` : 'it is not in your current portal queue';
      const offlineRoutes = (quests?.routes ?? []).filter(r => r.mode === 'offline'), riders = offlineRoutes.find(r => r.whereId === best.id)?.quests.map(m => m.name) ?? [];
      const done = new Set(steps.filter(s => s.phase === 'play' || s.phase === 'before').flatMap(s => s.sig.split('|')));
      // C6: a spot the quest plan parks in (a quest it chose to do offline), against the spot with the most offline souls
      const wish = (quests?.next ?? []).find(n => n.mode === 'offline' && n.whereId && n.whereId !== best.id) ?? null, wishRel = wish ? rel(wish.whereId) : null;
      if (wish && wishRel != null) {
        const q = questById.get(wish.questId), where = g.dimensions.find(d => d.id === wish.whereId)?.name ?? wish.where, reward = gainOfQuest(q);
        add(newStep('park', 'close', { sig: sig(best.id, 'or', wish.whereId, wish.questId), do: `Park in ${best.name} for souls, or in ${where} for "${wish.name}"`,
          why: `${best.name} pays the most offline souls; ${how}.`, confidence: weakest(g.confidence, 'INF'), target: 'mechanics', sources: ['offline', 'quests'],
          call: `${where} pays ${share(wishRel)} of the offline souls of ${best.name}, and "${wish.name}" needs about ${formatDuration(wish.offlineSeconds)} parked there${reward ? ` for ${reward.text}` : ''}. The numbers cannot weigh a one-off reward against souls per hour: your call.` }));
      } else if (from.id !== best.id && fromRel > 0 && 1 / fromRel >= MIN_OFFLINE_RATIO) {
        const fromSave = from.id === g.current.id;
        add(newStep('park', 'close', { sig: sig(best.id), do: `Take the portal to ${best.name} and close the game there`,
          gain: { value: 1 / fromRel - 1, text: `${times(1 / fromRel)} the offline souls` },
          why: `of ${from.name}, where ${fromSave ? 'the save has you' : 'this plan leaves you'}${!fromSave && g.current.id !== best.id && g.gain ? ` (${times(g.gain)} those of ${g.current.name}, where the save has you)` : ''}; ${how}.${riders.length ? ` It also moves ${quoted(riders)} while you are away.` : ''}`,
          details: [g.basis === 'loadout' && g.loadoutName ? `Valued with your ${g.loadoutName}, which the game equips while it is closed.` : null,
            g.portal?.ready === false && g.portal.left > 0 ? `The portal is ready in about ${formatDuration(g.portal.left)}.` : null].filter(Boolean),
          confidence: g.confidence, target: 'mechanics', sources: ['offline'] }));
        // an offline quest spot the plan does not use, with what it would cost
        const other = offlineRoutes.filter(r => r.whereId !== best.id && r.score > 0).sort((a, b) => b.score - a.score)[0];
        if (other && rel(other.whereId) != null) {
          const covered = other.quests.every(m => done.has(m.id));
          resolved.push({ topic: 'Where to park', chose: `${best.name} (most offline souls)`, over: `${other.where} (moves ${quoted(other.quests.map(m => m.name))} while the game is closed)`,
            because: `${other.where} pays ${share(rel(other.whereId))} of the offline souls of ${best.name}${covered ? `, and this plan already does ${other.quests.length === 1 ? 'that quest' : 'those quests'} in play` : ', and the quest plan itself does not choose to do them offline'}.` });
        }
      }
    }
  }

  // ── context from the history: the first finding the engine ranks that is more than a first hint
  let context = null;
  const H = F.history;
  if (H && H.count >= 2) {
    const usable = H.findings.filter(f => f.id !== 'calibration.none'), pick = usable.find(f => f.quality !== 'weak') ?? usable[0] ?? null;
    if (pick) context = { text: pick.title, tone: pick.tone ?? 'info', target: 'history' };
  }

  // ── order: Ascend moves in front of Play when it is due now (C4)
  const order = ascendNow ? ['before', 'buy', 'ascend', 'play', 'close'] : PHASES.map(p => p.id);
  const rank = s => (s.id === 'claim' ? 0 : s.id.startsWith('uot:') ? 1 : s.id === 'divinities' ? 2 : s.id.startsWith('loadout:') ? (s.early ? 3 : 5) : s.id.startsWith('rune:') ? 4 : s.id.startsWith('craft:') ? 6 : 7);
  const phases = order.map(id => {
    const list = steps.filter(s => s.phase === id);
    if (id === 'before') list.sort((a, b) => rank(a) - rank(b));
    if (id === 'close') list.sort((a, b) => (a.id === 'park') - (b.id === 'park'));   // the parking spot is the last thing you do
    return { id, title: PHASES.find(p => p.id === id).title, steps: list, waiting: [...(waiting[id] ?? [])], errors: [...(phaseErrors[id]?.values() ?? [])], hints: list.length ? hints[id] ?? [] : [] };
  }).filter(p => p.steps.length || p.waiting.length || p.errors.length);
  for (const s of steps) { delete s.early; delete s.refId; }
  return { phases, steps: phases.flatMap(p => p.steps), savingFor, resolved, merged, context, pending, errors, complete: pending.length === 0 };
}

/** Everything at once: gathers every section and builds the plan. opts as gather (records = snapshots for the history line). */
export function sessionPlan(game, save, opts = {}) {
  return buildSessionPlan(gatherAll(game, save, opts));
}

// ───────────────────────────── ticks ─────────────────────────────
// ticks = { [step.id]: step.sig }. A tick counts only while the plan still holds a step with that id AND that
// signature: when the save shows the step is done it is gone, when it shows something else (other items, fewer crafts,
// another dimension) the step is back unticked.

/** Is this step ticked? */
export const isTicked = (step, ticks) => !!ticks && Object.prototype.hasOwnProperty.call(ticks, step.id) && ticks[step.id] === step.sig;
/** A new ticks object with the step ticked or unticked (default: the opposite of what it is). */
export function toggleTick(ticks, step, on = !isTicked(step, ticks)) {
  const out = { ...(ticks ?? {}) };
  if (on) out[step.id] = step.sig; else delete out[step.id];
  return out;
}
/**
 * Ticks that still mean something: the plan holds a step with that id and that signature. While the plan is not
 * complete, ticks of steps that are not there (yet) are kept, because their sections may still be on their way.
 */
export function pruneTicks(plan, ticks) {
  const out = {}, byId = new Map(plan.steps.map(s => [s.id, s]));
  for (const [id, signature] of Object.entries(ticks ?? {})) {
    const s = byId.get(id);
    if (s ? s.sig === signature : !plan.complete) out[id] = signature;
  }
  return out;
}
/** How many steps of the plan are ticked. */
export const tickCount = (plan, ticks) => plan.steps.filter(s => isTicked(s, ticks)).length;
