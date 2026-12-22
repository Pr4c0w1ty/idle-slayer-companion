// "Dimensions and enemies" view: what lives where and what it is worth. Evolution chains, Giants, Bestiary, bosses.
// Presentation only: everything shown comes from state/progress.js (base values, states, costs, Mastery, notes); no game formulas.
import { h, page, card, grid, stat, badge, note, tabs, select, dataTable, bar, kv, empty, fmt } from './ui.js';
import { bestiary, dimensions, overview } from '../state/progress.js';

const UP_STATES = {
  owned: { label: 'owned', kind: 'good' },
  available: { label: 'ready to buy', kind: 'accent' },
  locked: { label: 'locked', kind: 'warn' },
  never: { label: 'never obtained', kind: '' },
};
const CURRENCY = { coins: 'Coins', usp: 'USP', none: '' };
const ACTIVE_ROW = { background: 'rgba(224, 169, 74, .09)' };
const GROUP_CELL = { background: 'var(--panel2)' };
const PLAIN_LIST = { margin: '0', paddingLeft: '18px' };

const muted = (...c) => h('span', { class: 'muted' }, c);
const tip = (node, text) => { node.title = text; return node; };
const sum = (list, f) => list.reduce((a, x) => a + (f(x) || 0), 0);
const activeForm = c => (c.activeIndex >= 0 ? c.forms[c.activeIndex] : null);
const best = (forms, f = x => x.souls) => forms.reduce((a, x) => (!a || f(x) > f(a) ? x : a), null);
const dateTime = unix => new Date(unix * 1000).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
const clock = s => (s == null ? null : `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`);

function upgradeBadge(up) {
  const s = UP_STATES[up.state] ?? { label: up.state, kind: '' };
  return up.state === 'available' && up.affordable ? badge('ready to buy, affordable', 'good') : badge(s.label, s.kind);
}
/** What the game charges now (the player's discounts applied); the base cost only as a fallback. */
const priceOf = up => up.effectiveCost ?? up.cost;
const costText = up => (priceOf(up) != null ? `${fmt(priceOf(up))} ${CURRENCY[up.currency] ?? ''}`.trim() : '');
/** Cost as muted text; the base cost goes into the tooltip when a discount applies. */
function costNode(up) {
  const el = muted(costText(up));
  if (up.cost != null && priceOf(up) !== up.cost) el.title = `Base cost ${fmt(up.cost)} ${CURRENCY[up.currency] ?? ''}; your discounts are already applied.`;
  return el;
}

const killsToGo = (n, level) => `${fmt(n)} ${n === 1 ? 'kill' : 'kills'} to Level ${level}`;
/** Bestiary Mastery of a chain: level badge, and until the last level a bar with the kills still to go. */
function masteryCell(m) {
  if (!m) return muted('–');
  const max = m.nextTierAt == null;
  return [
    h('div', null, badge(`Level ${m.tier}${max ? ' (max)' : ''}`, max ? 'good' : m.tier ? 'info' : '')),
    max ? null : [bar(m.kills, m.nextTierAt), h('div', { class: 'muted' }, killsToGo(m.killsToNextTier, m.tier + 1))],
  ];
}
/** The same in one line, for the header row of a chain. */
function masteryInline(m) {
  if (!m) return null;
  if (m.nextTierAt == null) return [muted(' · Mastery '), badge(`Level ${m.tier} (max)`, 'good')];
  return [muted(' · Mastery '), badge(`Level ${m.tier}`, m.tier ? 'info' : ''),
    h('span', { style: { display: 'inline-block', width: '90px', verticalAlign: 'middle', margin: '0 6px' } }, bar(m.kills, m.nextTierAt)),
    muted(killsToGo(m.killsToNextTier, m.tier + 1))];
}
const masterySort = m => (m ? m.tier + (m.nextTierAt == null ? 0 : Math.min(m.ratioToNextTier ?? 0, 0.999)) : null);
/** Where a form sits in its chain relative to the active one: past | active | next | later. */
function placeOf(c, i) {
  if (i === c.activeIndex) return 'active';
  if (i < c.activeIndex) return 'past';
  return i === c.activeIndex + 1 ? 'next' : 'later';
}
const PLACE_BADGE = { active: () => badge('active', 'accent'), next: () => badge('next', 'info'), past: () => null, later: () => null };
const PLACE_TEXT = { active: 'active', next: 'next', past: 'earlier', later: 'later' };

