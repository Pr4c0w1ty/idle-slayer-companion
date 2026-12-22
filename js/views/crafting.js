// Materials and crafting (plus minions, Divinities and Soul Upgrades): what can be crafted and what is missing.
// Presentation only: all data and caveats come from state/progress.js.
import { h, page, card, grid, stat, badge, note, tabs, select, dataTable, bar, kv, row, spacer, empty, fmt } from './ui.js';
import { materials, crafting, minions, divinities, soulUpgrades } from '../state/progress.js';

// ------------------------------------------------------------------------------------------------------------------
// Small building blocks shared by the tabs

const small = (text, cls = 'muted') => h('div', { class: cls, style: { fontSize: '12px' } }, text);
const when = iso => (iso ? new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : '-');

/** Duration in words: 5400 -> "1 h 30 min". */
function dur(sec) {
  if (sec == null || !Number.isFinite(sec)) return '-';
  const s = Math.max(0, Math.round(sec));
  const d = Math.floor(s / 86400), hh = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return hh ? `${d} d ${hh} h` : `${d} d`;
  if (hh) return m ? `${hh} h ${m} min` : `${hh} h`;
  if (m) return s % 60 && m < 10 ? `${m} min ${s % 60} s` : `${m} min`;
  return `${s} s`;
}

function progressCell(value, max, kind) {
  return h('div', { style: { minWidth: '100px' } }, bar(value, max, kind ?? (max > 0 && value >= max ? 'good' : '')),
    small(`${fmt(value)} / ${fmt(max)}`, 'num muted'));
}

/** Collapsible section that remembers its state in ctx.state[key]. */
function fold(ctx, key, summary, body, openByDefault = false) {
  const el = h('details', { open: ctx.state[key] ?? openByDefault }, h('summary', null, summary), h('div', { style: { marginTop: '8px' } }, body));
  el.addEventListener('toggle', () => { ctx.state[key] = el.open; });
  return el;
}

/** Effect text; when the item opens a loot box, that is appended. */
const effectText = it => [it.effect?.text, it.opensLootBox ? `Opens: ${it.opensLootBox}.` : null].filter(Boolean).join(' ');

// ------------------------------------------------------------------------------------------------------------------
// Tab: Materials

