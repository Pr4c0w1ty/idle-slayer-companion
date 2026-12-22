// "Upgrades" view: what can be bought, what is missing and why, plus Equipment.
// Presentation only: everything shown comes from state/progress.js (states, requirements, costs, notes); no game formulas.
import { h, page, card, grid, stat, badge, note, tabs, select, checkbox, dataTable, bar, kv, row, empty, fmt } from './ui.js';
import { upgrades, groupUpgradesByFamily, EFFECT_FAMILIES, equipment, overview } from '../state/progress.js';

const STATES = {
  owned: { label: 'Owned', kind: 'good', hint: 'bought in this ascension' },
  available: { label: 'Ready to buy', kind: 'accent', hint: 'all requirements met' },
  locked: { label: 'Locked', kind: 'warn', hint: 'seen in earlier ascensions, something is missing now' },
  never: { label: 'Never obtained', kind: '', hint: 'something is missing and it has never been in your save' },
};
/** Requirement kinds (Requirement.kind) as shown to the player; game terms stay as in the game. */
const KINDS = {
  quest: 'Quest to claim', equipment: 'Equipment level', upgrade: 'Another upgrade', ascension: 'Ascension Upgrade',
  bestiary: 'Bestiary (Mastery)', craft: 'Crafting', perfectChest: 'Perfect Chest Hunt', casino: 'Slayers Lounge',
  inMap: 'Found in a dimension', boss: 'Boss', npc: 'NPC', paid: 'Shop', story: 'Story', time: 'Upgrade of Time',
  source: 'Unknown source', material: 'Material', coins: 'Coins', skin: 'Skin', ultraAscension: 'Ultra Ascension', parents: 'Parent node',
};
const CURRENCY = { coins: 'Coins', usp: 'USP', none: '' };
/** Requirements where "have / need" is real progress (quest goal, Equipment level, dialog stage, Mastery kills). */
const PROGRESS_KINDS = new Set(['quest', 'equipment', 'npc', 'bestiary']);

const kindLabel = k => KINDS[k] ?? k;
const familyLabel = key => EFFECT_FAMILIES.find(f => f.key === key)?.label ?? key;
const shortFamily = key => familyLabel(key).split(':')[0];
const tip = (node, text) => { node.title = text; return node; };
const muted = (...c) => h('span', { class: 'muted' }, c);
const share = r => (r >= 1 ? '100%' : r < 0.0001 ? 'less than 0.01%' : `${(r * 100).toLocaleString('en-US', { maximumFractionDigits: r < 0.1 ? 2 : 0 })}%`);
const UNCERTAIN_TIP = 'The state depends on a requirement that cannot be checked from the game files.';