function traits(f) {
  const out = [];
  if (f.element) out.push(badge(f.element, 'info'));
  if (f.flying) out.push(badge('flying'));
  if (f.spiritual) out.push(tip(badge('spiritual'), 'isSpiritual flag in the game data.'));
  if (f.arrowImmune) out.push(badge('immune to arrows', 'warn'));
  if (f.drop) out.push(muted(`drop: ${f.drop.name}`));
  return out.length ? out.flatMap(x => [x, ' ']) : muted('–');
}
const traitsText = f => [f.element, f.flying ? 'flying' : '', f.spiritual ? 'spiritual' : '', f.arrowImmune ? 'immune to arrows' : '', f.drop ? `drop: ${f.drop.name}` : ''].filter(Boolean).join(', ');
const hpCell = f => [fmt(f.hp), f.armoredHp ? [' ', tip(muted(`+${fmt(f.armoredHp)}`), 'Armored HP (maxArmoredHealth in the game data)')] : null];

/** The upgrade that unlocks a form: name, base cost, state and (when not owned) the missing requirement. */
function unlockCell(f, { withMissing = true } = {}) {
  const up = f.unlockUpgrade;
  if (!up) return muted('from the start');
  const missing = withMissing && up.state !== 'owned' ? up.missing ?? [] : [];
  return [
    h('div', null, `"${up.name}" `, upgradeBadge(up), up.uncertain ? [' ', badge('uncertain', 'warn')] : null, priceOf(up) != null ? [' ', costNode(up)] : null),
    missing.length ? h('div', { class: 'muted' }, 'Missing: ', missing.map(m => m.text).join('; ')) : null,
  ];
}

/** Evolution chains as one table: a header row per chain, then every form; the active form is highlighted. */
function chainTable(chains, emptyText) {
  if (!chains.length) return empty(emptyText);
  const head = [['Form', ''], ['Type and traits', ''], ['Souls', 'num'], ['Coins', 'num'], ['HP', 'num'], ['Kills', 'num'], ['Upgrade that unlocks the form', '']];
  const body = chains.flatMap(c => {
    const act = activeForm(c);
    return [
      h('tr', null, h('td', { colSpan: head.length, style: GROUP_CELL },
        h('strong', null, c.name), ' ',
        act ? muted(`active form: ${act.name}`) : badge('not unlocked yet', 'bad'),
        muted(` · forms: ${c.forms.filter(f => f.unlocked).length}/${c.forms.length} · total kills: ${fmt(c.totalKills)}`),
        c.nextEvolution ? null : muted(c.activeIndex === c.forms.length - 1 ? ' · final form' : ''),
        masteryInline(c.mastery))),
      ...c.forms.map((f, i) => {
        const place = placeOf(c, i);
        return h('tr', { style: place === 'active' ? ACTIVE_ROW : null },
          h('td', null, muted(`${i + 1}. `), h('span', { class: place === 'active' ? 'accent' : place === 'later' ? 'muted' : '' }, f.name), ' ', PLACE_BADGE[place]()),
          h('td', null, traits(f)),
          h('td', { class: 'num' }, fmt(f.souls)), h('td', { class: 'num' }, fmt(f.coins)), h('td', { class: 'num' }, hpCell(f)),
          h('td', { class: 'num' }, fmt(f.kills)),
          h('td', null, unlockCell(f, { withMissing: place === 'next' || (place === 'later' && f.unlockUpgrade?.state === 'available') })));
      }),
    ];
  });
  return h('div', { class: 'table-wrap', style: { maxHeight: 'none' } }, h('table', { class: 'data' },
    h('thead', null, h('tr', null, head.map(([t, cls]) => h('th', { class: cls }, t)))), h('tbody', null, body)));
}

// ---------------------------------------------------------------------------------------------------------------
// Dimensions

function eventLine(ev) {
  return h('div', null, ev.name, ' ',
    ev.active ? badge(ev.endsUnix != null ? `active until ${dateTime(ev.endsUnix)}` : 'active', 'good') : badge('inactive'),
    ev.edition != null ? muted(` edition ${ev.edition}`) : null,
    ev.medalTier ? muted(` · medal tier ${ev.medalTier}`) : null);
}

