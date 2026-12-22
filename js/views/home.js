// View: Start. One ordered plan for this play session, the key numbers and shortcuts to the screens with the details.
// Drawing only: the plan (what goes where, what wins when two engines disagree) is made by engine/sessionPlan.js, the
// numbers come from the engines behind it and from state/progress.js. Each module call has its own try / catch, so a
// failing part shows a short error in its place and the rest of the screen still works.
//
// First paint is instant: the key numbers are drawn at once, the plan's sections (SECTIONS of the engine: stones, quest
// plan, Armory, purchase ranking ...) are computed one per timer tick and the plan is rebuilt in place after each. A
// phase says what it still waits for. Results are kept per save (cache keyed by the ctx.save object); the parts that
// depend on the clock (Daily / Weekly Quest resets) are refreshed after CACHE_MS.
//
// Settings in ctx.state: ticks ({ step id: step signature }, see sessionPlan.js: a tick only counts while the plan
// still holds that step with that signature), whyOpen / checkOpen / moreOpen (expanded lists).
import { h, page, card, grid, stat, badge, note, bar, fmt, ago } from './ui.js';
import * as P from '../state/progress.js';
import { resolveStones } from '../engine/stones.js';
import { SECTIONS, HISTORY_SECTION, gather, buildSessionPlan, isTicked, toggleTick, pruneTicks, tickCount } from '../engine/sessionPlan.js';
import { snapshotsFor } from '../core/historyStore.js';

const CACHE_MS = 60000;   // how long the clock-dependent parts of a result for the same save count as fresh
const NEAR_ROWS = 4;      // "close to done": how many quests and how many achievements
const CHECK_ROWS = 8;     // how many "to check in game" entries the expanded list shows
const CLIP = 96;          // length of an effect description in a row (the rest goes to the tooltip)

// Fallback screen names; the link text is normally read from the navigation so both always match.
const SCREENS = {
  home: 'Start', advisor: 'What to buy next', armory: 'Armory', stones: 'Stones of Time', divinities: 'Divinities', mechanics: 'Minigames & mechanics', upgrades: 'Upgrades',
  ascension: 'Ascension tree', quests: 'Quests & achievements', crafting: 'Materials & crafting', world: 'Dimensions & enemies', history: 'History', about: 'Data & versions',
};
/** Screens the plan draws on, for the row of shortcuts under it. */
const DETAIL_SCREENS = ['quests', 'advisor', 'armory', 'stones', 'divinities', 'mechanics', 'history'];
const SCOPE = { daily: 'Daily Quest', weekly: 'Weekly Quest', quest: 'Quest' };
// The confidence tags as badges: the same labels as on the "What to buy next" screen.
const CONFIDENCE = {
  D: ['D · code', 'good', 'the rule was read directly from the game\'s code'],
  G: ['G · code, gaps', 'good', 'the rule was read from the game\'s code, with gaps'],
  C2: ['C2 · 2 sources', 'info', 'two independent sources agree (wiki, community sheets, game data)'],
  S1: ['S1 · 1 source', 'warn', 'one source only (the wiki or a community sheet)'],
  INF: ['INF · inferred', 'warn', 'inferred, or it rests on how you play'],
  UNK: ['UNK · unknown', 'bad', 'the income model has no number for it'],
};

// ---------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------