function stateBadge(u) {
  const s = STATES[u.state] ?? { label: u.state, kind: '' };
  return [
    u.state === 'available' && u.affordable ? badge('Ready to buy, affordable', 'good') : badge(s.label, s.kind),
    u.uncertain ? [' ', tip(badge('uncertain', 'warn'), UNCERTAIN_TIP)] : null,
  ];
}
function flagBadges(u) {
  const out = [];
  if (u.currency === 'usp') out.push(badge('Upgrade of Time', 'info'));
  if (u.flags.paid) out.push(badge('paid'));
  if (u.flags.storyReward) out.push(badge('story'));
  if (u.flags.permanent) out.push(tip(badge('permanent'), 'permanentUpgrade flag in the game data.'));
  if (u.flags.disabled) out.push(badge('disabled in game data', 'bad'));
  if (u.soulUpgrade) out.push(badge(`Soul Upgrade ${u.soulUpgrade.level}/${u.soulUpgrade.maxLevel}`));
  return out.flatMap(b => [' ', b]);
}
const nameCell = u => [u.name, flagBadges(u)];
/** What the game charges now (base cost with the player's discounts); the base cost only as a fallback. */
const priceOf = u => u.effectiveCost ?? u.cost;
const costValue = u => (u.currency === 'none' ? 0 : priceOf(u));
/** The module's own check: spendable currency covers the effective cost (free upgrades are left out on purpose). */
const covered = u => u.currency !== 'none' && priceOf(u) != null && !!u.costCovered;
const discountText = d => (d.kind === 'divide' ? `${d.source}: cost divided by ${fmt(d.value)}` : `${d.source}: -${fmt(d.value)}%`);
function costTip(u) {
  const lines = [];
  if (u.currency === 'usp') lines.push('Upgrade of Time: the cost is reserved out of your unspent Ultra Slayer Points while it is active, not spent.');
  if (u.cost != null && priceOf(u) !== u.cost) lines.push(`Base cost ${fmt(u.cost)} ${CURRENCY[u.currency]}.`);
  if (u.discounts?.length) lines.push(`Discounts: ${u.discounts.map(discountText).join('; ')}.`);
  if (u.costIsExact === false) lines.push('Approximate: the formula for this cost was not read directly from the game code.');
  return lines.join('\n');
}
/** Cost cell: the current cost, the base cost underneath when a discount applies, details in the tooltip. */
function costCell(u, { mark = false } = {}) {
  if (u.currency === 'none' || priceOf(u) == null) return muted('no cost');
  const discounted = u.cost != null && priceOf(u) !== u.cost;
  const main = h('div', null, h('span', { class: mark && covered(u) ? 'good' : '' }, `${u.costIsExact === false ? '~' : ''}${fmt(priceOf(u))}`), ' ', muted(CURRENCY[u.currency]));
  const tipText = costTip(u);
  if (tipText) main.title = tipText;
  return [main, discounted ? tip(h('div', { class: 'muted' }, `base ${fmt(u.cost)}`), tipText) : null];
}
const missingText = u => u.missing.map(m => m.text).join(' | ');
function missingCell(u) {
  if (u.state === 'owned') return '';
  if (!u.missing.length) return muted('requirements met');
  return u.missing.map(m => h('div', null, m.text, m.met === null ? [' ', badge('cannot be checked', 'warn')] : null));
}
/** The weakest measurable requirement of an upgrade: { have, need, ratio } or null. */
function progressOf(u) {
  let worst = null;
  for (const m of u.missing) {
    if (m.met !== false || !PROGRESS_KINDS.has(m.kind) || !(m.need > 0) || m.have == null) continue;
    const p = { have: m.have, need: m.need, ratio: Math.max(0, Math.min(1, m.have / m.need)) };
    if (!worst || p.ratio < worst.ratio) worst = p;
  }
  return worst;
}

// ---------------------------------------------------------------------------------------------------------------
// (a) To buy

function buyTab(ctx, U, wallets) {
  const order = { none: 0, coins: 1, usp: 2 };
  const rows = U.items.filter(u => u.state === 'available')
    .sort((a, b) => (order[a.currency] ?? 9) - (order[b.currency] ?? 9) || (priceOf(a) ?? 0) - (priceOf(b) ?? 0));
  if (!rows.length) return empty('Nothing to buy right now: every upgrade you do not own is waiting on a requirement. See the "Locked" tab.');
  const ratio = u => (u.affordable ? 1 : priceOf(u) > 0 ? Math.min(1, wallets[u.currency] / priceOf(u)) : null);
  return h('div', null,
    h('p', { class: 'muted' }, 'All requirements are met, you only need to pay. Cheapest first: Coins, then Upgrades of Time, which keep their cost reserved out of your spendable Ultra Slayer Points (USP) while active.'),
    dataTable([
      { key: 'name', title: 'Upgrade', render: nameCell },
      { key: 'effect', title: 'Effect', width: '30%', value: u => u.effect.text },
      { key: 'family', title: 'Family', value: u => shortFamily(u.effect.family), render: u => tip(muted(shortFamily(u.effect.family)), familyLabel(u.effect.family)) },
      { key: 'cost', title: 'Cost', num: true, value: costValue, render: u => costCell(u) },
      { key: 'afford', title: 'Affordable now?', value: ratio, render: u => (u.affordable
        ? badge('Yes', 'good')
        : [badge('Not yet', 'warn'), ratio(u) != null ? h('div', { class: 'muted' }, `you have ${share(ratio(u))} of the cost`) : null]) },
    ], rows, { ctx, stateKey: 'buyTable', emptyText: 'No matching upgrades.' }));
}