function mapPanel(ctx, m) {
  const unlock = m.unlockedBy
    ? [`Ascension Upgrade "${m.unlockedBy.name}" `, m.unlockedBy.owned ? badge('owned', 'good') : badge('not owned', 'bad')]
    : muted('no condition in the game data: assumed available from the start or through the story');
  return h('div', null,
    card(null,
      h('div', { class: 'row', style: { marginBottom: '8px' } },
        h('strong', { style: { fontSize: '16px' } }, m.name),
        m.unlocked ? badge(m.unlockAssumed ? 'available (assumed)' : 'unlocked', 'good') : badge('locked', 'bad'),
        m.current ? badge('you are here', 'accent') : null,
        m.inPortalCycle ? tip(badge('in Portals Cycle', 'info'), 'The dimension is on the "Portals Cycle" list in the save.') : null),
      kv([
        ['Unlock', unlock],
        ['Visited', m.visited == null ? muted('no visit achievement in the game data') : m.visited ? 'yes' : 'no'],
        ['Events', m.events.length ? m.events.map(eventLine) : muted('none')],
      ])),
    h('h2', null, `Enemies (${m.enemies.length})`),
    chainTable(m.enemies, 'This dimension has no regular enemies in the game data.'),
    h('h2', null, `Giants (${m.giants.length})`),
    chainTable(m.giants, 'This dimension has no Giants in the game data.'));
}

function comparison(ctx, D) {
  const rows = D.maps.map(m => {
    const all = [...m.enemies, ...m.giants], forms = all.flatMap(c => c.forms);
    const top = best(m.enemies.map(activeForm).filter(Boolean));
    const giant = best(m.giants.map(activeForm).filter(Boolean));
    return {
      m, name: m.name, enemies: m.enemies.length, top, giant,
      formsUnlocked: forms.filter(f => f.unlocked).length, forms: forms.length,
      kills: sum(all, c => c.totalKills), pending: all.filter(c => c.nextEvolution).length,
    };
  });
  const stateOf = m => (m.unlocked
    ? badge(m.unlockAssumed ? 'available (assumed)' : 'unlocked', 'good')
    : tip(badge('locked', 'bad'), m.unlockedBy ? `Requires Ascension Upgrade "${m.unlockedBy.name}"` : ''));
  const soulsCell = f => [h('div', null, fmt(f.souls)), h('div', { class: 'muted' }, f.name)];
  return dataTable([
    { key: 'name', title: 'Dimension', value: r => `${r.name} ${r.m.unlocked ? 'unlocked' : 'locked'}`,
      render: r => [h('div', null, r.name), h('div', null, stateOf(r.m), r.m.current ? [' ', badge('you are here', 'accent')] : null)] },
    { key: 'enemies', title: 'Enemies', num: true },
    { key: 'formsUnlocked', title: 'Forms', num: true, value: r => (r.forms ? r.formsUnlocked / r.forms : null), render: r => `${r.formsUnlocked} / ${r.forms}` },
    { key: 'top', title: 'Best Souls', num: true, value: r => r.top?.souls ?? null, render: r => (r.top ? soulsCell(r.top) : muted('–')) },
    { key: 'giant', title: 'Giant Souls', num: true, value: r => r.giant?.souls ?? null,
      render: r => (r.giant ? soulsCell(r.giant) : r.m.giants.length ? badge('not unlocked', 'bad') : muted('–')) },
    { key: 'kills', title: 'Kills', num: true },
    { key: 'pending', title: 'Evolutions left', num: true },
  ], rows, { ctx, stateKey: 'cmpTable', onRow: r => { ctx.state.map = r.m.id; ctx.rerender(); }, emptyText: 'No dimensions in the game data.' });
}

function dimensionsTab(ctx, D) {
  if (!D.maps.length) return empty('No dimensions in the game data.');
  if (!D.maps.some(m => m.id === ctx.state.map)) ctx.state.map = (D.maps.find(m => m.current) ?? D.maps[0]).id;
  return h('div', null,
    card('Dimension comparison', comparison(ctx, D),
      h('div', { class: 'muted' }, 'Souls are base values of the active forms: the best regular enemy and the Giant. "Kills" adds up the counters of the enemies ',
        'living in the dimension (an enemy that lives in several dimensions counts in each). "Evolutions left": chains that still have a next form to unlock. ',
        'Click a row to open the dimension below.')),
    h('h2', null, 'Dimension'),
    tabs(ctx, 'map', D.maps.map(m => ({
      id: m.id, title: [m.name, m.unlocked ? null : muted(' (locked)')], render: () => mapPanel(ctx, m),
    }))));
}