const attempt = fn => { try { return { value: fn() }; } catch (e) { console.error(e); return { error: e }; } };
/** Screen name as shown in the navigation (falls back to SCREENS when the shell has not drawn it). */
const screenName = id => document.querySelector(`#nav a[href="#${id}"]`)?.textContent?.trim() || SCREENS[id] || id;
const link = (id, text) => h('a', { href: `#${id}`, style: { whiteSpace: 'nowrap' } }, text ?? `${screenName(id)} →`);
const small = (...c) => h('div', { class: 'muted', style: { fontSize: '12px' } }, c);
const failed = (what, e) => h('div', { class: 'bad', style: { fontSize: '12px' } }, `${what}: could not be calculated (${e?.message ?? e}).`);
const upper = s => (s ? s[0].toUpperCase() + s.slice(1) : s);
/** What the game charges now (discounts applied) when the module knows it, else the base cost. */
const costOf = e => e.effectiveCost ?? e.cost ?? null;
function confBadge(tag, noteText) {
  const c = CONFIDENCE[tag] ?? [tag ?? '?', '', ''];
  return h('span', { title: `Confidence: ${c[2] || 'not stated'}${noteText ? `. ${noteText}` : ''}` }, badge(c[0], c[1]));
}
/** Long effect description cut to one row; the full text goes to the tooltip. */
function clip(text, max = CLIP) {
  const t = String(text ?? '');
  if (t.length <= max) return t;
  const cut = t.slice(0, max), space = cut.lastIndexOf(' ');
  return h('span', { title: t }, `${cut.slice(0, space > max / 2 ? space : max)}…`);
}

// ---------------------------------------------------------------------------------------------------------------
// Data: the quick parts at once, the plan's sections one by one after the first paint
// ---------------------------------------------------------------------------------------------------------------

const cache = new WeakMap();   // ctx.save -> { at, game, data }

function compute(ctx) {
  const { game, save } = ctx;
  const hit = cache.get(save);
  if (hit && hit.game === game && Date.now() - hit.at < CACHE_MS) return hit.data;
  const now = Date.now() / 1000, old = hit && hit.game === game ? hit.data : null;
  const data = {
    now,
    overview: attempt(() => P.overview(game, save)),
    summary: attempt(() => P.summary(game, save, { now })),
    trees: attempt(() => P.ascensionTree(game, save).totals.byTree),
    bestiary: attempt(() => P.bestiary(game, save).totals),
    usp: attempt(() => resolveStones(game, save).usp),
    // the slow sections do not depend on the clock (the quest plan only through the hour), so an expired cache keeps them
    inputs: old ? { ...old.inputs } : {},
    listeners: new Set(), running: false,
  };
  // the two sections that are cheap here: rewards to claim (from the summary above) and the history line
  data.inputs.progress = data.summary.error ? { error: data.summary.error } : attempt(() => gather('progress', game, save, { now, summary: data.summary.value }));
  data.inputs[HISTORY_SECTION] = attempt(() => gather(HISTORY_SECTION, game, save, { records: snapshotsFor(save) }));
  cache.set(save, { at: Date.now(), game, data });
  return data;
}

/**
 * Computes the missing sections of the plan, one per timer tick so the browser can paint in between, and tells every
 * drawn plan (data.listeners) to rebuild after each. One runner per data object, however often the screen is redrawn.
 */
function runSections(ctx, d) {
  if (d.running) return;
  const step = () => {
    const next = SECTIONS.find(s => !d.inputs[s.key]);
    if (!next) { d.running = false; return; }
    setTimeout(() => {
      if (!d.inputs[next.key]) d.inputs[next.key] = attempt(() => gather(next.key, ctx.game, ctx.save, { now: d.now }));
      for (const fill of [...d.listeners]) if (fill() === false) d.listeners.delete(fill);
      step();
    }, 30);
  };
  d.running = true;
  step();
}

/** A Daily / Weekly Quest from the save whose reset time has passed (the game will roll a new set). */
function staleCheck(d) {
  const resets = d.summary.value?.resets || {};
  return q => (q.scope === 'daily' || q.scope === 'weekly') && resets[q.scope]?.nextResetUnix != null && resets[q.scope].nextResetUnix <= d.now;
}

// ---------------------------------------------------------------------------------------------------------------
// 2. Key numbers
// ---------------------------------------------------------------------------------------------------------------