// ---------------------------------------------------------------------------------------------------------------
// (b) Locked

function lockedTab(ctx, U, wallets) {
  const all = U.items.filter(u => u.state === 'locked' || u.state === 'never');
  if (!all.length) return empty('Nothing is locked: everything is owned or ready to buy.');
  const nLocked = all.filter(u => u.state === 'locked').length;
  const stateSel = select(ctx, 'lockState', [
    { value: 'all', label: `Everything locked (${all.length})` },
    { value: 'locked', label: `${STATES.locked.label}: seen in earlier ascensions (${nLocked})` },
    { value: 'never', label: `${STATES.never.label} (${all.length - nLocked})` },
  ], { label: 'Show' });
  const onlyCheap = checkbox(ctx, 'lockCheap', 'Only the ones I can already afford');
  let rows = ctx.state.lockState === 'all' ? all : all.filter(u => u.state === ctx.state.lockState);
  if (ctx.state.lockCheap) rows = rows.filter(covered);

  // one button per kind of missing requirement: shows at a glance what there is to do
  const kinds = new Map();
  for (const u of rows) for (const k of new Set(u.missing.map(m => m.kind))) kinds.set(k, (kinds.get(k) ?? 0) + 1);
  const kind = kinds.has(ctx.state.lockKind) ? ctx.state.lockKind : 'all';
  const pick = k => () => { ctx.state.lockKind = k; ctx.rerender(); };
  const buttons = h('div', { class: 'row', style: { margin: '10px 0' } },
    muted('Missing:'),
    h('button', { class: kind === 'all' ? 'active' : '', onclick: pick('all') }, `Everything (${rows.length})`),
    [...kinds].sort((a, b) => b[1] - a[1]).map(([k, n]) => h('button', { class: kind === k ? 'active' : '', onclick: pick(k) }, `${kindLabel(k)} (${n})`)));
  if (kind !== 'all') rows = rows.filter(u => u.missing.some(m => m.kind === kind));

  return h('div', null,
    row(stateSel, onlyCheap),
    buttons,
    h('p', { class: 'muted' }, 'By default the upgrades closest to unlocking come first (quest progress, Equipment level, Mastery kills). ',
      'A green cost means you can already afford it: you only need to meet the requirement.'),
    dataTable([
      { key: 'name', title: 'Upgrade', value: u => u.name, render: u => [nameCell(u), u.state === 'never' ? [' ', tip(badge(STATES.never.label), STATES.never.hint)] : null,
        u.uncertain ? [' ', tip(badge('uncertain', 'warn'), UNCERTAIN_TIP)] : null] },
      { key: 'effect', title: 'Effect', width: '30%', value: u => u.effect.text },
      { key: 'missing', title: 'What to do / what is missing', value: missingText, render: missingCell },
      { key: 'progress', title: 'Requirement progress', num: true, value: u => progressOf(u)?.ratio ?? null, render: u => {
        const p = progressOf(u);
        return p ? [h('div', null, `${fmt(p.have)} / ${fmt(p.need)}`), bar(p.have, p.need)] : muted('–');
      } },
      { key: 'cost', title: 'Cost', num: true, value: costValue, render: u => costCell(u, { mark: true }) },
    ], rows, { ctx, stateKey: 'lockTable', search: true, sort: { key: 'progress', dir: 'desc' }, emptyText: 'No upgrade matches the filters.' }));
}

// ---------------------------------------------------------------------------------------------------------------
// (c) All