// ---------------------------------------------------------------------------------------------------------------
// Bestiary

function bestiaryTab(ctx, B) {
  const t = B.totals, M = t.mastery ?? null, hidden = B.chains.filter(c => c.hidden).length;
  const viewSel = select(ctx, 'bView', [{ value: 'chains', label: 'evolution chains' }, { value: 'forms', label: 'every form separately' }], { label: 'Show' });
  const filters = {
    all: { label: 'all', test: () => true },
    normal: { label: 'regular enemies', test: c => !c.giant },
    giants: { label: 'Giants', test: c => c.giant },
    pending: { label: 'with an evolution left', test: c => !!c.nextEvolution },
    noMap: { label: 'outside dimensions and Bonus Stages', test: c => !c.maps.length },
    hidden: { label: 'hidden in the Bestiary', test: c => c.hidden },
  };
  const filterSel = select(ctx, 'bFilter', Object.entries(filters).map(([k, f]) => ({ value: k, label: `${f.label} (${B.chains.filter(f.test).length})` })), { label: 'Enemies' });
  const chains = B.chains.filter((filters[ctx.state.bFilter] ?? filters.all).test);
  const chainBadges = c => [c.giant ? [' ', badge('Giant', 'accent')] : null, c.hidden ? [' ', tip(badge('hidden'), 'hideInBestiary in the game data: not counted in the Bestiary summary.')] : null];
  const where = c => (c.maps.length ? c.maps.join(', ') : '–');

  const table = ctx.state.bView === 'forms'
    ? dataTable([
      { key: 'name', title: 'Form', value: r => `${r.f.name} | ${PLACE_TEXT[r.place]}`, render: r => [r.f.name, ' ', PLACE_BADGE[r.place]()] },
      { key: 'chain', title: 'Chain and location', value: r => `${r.c.name} ${r.i + 1}/${r.c.forms.length} | ${where(r.c)}`,
        render: r => [h('div', null, r.c.name, muted(` ${r.i + 1}/${r.c.forms.length}`), chainBadges(r.c)),
          h('div', { class: 'muted' }, where(r.c), r.c.mastery ? ` · Mastery Level ${r.c.mastery.tier}` : '')] },
      { key: 'traits', title: 'Type and traits', value: r => traitsText(r.f), render: r => traits(r.f) },
      { key: 'souls', title: 'Souls', num: true, value: r => r.f.souls, render: r => fmt(r.f.souls) },
      { key: 'coins', title: 'Coins', num: true, value: r => r.f.coins, render: r => fmt(r.f.coins) },
      { key: 'hp', title: 'HP', num: true, value: r => r.f.hp, render: r => hpCell(r.f) },
      { key: 'kills', title: 'Kills', num: true, value: r => r.f.kills, render: r => fmt(r.f.kills) },
      { key: 'upgrade', title: 'Unlocking upgrade', value: r => (r.f.unlockUpgrade ? `${r.f.unlockUpgrade.name} ${UP_STATES[r.f.unlockUpgrade.state]?.label ?? ''}` : ''), render: r => unlockCell(r.f, { withMissing: false }) },
    ], chains.flatMap(c => c.forms.map((f, i) => ({ c, f, i, place: placeOf(c, i) }))),
    { ctx, stateKey: 'formsTable', search: true, emptyText: 'No enemy matches the filters.' })
    : dataTable([
      { key: 'index', title: '#', num: true, value: c => c.bestiaryIndex, render: c => (c.bestiaryIndex != null ? fmt(c.bestiaryIndex) : muted('–')) },
      { key: 'name', title: 'Enemy, active form, location', value: c => `${c.name} | ${c.activeForm ?? 'not unlocked'} | ${where(c)}`, render: c => [
        h('div', null, c.name, chainBadges(c)),
        h('div', null, c.activeForm ? [muted('active: '), h('span', { class: 'accent' }, c.activeForm)] : badge('not unlocked', 'bad')),
        h('div', { class: 'muted' }, where(c))] },
      { key: 'forms', title: 'Forms', num: true, value: c => c.forms.filter(f => f.unlocked).length / c.forms.length, render: c => `${c.forms.filter(f => f.unlocked).length} / ${c.forms.length}` },
      { key: 'souls', title: 'Souls', num: true, value: c => activeForm(c)?.souls ?? null, render: c => (activeForm(c) ? fmt(activeForm(c).souls) : muted('–')) },
      { key: 'coins', title: 'Coins', num: true, value: c => activeForm(c)?.coins ?? null, render: c => (activeForm(c) ? fmt(activeForm(c).coins) : muted('–')) },
      { key: 'hp', title: 'HP', num: true, value: c => activeForm(c)?.hp ?? null, render: c => (activeForm(c) ? hpCell(activeForm(c)) : muted('–')) },
      { key: 'totalKills', title: 'Kills', num: true },
      { key: 'mastery', title: 'Mastery', value: c => masterySort(c.mastery), render: c => masteryCell(c.mastery) },
      { key: 'next', title: 'Next evolution', value: c => (c.nextEvolution ? `${c.nextEvolution.form} ${c.nextEvolution.upgrade.name}` : ''), render: c => {
        const n = c.nextEvolution;
        if (!n) return muted(c.activeIndex < 0 ? 'unlock it first' : c.activeIndex === c.forms.length - 1 ? 'final form' : '–');
        const up = n.upgrade;
        return [h('div', null, n.form, muted(` · Souls ${fmt(n.souls)}, Coins ${fmt(n.coins)}`)),
          h('div', null, muted(`"${up.name}" `), costNode(up), ' ', upgradeBadge(up)),
          up.missing?.length ? h('div', { class: 'muted' }, 'Missing: ', up.missing.map(m => m.text).join('; ')) : null];
      } },
    ], chains, { ctx, stateKey: 'chainsTable', search: true, emptyText: 'No enemy matches the filters.' });

  return h('div', null,
    grid('c2',
      card('Bestiary summary', kv([
        ['Evolution chains', [fmt(t.chains), hidden ? muted(` (+${hidden} hidden, not counted here)`) : null]],
        ['Forms unlocked', [`${fmt(t.formsUnlocked)} / ${fmt(t.forms)}`, bar(t.formsUnlocked, t.forms, 'good')]],
        ['Forms killed at least once', [`${fmt(t.formsSeen)} / ${fmt(t.forms)}`, bar(t.formsSeen, t.forms)]],
        ['Evolutions left to unlock', fmt(t.evolutionsLeft)],
        ['Giants unlocked', [`${fmt(t.giantsUnlocked)} / ${fmt(t.giants)}`, t.giants !== t.giantsInDimensions ? muted(` (${fmt(t.giantsInDimensionsUnlocked)} / ${fmt(t.giantsInDimensions)} in dimensions)`) : null]],
        ['Enemies killed in total', fmt(t.kills)],
        M ? ['At max Mastery Level', [`${fmt(M.atMax)} / ${fmt(M.entries)}`, bar(M.atMax, M.entries, 'good')]] : null,
        M ? ['Enemies per Mastery Level', M.byTier.map((n, tier) => `Level ${tier}: ${fmt(n)}`).reverse().join(' · ')] : null,
      ])),
      card('Closest to the next Mastery Level', M?.closest?.length
        ? M.closest.map(x => h('div', { style: { marginBottom: '10px' } },
          h('div', { class: 'row' }, h('strong', null, x.name), badge(`Level ${x.tier}`, x.tier ? 'info' : ''), muted(killsToGo(x.killsToNextTier, x.tier + 1))),
          bar(x.kills, x.nextTierAt),
          h('div', { class: 'muted' }, `${fmt(x.kills)} / ${fmt(x.nextTierAt)} kills`)))
        : muted(M && M.atMax === M.entries ? 'Every enemy is at the max Mastery Level.' : 'No enemy with kills is short of a Mastery Level.'))),
    h('div', { class: 'row', style: { margin: '14px 0 10px' } }, viewSel, filterSel),
    table,
    h('p', { class: 'muted' }, ctx.state.bView === 'forms'
      ? 'Souls, Coins and HP are the base values of each form. "+N" next to HP is Armored HP.'
      : 'Souls, Coins and HP are the base values of the active form. "+N" next to HP is Armored HP. Mastery counts the kills of the whole chain.'));
}