function header(ctx, d) {
  if (d.overview.error) return note(failed('Key numbers from the save', d.overview.error), 'bad');
  const o = d.overview.value, c = o.currencies, usp = d.usp.value;
  // Spendable USP: the stones engine's figure when it is there, so this tile and the Stones of Time screen agree.
  const spendable = usp ? usp.spendable : c.uspSpendable ?? c.ultraSlayerPoints, reserved = usp ? usp.reserved : c.uspReservedByUpgradesOfTime;
  const uspHint = [reserved != null ? `${fmt(reserved)} reserved by Upgrades of Time` : null, usp ? `total ${fmt(usp.total)}` : null].filter(Boolean).join(' · ');
  const val = x => (x == null ? '–' : fmt(x));
  const mtime = Number.isFinite(ctx.saveMtime) ? ctx.saveMtime : o.time.lastPlayedUnix;
  return [
    grid('auto',
      stat('Coins', val(c.coins)),
      stat('Slayer Points', val(c.slayerPoints), c.pendingSlayerPoints ? `+${fmt(c.pendingSlayerPoints)} on ascension` : null),
      stat('Spendable USP', val(spendable), uspHint || null),
      stat('Jewels of Soul', val(c.jewelsOfSoul)),
      stat('Divinity Points', val(c.divinityPoints), c.divinityPointsLeft != null ? `${fmt(c.divinityPointsLeft)} unallocated` : null),
      stat('Ascensions', val(o.ascension.ascensions), `Ultra Ascensions: ${val(o.ascension.ultraAscensions)}`),
      stat('Game version', o.version.save ?? '?', o.version.matches ? 'game data matches the save' : h('span', { class: 'warn' }, `game data: ${o.version.gameData ?? '?'}`)),
      stat('Last save', mtime != null ? ago(mtime) : '–', mtime != null ? new Date(mtime * 1000).toLocaleString('en-US') : null)),
    o.version.matches ? null : note(['The save and the game data pack come from different game versions, so some numbers may be off. ', link('about')], 'warn'),
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// 1. The session plan
// ---------------------------------------------------------------------------------------------------------------

const PHASE_TITLE = { color: 'var(--muted)', fontWeight: '600', fontSize: '12px', textTransform: 'uppercase', letterSpacing: '.06em', margin: '14px 0 2px' };
const STEP_ROW = { display: 'flex', gap: '10px', alignItems: 'flex-start', padding: '7px 0', borderTop: '1px solid var(--line)' };

/** One step: tick box, the imperative line, the why with its gain and confidence, the trade-off if any, the link. */
function stepRow(ctx, step, index) {
  const done = isTicked(step, ctx.state.ticks);
  const box = h('input', { type: 'checkbox', checked: done, title: done ? 'Done: click to untick' : 'Tick when done', style: { marginTop: '3px', cursor: 'pointer' },
    onchange: () => { ctx.state.ticks = toggleTick(ctx.state.ticks, step); ctx.rerender(); } });
  return h('div', { style: { ...STEP_ROW, opacity: done ? '0.55' : '1' }, 'data-step': step.id },
    h('label', { style: { display: 'flex', gap: '8px', flex: '0 0 auto', cursor: 'pointer' } }, box, h('span', { class: 'muted', style: { minWidth: '1.4em', textAlign: 'right', fontVariantNumeric: 'tabular-nums' } }, `${index}.`)),
    h('div', { style: { flex: '1', minWidth: '0' } },
      h('div', { style: { fontWeight: '600', textDecoration: done ? 'line-through' : 'none' } }, step.do),
      h('div', { class: 'muted', style: { marginTop: '2px' } },
        step.gain?.text ? [h('span', { class: 'good' }, step.gain.text), ' '] : null, step.gain?.text ? step.why : upper(step.why), ' ', confBadge(step.confidence, step.confidenceNote)),
      step.call ? h('div', { style: { marginTop: '3px', fontSize: '12px' } }, h('span', { title: 'The numbers do not settle this one' }, badge('trade-off', 'warn')), ' ', h('span', { class: 'muted' }, step.call)) : null,
      step.details.length ? h('div', { class: 'muted', style: { marginTop: '3px', fontSize: '12px' } }, step.details.map(t => h('div', null, t))) : null),
    h('div', { style: { flex: '0 0 auto', fontSize: '12px', paddingTop: '2px' } }, step.target ? link(step.target) : null));
}

/** The "how this plan was put together" list: contradictions settled and duplicates merged, closed by default. */
function decisions(ctx, plan) {
  const n = plan.resolved.length, m = plan.merged.length;
  if (!n && !m) return null;
  const title = [n ? `${fmt(n)} ${n === 1 ? 'contradiction' : 'contradictions'} between screens settled` : null, m ? `${fmt(m)} ${m === 1 ? 'duplicate' : 'duplicates'} merged` : null].filter(Boolean).join(', ');
  return h('details', { open: !!ctx.state.whyOpen, ontoggle: e => { ctx.state.whyOpen = e.target.open; }, style: { marginTop: '12px' } },
    h('summary', null, `How this plan was put together: ${title}`),
    h('div', { style: { marginTop: '8px', fontSize: '12px', maxWidth: '110ch' } },
      plan.resolved.map(r => h('div', { style: { padding: '6px 0', borderTop: '1px solid var(--line)' } },
        h('div', null, h('strong', null, r.topic)),
        h('div', null, h('span', { class: 'good' }, 'Chosen: '), r.chose),
        h('div', { class: 'muted' }, 'Instead of: ', r.over),
        h('div', { class: 'muted' }, 'Because: ', r.because))),
      plan.merged.map(x => h('div', { class: 'muted', style: { padding: '6px 0', borderTop: '1px solid var(--line)' } }, h('strong', null, x.topic), `: said once (${x.kept}), not also as ${x.dropped}.`))));
}

function checkList(ctx, d) {
  const check = d.summary.value ? d.summary.value.toCheckInGame : [];
  if (!check.length) return null;
  return h('details', { open: !!ctx.state.checkOpen, ontoggle: e => { ctx.state.checkOpen = e.target.open; }, style: { marginTop: '12px' } },
    h('summary', null, `To check in game (${fmt(check.length)}): upgrades your wallet covers, with a requirement the game files do not show`),
    h('div', { style: { marginTop: '8px', fontSize: '12px' } },
      check.slice(0, CHECK_ROWS).map(e => h('div', { style: { padding: '4px 0', borderTop: '1px solid var(--line)' } },
        h('strong', null, e.name), ' ', h('span', { class: 'muted' }, costOf(e) != null ? `${fmt(costOf(e))} Coins · ` : null, clip(e.reason || e.text)))),
      check.length > CHECK_ROWS ? small(`and ${fmt(check.length - CHECK_ROWS)} more: `, link('upgrades')) : link('upgrades')));
}

function planCard(ctx, d) {
  const built = attempt(() => buildSessionPlan(d.inputs));
  if (built.error) return card(null, failed('The session plan', built.error));
  const plan = built.value;
  // ticks whose step is gone or changed mean nothing any more: forget them once the whole plan is known
  if (plan.complete) ctx.state.ticks = pruneTicks(plan, ctx.state.ticks);
  const total = plan.steps.length, done = tickCount(plan, ctx.state.ticks);
  let index = 0;
  const body = plan.phases.map(ph => [
    h('div', { style: PHASE_TITLE }, ph.title),
    ph.steps.map(s => stepRow(ctx, s, ++index)),
    ph.hints.map(x => h('div', { class: 'muted', style: { ...STEP_ROW, fontSize: '12px', paddingLeft: '52px' } }, h('span', { style: { flex: '1' } }, x.text), link(x.target))),
    ph.waiting.length ? h('div', { class: 'muted', style: { ...STEP_ROW, fontSize: '12px', paddingLeft: '52px' } }, `Still working out: ${ph.waiting.join(', ')}…`) : null,
  ]);
  const empty = !total && plan.complete;
  return card(null,
    h('div', { class: 'row', style: { marginBottom: '2px' } },
      h('strong', null, empty ? 'Nothing to do right now' : !plan.complete && !total ? 'Putting your session together…' : `${fmt(total)} ${total === 1 ? 'step' : 'steps'}, in this order`),
      total ? h('span', { class: 'muted' }, `${fmt(done)} of ${fmt(total)} ticked`) : null,
      h('span', { class: 'spacer' }),
      done ? h('button', { class: 'small', onclick: () => { ctx.state.ticks = {}; ctx.rerender(); } }, 'Clear ticks') : null),
    plan.context ? h('div', { class: 'muted', style: { fontSize: '12px' } }, 'From your history: ', plan.context.text, '. ', link(plan.context.target)) : null,
    empty ? h('p', { class: 'muted', style: { margin: '8px 0 0' } }, 'No purchase, switch, quest or move worth a step was found in this save.') : null,
    body,
    plan.savingFor.length ? h('div', { style: { marginTop: '14px', paddingTop: '10px', borderTop: '1px solid var(--line)' } },
      h('span', { style: { ...PHASE_TITLE, margin: '0' } }, 'Saving for'), ' ',
      plan.savingFor.map(s => h('div', { class: 'muted', style: { marginTop: '3px' } }, s.text, '. ', s.confidence ? [confBadge(s.confidence), ' '] : null, s.target ? link(s.target) : null))) : null,
    plan.errors.map(e => failed(upper(e.what), { message: e.message })),
    decisions(ctx, plan),
    checkList(ctx, d));
}

// ---------------------------------------------------------------------------------------------------------------
// 3. Close to done and overall progress (folded)
// ---------------------------------------------------------------------------------------------------------------

const ONE_LINE = { flex: '1', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
/** An entry with a bar: [tag] name, description (cut to one line, full text in the tooltip) and a number on the right. */
function goal({ tag, name, sub, value, max, right, kind = '' }) {
  return h('div', { style: { padding: '6px 0' } },
    h('div', { class: 'row', style: { flexWrap: 'nowrap' } },
      h('div', { style: ONE_LINE, title: sub || null }, badge(tag), ' ', h('strong', null, name), sub ? [' ', h('span', { class: 'muted' }, sub)] : null),
      right ? h('div', { class: 'num' }, right) : null),
    h('div', { style: { marginTop: '4px' } }, bar(value, max, kind)));
}
/** A row of the progress list: link | bar | owned / total. */
function meter(label, value, max, right, kind = '') {
  return h('div', { class: 'row', style: { flexWrap: 'nowrap', padding: '5px 0' } },
    h('div', { style: { flex: '0 0 150px' } }, label),
    h('div', { style: { flex: '1' } }, bar(value, max, kind)),
    h('div', { class: 'num', style: { flex: '0 0 92px' } }, right));
}

function nearlyCard(d) {
  const title = 'Quests and achievements above 80%';
  if (d.summary.error) return card(title, failed('Quests and achievements', d.summary.error));
  const sum = d.summary.value, stale = staleCheck(d);
  const all = sum.questsNearlyDone, quests = all.filter(q => !stale(q)), ach = sum.achievementsNearlyDone;
  const more = Math.max(0, quests.length - NEAR_ROWS) + Math.max(0, (sum.counts.achievements.nearlyDone ?? ach.length) - Math.min(ach.length, NEAR_ROWS));
  return card(title,
    quests.slice(0, NEAR_ROWS).map(q => goal({
      tag: SCOPE[q.scope] ?? 'Quest', name: q.scope === 'quest' ? q.name : q.text, sub: q.scope === 'quest' ? q.text : null,
      value: q.progress, max: q.goal, right: `${fmt(q.progress)} / ${fmt(q.goal)}`, kind: 'good',
    })),
    ach.slice(0, NEAR_ROWS).map(a => goal({
      tag: 'Achievement', name: a.name, sub: a.text, value: a.value, max: a.target, right: `${a.lowerBound ? '≥ ' : ''}${fmt(a.value)} / ${fmt(a.target)}`,
    })),
    !quests.length && !ach.length ? h('p', { class: 'muted', style: { margin: '0' } }, 'No quest or achievement with a counter in the save is above 80%.') : null,
    all.length > quests.length ? small('Daily / Weekly Quests from the save are past their reset time, so they are left out.') : null,
    h('div', { style: { marginTop: '8px' } }, more > 0 ? small(`and ${fmt(more)} more: `, link('quests')) : link('quests')));
}

function progressCard(d) {
  const rows = [], errors = [];
  const add = (label, target, owned, total) => {
    if (owned == null || total == null) return;
    rows.push(meter(link(target, label), owned, total, `${fmt(owned)} / ${fmt(total)}`, total > 0 && owned >= total ? 'good' : ''));
  };
  const c = d.summary.value?.counts;
  if (d.summary.error) errors.push(failed('Progress counters', d.summary.error));
  if (c) add('Upgrades', 'upgrades', c.upgrades.owned, c.upgrades.total);
  if (d.trees.value) {
    const t = d.trees.value;
    add('Tree: normal', 'ascension', t.normal.owned, t.normal.total);
    add('Tree: Ultra', 'ascension', t.ultra.owned, t.ultra.total);
    add('Tree: Astral', 'ascension', t.astral.owned, t.astral.total);
  } else {
    if (d.trees.error) errors.push(failed('Ascension tree split by tree', d.trees.error));
    if (c) add('Ascension tree', 'ascension', c.ascension.owned, c.ascension.total);
  }
  if (c) {
    add('Quests', 'quests', c.quests.claimed, c.quests.total);
    add('Achievements', 'quests', c.achievements.earned, c.achievements.total);
    add('Crafting (permanent)', 'crafting', c.crafting.permanent.crafted, c.crafting.permanent.total);
    add('Divinities', 'crafting', c.divinities.unlocked, c.divinities.total);
  }
  if (d.bestiary.error) errors.push(failed('Bestiary', d.bestiary.error));
  else if (d.bestiary.value) add('Bestiary: forms', 'world', d.bestiary.value.formsUnlocked, d.bestiary.value.forms);
  return card('Overall progress', rows, errors);
}

// ---------------------------------------------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------------------------------------------

export default {
  id: 'home', title: 'Start',
  render(ctx) {
    const d = compute(ctx);
    ctx.state.ticks ??= {};
    // the plan is rebuilt in place whenever another section arrives; a holder that left the page stops listening
    const holder = h('div');
    let drawn = false;
    const fill = () => {
      if (drawn && !holder.isConnected) return false;
      holder.replaceChildren(planCard(ctx, d));
      drawn = true;
      return true;
    };
    fill();
    if (SECTIONS.some(s => !d.inputs[s.key])) { d.listeners.add(fill); runSections(ctx, d); }
    return page(screenName('home'), 'Your next session as one list, in the order to do it. Each step links to the screen that holds the details.',
      holder,
      h('div', { class: 'row muted', style: { marginTop: '10px', fontSize: '12px' } }, 'Details:', DETAIL_SCREENS.map(id => link(id))),
      h('h2', null, 'Key numbers'),
      header(ctx, d),
      h('details', { open: !!ctx.state.moreOpen, ontoggle: e => { ctx.state.moreOpen = e.target.open; }, style: { marginTop: '18px' } },
        h('summary', null, 'Close to done and overall progress'),
        h('div', { style: { marginTop: '10px' } }, grid('c2', nearlyCard(d), progressCard(d)))));
  },
};