function allTab(ctx, U, wallets) {
  const stateOpts = [
    { value: 'all', label: `All states (${U.counts.total})` },
    ...Object.entries(STATES).map(([k, s]) => ({ value: k, label: `${s.label} (${U.counts[k] ?? 0})` })),
    { value: 'uncertain', label: `Uncertain (${U.counts.uncertain ?? 0})` },
  ];
  const stateSel = select(ctx, 'allState', stateOpts, { label: 'State' });
  const st = ctx.state.allState;
  const byState = st === 'all' ? U.items : st === 'uncertain' ? U.items.filter(u => u.uncertain) : U.items.filter(u => u.state === st);
  // the count next to a family follows the selected state; the family list itself is fixed (U.families) so the filter never vanishes
  const inFamily = new Map(groupUpgradesByFamily(byState).map(g => [g.key, g.counts.total]));
  const familySel = select(ctx, 'allFamily', [
    { value: 'all', label: `All effect families (${byState.length})` },
    ...U.families.map(f => ({ value: f.key, label: `${f.label} (${inFamily.get(f.key) ?? 0})` })),
  ], { label: 'Effect' });
  const fam = ctx.state.allFamily;
  const rows = fam === 'all' ? byState : byState.filter(u => u.effect.family === fam);

  const famTable = dataTable([
    { key: 'label', title: 'Effect family' },
    { key: 'owned', title: 'Owned', num: true, value: g => g.counts.owned, render: g => `${g.counts.owned} / ${g.counts.total}` },
    { key: 'bar', title: 'Progress', value: g => g.counts.owned / g.counts.total, render: g => bar(g.counts.owned, g.counts.total, 'good') },
    { key: 'available', title: 'Ready to buy', num: true, value: g => g.counts.available, render: g => fmt(g.counts.available) },
    { key: 'locked', title: 'Locked', num: true, value: g => g.counts.locked, render: g => fmt(g.counts.locked) },
    { key: 'never', title: 'Never obtained', num: true, value: g => g.counts.never, render: g => fmt(g.counts.never) },
  ], U.families, { ctx, stateKey: 'famTable', onRow: g => { ctx.state.allFamily = g.key; ctx.state.allState = 'all'; ctx.rerender(); }, emptyText: 'No upgrades in the game data.' });

  return h('div', null,
    row(stateSel, familySel),
    h('details', { open: !!ctx.state.famOpen, ontoggle: e => { ctx.state.famOpen = e.target.open; }, style: { margin: '10px 0' } },
      h('summary', null, 'Summary by effect family (click a row to filter the list)'),
      h('div', { style: { marginTop: '8px' } }, famTable)),
    dataTable([
      { key: 'name', title: 'Upgrade', value: u => u.name, render: nameCell },
      { key: 'state', title: 'State', value: u => `${STATES[u.state]?.label ?? u.state}${u.uncertain ? ' uncertain' : ''}`, render: stateBadge },
      { key: 'family', title: 'Family', value: u => shortFamily(u.effect.family), render: u => tip(muted(shortFamily(u.effect.family)), familyLabel(u.effect.family)) },
      { key: 'effect', title: 'Effect', width: '30%', value: u => u.effect.text },
      { key: 'cost', title: 'Cost', num: true, value: costValue, render: u => costCell(u) },
      { key: 'missing', title: 'Missing', value: missingText, render: missingCell },
    ], rows, { ctx, stateKey: 'allTable', search: true, limit: 100, emptyText: 'No upgrade matches the filters.' }));
}

// ---------------------------------------------------------------------------------------------------------------
// (d) Equipment