// ---------------------------------------------------------------------------------------------------------------
// Bonus Stages, bosses, minigames

function extras(ctx, D, shownNotes) {
  const MINIGAME = { ascendingHeights: 'Ascending Heights', grappleRun: 'Grapple Run' };
  const runCols = withKind => [
    { key: 'name', title: 'Name' },
    withKind ? { key: 'kind', title: 'Type', value: r => MINIGAME[r.kind] ?? r.kind } : null,
    { key: 'completions', title: 'Completions', num: true },
    { key: 'bestTimeSeconds', title: 'Best time (assumed)', num: true, render: r => clock(r.bestTimeSeconds) ?? muted('–') },
    { key: 'played', title: 'Played', value: r => (r.played ? 'yes' : 'no'), render: r => (r.played ? badge('yes', 'good') : badge('no')) },
  ].filter(Boolean);
  const bonusRows = D.bonusStages.map(b => ({ name: b.name, chains: b.enemies }));
  const n = D.bonusStages.length + D.bosses.length + D.minigames.length;
  return h('details', { open: !!ctx.state.extraOpen, ontoggle: e => { ctx.state.extraOpen = e.target.open; }, style: { marginTop: '22px' } },
    h('summary', null, `Bonus Stages, bosses and minigames (${n})`),
    (D.notes ?? []).filter(x => !shownNotes.includes(x)).map(x => note(x, 'warn')),
    h('h2', null, `Bonus Stages (${D.bonusStages.length})`),
    dataTable([
      { key: 'name', title: 'Bonus Stage' },
      { key: 'enemies', title: 'Enemies (active form, base values)', value: r => r.chains.map(c => c.name).join(', '), render: r => (r.chains.length
        ? r.chains.map(c => {
          const f = activeForm(c);
          return h('div', null, f ? f.name : c.name, c.giant ? [' ', badge('Giant', 'accent')] : null, ' ',
            f ? muted(`Souls ${fmt(f.souls)}, Coins ${fmt(f.coins)}, HP ${fmt(f.hp)}, killed ${fmt(c.totalKills)}`) : badge('not unlocked', 'bad'));
        })
        : muted('no enemies in the game data')) },
    ], bonusRows, { emptyText: 'No Bonus Stages in the game data.' }),
    h('h2', null, `Bosses (${D.bosses.length})`),
    dataTable(runCols(false), D.bosses, { ctx, stateKey: 'bossTable', emptyText: 'No bosses in the game data.' }),
    h('h2', null, `Minigames (${D.minigames.length})`),
    dataTable(runCols(true), D.minigames, { ctx, stateKey: 'miniTable', emptyText: 'No minigames in the game data.' }));
}