function materialsTab(ctx, M) {
  const { bag, refinery } = M;
  const cats = [...new Set(M.items.map(i => i.category).filter(Boolean))];
  const picker = select(ctx, 'matCategory', [{ value: '', label: 'All categories' }, ...cats.map(c => ({ value: c, label: c }))], { label: 'Category' });
  const rows = M.items.filter(i => !ctx.state.matCategory || i.category === ctx.state.matCategory);
  const discovered = M.items.filter(i => i.discovered).length;
  // The cap follows the game's own formula when the module says so; otherwise it is flagged as an estimate.
  const fromCode = bag.capSource === 'game code', approx = fromCode ? '' : '~';
  const capOf = i => i.cap ?? i.capEstimate ?? null;

  const origin = i => [i.droppedBy.length ? i.droppedBy.join(', ') : null, i.refinedFrom ? `refined from ${i.refinedFrom.name}` : null].filter(Boolean).join('; ');
  const table = dataTable([
    { key: 'name', title: 'Material', render: i => h('div', null, h('strong', null, i.name),
      i.discovered ? null : [' ', badge('not discovered')],
      i.overEstimate ? [' ', badge('over cap', 'bad')] : i.atCap ? [' ', badge('at cap', 'warn')] : null) },
    { key: 'category', title: 'Category' },
    { key: 'amount', title: 'Amount', num: true },
    { key: 'capEstimate', title: 'Cap', num: true, render: i => (capOf(i) != null ? `${approx}${fmt(capOf(i))}` : h('span', { class: 'muted' }, 'unlimited')) },
    { key: 'fill', title: 'Filled', num: true, value: i => (capOf(i) ? i.amount / capOf(i) : null),
      render: i => (capOf(i) ? h('div', { style: { minWidth: '80px' } }, bar(i.amount, capOf(i)), small(`${Math.min(100, (i.amount / capOf(i)) * 100).toFixed(0)}%`, 'num muted')) : '') },
    { key: 'baseCap', title: 'Base cap', num: true, render: i => (i.baseCap != null ? fmt(i.baseCap) : '-') },
    { key: 'origin', title: 'Source', value: origin, render: i => h('div', null, i.fromGiants ? [badge('Giants', 'info'), ' '] : null, origin(i) || h('span', { class: 'muted' }, '-')) },
    { key: 'refinesTo', title: 'Refines into', value: i => i.refinesTo?.name ?? '', render: i => i.refinesTo?.name ?? h('span', { class: 'muted' }, '-') },
  ], rows, { ctx, stateKey: 'tMaterials', search: true, limit: 100, emptyText: 'No materials match this filter.' });

  const bagCard = card('Bag capacity',
    row(h('span', { class: 'stat' }, h('span', { class: 'val' }, `×${fmt(bag.multiplierEstimate, 3)}`)),
      fromCode ? badge('formula from the game code', 'good') : badge('estimate', 'warn')),
    kv([
      ['Highest "amount / base cap" in the save', `×${fmt(bag.observedMinMultiplier, 3)}`],
      ['Materials at the cap', fmt(bag.atCap)],
      ['Materials over the cap', fmt(bag.overEstimate)],
    ]),
    note(bag.note ?? 'The cap of each material is its base cap multiplied by every bag capacity bonus you own.', bag.estimateConsistent ? '' : 'warn'),
    fold(ctx, 'openBag', `Sources of the capacity bonus (${bag.sources.filter(s => s.owned).length} of ${bag.sources.length})`,
      h('table', { class: 'data' }, h('tbody', null, bag.sources.map(s => h('tr', null,
        h('td', null, s.name, ' ', h('span', { class: 'muted' }, s.kind === 'upgrade' ? 'Upgrade' : 'Crafting')),
        h('td', { class: 'num' }, `+${fmt(s.value ?? 0)}%`, s.value !== s.baseValue ? small(`base +${fmt(s.baseValue ?? 0)}%, the rest from its Soul Upgrade`) : null),
        h('td', { class: 'num' }, s.owned ? badge('owned', 'good') : badge('missing'))))))));

  const usable = refinery.usableSlots ?? refinery.unlockedSlots ?? null, total = refinery.totalSlots ?? refinery.slots.length;
  const busy = refinery.busySlots ?? refinery.slots.filter(s => !s.empty).length;
  const refineryCard = card('Refinery',
    kv([
      ['Usable slots', usable != null ? `${fmt(usable)} of ${fmt(total)}` : '-'],
      ['Slots in use', fmt(busy)],
      ['Refined in total', refinery.refinedTotal != null ? fmt(refinery.refinedTotal) : '-'],
    ]),
    refinery.slotCountConsistent === false
      ? note('A slot beyond the usable count is in use, so the slot counter in the save does not mean what we assume: do not trust the "locked" labels.', 'bad') : null,
    refinery.slots.length
      ? h('div', { class: 'table-wrap', style: { margin: '10px 0' } }, h('table', { class: 'data' },
        h('thead', null, h('tr', null, h('th', null, 'Slot'), h('th', null, 'Refining'), h('th', { class: 'num' }, 'Amount'), h('th', { class: 'num' }, 'Time'), h('th', { class: 'num' }, 'Flag'))),
        h('tbody', null, refinery.slots.map(s => h('tr', null,
          h('td', { style: { whiteSpace: 'nowrap' } }, `Slot ${s.index + 1}`),
          h('td', null, !s.empty ? [h('strong', null, s.material?.name ?? 'unknown material'), s.produces ? ` → ${s.produces.name}` : '']
            : h('span', { class: 'muted' }, s.unlocked === false ? 'locked' : 'empty')),
          h('td', { class: 'num' }, s.amount != null ? fmt(s.amount) : '-'),
          h('td', { class: 'num' }, s.seconds != null ? dur(s.seconds) : '-'),
          h('td', { class: 'num' }, s.flag != null ? fmt(s.flag) : '-'))))))
      : empty('The save has no refinery slot entries.'),
    note('Usable slots is the counter stored in the save; locked slots can still be unlocked in the game. Amount, time and flag are raw slot fields, not confirmed in the game: '
      + 'it is unknown whether the time is remaining or elapsed, and what the flag means.', 'warn'));

  return h('div', null,
    grid('c4',
      stat('Materials discovered', `${discovered} / ${M.items.length}`),
      stat('At cap', fmt(bag.atCap), 'Amount equals the bag cap of the material.'),
      stat('Capacity multiplier', `×${fmt(bag.multiplierEstimate, 2)}`, fromCode ? 'Product of your bag capacity bonuses.' : 'Estimated from the save, not from the game files.'),
      stat('Refinery: slots in use', refinery.slots.length ? `${busy} / ${usable ?? total}` : '-', refinery.refinedTotal != null ? `Refined in total: ${fmt(refinery.refinedTotal)}` : null)),
    h('h2', null, 'Materials'),
    h('div', { class: 'row', style: { marginBottom: '8px' } }, picker),
    table,
    h('h2', null, 'Bag and refinery'),
    grid('c2', bagCard, refineryCard));
}

