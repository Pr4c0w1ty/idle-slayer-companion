// Quests and achievements: what to finish next.
// Presentation only: the plan comes from engine/questPlan.js, the lists and their caveats from state/progress.js.
import { h, page, card, grid, stat, badge, note, tabs, checkbox, numberInput, dataTable, select, bar, kv, row, spacer, empty, fmt } from './ui.js';
import { quests, achievements } from '../state/progress.js';
import { questPlan, formatDuration, DEFAULT_ASSUMPTIONS } from '../engine/questPlan.js';

// ------------------------------------------------------------------------------------------------------------------
// Small building blocks shared by the tabs

const STATE = {
  ready: ['ready to claim', 'good'], active: ['in progress', 'accent'], notStarted: ['not started', ''],
  locked: ['locked', 'bad'], claimed: ['claimed', 'good'],
};
const STATE_ORDER = ['ready', 'active', 'notStarted', 'locked', 'claimed'];
const REWARD_STATE = { owned: ['bought', 'good'], available: ['can buy', 'accent'], locked: ['locked', ''], never: ['locked', ''] };
const BUNDLE_STATE = { owned: ['bought', 'good'], available: ['can buy', 'accent'], locked: ['locked', 'bad'], never: ['locked, never bought', 'bad'] };
const TYPE_STATUS = {
  ok: ['counter confirmed', 'good'], unverified: ['counter unverified', 'warn'],
  failed: ['counter contradicts save, progress hidden', 'bad'], unmapped: ['no counter in save', ''],
};

const stateBadge = s => badge(...(STATE[s] ?? [s, '']));
const small = (text, cls = 'muted') => h('div', { class: cls, style: { fontSize: '12px' } }, text);
const when = unix => (unix == null ? '-' : new Date(unix * 1000).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }));