// ---------------------------------------------------------------------------------------------------------------

export default {
  id: 'world', title: 'Dimensions and enemies',
  render(ctx) {
    const { game, save } = ctx;
    const D = dimensions(game, save, { now: Date.now() / 1000 }), B = bestiary(game, save);
    const cycle = overview(game, save).location.portalsCycle ?? [];
    const current = D.maps.find(m => m.current) ?? null, t = B.totals, notes = B.notes ?? [];
    return page('Dimensions and enemies', 'What lives where and what it is worth: enemies, their evolutions, Giants and the Bestiary.',
      grid('auto',
        stat('Dimensions unlocked', `${D.totals.unlocked} / ${D.totals.maps}`, current ? `now: ${current.name}` : null),
        stat('Giants unlocked', `${D.totals.giantsUnlocked} / ${D.totals.giants}`, 'Giants that spawn in dimensions'),
        stat('Bestiary forms', `${fmt(t.formsUnlocked)} / ${fmt(t.forms)}`, bar(t.formsUnlocked, t.forms, 'good')),
        stat('Evolutions left to unlock', fmt(t.evolutionsLeft)),
        t.mastery ? stat('At max Mastery Level', `${fmt(t.mastery.atMax)} / ${fmt(t.mastery.entries)}`, bar(t.mastery.atMax, t.mastery.entries, 'good')) : null,
        stat('Enemies killed', fmt(t.kills), 'since the start of the game, offline included')),
      note([
        h('ul', { style: PLAIN_LIST },
          notes.map(n => h('li', null, n)),
          h('li', null, 'Upgrade costs are what the game charges you now (your discounts applied; hover a cost for the base cost). A form that is locked today can still have kills from earlier ascensions.')),
        cycle.length ? h('div', { class: 'muted', style: { marginTop: '6px' } }, `Portals Cycle in the save: ${cycle.map(c => c.name).join(' → ')}`) : null]),
      tabs(ctx, 'tab', [
        { id: 'dims', title: `Dimensions (${D.maps.length})`, render: () => dimensionsTab(ctx, D) },
        { id: 'bestiary', title: `Bestiary (${B.chains.length})`, render: () => bestiaryTab(ctx, B) },
      ]),
      extras(ctx, D, notes));
  },
};