// ------------------------------------------------------------------------------------------------------------------
// Tab: Crafting

const REQ_KIND = { material: 'material', coins: 'currency', upgrade: 'Upgrade', craft: 'Crafting', ascension: 'Ascension Upgrade', skin: 'character / skin' };
const isAmount = q => q.kind === 'material' || q.kind === 'coins';

/** One requirement as a row "name ... have / need"; missing ones in red. */
function reqRow(q) {
  const cls = q.met === true ? 'good' : q.met === false ? 'bad' : 'warn';
  const value = isAmount(q) ? `${fmt(q.have ?? 0)} / ${fmt(q.need ?? 0)}` : q.met === true ? 'yes' : q.met === false ? 'missing' : 'cannot be checked';
  const short = q.kind === 'material' && q.met === false ? `${fmt(Math.max((q.need ?? 0) - (q.have ?? 0), 0))} short` : null;
  return h('tr', null,
    h('td', null, q.met === false ? h('strong', { class: 'bad' }, q.name) : q.name, ' ', h('span', { class: 'muted' }, q.name === 'Coins' ? 'base cost' : REQ_KIND[q.kind] ?? q.kind)),
    h('td', { class: `num ${cls}` }, value, short ? small(short, 'num bad') : null));
}
const reqTable = list => (list.length
  ? h('table', { class: 'data', style: { marginTop: '8px' } }, h('tbody', null, list.map(reqRow)))
  : small('No requirements in the game data.'));

/** Requirements on one line (for a table): "Wood 319/50, Bat Wings 221/25". */
function reqInline(list) {
  if (!list.length) return h('span', { class: 'muted' }, '-');
  return h('div', null, list.map((q, i) => [i ? ', ' : null,
    h('span', { class: q.met === true ? '' : q.met === false ? 'bad' : 'warn', style: { whiteSpace: 'nowrap' } },
      isAmount(q) ? `${q.name} ${fmt(q.have ?? 0)}/${fmt(q.need ?? 0)}` : `${q.name}${q.met === true ? '' : q.met === false ? ' (missing)' : ' (?)'}`)]));
}
/** How many crafts the materials cover (smallest "have / need" over the materials); null when the item uses no materials. */
function batches(item) {
  const mats = item.requirements.filter(q => q.kind === 'material' && (q.need ?? 0) > 0);
  return mats.length ? Math.min(...mats.map(q => Math.floor((q.have ?? 0) / q.need))) : null;
}

function permanentCard(p) {
  const state = p.canCraft ? badge('can craft now', 'good')
    : p.onlyMaterialsMissing ? badge(`${p.missing.length} of ${p.requirements.length} missing`, 'warn') : badge('locked', 'bad');
  return card(null,
    row(h('strong', null, p.name), spacer(), state),
    h('div', { class: 'muted' }, p.effect.text),
    p.unlocksCharacter ? small(`Unlocks character: ${p.unlocksCharacter.name}`) : null,
    p.hiddenUntilMaterialsDiscovered ? small('Hidden in the game until you discover all of its materials.') : null,
    reqTable(p.requirements));
}