function equipmentTab(ctx, E, U) {
  if (!E.items.length) return empty('No Equipment in the game data.');
  const t = E.totals, g = E.costGrowth ?? {};
  const upgradeById = new Map(U.items.map(u => [u.id, u]));
  const coveredBadge = ok => (ok ? tip(badge('covered', 'good'), 'Your Coins cover the levels needed to get there.') : tip(badge('not yet', 'warn'), 'Your Coins do not cover the levels needed to get there.'));
  const reach = (cost, ok) => (cost != null ? h('div', null, tip(h('span', null, `${fmt(cost)} Coins `), 'Cost of all the levels up to that one.'), coveredBadge(ok)) : null);
  const lockInfo = i => (i.lockedBehind
    ? h('div', { class: 'muted' }, `requires upgrade "${i.lockedBehind.name}"`, priceOf(i.lockedBehind) != null ? ` (${fmt(priceOf(i.lockedBehind))} Coins)` : '')
    : null);
  return h('div', null,
    grid('auto',
      stat('Equipment unlocked', `${t.unlocked} / ${t.total}`, bar(t.unlocked, t.total, 'good')),
      stat('Total levels', fmt(t.levels)),
      stat('Highest level', fmt(t.maxLevel)),
      stat('Coins', fmt(E.coins), 'what the level costs are compared with')),
    g.note ? note([g.note, g.formula ? h('div', { class: 'muted', style: { marginTop: '4px' } }, `Formula (${g.source ?? 'game code'}): ${g.formula}`) : null]) : null,
    dataTable([
      { key: 'order', title: '#', num: true },
      { key: 'name', title: 'Equipment', render: i => [i.name, i.unlocked ? null : [' ', badge('locked', 'bad'), lockInfo(i)]] },
      { key: 'level', title: 'Level', num: true },
      { key: 'cpsPerLevel', title: 'CpS / level', num: true },
      { key: 'nextLevelCost', title: 'Next level', num: true, render: i => (i.nextLevelCost != null
        ? tip(h('span', { class: i.nextLevelCovered ? 'good' : '' }, fmt(i.nextLevelCost)), `Base cost (first level): ${fmt(i.baseCost)} Coins. ${i.nextLevelCovered ? 'Your Coins cover the next level.' : 'Your Coins do not cover the next level yet.'}`)
        : muted('–')) },
      { key: 'levelsAffordable', title: 'Coins buy', num: true, render: i => (i.levelsAffordable > 0
        ? [h('div', null, `+${fmt(i.levelsAffordable)} levels`), h('div', { class: 'muted' }, `to level ${fmt(i.levelAfterBuying)}`), h('div', { class: 'muted' }, `for ${fmt(i.costOfAffordableLevels)}`)]
        : muted('none')) },
      { key: 'next', title: 'Next upgrade at', value: i => i.costToNextUpgradeLevel ?? null, render: i => {
        const n = i.nextUpgradeLevel;
        if (!n) return muted(i.upgrades.total && i.upgrades.owned === i.upgrades.total ? 'all upgrades owned' : '–');
        const up = upgradeById.get(n.upgrade.id), price = up ? priceOf(up) : n.upgrade.cost;
        return [h('div', null, `level ${fmt(n.level)} `, muted(`(${fmt(n.levelsToGo)} to go)`)),
          reach(i.costToNextUpgradeLevel, i.nextUpgradeLevelCovered),
          h('div', { class: 'muted' }, `unlocks "${n.upgrade.name}"`, price != null ? ` (${fmt(price)} Coins)` : '')];
      } },
      { key: 'ach', title: 'Next achievement', value: i => i.costToNextAchievement ?? null, render: i => {
        const a = i.nextAchievement;
        if (!a) return muted('–');
        return [h('div', null, a.level != null ? `level ${fmt(a.level)} ` : '', a.level != null ? muted(`(${fmt(a.levelsToGo)} to go)`) : null),
          reach(i.costToNextAchievement, i.nextAchievementCovered),
          h('div', { class: 'muted' }, `"${a.name}"`)];
      } },
      { key: 'ups', title: 'Upgrades', num: true, value: i => (i.upgrades.total ? i.upgrades.owned / i.upgrades.total : null),
        render: i => [`${i.upgrades.owned} / ${i.upgrades.total}`, i.upgrades.waiting ? h('div', null, badge(`${i.upgrades.waiting} to buy`, 'accent')) : null] },
    ], E.items, { ctx, stateKey: 'eqTable', emptyText: 'No Equipment in the game data.' }),
    h('p', { class: 'muted' }, '"Next level" is the cost of one more level, green when your Coins cover it. "Coins buy" spends all your Coins on that one Equipment. ',
      'The Coins under "Next upgrade at" and "Next achievement" are the cost of all the levels up to that threshold. ',
      '"CpS / level" is the base value from the game files, without multipliers. "Upgrades" counts the upgrades tied to level thresholds of that Equipment.'));
}