/** Duration in words: 5400 -> "1 h 30 min". */
function dur(sec) {
  if (sec == null || !Number.isFinite(sec)) return '-';
  const s = Math.max(0, Math.round(sec));
  const d = Math.floor(s / 86400), hh = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d} d ${hh} h`;
  if (hh) return `${hh} h ${m} min`;
  if (m) return `${m} min`;
  return `${s} s`;
}
const rel = (unix, now) => (unix == null ? '' : unix >= now ? `in ${dur(unix - now)}` : `${dur(now - unix)} ago`);

/** Bar with the numbers underneath. lower = the value is a lower bound. */
function progressCell(value, max, { lower = false, min = 120 } = {}) {
  const done = max > 0 && value >= max;
  return h('div', { style: { minWidth: `${min}px` } }, bar(value, max, done ? 'good' : ''),
    small(`${lower ? '≥ ' : ''}${fmt(value)} / ${fmt(max)}`, 'num muted'));
}

/** Collapsible section that remembers its state in ctx.state[key]. */
function fold(ctx, key, summary, body, openByDefault = false) {
  const el = h('details', { open: ctx.state[key] ?? openByDefault }, h('summary', null, summary), h('div', { style: { marginTop: '8px' } }, body));
  el.addEventListener('toggle', () => { ctx.state[key] = el.open; });
  return el;
}

/**
 * "Where to farm" line from the module's `where` list (dimensions / Bonus Stages in which the target spawns).
 * Skipped when the quest names a map itself: the target badge already says it.
 */
const WHERE_LIMIT = 6;
function whereLine(q) {
  const list = q.target?.map ? [] : q.where ?? [];
  if (!list.length) return null;
  const item = (w, i) => [i ? ', ' : null, h('span', { class: w.unlocked === false ? 'bad' : '' },
    w.name, w.kind === 'bonusStage' && !/bonus stage/i.test(w.name) ? ' (Bonus Stage)' : null, w.unlocked === false ? ' (locked)' : null)];
  return h('div', { class: 'muted', style: { fontSize: '12px', marginTop: '2px', whiteSpace: 'normal' } }, 'Where to farm: ',
    list.slice(0, WHERE_LIMIT).map(item), list.length > WHERE_LIMIT ? ` and ${list.length - WHERE_LIMIT} more` : null);
}
const whereText = q => (q.where ?? []).map(w => w.name).join(' ');
/** Hint about the exact enemy form the quest names, from the bought evolution upgrades. */
function formHint(q) {
  if (q.state === 'claimed' || !q.target?.enemy) return null;
  if (q.target.enemyUnlocked === false) return small('this enemy is not unlocked yet', 'bad');
  if (q.target.enemyActive === false) return small('a later evolution of this enemy spawns now', 'warn');
  return null;
}

const questCell = q => h('div', { style: { minWidth: '130px' } }, h('strong', null, q.name), small(q.text));
const targetText = q => [q.target.enemy?.name, q.target.enemyType?.name, q.target.map?.name, q.target.character?.name, q.type, whereText(q)].filter(Boolean).join(' ');
function targetCell(q) {
  const t = q.target, out = [];
  if (t.enemy) out.push(badge(`enemy: ${t.enemy.name}`, 'info'));
  if (t.enemyType) out.push(badge(`type: ${t.enemyType.name}`, 'info'));
  if (t.map) out.push(badge(`map: ${t.map.name}`, 'accent'));
  if (t.character) out.push(badge(`as ${t.character.name}`, 'warn'));
  return h('div', null,
    out.length ? h('div', { class: 'row', style: { gap: '4px' } }, out) : h('span', { class: 'muted' }, q.type ?? '-'),
    formHint(q), q.state === 'claimed' ? null : whereLine(q));
}
/** What the game charges for an upgrade now (discounts applied); the base cost when the module has no effective one. */
const costOf = u => u?.effectiveCost ?? u?.cost ?? null;
/** Quest reward: an upgrade. Its state is shown only for claimed quests (before that it is locked by definition). */
function rewardCell(q, withCost = true) {
  if (!q.reward) return h('span', { class: 'muted' }, '-');
  return h('div', null, q.reward.name, q.state === 'claimed' ? [' ', badge(...(REWARD_STATE[q.reward.state] ?? [q.reward.state, '']))] : null,
    withCost && costOf(q.reward) != null && q.state !== 'claimed' ? small(`cost ${fmt(costOf(q.reward))}`) : null);
}

const COL = {
  quest: { key: 'name', title: 'Quest', value: q => `${q.name} ${q.text}`, render: questCell },
  target: { key: 'target', title: 'Target', value: targetText, render: targetCell },
  progress: { key: 'ratio', title: 'Progress', num: true, render: q => progressCell(q.progress, q.goal, { min: 84 }) },
  left: { key: 'left', title: 'Left', num: true, value: q => Math.max(q.goal - q.progress, 0), render: q => fmt(Math.max(q.goal - q.progress, 0)) },
  goal: { key: 'goal', title: 'Goal', num: true },
  bundle: { key: 'bundle', title: 'Bundle', value: q => q.bundle?.name ?? '' },
  why: { key: 'lockedBy', title: 'Locked by', value: q => q.lockedBy ?? '' },
  state: { key: 'state', title: 'State', value: q => STATE_ORDER.indexOf(q.state), render: q => stateBadge(q.state) },
  tier: { key: 'tier', title: 'Tier', num: true },
  reward: { key: 'reward', title: 'Reward (Upgrade)', value: q => q.reward?.name ?? '', render: q => rewardCell(q) },
  rewardCost: { key: 'rewardCost', title: 'Reward cost', num: true, value: q => costOf(q.reward),
    render: q => (costOf(q.reward) != null ? h('span', { class: q.reward.costCovered === false ? 'bad' : '' }, fmt(costOf(q.reward))) : '-') },
};

// ------------------------------------------------------------------------------------------------------------------
// Tab: Plan (engine/questPlan.js)

const MODE = { ready: ['claim', 'good'], craft: ['crafting menu', 'accent'], rune: ['Temporal Rune', 'accent'], active: ['play', 'info'], offline: ['game closed', ''], unknown: ['no estimate', ''] };
const TIME_CONF = { code: ['exact', 'good'], model: ['estimate', 'info'], rough: ['rough estimate', 'warn'], unknown: ['no estimate', ''] };
const SPLITTER = { keepOn: ['keep it on', 'good'], switchOn: ['switch it on', 'accent'], switchOnNeedsUsp: ['worth it, but needs USP', 'warn'], switchOff: ['switch it off', 'warn'], leaveOff: ['leave it off', ''] };
const ROUTE_TITLE = { craft: 'Crafting menu', rune: 'Temporal Rune', active: 'Play', offline: 'Game closed' };
const wrap = { whiteSpace: 'normal' };
const para = (label, text, cls = '') => (text ? h('div', { class: cls, style: { marginTop: '4px', ...wrap } }, label ? h('span', { class: 'muted' }, `${label} `) : null, text) : null);
const cols = (...items) => h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '14px' } }, items);

/** Assumptions the player changed on this screen (only those, so an untouched screen asks for the default plan). */
function planAssumptions(state) {
  const a = {};
  if (state.qpRunes === false) a.useTemporalRunes = false;
  if (state.qpFocused === false) a.focused = false;
  if (Number.isFinite(state.qpOfflineCost) && state.qpOfflineCost > 0 && state.qpOfflineCost !== DEFAULT_ASSUMPTIONS.offlineHourCost) a.offlineHourCost = state.qpOfflineCost;
  if (Number.isFinite(state.qpQuickMinutes) && state.qpQuickMinutes >= 0 && state.qpQuickMinutes * 60 !== DEFAULT_ASSUMPTIONS.quickWinSeconds) a.quickWinSeconds = state.qpQuickMinutes * 60;
  return Object.keys(a).length ? a : undefined;
}

/** "about 3 h of play", "19 crafts", "about 10 h with the game closed". */
function timeText(n) {
  if (n.mode === 'ready') return 'now';
  if (n.mode === 'craft') return n.coveredBy || !n.crafts ? 'no extra work' : `${fmt(n.crafts)} ${n.crafts === 1 ? 'craft' : 'crafts'}`;
  if (n.mode === 'rune') return `${fmt(n.runes)} Temporal Rune${n.runes === 1 ? '' : 's'}`;
  if (n.mode === 'offline') return `about ${formatDuration(n.offlineSeconds)} with the game closed`;
  return n.etaSeconds != null ? `about ${formatDuration(n.etaSeconds)} of play` : 'no estimate';
}
const confBadge = c => { const [text, kind] = TIME_CONF[c] ?? TIME_CONF.unknown; return badge(text, kind); };

/** One step of the "do these next" list. q = the full quest record of the same quest. */
function stepCard(ctx, P, n, i, q) {
  const details = h('div', null,
    para('How:', n.how),
    n.unlocks.length ? para('Unlocks:', n.unlocks.join('. ')) : null,
    q?.value?.details?.length ? para('In detail:', q.value.details.join(' ')) : null,
    para('Why here:', n.reason),
    q?.offlineNote ? para('', q.offlineNote, 'muted') : null,
    para('Time:', `${P.confidence[n.confidence] ?? ''}${q?.basis ? ` Basis: ${q.basis}.` : ''}`, 'muted'),
    q?.notes?.length ? para('', q.notes.join(' '), 'muted') : null);
  return h('section', { class: 'card', style: { marginBottom: '10px' } },
    h('div', { class: 'row', style: { alignItems: 'baseline', gap: '8px' } },
      h('span', { class: 'accent', style: { fontSize: '17px', fontWeight: '650', minWidth: '20px' } }, `${i + 1}.`),
      h('strong', { style: { fontSize: '15px' } }, n.name),
      n.scope === 'event' ? badge('event', 'warn') : null,
      spacer(), h('span', { style: { fontWeight: '600' } }, timeText(n)), confBadge(n.confidence)),
    h('div', { style: { marginTop: '2px', ...wrap } }, h('span', { class: 'accent' }, n.where), h('span', { class: 'muted' }, `  ·  ${n.text} ${fmt(n.progress)} / ${fmt(n.goal)}`)),
    para('Gives:', n.valueText),
    para('Same trip:', n.route),
    para('Helper:', n.helper),
    n.warnings.map(w => para('', w, 'warn')),
    h('div', { style: { marginTop: '8px' } }, fold(ctx, `qpStep_${n.questId}`, 'How, and why this place in the list', details)));
}

function routeCard(r) {
  // (the counters that tick along anywhere are named in the sentence; the rows are the quests the place is chosen for)
  return card(r.mode === 'craft' ? ROUTE_TITLE.craft : `${ROUTE_TITLE[r.mode] ?? r.mode}: ${r.where}`,
    h('div', { style: wrap }, r.text),
    r.mode === 'craft' || r.mode === 'rune' ? null : h('div', { style: { marginTop: '8px' } }, r.quests.map(m => h('div', { class: 'row', style: { gap: '8px', padding: '2px 0' } },
      h('span', { style: wrap }, m.name), spacer(), h('span', { class: 'num muted' }, formatDuration(m.seconds))))));
}

function splitterCard(S) {
  if (!S) return null;
  const [text, kind] = SPLITTER[S.verdict] ?? [S.verdict, ''];
  return card('Enemy Splitter',
    row(badge(S.active ? 'on now' : 'off now', S.active ? 'good' : ''), badge(`advice: ${text}`, kind), badge(`reserves ${fmt(S.uspCost)} USP`, 'info')),
    h('div', { style: { marginTop: '8px', ...wrap } }, S.text),
    h('div', { class: 'muted', style: { marginTop: '8px', fontSize: '12px', ...wrap } }, 'It doubles kill-quest progress in play and does nothing for: ', S.doesNothingFor.join(' ')),
    S.unaffected.length ? h('div', { class: 'muted', style: { marginTop: '4px', fontSize: '12px', ...wrap } }, 'Open kill quests it does not help now: ', S.unaffected.map(u => `${u.name} (${u.why})`).join('; '), '.') : null,
    h('div', { class: 'muted', style: { marginTop: '4px', fontSize: '12px', ...wrap } }, 'It is an Upgrade of Time: in the game it is switched in the Stones of Time panel, and it costs no Divinity Points. What its USP do in your stones: ', h('a', { href: '#stones' }, 'Stones of Time'), '.'));
}

function helpersCard(ctx, H) {
  const KIND = { perKill: 'kill quests', giants: 'Giant quests', boxes: 'box quests', collectables: 'pick-up quests', offline: 'offline progress', rage: 'Rage Mode uses' };
  return card('Kill progress and craftable helpers',
    h('div', { style: wrap }, H.perKill.text),
    H.bestCrafts.length ? para('Best use of your stock for kill quests:', `${H.bestCrafts.map(b => `${b.name} x${fmt(b.crafts)}`).join(', ')}.`) : null,
    h('div', { style: { marginTop: '10px' } }, fold(ctx, 'qpHelpers', `Every helper you can craft (${H.items.length})`, h('div', null,
      dataTable([
        { key: 'name', title: 'Item', render: i => h('div', { style: { minWidth: '130px' } }, h('strong', null, i.name), small(i.costText)) },
        { key: 'kind', title: 'Helps', value: i => KIND[i.kind] ?? i.kind },
        { key: 'text', title: 'What one craft does', render: i => h('div', { style: { minWidth: '220px', ...wrap } }, i.text) },
        { key: 'crafts', title: 'Can craft now', num: true, render: i => h('div', null, fmt(i.crafts), i.limitedBy ? small(`limit: ${i.limitedBy}`) : null) },
        { key: 'helps', title: 'Open quests', num: true, value: i => i.helps.length, render: i => fmt(i.helps.length) },
      ], H.items, { ctx, stateKey: 'tQpHelpers', limit: 30, emptyText: 'No quest helper is unlocked.' }),
      small(`${H.stockNote} Temporary items last x${fmt(H.durationFactor)} as long for you${H.durationSources.length ? ` (${H.durationSources.map(s => s.name).join(', ')})` : ''}.`)))));
}

function allQuestsTable(ctx, P) {
  const STATE_Q = { ready: ['ready to claim', 'good'], doable: ['can do now', 'accent'], blocked: ['blocked', 'bad'] };
  const order = { ready: 0, doable: 1, blocked: 2 };
  const seconds = (q, key) => (q.state === 'ready' ? 0 : q.chosen[key]);
  return dataTable([
    { key: 'name', title: 'Quest', value: q => `${q.name} ${q.text}`, render: q => h('div', { style: { minWidth: '150px' } }, h('strong', null, q.name), q.scope === 'event' ? [' ', badge('event', 'warn')] : null, small(`${q.text} ${fmt(q.progress)} / ${fmt(q.goal)}`)) },
    { key: 'state', title: 'State', value: q => order[q.state], render: q => badge(...(STATE_Q[q.state] ?? [q.state, ''])) },
    { key: 'how', title: 'Where / what stands in the way', value: q => q.how, render: q => h('div', { style: { minWidth: '240px', ...wrap } },
      q.state === 'blocked' ? q.blockedBy.map(b => h('div', { class: 'muted' }, b.text)) : [badge(...(MODE[q.chosen.mode] ?? MODE.unknown)), ' ', q.chosen.mode === 'unknown' ? h('span', { class: 'muted' }, 'no rate in the model') : q.chosen.where],
      q.warnings.map(w => h('div', { class: 'warn', style: { fontSize: '12px' } }, w))) },
    { key: 'play', title: 'In play', num: true, value: q => seconds(q, 'activeSeconds'), render: q => (q.chosen.mode === 'craft' ? `${fmt(q.chosen.crafts)} crafts` : seconds(q, 'activeSeconds') != null ? formatDuration(seconds(q, 'activeSeconds')) : '-') },
    { key: 'offline', title: 'Game closed', num: true, value: q => seconds(q, 'offlineSeconds'), render: q => (seconds(q, 'offlineSeconds') != null && q.chosen.mode !== 'craft' ? formatDuration(seconds(q, 'offlineSeconds')) : '-') },
    { key: 'gives', title: 'Gives', value: q => q.value.text, render: q => h('div', { style: { minWidth: '220px', ...wrap } }, q.value.text, q.leadsTo ? small(`Leads to "${q.leadsTo.name}" (${q.leadsTo.short}).`) : null) },
    { key: 'worth', title: 'Worth', num: true, value: q => q.worth, render: q => (q.worth > 0 ? `${fmt(q.worth * 100)}%` : '-') },
  ], P.quests, { ctx, stateKey: 'tQpAll', search: true, limit: 60, sort: { key: 'state', dir: 'asc' }, emptyText: 'No open quests.' });
}

function planTab(ctx) {
  // the plan depends on the time only through which events run: one value per hour keeps the engine's cache warm
  const now = Math.floor(Date.now() / 3600000) * 3600;
  const P = questPlan(ctx.game, ctx.save, { now, assumptions: planAssumptions(ctx.state) });
  const byId = new Map(P.quests.map(q => [q.id, q])), c = P.counts;
  const shown = ctx.state.qpAllRoutes ? P.routes : [...P.routes.filter(r => r.mode === 'craft' || r.mode === 'rune'), ...P.routes.filter(r => r.mode === 'active').slice(0, 3), ...P.routes.filter(r => r.mode === 'offline').slice(0, 2)];
  const ev = c.events.filter(e => e.open > 0);
  const riders = P.routes.find(r => r.mode === 'active')?.riders ?? [];
  return h('div', null,
    h('p', { class: 'muted', style: { margin: '0 0 12px', maxWidth: '100ch' } },
      `${fmt(c.open)} open quests: ${fmt(c.ready + c.doable)} you can work on now, ${fmt(c.blocked)} blocked behind a bundle, an evolution or an event tier.`,
      ev.map(e => ` Event "${e.name}" ends in ${formatDuration(e.secondsLeft)} (${fmt(e.open)} open).`)),
    h('h2', { style: { marginTop: '6px' } }, 'Do these next'),
    P.next.length ? P.next.map((n, i) => stepCard(ctx, P, n, i, byId.get(n.questId))) : empty('No open quest can be worked on right now.'),
    small('Order: quests ready to claim, then quick wins, then the best reward per hour of effort. Coin prices of the rewards are in "How".'),

    h('h2', null, 'What advances together'),
    riders.length ? h('p', { class: 'muted', style: { margin: '0 0 10px', maxWidth: '100ch' } }, `Wherever you play, these tick along: ${riders.map(m => `${m.name} (${formatDuration(m.seconds)})`).join(', ')}.`) : null,
    cols(shown.map(routeCard)),
    P.routes.length > shown.length || ctx.state.qpAllRoutes ? h('div', { style: { marginTop: '8px' } }, checkbox(ctx, 'qpAllRoutes', `Show every route (${P.routes.length})`)) : null,

    h('h2', null, 'Helpers'),
    cols(splitterCard(P.helpers.enemySplitter), helpersCard(ctx, P.helpers)),

    h('h2', null, 'Everything else'),
    card(null,
      fold(ctx, 'qpAll', `All open quests with times and rewards (${P.quests.length})`, allQuestsTable(ctx, P)),
      h('div', { style: { height: '10px' } }),
      fold(ctx, 'qpAssume', 'How this is worked out, and what you can change', h('div', null,
        h('div', { class: 'row', style: { gap: '18px', marginBottom: '8px' } },
          checkbox(ctx, 'qpRunes', 'Count Temporal Runes I can craft', DEFAULT_ASSUMPTIONS.useTemporalRunes),
          checkbox(ctx, 'qpFocused', 'I use every cooldown while on a quest', DEFAULT_ASSUMPTIONS.focused),
          numberInput(ctx, 'qpOfflineCost', { label: 'Cost of an offline hour, in play hours', fallback: DEFAULT_ASSUMPTIONS.offlineHourCost, min: 0.01, max: 10, step: 0.05, width: 70 }),
          numberInput(ctx, 'qpQuickMinutes', { label: 'Quick win, minutes', fallback: DEFAULT_ASSUMPTIONS.quickWinSeconds / 60, min: 0, max: 600, step: 5, width: 70 })),
        kv(Object.entries(P.assumptions).map(([k, v]) => [h('span', { class: 'muted' }, k), h('span', { style: wrap }, `${v === null ? 'from your income' : typeof v === 'object' ? JSON.stringify(v) : String(v)}: ${P.assumptionInfo[k] ?? ''}`)])),
        h('h3', { style: { marginTop: '14px' } }, 'Rules read from the game code'),
        P.rules.map(r => h('div', { style: { margin: '4px 0', ...wrap } }, badge('code', 'good'), ' ', r.text)),
        h('h3', { style: { marginTop: '14px' } }, 'Notes'),
        P.notes.map(t => h('div', { class: 'muted', style: { margin: '4px 0', ...wrap } }, t))))));
}

// ------------------------------------------------------------------------------------------------------------------
// Tab: Quests

function questsTab(ctx, Q) {
  const perBundle = new Map();
  for (const q of Q.regular) {
    const k = q.bundle?.id ?? '';
    const e = perBundle.get(k) ?? { ready: 0, active: 0, notStarted: 0, locked: 0, claimed: 0 };
    e[q.state]++; perBundle.set(k, e);
  }
  const bundleRows = Q.bundles.map(b => ({ ...b, ...(perBundle.get(b.id) ?? {}), ratio: b.quests ? b.claimed / b.quests : 0 }));
  const picker = select(ctx, 'bundle', [{ value: '', label: 'All bundles' },
    ...Q.bundles.map(b => ({ value: b.id, label: `${b.name} (${b.claimed}/${b.quests})` }))], { label: 'Bundle' });
  const picked = Q.bundles.find(b => b.id === ctx.state.bundle) ?? null;
  const list = picked ? Q.regular.filter(q => q.bundle?.id === picked.id) : Q.regular;
  const of = s => list.filter(q => q.state === s);
  const ready = of('ready'), active = of('active'), notStarted = of('notStarted'), locked = of('locked'), claimed = of('claimed');
  const unbought = claimed.filter(q => q.reward && q.reward.state !== 'owned');
  const c = Q.counts.regular;

  const bundleTable = dataTable([
    { key: 'name', title: 'Bundle', render: b => h('span', { class: b.id === ctx.state.bundle ? 'accent' : '' }, b.name) },
    { key: 'state', title: 'Bundle state', render: b => h('div', null, badge(...(BUNDLE_STATE[b.state] ?? [b.state, ''])),
      b.state === 'available' && !b.affordable ? small('not enough Coins', 'bad') : null) },
    { key: 'cost', title: 'Base cost', num: true, render: b => (b.cost != null ? fmt(b.cost) : '-') },
    { key: 'ratio', title: 'Claimed', num: true, render: b => progressCell(b.claimed, b.quests, { min: 90 }) },
    { key: 'active', title: 'In progress', num: true, value: b => (b.active ?? 0) + (b.ready ?? 0), render: b => fmt((b.active ?? 0) + (b.ready ?? 0)) },
    { key: 'notStarted', title: 'Not started', num: true, value: b => b.notStarted ?? 0, render: b => fmt(b.notStarted ?? 0) },
    { key: 'locked', title: 'Locked', num: true, value: b => b.locked ?? 0, render: b => fmt(b.locked ?? 0) },
  ], bundleRows, {
    ctx, stateKey: 'tBundles', limit: 100, emptyText: 'No quest bundles in the game data.',
    onRow: b => { ctx.state.bundle = ctx.state.bundle === b.id ? '' : b.id; ctx.rerender(); },
  });

  return h('div', null,
    grid('c4',
      stat('Claimed', `${c.claimed} / ${c.total}`, bar(c.claimed, c.total, 'good')),
      stat('Ready to claim', fmt(c.ready), c.ready ? 'Goal reached, the reward is waiting in the game.' : 'Nothing is waiting to be claimed.'),
      stat('In progress', fmt(c.active), `${fmt(c.notStarted)} available, not started`),
      stat('Locked', fmt(c.locked), 'Quest bundle not bought yet.')),
    h('div', { class: 'row', style: { margin: '14px 0 0' } }, picker,
      picked ? h('button', { onclick: () => { ctx.state.bundle = ''; ctx.rerender(); } }, 'Show all') : null,
      picked ? h('span', { class: 'muted' }, `Bundle "${picked.name}": ${picked.claimed} of ${picked.quests} claimed.`) : null),

    ready.length ? [
      h('h2', null, `Ready to claim (${ready.length})`),
      dataTable([COL.quest, COL.target, COL.bundle, COL.reward], ready, { ctx, stateKey: 'tReady' }),
    ] : null,

    h('h2', null, `In progress (${active.length})`),
    dataTable([COL.quest, COL.target, COL.progress, COL.left, COL.bundle, COL.reward], active, {
      ctx, stateKey: 'tActive', sort: { key: 'ratio', dir: 'desc' }, search: active.length > 12,
      emptyText: picked ? 'No quests in progress in this bundle.' : 'No quests in progress.',
    }),

    h('h2', null, `Not started (${notStarted.length})`),
    dataTable([COL.quest, COL.target, COL.goal, COL.bundle, COL.reward], notStarted, {
      ctx, stateKey: 'tNotStarted', sort: { key: 'goal', dir: 'asc' }, search: notStarted.length > 12,
      emptyText: 'No available quests waiting to be started.',
    }),
    note('A quest with no progress has no entry in the save yet, so "not started" can also mean the quest has not shown up in the game yet. '
      + 'A quest rewards you by unlocking an upgrade that you still have to buy with Coins (the cost shown is what the game charges now, with your discounts). '
      + '"Where to farm" lists the dimensions in which the target enemy, or any form of its evolution chain, spawns: which form you meet depends on the evolutions you have bought.'),

    h('h2', null, 'Quest bundles'),
    h('p', { class: 'muted', style: { margin: '0 0 8px' } }, 'Click a bundle to narrow the lists above and below to its quests. The bundle cost shown is the base cost in Coins; your discounts are not applied to it here.'),
    bundleTable,

    h('h2', null, 'Other'),
    card(null,
      fold(ctx, 'openLocked', `Locked (${locked.length})`,
        dataTable([COL.quest, COL.target, COL.goal, COL.why, COL.reward], locked, { ctx, stateKey: 'tLocked', search: locked.length > 12, emptyText: 'No locked quests.' })),
      h('div', { style: { height: '10px' } }),
      fold(ctx, 'openUnbought', `Claimed, reward not bought yet (${unbought.length})`,
        dataTable([COL.quest, COL.bundle, COL.reward, COL.rewardCost], unbought, { ctx, stateKey: 'tUnbought', sort: { key: 'rewardCost', dir: 'asc' }, search: unbought.length > 12, emptyText: 'Every reward of a claimed quest is bought.' })),
      h('div', { style: { height: '10px' } }),
      fold(ctx, 'openClaimed', `Claimed (${claimed.length})`,
        dataTable([COL.quest, COL.target, COL.bundle, COL.reward], claimed, { ctx, stateKey: 'tClaimed', search: true, limit: 50, emptyText: 'No claimed quests.' }))));
}

// ------------------------------------------------------------------------------------------------------------------
// Tab: Daily and weekly quests, event quests

function timedCard(title, T, now) {
  const stale = T.nextResetUnix != null && T.nextResetUnix <= now;
  const order = [...T.items].sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || b.ratio - a.ratio);
  return card(title,
    row(h('strong', null, `${T.claimed} / ${T.items.length} claimed`), T.open ? badge(`${T.open} open`, 'accent') : badge('set done', 'good'),
      stale ? badge('save is from before the reset', 'warn') : null),
    stale ? note('The assumed reset time has passed and the save is older: the game will roll a new set when it starts, so this list is out of date.', 'warn') : null,
    T.items.length
      ? h('div', { style: { margin: '10px 0' } }, order.map(q => h('div', { style: { padding: '8px 0', borderTop: '1px solid var(--line)' } },
        h('div', { class: 'row' }, h('strong', null, q.title ?? q.name), spacer(), stateBadge(q.state)),
        small(q.text), formHint(q), q.state === 'claimed' ? null : whereLine(q),
        q.requires?.length ? small(`requires: ${q.requires.join(', ')}`) : null,
        h('div', { style: { marginTop: '5px' } }, progressCell(q.progress, q.goal, { min: 0 })))))
      : empty('No rolled quests in the save.'),
    kv([
      ['Rolled', when(T.rolledAtUnix)],
      ['Next reset', T.nextResetUnix != null ? `${when(T.nextResetUnix)} (${rel(T.nextResetUnix, now)}), assuming a full period after the roll` : 'unknown'],
      ['Completed in total', T.completedTotal != null ? fmt(T.completedTotal) : '-'],
      ['Pool in the game data', `${fmt(T.poolSize)} quests`],
    ]));
}

function eventQuestTable(ctx, ev, key) {
  const rows = [...ev.quests].sort((a, b) => a.tier - b.tier || STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || b.ratio - a.ratio);
  return dataTable([COL.tier, COL.quest, COL.target, COL.progress, COL.state, COL.reward], rows, { ctx, stateKey: key, limit: 60, emptyText: 'This event has no quests in the game data.' });
}
const medalText = ev => (ev.medalTier == null ? 'not in the game data' : `tier ${ev.medalTier} (value from the save)`);

function timedTab(ctx, Q, now) {
  const active = Q.events.filter(e => e.active), past = Q.events.filter(e => !e.active && e.quests.length);
  const claimedOf = ev => ev.quests.filter(q => q.state === 'claimed').length;
  return h('div', null,
    grid('c2', timedCard('Daily Quests', Q.daily, now), timedCard('Weekly Quests', Q.weekly, now)),
    note('The save only holds entries for the daily and weekly quests that are currently rolled. A quest with zero progress may have no entry yet, and then it is missing here.'),

    h('h2', null, `Active events (${active.length})`),
    active.length ? active.map(ev => card(ev.name,
      kv([
        ['Ends', `${when(ev.endsUnix)} (${rel(ev.endsUnix, now)})`],
        ['Map', ev.map?.name ?? '-'],
        ev.edition != null ? ['Edition', String(ev.edition)] : null,
        ['Medal', medalText(ev)],
        ['Quests', `${claimedOf(ev)} / ${ev.quests.length} claimed`],
      ]),
      h('div', { style: { margin: '10px 0 0' } }, bar(claimedOf(ev), ev.quests.length, 'good')),
      h('div', { style: { marginTop: '12px' } }, eventQuestTable(ctx, ev, `tEvent_${ev.key ?? ev.name}`))))
      : empty('No quest event is active right now (by the dates in the save).'),

    h('h2', null, 'All events'),
    dataTable([
      { key: 'name', title: 'Event' },
      { key: 'map', title: 'Map', value: e => e.map?.name ?? '' },
      { key: 'active', title: 'State', value: e => (e.active ? 0 : 1), render: e => (e.active ? badge(`active until ${when(e.endsUnix)}`, 'good') : e.endsUnix != null ? badge(`ended ${when(e.endsUnix)}`) : badge('not active')) },
      { key: 'quests', title: 'Quests claimed', num: true, value: e => (e.quests.length ? claimedOf(e) / e.quests.length : -1), render: e => (e.quests.length ? `${claimedOf(e)} / ${e.quests.length}` : h('span', { class: 'muted' }, 'none in the data')) },
      { key: 'medalTier', title: 'Medal (from save)', num: true, render: e => (e.medalTier == null ? '-' : fmt(e.medalTier)) },
    ], Q.events, { ctx, stateKey: 'tEvents', limit: 60, emptyText: 'No events in the game data.' }),

    past.length ? [
      h('h2', null, 'Quests of inactive events'),
      card(null, past.map((ev, i) => [i ? h('div', { style: { height: '10px' } }) : null,
        fold(ctx, `openEvent_${ev.key ?? ev.name}`, `${ev.name}: ${claimedOf(ev)} / ${ev.quests.length} claimed`, eventQuestTable(ctx, ev, `tEvent_${ev.key ?? ev.name}`))])),
    ] : null);
}

// ------------------------------------------------------------------------------------------------------------------
// Tab: Achievements

function achievementsTab(ctx, A) {
  const typeOf = new Map(A.byType.map(t => [t.type, t]));
  const label = a => typeOf.get(a.type)?.label ?? a.typeName;
  const achCell = a => h('div', { style: { minWidth: '180px' } }, h('strong', null, a.name), small(a.text));

  /** Progress of one achievement, with the caveat when the counter is a lower bound or missing. */
  function progressOf(a) {
    if (a.earned) return badge('earned', 'good');
    if (a.progress) {
      return h('div', null, progressCell(a.progress.value, a.progress.target, { lower: a.progress.lowerBound }),
        a.progress.lowerBound ? h('div', { class: 'warn', style: { fontSize: '12px', whiteSpace: 'normal' } }, 'lower bound: the save has the current value, the game counts the record') : null);
    }
    const st = typeOf.get(a.type)?.status ?? 'unmapped';
    return h('span', { class: 'muted', style: { whiteSpace: 'normal' } }, st === 'failed' ? 'progress unknown: the counter in the save contradicts the earned achievements' : 'progress unknown: no counter in the save');
  }
  const leftOf = a => (a.progress ? Math.max(a.progress.target - a.progress.value, 0) : null);

  const unearned = A.items.filter(a => !a.earned);
  const near = unearned.filter(a => a.progress).sort((a, b) => b.progress.ratio - a.progress.ratio);
  const unknown = unearned.filter(a => !a.progress);

  const typeOpts = [{ value: '', label: 'All types' },
    ...[...A.byType].sort((a, b) => (b.total - b.earned) - (a.total - a.earned) || a.label.localeCompare(b.label, 'en'))
      .map(t => ({ value: String(t.type), label: `${t.label} (${t.earned}/${t.total})` }))];
  const typePicker = select(ctx, 'achType', typeOpts, { label: 'Type' });
  const earnedPicker = select(ctx, 'achEarned', [{ value: 'all', label: 'All' }, { value: 'no', label: 'Not earned' }, { value: 'yes', label: 'Earned' }], { label: 'State' });
  const rank = a => (a.earned ? 2 : a.progress ? 0 : 1);
  const rows = A.items
    .filter(a => (!ctx.state.achType || String(a.type) === String(ctx.state.achType))
      && (ctx.state.achEarned === 'no' ? !a.earned : ctx.state.achEarned === 'yes' ? a.earned : true))
    .sort((a, b) => rank(a) - rank(b) || (b.progress?.ratio ?? 0) - (a.progress?.ratio ?? 0) || a.name.localeCompare(b.name, 'en'));

  return h('div', null,
    grid('c4',
      stat('Earned', `${A.earned} / ${A.total}`, bar(A.earned, A.total, 'good')),
      stat('Still to earn', fmt(unearned.length)),
      stat('With known progress', fmt(near.length), `${fmt(near.filter(a => a.progress.lowerBound).length)} of them are lower bounds`),
      stat('No counter in the save', fmt(unknown.length), 'Progress cannot be read from the file.')),

    h('h2', null, 'Almost earned'),
    dataTable([
      { key: 'name', title: 'Achievement', value: a => `${a.name} ${a.text}`, render: achCell },
      { key: 'type', title: 'Type', value: label },
      { key: 'ratio', title: 'Progress', num: true, value: a => a.progress.ratio, render: progressOf },
      { key: 'left', title: 'Missing', num: true, value: leftOf, render: a => `${a.progress.lowerBound ? '≤ ' : ''}${fmt(leftOf(a))}` },
    ], near, { ctx, stateKey: 'tNear', limit: 10, sort: { key: 'ratio', dir: 'desc' }, emptyText: 'No unearned achievements with known progress.' }),
    note('Progress is shown only for types whose counter in the save does not contradict the earned achievements. "≥" and "≤" mark a lower bound: '
      + 'the save holds the current value (for example an Equipment level after an ascension) while the game counts the record, so real progress may be higher.'),

    h('h2', null, 'All achievements'),
    h('div', { class: 'row', style: { marginBottom: '8px' } }, typePicker, earnedPicker),
    dataTable([
      { key: 'name', title: 'Achievement', value: a => `${a.name} ${a.text}`, render: achCell },
      { key: 'type', title: 'Type', value: label },
      { key: 'earned', title: 'State', value: a => (a.earned ? 1 : 0), render: a => (a.earned ? badge('earned', 'good') : badge('not earned', 'warn')) },
      { key: 'ratio', title: 'Progress', num: true, value: a => (a.earned ? 1 : a.progress ? a.progress.ratio : null), render: a => (a.earned ? h('span', { class: 'muted' }, '-') : progressOf(a)) },
    ], rows, { ctx, stateKey: 'tAll', search: true, limit: 100, emptyText: 'No achievements match these filters.' }),

    h('h2', null, 'Where progress comes from'),
    card(null, fold(ctx, 'openTypes', `Achievement types and their counters in the save (${A.byType.length})`,
      dataTable([
        { key: 'label', title: 'Type' },
        { key: 'earned', title: 'Earned', num: true, value: t => (t.total ? t.earned / t.total : 0), render: t => `${t.earned} / ${t.total}` },
        { key: 'counter', title: 'Counter now', num: true, render: t => (t.counter != null ? fmt(t.counter) : '-') },
        { key: 'source', title: 'Counter source', value: t => t.source ?? '', render: t => (t.source ? h('span', { class: 'muted' }, t.source) : '-') },
        { key: 'status', title: 'Confidence', render: t => h('div', { class: 'row', style: { gap: '4px' } }, badge(...(TYPE_STATUS[t.status] ?? [t.status, ''])), t.lowerBound && t.status !== 'unmapped' ? badge('lower bound', 'warn') : null) },
      ], A.byType, { ctx, stateKey: 'tTypes', limit: 100, search: true }))));
}

// ------------------------------------------------------------------------------------------------------------------

export default {
  id: 'quests', title: 'Quests & achievements',
  render(ctx) {
    const now = Date.now() / 1000;
    const Q = quests(ctx.game, ctx.save, { now }), A = achievements(ctx.game, ctx.save);
    return page('Quests & achievements',
      'Which quests to do first, where, and what each one gives. The full lists, the daily and weekly set and the achievements are on the other tabs.',
      // (a new state key, so the plan is the first thing shown even where an older tab choice was remembered)
      tabs(ctx, 'questTab', [
        { id: 'plan', title: 'Plan', render: () => planTab(ctx) },
        { id: 'quests', title: `Quests (${Q.counts.regular.total - Q.counts.regular.claimed} open)`, render: () => questsTab(ctx, Q) },
        { id: 'timed', title: 'Daily and weekly', render: () => timedTab(ctx, Q, now) },
        { id: 'achievements', title: 'Achievements', render: () => achievementsTab(ctx, A) },
      ]));
  },
};