function craftingTab(ctx, C) {
  const todo = C.permanent.filter(p => !p.crafted)
    .sort((a, b) => (b.canCraft - a.canCraft) || (b.onlyMaterialsMissing - a.onlyMaterialsMissing)
      || (a.missing.length / (a.requirements.length || 1)) - (b.missing.length / (b.requirements.length || 1)) || a.name.localeCompare(b.name, 'en'));
  const done = C.permanent.filter(p => p.crafted);
  const cp = C.counts.permanent, ct = C.counts.temporary;

  const tempState = t => (t.active ? 0 : t.canCraft ? 1 : t.unlockedInSave ? 2 : 3);
  const tempBadge = t => [
    t.active ? badge(`active, ${dur(t.secondsLeft)} left`, 'accent') : null,
    t.canCraft ? badge('can craft', 'good') : t.unlockedInSave ? badge('materials missing', 'warn') : badge('recipe locked', 'bad'),
  ];
  const tempDuration = t => (t.untilUsed ? 'until used' : t.instant ? 'instant' : dur(t.durationSec));
  const filter = select(ctx, 'tempFilter', [
    { value: 'now', label: `Can craft now (${ct.craftableNow})` }, { value: 'all', label: `All (${ct.total})` },
    { value: 'missing', label: `Something missing (${ct.total - ct.craftableNow})` }], { label: 'Show' });
  const tempRows = C.temporary.filter(t => (ctx.state.tempFilter === 'all' ? true : ctx.state.tempFilter === 'missing' ? !t.canCraft : t.canCraft))
    .sort((a, b) => tempState(a) - tempState(b) || a.name.localeCompare(b.name, 'en'));

  return h('div', null,
    grid('c4',
      stat('Permanent items crafted', `${cp.crafted} / ${cp.total}`, bar(cp.crafted, cp.total, 'good')),
      stat('Permanent, can craft now', fmt(cp.craftableNow), `${fmt(todo.length)} not crafted yet`),
      stat('Temporary, can craft now', `${ct.craftableNow} / ${ct.total}`, `${fmt(ct.unlocked)} recipes unlocked`),
      stat('Temporary items active', fmt(ct.active))),

    h('h2', null, `Permanent items to craft (${todo.length})`),
    todo.length ? grid('c2', todo.map(permanentCard)) : empty(C.permanent.length ? 'Every permanent item is already crafted.' : 'No permanent items in the game data.'),
    todo.length ? note('The Coins cost is the base cost from the game files: discounts are not in the data, so the real price in the game may be lower.') : null,

    h('h2', null, 'Temporary items'),
    h('div', { class: 'row', style: { marginBottom: '8px' } }, filter),
    dataTable([
      { key: 'name', title: 'Item', render: t => h('div', null, h('strong', null, t.name), h('div', { class: 'row', style: { gap: '4px', marginTop: '2px' } }, tempBadge(t))) },
      { key: 'duration', title: 'Duration', num: true, value: t => (t.untilUsed ? 1e12 : t.durationSec ?? 0), render: tempDuration },
      { key: 'effect', title: 'Effect', value: effectText, render: t => h('div', null, effectText(t), t.needsFreeArmorySlot ? small('Needs a free Armory slot (not checked here).', 'warn') : null) },
      { key: 'requirements', title: 'Requirements (have / need)', value: t => t.requirements.map(q => q.name).join(' '), render: t => reqInline(t.requirements) },
      { key: 'batches', title: 'Enough for', num: true, value: batches, render: t => { const n = batches(t); return n == null ? '-' : `${fmt(n)}×`; } },
    ], tempRows, { ctx, stateKey: 'tTemporary', search: true, limit: 60, emptyText: 'No temporary items match this filter.' }),
    note('"Enough for" counts materials only (the smallest "have / need"). The time left on an active item is the value at the moment the game was saved.'),

    h('h2', null, 'Crafted'),
    card(null, fold(ctx, 'openCrafted', `Permanent items already crafted (${done.length})`,
      dataTable([
        { key: 'name', title: 'Item' },
        { key: 'effect', title: 'Effect', value: p => p.effect.text },
        { key: 'coins', title: 'Base cost (Coins)', num: true, render: p => (p.coins != null ? fmt(p.coins) : '-') },
      ], done, { ctx, stateKey: 'tCrafted', search: true, limit: 100, emptyText: 'Nothing crafted yet.' }))));
}