/** Fold with the player's own discount sources (upgrades().discountSources). */
function discountFold(ctx, U) {
  const list = U.discountSources ?? [];
  const what = d => {
    const cut = /Divide/.test(d.effect) ? `cost divided by ${fmt(d.value)}` : `-${fmt(d.value)}%`;
    const scope = d.maxBaseCost != null ? `every upgrade with a base cost up to ${fmt(d.maxBaseCost)}` : d.appliesTo;
    return `${scope}: ${cut}`;
  };
  return h('details', { open: !!ctx.state.discOpen, ontoggle: e => { ctx.state.discOpen = e.target.open; }, style: { margin: '0 0 12px' } },
    h('summary', null, `Your upgrade discounts (${list.length})`),
    list.length
      ? h('div', { style: { margin: '8px 0 0 14px' } }, kv(list.map(d => [d.source, what(d)])))
      : h('div', { class: 'muted', style: { margin: '8px 0 0 14px' } }, 'You own no upgrade discounts yet.'));
}

// ---------------------------------------------------------------------------------------------------------------

export default {
  id: 'upgrades', title: 'Upgrades',
  render(ctx) {
    const { game, save } = ctx;
    const U = upgrades(game, save), E = equipment(game, save), O = overview(game, save);
    const cur = O.currencies, usp = cur.uspSpendable ?? cur.ultraSlayerPoints, reserved = cur.uspReservedByUpgradesOfTime;
    const wallets = { coins: U.coins ?? 0, usp: usp ?? 0, none: 0 };
    const c = U.counts, notes = U.notes ?? [];
    const uspHint = reserved != null
      ? `spendable; ${fmt(reserved)} more reserved by active Upgrades of Time (${fmt(cur.ultraSlayerPoints)} unspent in total)`
      : 'currency for Upgrades of Time';
    return page('Upgrades', 'What you can buy, what you are missing and what to do to unlock it.',
      grid('auto',
        stat(STATES.owned.label, `${fmt(c.owned)} / ${fmt(c.total)}`, bar(c.owned, c.total, 'good')),
        stat(STATES.available.label, fmt(c.available), c.available ? `you can afford ${fmt(c.affordable)} right now` : STATES.available.hint),
        stat(STATES.locked.label, fmt(c.locked), STATES.locked.hint),
        stat(STATES.never.label, fmt(c.never), STATES.never.hint),
        stat('Coins', fmt(U.coins)),
        usp != null ? stat('Ultra Slayer Points', fmt(usp), uspHint) : null),
      note('Costs are what the game charges you right now: the base cost with the discounts you own already applied (formula read from the game code). Where a discount applies, the base cost is shown underneath; hover a cost for the details.'),
      discountFold(ctx, U),
      c.uncertain ? note(`${fmt(c.uncertain)} upgrades you do not own have a requirement that cannot be checked from the game files. They are marked "uncertain": they may be closer than they look.`, 'warn') : null,
      tabs(ctx, 'tab', [
        { id: 'buy', title: `To buy (${c.available})`, render: () => buyTab(ctx, U, wallets) },
        { id: 'locked', title: `Locked (${c.locked + c.never})`, render: () => lockedTab(ctx, U, wallets) },
        { id: 'all', title: `All (${c.total})`, render: () => allTab(ctx, U, wallets) },
        { id: 'equipment', title: `Equipment (${E.items.length})`, render: () => equipmentTab(ctx, E, U) },
      ]),
      notes.length ? [h('h2', null, 'Notes'), card(null, h('ul', { style: { margin: '0', paddingLeft: '18px' } }, notes.map(n => h('li', null, n))))] : null);
  },
};