// ------------------------------------------------------------------------------------------------------------------
// Tab: Minions

const MISSION_STATE = { idle: ['no mission', ''], running: ['running', 'accent'], done: ['ready to claim', 'good'] };

function minionsTab(ctx, Mi) {
  const t = Mi.totals, mod = Mi.modifiers ?? {};
  const maxNow = m => m.maxLevelNow ?? m.maxLevel;
  const yesNo = v => (v == null ? '-' : v ? 'yes' : 'no');
  /** Reward of the mission the minion is on (or would be sent on): pending Slayer Points, or a material. */
  const rewardCell = m => {
    const lower = m.missionRewardIsExact === false ? '≥ ' : '';
    if (m.missionRewardSlayerPoints != null) return h('div', null, `${lower}${fmt(m.missionRewardSlayerPoints)}`, small('Slayer Points', 'num muted'));
    if (m.missionRewardDropAmount != null) return h('div', null, fmt(m.missionRewardDropAmount), small(m.rewardDrop?.name ?? 'material', 'num muted'));
    return '-';
  };
  const next = m => m.evolutions[m.evolutionIndex] ?? null;
  return h('div', null,
    grid('c4',
      stat('Unlocked', `${t.unlocked} / ${t.total}`, `total levels ${fmt(t.levels)} / ${fmt(t.maxLevels)}`),
      stat('Missions', `${fmt(t.missionsRunning ?? 0)} running`, `${fmt(t.missionsDoneNow ?? 0)} ready to claim, ${t.missionsDone != null ? fmt(t.missionsDone) : '-'} completed in total`),
      stat('Rewards of sent missions', t.pendingRewardSlayerPoints != null ? fmt(t.pendingRewardSlayerPoints) : '-', 'Pending Slayer Points when claimed.'),
      stat('Prestige Divinity Points', t.prestigeDivinityPoints != null ? fmt(t.prestigeDivinityPoints) : '-', 'For prestiging every Minion now.')),
    h('h2', null, 'Minions'),
    dataTable([
      { key: 'name', title: 'Minion', render: m => h('div', { style: { minWidth: '130px' } }, h('strong', null, m.name), ' ',
        m.unlocked ? null : badge('locked', 'bad'), (m.atMaxLevelNow ?? m.atMaxLevel) ? badge('max', 'good') : null,
        m.currentEvolution ? small(`evolved: ${m.currentEvolution}`) : null,
        m.unlockedBy ? small(`Ascension Upgrade: ${m.unlockedBy.name}${m.unlockedBy.owned ? '' : ' (not bought)'}`, m.unlockedBy.owned ? 'muted' : 'bad') : null,
        m.levelValid === false && m.level > maxNow(m) ? small('The level in the save is above the maximum.', 'bad') : null,
        m.inSave ? (m.flagA ? small(`third stored value: ${m.flagA} (meaning unknown)`) : null) : small('no entry in the save')) },
      { key: 'level', title: 'Level', num: true, render: m => h('div', null, progressCell(m.level, maxNow(m)),
        m.levelAfterClaim != null && m.levelAfterClaim !== m.level ? small(`${fmt(m.levelAfterClaim)} after claiming`, 'num muted') : null) },
      { key: 'mission', title: 'Mission', value: m => (m.missionState === 'done' ? -1 : m.missionState === 'running' ? m.missionSecondsLeft : 1e12),
        render: m => h('div', null, badge(...(MISSION_STATE[m.missionState] ?? [m.missionState ?? 'unknown', ''])),
          m.missionState === 'running' ? small(`${dur(m.missionSecondsLeft)} left of ${dur(m.missionDurationSeconds)}`)
            : small(`takes ${dur(m.missionDurationSeconds)}`),
          m.missionCostEffective != null ? small(`cost ${fmt(m.missionCostEffective)} Slayer Points`, m.missionCostCovered === false ? 'bad' : 'muted') : null) },
      { key: 'reward', title: 'Mission reward', num: true, value: m => m.missionRewardSlayerPoints ?? m.missionRewardDropAmount ?? null, render: rewardCell },
      { key: 'evolutions', title: 'Next evolution', value: m => m.evolutions.map(e => e.name).join(' '),
        render: m => (next(m)
          ? h('div', null, next(m).name, small(m.nextEvolutionCostAstralKeys != null ? `${fmt(m.nextEvolutionCostAstralKeys)} Astral Keys` : 'cost unknown'))
          : h('span', { class: 'muted' }, m.evolutions.length ? 'fully evolved' : 'none')) },
      { key: 'prestigeDivinityPoints', title: 'Prestige DP', num: true,
        render: m => h('div', null, m.prestigeDivinityPoints != null ? fmt(m.prestigeDivinityPoints) : '-',
          m.prestigeDivinityPointsSingle != null && m.prestigeDivinityPointsSingle !== m.prestigeDivinityPoints ? small(`${fmt(m.prestigeDivinityPointsSingle)} alone`, 'num muted') : null) },
    ], Mi.items, { ctx, stateKey: 'tMinions', limit: 50, emptyText: 'No minions in the game data.' }),
    note([
      'Mission state, time left and level are as of the moment the game was saved. ',
      ...(Mi.notes ?? []).map(n => `${n} `),
      'Prestige DP is what a Minion gives when all are prestiged at once; "alone" is shown when prestiging just that one gives a different amount.',
    ]),
    (Mi.uncertain ?? []).length ? note(h('div', null, h('strong', null, 'Not confirmed. '), Mi.uncertain.join(' ')), 'warn') : null,
    h('h2', null, 'Your Minion bonuses'),
    card(null, kv([
      ['Mission time bonus', mod.missionTimeBonusPct != null ? `-${fmt(mod.missionTimeBonusPct)}% duration` : '-'],
      ['Mission cost', mod.missionCostFactor != null ? `×${fmt(mod.missionCostFactor)} of the base cost` : '-'],
      ['Reward bonus', mod.rewardFactor != null ? `×${fmt(mod.rewardFactor)}${mod.rewardIsExact === false ? ' (an equipped Armory item adds more, not included)' : ''}` : '-'],
      ['Extra levels per claim', mod.extraLevelsPerClaim != null ? `+${fmt(mod.extraLevelsPerClaim)}` : '-'],
      ['Original Sin', yesNo(mod.originalSin)],
      ['Perfect Prestige', yesNo(mod.perfectPrestige)],
      ['Daily Minions Bonus (timestamp from the save)', when(t.dailyBonusAt)],
    ])));
}

// ------------------------------------------------------------------------------------------------------------------
// Tab: Divinities

function divinitiesTab(ctx, D) {
  const t = D.totals, pts = D.points ?? {};
  const total = pts.total ?? D.divinityPoints, allocated = pts.allocated ?? t.activeCost, left = pts.left ?? null;
  const canActivate = d => !d.active && d.unlocked && d.canActivate === true;
  const stateRank = d => (d.active ? 0 : canActivate(d) ? 1 : d.unlocked ? 2 : d.canUnlock ? 3 : 4);
  const stateBadge = d => (d.active ? badge('active', 'good')
    : canActivate(d) ? badge('can activate', 'accent')
    : d.unlocked ? [badge('inactive'), left != null && d.cost > left ? small(`${fmt(d.cost - left)} points short`, 'bad') : null]
    : d.canUnlock ? [badge('can unlock', 'accent'), d.affordable ? null : small('not enough Divinity Points left', 'bad')]
    : badge('locked', 'bad'));
  const reqs = d => [
    d.requiredNode ? { text: `Ascension Upgrade: ${d.requiredNode.name}`, met: d.requiredNode.owned } : null,
    d.requiredBoss ? { text: `Boss: ${d.requiredBoss.name}`, met: d.requiredBoss.defeated } : null,
  ].filter(Boolean);
  const activatable = D.items.filter(canActivate).length;
  const pickState = select(ctx, 'divState', [
    { value: 'all', label: `All (${t.total})` }, { value: 'active', label: `Active (${t.active})` },
    { value: 'inactive', label: `Unlocked, inactive (${t.unlocked - t.active})` },
    { value: 'activatable', label: `Can activate now (${activatable})` },
    { value: 'locked', label: `Not unlocked (${t.total - t.unlocked})` }], { label: 'State' });
  const pickKind = select(ctx, 'divKind', [
    { value: 'all', label: 'Any kind' }, { value: 'regular', label: `Regular (${t.regular.total})` },
    { value: 'dark', label: `Dark (${t.dark.total})` }, { value: 'elemental', label: `Elemental (${D.items.filter(d => d.elemental).length})` }], { label: 'Kind' });
  const s = ctx.state.divState, k = ctx.state.divKind;
  const rows = D.items
    .filter(d => (s === 'active' ? d.active : s === 'inactive' ? d.unlocked && !d.active : s === 'activatable' ? canActivate(d) : s === 'locked' ? !d.unlocked : true)
      && (k === 'regular' ? !d.dark : k === 'dark' ? d.dark : k === 'elemental' ? d.elemental : true))
    .sort((a, b) => stateRank(a) - stateRank(b) || a.name.localeCompare(b.name, 'en'));

  const ur = pts.ultraReset ?? null, up = pts.armoryItemUpgrade ?? null;
  const pointsCard = card('Divinity Points',
    kv([
      ['Total pool', fmt(total)],
      ['Allocated to active Divinities', `${fmt(allocated)} (regular ${fmt(t.regular.activeCost)}, Dark ${fmt(t.dark.activeCost)})`],
      ['Left', left != null ? h('strong', { class: left > 0 ? 'good' : '' }, fmt(left)) : '-'],
      pts.resetDivinitiesCost != null ? ['Resetting all Divinities', `costs ${fmt(pts.resetDivinitiesCost)} Divinity Points${pts.canResetDivinities === false ? ' (not enough)' : ''}`] : null,
      ur ? ['Ultra Reset of the Stones of Time', ur.unlocked === false ? 'not unlocked'
        : `costs ${fmt(ur.cost)} Divinity Points${ur.covered === false ? ' (not enough left)' : ''}, returns ${fmt(ur.uspReturned)} Ultra Slayer Points`] : null,
      up ? ['Upgrading an Armory item', `+L to +L+1 costs ${fmt(up.base)} + ${fmt(up.perLevel)} × L Divinity Points`] : null,
    ]),
    pts.note ? note(pts.note) : null);

  return h('div', null,
    grid('c4',
      stat('Active', `${t.active} / ${t.total}`, `regular ${t.regular.active} / ${t.regular.total}, Dark ${t.dark.active} / ${t.dark.total}`),
      stat('Divinity Points left', left != null ? fmt(left) : '-', `of ${fmt(total)} in total`),
      stat('Allocated to active', fmt(allocated), 'Freed again when a Divinity is switched off.'),
      stat('Can activate now', fmt(activatable), 'Inactive Divinities the points left cover (one at a time).')),
    h('div', { style: { margin: '14px 0' } }, pointsCard),
    h('div', { class: 'row', style: { margin: '14px 0 8px' } }, pickState, pickKind),
    dataTable([
      { key: 'name', title: 'Divinity', render: d => h('div', null, h('strong', null, d.name), ' ', d.dark ? badge('Dark', 'info') : null, d.elemental ? [' ', badge('Elemental', 'accent')] : null) },
      { key: 'state', title: 'State', value: stateRank, render: stateBadge },
      { key: 'cost', title: 'Cost', num: true },
      { key: 'effect', title: 'Effect', value: d => d.effect.text },
      { key: 'requirements', title: 'Requirements', value: d => reqs(d).map(q => q.text).join(' '),
        render: d => (reqs(d).length ? h('div', null, reqs(d).map(q => h('div', { class: q.met ? '' : 'bad' }, q.text, q.met ? null : ' (missing)'))) : h('span', { class: 'muted' }, 'none')) },
    ], rows, { ctx, stateKey: 'tDivinities', search: true, limit: 100, emptyText: 'No Divinities match these filters.' }),
    note('Cost is in Divinity Points, from the game files. "Active" is our reading of the second field of the save entry (it matches the achievements for active Divinities). '
      + '"Can activate" compares each cost with the points left on its own: activating one leaves less for the next.'));
}

// ------------------------------------------------------------------------------------------------------------------
// Tab: Soul upgrades

function soulTab(ctx, S) {
  const t = S.totals;
  const affordable = S.items.filter(s => s.enhancementCovered === true).length;
  return h('div', null,
    grid('c4',
      stat('Upgrades owned', `${t.owned} / ${t.total}`),
      stat('Total levels', `${fmt(t.levels)} / ${fmt(t.maxLevels)}`, bar(t.levels, t.maxLevels)),
      stat('Jewels of Soul', S.jewelsOfSoul != null ? fmt(S.jewelsOfSoul) : '-', `enough for the next level of ${fmt(affordable)} upgrades`),
      stat('At max level', fmt(S.items.filter(s => s.atMaxLevel).length))),
    h('h2', null, 'Soul Upgrades'),
    dataTable([
      { key: 'name', title: 'Upgrade', render: s => h('div', null, h('strong', null, s.name), ' ',
        s.upgradeOwned ? null : badge('Upgrade not bought', 'bad'), s.atMaxLevel ? badge('max', 'good') : null,
        s.levelValid ? null : small('The level in the save is above the maximum in the game data.', 'bad')) },
      { key: 'level', title: 'Level', num: true, render: s => progressCell(s.level, s.maxLevel) },
      { key: 'effect', title: 'Effect (base text)', value: s => s.effect.text },
      { key: 'effectiveValue', title: 'Value now', num: true,
        render: s => (s.effectiveValue == null ? '-' : h('div', null, fmt(s.effectiveValue),
          small(`base ${s.baseValue != null ? fmt(s.baseValue) : '-'}${s.bonusPerLevelPct != null ? `, +${fmt(s.bonusPerLevelPct)}% per level` : ''}`, 'num muted'))) },
      { key: 'nextValue', title: 'Next level', num: true, render: s => (s.nextValue != null ? fmt(s.nextValue) : h('span', { class: 'muted' }, s.atMaxLevel ? 'max' : '-')) },
      { key: 'enhancementCost', title: 'Cost (Jewels of Soul)', num: true,
        render: s => (s.enhancementCost != null ? h('span', { class: s.enhancementCovered === true ? 'good' : s.enhancementCovered === false ? 'bad' : '' }, fmt(s.enhancementCost)) : h('span', { class: 'muted' }, '-')) },
    ], S.items, { ctx, stateKey: 'tSoul', search: S.items.length > 12, limit: 100, emptyText: 'No Soul Upgrades in the game data.' }),
    note((S.notes ?? []).join(' ') || 'Each enhancement level adds the same step to the value and costs the same number of Jewels of Soul.'));
}

// ------------------------------------------------------------------------------------------------------------------

export default {
  id: 'crafting', title: 'Materials & crafting',
  render(ctx) {
    const { game, save } = ctx;
    return page('Materials & crafting',
      'What you can craft right now and what the rest still needs. Further tabs: minions, Divinities and Soul Upgrades.',
      tabs(ctx, 'tab', [
        { id: 'materials', title: 'Materials', render: () => materialsTab(ctx, materials(game, save)) },
        { id: 'crafting', title: 'Crafting', render: () => craftingTab(ctx, crafting(game, save)) },
        { id: 'minions', title: 'Minions', render: () => minionsTab(ctx, minions(game, save)) },
        { id: 'divinities', title: 'Divinities', render: () => divinitiesTab(ctx, divinities(game, save)) },
        { id: 'soul', title: 'Soul upgrades', render: () => soulTab(ctx, soulUpgrades(game, save)) },
      ]));
  },
};
