// View: Minigames & mechanics. How the game really decides things (read from its own code) and what that means
// for this save. Presentation only: every rule, constant and number comes from engine/mechanics.js.
// Settings kept in ctx.state: tab, offlineDim (dimension shown in the offline kill table), plus the sorting /
// search state of the tables.
import { h, page, card, grid, stat, badge, note, tabs, dataTable, kv, bar, empty, fmt } from './ui.js';
import * as M from '../engine/mechanics.js';
import * as INC from '../engine/income.js';

const TITLE = 'Minigames & mechanics';
const LEAD = 'How the game really decides things, read from its own code, and what that means for your save: the best way to open a Chest Hunt, which event a Random Box rolls, where the next portals lead, where to park offline, what drops where, and what the Slayers Lounge pays.';
const VALUE_RUNS = 40000;     // hunts per "what is it worth" row (each row is simulated in its own step)

// one slow result per save: { chest: full guide, values: { base, rows, done } }
const cache = new WeakMap();
const memoOf = save => { let m = cache.get(save); if (!m) cache.set(save, m = { chest: null, values: null }); return m; };
let job = 0;                  // id of the running background computation; a newer render cancels the older one

// ───────────────────────────── formatting ─────────────────────────────

const CONF = { D: ['code', 'good', 'Read directly from the game code'], G: ['code, with gaps', 'warn', 'Read from the game code, but a branch or a callee was not followed'], I: ['inferred', 'info', 'Inferred: not read directly from the code'] };
const conf = c => { const [text, kind, title] = CONF[c] ?? CONF.I; const b = badge(text, kind); b.title = title; return b; };
const muted = (...c) => h('span', { class: 'muted' }, c);
const small = (...c) => h('div', { class: 'muted', style: { fontSize: '12px' } }, c);
const pc = (x, d = 1) => (x == null || !Number.isFinite(x) ? '–' : `${(x * 100).toFixed(d)}%`);
const fx = (x, d = 2) => (x == null || !Number.isFinite(x) ? '–' : `×${x >= 100 ? fmt(x, 0) : x.toFixed(d)}`);
const int = n => (n == null || !Number.isFinite(n) ? '–' : Math.round(n).toLocaleString('en-US'));
const dec = (n, d = 1) => (n == null || !Number.isFinite(n) ? '–' : n.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: 0 }));
const oneIn = p => (p > 0 && Number.isFinite(1 / p) ? `1 in ${int(1 / p)}` : 'never');
function dur(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return '–';
  const s = Math.round(seconds);
  if (s < 90) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`;
  return `${Math.floor(s / 3600)} h${Math.floor(s % 3600 / 60) ? ` ${Math.floor(s % 3600 / 60)} min` : ''}`;
}
/** A big number the way the game writes it ("4.40 Dv"); the tooltip has the scientific form. */
function big(ctx, n, from = 10000) {
  if (n == null || !Number.isFinite(n)) return '–';
  const text = typeof INC.abbreviateNumber === 'function' ? INC.abbreviateNumber(n, { symbols: typeof INC.numberSymbols === 'function' ? INC.numberSymbols(ctx.game) : undefined, fromValue: from }) : fmt(n);
  return h('span', { title: fmt(n) }, text);
}
const sp = (ctx, n) => big(ctx, n, 1e8);

const factItem = f => h('li', { style: { margin: '0 0 7px' } }, f.text, ' ', conf(f.conf));
const factList = facts => h('ul', { style: { margin: '0', paddingLeft: '18px', maxWidth: '110ch' } }, facts.map(factItem));
const steps = list => h('ol', { style: { margin: '0', paddingLeft: '22px', maxWidth: '100ch', fontSize: '15px' } }, list.map(s => h('li', { style: { margin: '0 0 8px' } }, s)));
const gap = (px = 14) => h('div', { style: { height: `${px}px` } });
const yes = (v, on = 'owned', off = 'not owned') => (v ? badge(on, 'good') : badge(off));
const link = (ctx, id, text) => h('a', { href: `#${id}`, onclick: e => { e.preventDefault(); ctx.navigate(id); } }, text);

/** Static table inside a scrolling frame. cols: [{ title, num?, width?, wrap?, render: row => Node|string }] */
function table(cols, rows, { rowStyle, bare = false } = {}) {
  const t = h('table', { class: 'data' },
    h('thead', null, h('tr', null, cols.map(c => h('th', { class: c.num ? 'num' : '', style: { whiteSpace: 'normal', verticalAlign: 'bottom', width: c.width ?? null, position: 'static' } }, c.title)))),
    h('tbody', null, rows.map(r => h('tr', { style: rowStyle ? rowStyle(r) : null }, cols.map(c => h('td', { class: c.num ? 'num' : '', style: c.wrap ? { whiteSpace: 'normal', minWidth: c.minWidth ?? '220px' } : null }, c.render(r)))))));
  return bare ? h('div', { style: { overflowX: 'auto' } }, t) : h('div', { class: 'table-wrap', style: { maxHeight: 'none' } }, t);
}
const HIGHLIGHT = { background: 'rgba(224, 169, 74, .09)' };
const section = (title, ...body) => [h('h2', null, title), body];
const rulesCard = (title, facts) => card(title, factList(facts));
const legend = () => h('div', { class: 'row', style: { margin: '0 0 14px', fontSize: '12px', gap: '6px' } }, muted('Every statement says how sure it is:'),
  conf('D'), muted('read directly from the game code ·'), conf('G'), muted('read, but a branch was not followed ·'), conf('I'), muted('deduced, not read'));

/** Runs fn in a try block and shows an error box instead of breaking the whole screen. */
function safe(title, fn) {
  try { return fn(); } catch (e) { console.error(e); return h('div', { class: 'error-box' }, `Error in "${title}":\n${e.stack || e}`); }
}

// ───────────────────────────── Chest Hunt ─────────────────────────────

function policyTable(ctx, g) {
  const best = g.recommended.value;
  return table([
    { title: 'Opening policy', wrap: true, render: p => [p.label, ' ', p.recommended ? badge('recommended', 'good') : p.naive ? badge('naive', 'warn') : null] },
    { title: 'Payout per hunt', num: true, render: p => h('span', { title: `standard error ${p.se.toFixed(1)}` }, dec(p.value, 0)) },
    { title: 'vs recommended', num: true, render: p => (p.recommended ? muted('–') : h('span', { class: p.behind > 2 * p.behindSe ? 'bad' : 'muted', title: `${p.behind.toFixed(1)} behind, ± ${p.behindSe.toFixed(1)} on the same boards` }, `${((p.value / best - 1) * 100).toFixed(1)}%`)) },
    { title: '', width: '120px', render: p => bar(p.value, best, p.recommended ? 'good' : '') },
    { title: 'Safe chests opened', num: true, render: p => dec(p.safeOpened, 1) },
    { title: 'Final multiplier', num: true, render: p => fx(p.multiplier, 1) },
    { title: 'Perfect hunt', num: true, render: p => pc(p.perfect, 2) },
  ], [...g.policies].sort((a, b) => b.value - a.value), { rowStyle: p => (p.recommended ? HIGHLIGHT : null) });
}

// Tokens per chest move in whole steps: say how much of the player's bonus counts and what the next token needs.
function tokenStepLine(step, kind) {
  if (!step) return null;
  const names = step.sources.map(s => `${s.name} +${dec(s.value, 1)}%`).join(', ');
  return h('div', null, h('b', null, `${int(step.tokensPerChest)} ${kind} ${step.tokensPerChest === 1 ? 'token' : 'tokens'} per chest`),
    `: your bonuses add up to +${dec(step.bonusPercent, 1)}%${names ? ` (${names})` : ''}; every started +100% is one more token (the game rounds 1 + sum ÷ 100 up). `,
    step.bonusPercent <= 0 ? 'Any bonus of this kind, however small, gives a second token. '
      : step.missingPercent > 0 ? `Token ${int(step.tokensPerChest + 1)} needs the sum to pass +${int(step.nextAbovePercent)}%, so ${dec(step.missingPercent, 1)}% more; a smaller extra bonus of this kind changes nothing. `
        : 'You sit exactly on a step: any further bonus of this kind gives one more token. ',
    conf('G'));
}

function chestResult(ctx, g) {
  const rec = g.recommended, H = g.perHunt, T = g.tokens;
  return h('div', null,
    card('Your best opening order',
      steps(g.steps),
      small(`Found by playing ${int(g.simulation.runs)} simulated hunts per policy on your board (seed ${g.simulation.seed}). Payout = token chests × final multiplier; one token chest is ${int(T.coinTokensPerChest)} coin tokens${g.setup.greatLoot ? ` and ${int(T.soulTokensPerChest)} soul tokens` : ''}.`)),
    gap(),
    grid('c4',
      stat('Expected payout per hunt', dec(rec.value, 0), 'token chests × final multiplier'),
      stat('Safe chests opened', dec(rec.safeOpened, 1), `of ${g.board.safeChests} (without any protection: ${dec(g.board.unprotectedSafeChests, 1)})`),
      stat('Final multiplier', fx(rec.multiplier, 1), 'average, multipliers add up'),
      stat('Perfect hunt', pc(rec.perfect, 2), `${oneIn(rec.perfect)} hunts; your record: ${int(g.counters.perfect)} of ${int(g.counters.hunts)}`)),
    section('Policies compared', policyTable(ctx, g),
      small('Every policy played the same boards, so the differences are much more precise than the single values. "Naive" = what players usually do.')),
    section('What a hunt pays',
      grid('c4',
        stat('Coins per hunt', big(ctx, H.coins), [int(H.coinTokens), ' coin tokens × ', big(ctx, T.coinToken)]),
        stat('Slayer Points per hunt', sp(ctx, H.slayerPoints), [int(H.soulTokens), ' soul tokens × ', sp(ctx, T.soulTokenSlayerPoints)]),
        stat('Coins per hour', big(ctx, g.perHour.coins), `up to ${dec(g.perHour.hunts, 1)} hunts per hour`),
        stat('Slayer Points per hour', sp(ctx, g.perHour.slayerPoints), 'pending until you ascend')),
      note([
        h('div', null, 'A key appears every ', h('b', null, `${g.key.min} to ${g.key.max} seconds`), ` of runner time (mean ${dur(g.key.mean)}), so ${dec(g.perHour.hunts, 1)} hunts per hour is the ceiling: the timer stops while you are in a minigame. `, conf('D')),
        h('div', null, T.basis === 'loadout'
          ? ['Token values are priced with your ', h('b', null, T.loadoutName), ', because the game equips it for the hunt. With what you wear right now a coin token is ', big(ctx, T.equippedNow.coinToken), ' and a soul token ', sp(ctx, T.equippedNow.soulTokenSlayerPoints), ' Slayer Points (what the Stats screen shows). ', conf('I')]
          : ['Token values use the items you wear right now (no auto-equipped Chest Hunt loadout found). ', conf('G')]),
        tokenStepLine(T.steps?.soul, 'soul'),
        tokenStepLine(T.steps?.coin, 'coin'),
        H.armoryItems > 0 ? h('div', null, `Shields: ${dec(H.armoryItems * 100, 1)} per 100 hunts (armory chests that actually get opened).`) : null,
      ])),
  );
}

function protectionsCard(ctx, g, values) {
  const worth = Object.fromEntries((values?.rows ?? []).map(r => [r.id, r]));
  const idOf = { 'Chest Hunt Saver': 'saver', 'Crystal Saver': 'crystal', 'Reinforced Crystal Saver': 'reinforced', 'Multiplier Manifest': 'manifest', 'Chest Multiplier Bonus': 'bonus', 'Multiplier Increaser': 'increaser',
    'x2 Next Pick': 'x2', 'x2 x2': 'x2x2', 'Chain Lightning': 'chain', 'Mimic Slay Chance': 'slay' };
  const gainCell = p => {
    const w = worth[idOf[p.id]];
    if (!idOf[p.id]) return muted('–');
    if (!w) return muted(values && !values.done ? '…' : '–');
    const text = `${w.gain >= 0 ? '+' : ''}${(w.gain * 100).toFixed(1)}%`;
    return h('span', { class: w.gain > 0.005 ? 'good' : w.gain < -0.005 ? 'bad' : 'muted', title: `${p.owned ? 'Without it' : p.id === 'Mimic Slay Chance' ? 'With 3 more points' : 'With it'}: ${w.value.toFixed(0)} per hunt, best order: ${w.policyLabel}` },
      p.id === 'Mimic Slay Chance' ? `${text} per +3 points` : text);
  };
  return table([
    { title: 'Piece', render: p => [h('b', null, p.name), p.dark ? [' ', badge('dark divinity')] : null] },
    { title: 'You', render: p => (p.kind === 'stat' ? badge(`${p.value}%`, p.value > 0 ? 'good' : '') : yes(p.owned, p.kind === 'Divinity' ? 'active' : 'owned', p.kind === 'Divinity' ? 'not active' : 'not owned')) },
    { title: 'What it does', wrap: true, render: p => [p.effect, ' ', conf(p.conf)] },
    { title: 'Worth on your board', num: true, render: gainCell },
    { title: 'Cost', num: true, render: p => (p.cost != null ? [p.cost >= 1e6 ? sp(ctx, p.cost) : int(p.cost), ` ${p.currency ?? (p.kind === 'Divinity' ? 'DP' : p.kind === 'AscensionSkill' ? 'SP' : '')}`] : muted('–')) },
  ], g.protections);
}

function chestTab(ctx) {
  const m = memoOf(ctx.save), quick = M.chestHuntGuide(ctx.game, ctx.save, { simulate: false });
  const resultH = h('div'), protH = h('div'), diffH = h('div', { style: { marginTop: '8px' } }, muted('Shown when the simulation has finished.'));
  const drawProt = () => protH.replaceChildren(safe('Protections', () => protectionsCard(ctx, m.chest ?? quick, m.values)));
  const drawResult = () => {
    resultH.replaceChildren(safe('Chest Hunt result', () => chestResult(ctx, m.chest)));
    diffH.replaceChildren(h('ul', { style: { margin: 0, paddingLeft: '18px' } }, m.chest.differences.map(d => h('li', null, d))));
  };
  const id = ++job;
  const alive = () => id === job && resultH.isConnected;
  // "what is each piece worth": one board per step so the page stays responsive
  const runValues = () => {
    if (m.values?.done) { drawProt(); return; }
    const variations = M.chestHuntVariations(m.chest.setup), opts = { runs: VALUE_RUNS };
    let base = null, i = 0;
    const vals = { rows: [], done: false };
    m.values = vals;
    const step = () => {
      if (!alive()) { if (m.values === vals && !vals.done) m.values = null; return; }      // cancelled: the next visit starts again
      try {
        if (!base) base = M.evaluateChestHunt(m.chest.setup, opts);
        else vals.rows.push(M.chestHuntVariationValue(variations[i++], base, opts));
      } catch (e) { console.error(e); vals.done = true; drawProt(); return; }
      if (i >= variations.length) vals.done = true;
      drawProt();
      if (!vals.done) setTimeout(step, 0);
    };
    setTimeout(step, 0);
  };
  if (m.chest) { drawResult(); drawProt(); if (!m.values?.done) runValues(); }
  else {
    resultH.replaceChildren(note(`Playing ${int(M.CHEST_HUNT_SIM.runs)} simulated Chest Hunts per policy on your board to find the best opening order…`));
    drawProt();
    setTimeout(() => {                       // after the first paint
      if (!alive()) return;
      try { m.chest = M.chestHuntGuide(ctx.game, ctx.save); } catch (e) { console.error(e); resultH.replaceChildren(h('div', { class: 'error-box' }, `The simulation failed:\n${e.stack || e}`)); return; }
      drawResult();
      runValues();
    }, 30);
  }
  const b = quick.board, o = b.odds, s = quick.setup;
  return h('div', null,
    !quick.unlocked ? note('You do not own the Chest Hunt Key upgrade yet: the key does not spawn. The rules below already apply to your board.', 'warn') : null,
    quick.extinct ? note('The dark divinity Chest Extinction is active: no Chest Hunt key spawns until you switch it off (free).', 'warn') : null,
    resultH,
    section('Best moment to take the key', card(null, factList(quick.tips)),
      quick.tokens.byDimension.length > 1 ? card('Soul token value by dimension',
        h('p', { class: 'muted', style: { margin: '0 0 8px' } }, 'The soul-token rate includes the Location Souls Bonus of the dimension you stand in when the hunt starts. Relative to where you are now:'),
        h('div', { class: 'row' }, quick.tokens.byDimension.map(d => h('span', { class: `badge ${d.current ? 'accent' : d.relative > 1.001 ? 'good' : ''}`, title: `Location Souls Bonus ×${d.locationFactor.toFixed(2)}` }, `${d.name} ${fx(d.relative)}${d.current ? ' (you are here)' : ''}`)))) : null),
    section('Your protections and what each is worth', protH,
      small('"Worth" = how much the average payout changes with the piece (for pieces you own: compared with not owning it), each time with the best opening order for that board. The numbers appear one by one.')),
    section('The board',
      grid('c2',
        card('Your board', kv([
          ['Chests', `${b.chests}: ${b.mimics} mimics, ${b.safeChests} safe`],
          ['Fixed special chests', [b.savers ? `${b.savers} Saver, ` : '', b.x2 ? `${b.x2} x2 Next Pick, ` : '', b.increasers ? `${b.increasers} Multiplier Increaser, ` : '', `${b.forcedMultipliers} guaranteed multipliers`].join('')],
          ['Random chests', `${b.randomChests} (each rolled on its own)`],
          ['Multiplier chests', `${dec(b.expected.multiplierChests, 1)} on average, each ×${b.multiplierChest.min} to ×${b.multiplierChest.max} (mega: ×${b.multiplierChest.mega})`],
          ['Coin / soul chests', `${dec(b.expected.tokenChests, 1)} on average`],
          s.armory > 0 ? ['Armory chests', `${dec(b.expected.armoryChests, 2)} on average; ${pc(b.atLeastOneArmoryChest)} of boards hold at least one`] : null,
          ['Perfect chests', quick.perfect.chests.map(v => (v ? `×${v}` : 'upgrade')).join(' / ')],
          ['Still locked perfect rewards', quick.perfect.rewards.filter(r => !r.owned).map(r => r.name).join(', ') || 'none'],
        ]), small('Which perfect rewards are locked is read from the upgrades you own. ', conf('I'))),
        card('A random chest holds', table([
          { title: 'Content', render: r => r[0] }, { title: 'Chance', num: true, render: r => pc(r[1], 2) },
        ], [['Armory chest (a shield)', o.armory], [s.skinPlaced ? 'Skar skin (first one), then mega multiplier' : `Mega multiplier ×${b.multiplierChest.mega}`, o.special], ['Multiplier', o.multiplier],
          [s.greatLoot ? 'Coins and souls (Great Loot)' : 'Coins and souls', o.both], ...(s.greatLoot ? [] : [['Souls', o.souls], ['Coins', o.coins]])].filter(r => r[1] > 0), { bare: true }),
          small('Rolled per chest when the hunt starts. ', conf('D'))))),
    section('The rules', rulesCard(null, quick.rules)),
    h('details', { style: { marginTop: '14px' } }, h('summary', null, 'How this compares with the numbers in the code report'),
      diffH),
  );
}

// ───────────────────────────── Random Boxes ─────────────────────────────

function boxesTab(ctx) {
  const g = M.randomBoxGuide(ctx.game, ctx.save), S = g.silver, X = g.special;
  const lucky = g.events.find(e => e.id === 'LuckyCoins');
  return h('div', null,
    !g.unlocked ? note('No Random Box has been opened in this save yet.', 'warn') : null,
    grid('c4',
      stat('A box every', dur(g.interval.mean), `${dec(g.interval.min, 0)} to ${dec(g.interval.max, 0)} s, uniform; Stats screen: ${g.interval.statsRow}`),
      stat('Boxes per hour', dec(g.interval.boxesPerHour, 0), 'of runner time, at most'),
      stat('Lucky Coins', pc(lucky?.probability), `of your boxes (chance ${dec(lucky?.chance ?? 100, 2)} of 100)`),
      stat('Souls Bonus active', pc(g.soulsBonus.uptime), `of runner time; average souls ${fx(g.soulsBonus.meanFactor)}`)),
    g.interval.sources.length ? small(`Your Random Box bonus: +${dec(g.interval.bonus, 1)}% (${g.interval.sources.map(s => `${s.name} ${s.value}`).join(', ')}). Lucky Coins −${dec(g.luckyCoins.minus, 2)} (${g.luckyCoins.sources.map(s => `${s.name} ${dec(s.value, 2)}`).join(', ') || 'no sources'}). Event durations ×${g.duration.factor.toFixed(2)}.`) : null,
    section('Which event a box rolls',
      table([
        { title: 'Event', wrap: true, minWidth: '300px', render: e => [h('b', null, e.name), muted(` · chance value ${dec(e.chance, 2)}`), e.unlocked ? null : [' ', badge('locked', 'warn')], !e.eligibleNow && e.unlocked ? [' ', badge('not here', 'warn')] : null,
          h('div', { class: 'muted', style: { fontSize: '12px' } }, e.effect, e.requires.length ? ` Needs ${e.requires.join(' and ')}.` : null, ' ', conf(e.conf))] },
        { title: 'Real probability', num: true, render: e => h('b', null, pc(e.probability, 2)) },
        { title: 'If chances were weights', num: true, width: '90px', render: e => muted(pc(e.weightModel, 2)) },
        { title: 'In a Bonus Stage', num: true, width: '80px', render: e => pc(e.probabilityBonusStage, 2) },
        { title: 'Lasts', num: true, render: e => (e.duration > 0 ? dur(e.duration) : muted('instant')) },
        { title: 'Per hour', num: true, render: e => dec(e.perHour, 1) },
        { title: 'Active', num: true, render: e => (e.uptime == null ? muted('–') : pc(e.uptime, 0)) },
      ], g.events),
      small(`"Real probability" follows the game's procedure: shuffle the ten events, roll each in turn, first success wins. "If chances were weights" is the usual explanation (chance ÷ sum of chances), shown for comparison. "Per hour" and "Active" assume ${dec(g.interval.boxesPerHour, 0)} boxes per hour of running and count the extra boxes of Dual Randomness (${g.dual.eventsPerBox.toFixed(3)} events per box). `, conf('D')),
      g.horde.mapsWithoutFlying.length && !g.horde.megaHorde ? note(`No Horde can be rolled in: ${g.horde.mapsWithoutFlying.join(', ')} (no flying enemy there, and you do not own Mega Horde).`, 'warn') : null),
    section('Silver, Golden and Special boxes',
      grid('c2',
        card('Silver and Golden', kv([
          ['Silver charges left', [h('b', null, dec(S.left, 1)), S.bank ? h('span', { class: 'warn' }, ' · Silver Bank is ON: not being spent') : S.left > 0 ? h('span', { class: 'good' }, ' · every natural box is Silver') : null]],
          ['Charges per claim', `${dec(S.perClaim, 1)} (one claim per ${S.claimMinutes} min, cap ${int(S.cap)})`],
          ['Golden instead of Silver', pc(S.goldenChance / 100)],
          ['Free Silver box', S.freeChance > 0 ? `${pc(S.freeChance / 100)}: one charge lasts ${S.boxesPerCharge.toFixed(2)} boxes` : 'no source owned: one charge, one box'],
          ['Strength', 'Silver ×2, Golden ×3 (durations unchanged)'],
          ['Dual Randomness from a Silver box', `3 boxes: Silver, ${S.tripleSilvers ? 'Silver (Triple Silvers)' : 'normal'}, Silver`],
          ['Used so far', `${int(S.activated)} Silver, ${int(S.goldenActivated)} Golden`],
        ]), small(conf('D'))),
        card('Special Random Box', kv([
          ['Chance per box', X.chance > 0 ? [h('b', null, `${X.effectiveChance}%`), muted(` (the text says ${dec(X.chance, 1)}%: the roll is a whole number compared with ">=")`)] : 'not unlocked'],
          ['Cooldown', `${dur(X.cooldown)}: at most ${dec(X.maxPerHour, 0)} per hour`],
          ['Expected', X.perHour > 0 ? `${dec(X.perHour, 1)} per hour of running` : '–'],
          ['Leads to', X.bosses.length ? `a boss with ${X.bossChance}% (${X.bosses.map(b => b.name).join(', ')}; needs a free armory slot), otherwise your Bonus Stage` : 'your Bonus Stage (no boss dark divinity active)'],
          ['Secret character stage', `${X.skinRedirectChance}% while one is still locked`],
          ['After a long break', X.promise ? `Special Promise is active: the first box after ${X.promiseHours} h or more away is Special` : `the dark divinity Special Promise would make the first box after ${X.promiseHours} h away Special`],
        ]), small(conf('D'))))),
    section('Use it', card(null, factList(g.tips))),
    section('The rules', rulesCard(null, g.rules)),
  );
}

// ───────────────────────────── Portals ─────────────────────────────

function portalsTab(ctx) {
  const f = M.portalForecast(ctx.game, ctx.save), cd = f.cooldown;
  let parking = null;
  try { parking = M.offlineGuide(ctx.game, ctx.save).best; } catch { parking = null; }
  const tag = d => (parking && parking.id === d.id ? [' ', badge('best for offline souls', 'good')] : null);
  return h('div', null,
    !f.unlocked ? note('No portal node is owned in this save. The order below is still what the game has stored.', 'warn') : null,
    grid('c4',
      stat('You are in', f.current?.name ?? '–', parking && f.current && parking.id === f.current.id ? 'your best offline parking spot' : null),
      stat('Portal', cd.ready == null ? '–' : cd.ready ? 'ready' : dur(cd.left), cd.ready ? 'the cooldown has run out' : 'left on the cooldown'),
      stat('Cooldown', cd.seconds != null ? dur(cd.seconds) : '–', cd.baseHours != null ? `${cd.baseHours} h node${cd.staffOfMatter ? ', halved by Staff of Matter' : ''}` : null),
      stat('Portals used', int(f.portalsUsed))),
    section('Your next portals',
      f.upcoming.length
        ? card('Certain: stored in your save', steps(f.upcoming.map(u => [h('b', null, u.name), tag(u)])), small('The game takes these in this order. ', conf('D')))
        : card(null, empty('The stored bag is empty or unreadable: the next portal starts a new shuffle.')),
      gap(),
      card(`After that: a new shuffle of ${f.nextCycle.length} dimensions`,
        h('div', { class: 'row' }, f.nextCycle.map(d => h('span', { class: 'badge' }, d.name, tag(d)))),
        small(`Each is equally likely to come first (${pc(f.nextCycleChance)}); you will visit all of them once before any repeats. The order is decided only when the current bag is empty. `, conf('D'))),
      f.canChoose ? note(['You own ', h('b', null, 'Portal Dominum'), ': you can choose the destination yourself, so the bag only matters when you take the default portal. ', parking ? ['For offline souls pick ', h('b', null, parking.name), '.'] : null], 'good') : null,
      !f.showsDestination ? note('With the ascension node Map every portal shows its destination name.') : null,
      f.unknownIds.length ? note(`The save lists dimension ids this data pack does not know: ${f.unknownIds.join(', ')}.`, 'warn') : null),
    section('The rules', rulesCard(null, f.rules)),
  );
}

// ───────────────────────────── Offline ─────────────────────────────

function offlineTab(ctx) {
  const g = M.offlineGuide(ctx.game, ctx.save), best = g.best, cur = g.current;
  if (!best) return h('div', null, empty('No unlocked dimension found in this save.'), rulesCard('The rules', g.rules));
  const where = d => (d.current ? badge('you are here', 'accent') : d.portalStep ? badge(`portal ${d.portalStep}`, 'info') : muted('next shuffle'));
  const dimOptions = g.dimensions.map(d => ({ value: d.id, label: `${d.name}${d.id === best.id ? ' (best)' : d.current ? ' (current)' : ''}` }));
  const shown = g.dimensions.find(d => d.id === ctx.state.offlineDim) ?? best;
  const same = cur && cur.id === best.id;
  return h('div', null,
    card('Where to park before you close the game',
      h('div', { style: { fontSize: '18px', margin: '0 0 6px' } }, same ? ['Stay in ', h('b', { class: 'good' }, best.name), ': it is your best dimension for offline souls.'] : ['Go to ', h('b', { class: 'good' }, best.name),
        cur ? [': ', h('b', null, fx(g.gain)), ' the offline souls of ', cur.name, ' where you are now.'] : '.']),
      !same ? h('div', { class: 'muted', style: { margin: '0 0 8px' } }, best.portalStep ? `It is portal number ${best.portalStep} in your stored portal order.` : 'It is not in your stored portal order: it comes in the next shuffle.', g.canChoosePortal ? ' With Portal Dominum you can pick it directly.' : '') : null,
      factList(g.reasons),
      small(g.basis === 'loadout' ? ['Computed with your ', h('b', null, g.loadoutName), ', which the game equips for offline rewards. ', conf('I')] : ['Computed with the items you wear now (no auto-equipped Idle loadout found). ', conf('G')])),
    gap(),
    grid('c4',
      stat('One kill every', `${dec(g.killInterval, 3)} s`, `${int(g.killsPerHour)} kills per hour; base ${M.OFFLINE_RULES.baseKillSeconds} s`),
      stat('Slayer Points per hour', sp(ctx, best.slayerPointsPerHour), `parked in ${best.name}`),
      stat('Your offline damage', `${dec(g.damage.small, 1)} / ${dec(g.damage.giants, 1)}`, 'sword + bow: small enemies / Giants'),
      stat('Giant share of kills', pc(g.giantShare, 1), 'your Giant Slay Chance')),
    cur && !same ? small(['Where you are now (', cur.name, '): ', sp(ctx, cur.slayerPointsPerHour), ' Slayer Points per hour.']) : null,
    section('Dimensions ranked for offline souls',
      table([
        { title: 'Dimension', render: d => h('span', { style: { whiteSpace: 'nowrap' } }, h('b', null, d.name), ' ', d.id === best.id ? badge('best', 'good') : null) },
        { title: 'Where', render: where },
        { title: 'Slayer Points per hour', num: true, render: d => h('span', { title: `${fmt(d.soulsPerHour)} souls per hour` }, sp(ctx, d.slayerPointsPerHour)) },
        { title: 'vs best', num: true, width: '90px', render: d => [pc(d.relative, 0), bar(d.relative, 1, d.id === best.id ? 'good' : '')] },
        { title: 'Coins per second', num: true, render: d => [big(ctx, d.coinsPerSecond), g.coins.bestDimension?.id === d.id ? [' ', badge('best coins', 'accent')] : null] },
        { title: 'Location bonus', num: true, render: d => fx(d.locationFactor) },
        { title: 'Killed fully', num: true, render: d => h('span', { class: d.fullKills === d.enemies.length ? 'good' : 'warn' }, `${d.fullKills} of ${d.enemies.length}`) },
        { title: 'Souls lost to damage', num: true, width: '80px', render: d => (d.lostToDamage > 0.0005 ? h('span', { class: 'warn' }, pc(d.lostToDamage, 0)) : muted('0%')) },
      ], g.dimensions, { rowStyle: d => (d.id === best.id ? HIGHLIGHT : null) }),
      small('Souls come from income.js (the game\'s idle rule); the estimate does not include running events or the rounding of very short absences. ', conf('G'))),
    section('Who you kill offline',
      // only a choice made here is remembered; without one the table follows the best dimension of the current save
      h('label', { class: 'row', style: { marginBottom: '8px' } }, muted('Dimension'),
        h('select', { onchange: e => { ctx.state.offlineDim = e.target.value === best.id ? null : e.target.value; ctx.rerender(); } },
          dimOptions.map(o => h('option', { value: o.value, selected: o.value === shown.id }, o.label)))),
      table([
        { title: 'Enemy', render: e => [h('b', null, e.name), e.giant ? [' ', badge('Giant', 'accent')] : null, e.element ? [' ', badge(e.element, 'info')] : null, e.spiritual ? [' ', badge('spiritual')] : null] },
        { title: 'HP', num: true, render: e => int(e.hp) },
        { title: 'Your damage', num: true, render: e => dec(e.damage, 1) },
        { title: 'Kills you get', num: true, render: e => (e.blocked ? h('span', { class: 'bad' }, 'none (needs Enchanted Arrows)') : h('span', { class: e.full ? 'good' : 'warn' }, e.full ? 'all' : pc(e.share, 0))) },
        { title: 'Share of the kills', num: true, render: e => pc(e.killShare, 1) },
        { title: 'Base souls', num: true, render: e => int(e.baseSouls) },
        { title: 'Element / own bonus', num: true, render: e => (e.typeFactor * e.ownFactor > 1.0001 ? fx(e.typeFactor * e.ownFactor) : muted('–')) },
        { title: 'Share of the souls', num: true, render: e => pc(e.soulsShare, 0) },
      ], shown.enemies),
      small('"Kills you get" is the damage gate: min(1, (sword + bow damage) ÷ HP). Raising sword damage until a Giant is killed fully can be worth more than any souls bonus. ', conf('D'))),
    section('What counts while the game is closed',
      grid('c2',
        card('Counts', h('ul', { style: { margin: 0, paddingLeft: '18px' } }, g.counts.filter(c => c.counts).map(c => h('li', { style: { marginBottom: '5px' } }, c.name, ' ', conf(c.conf))))),
        card('Does NOT count', h('ul', { style: { margin: 0, paddingLeft: '18px' } }, g.counts.filter(c => !c.counts).map(c => h('li', { style: { marginBottom: '5px' } }, c.name, ' ', conf(c.conf)))),
          gap(8),
          kv([
            ['"Game closed Souls Bonus"', `${int(g.factors.statsSoulsPercent)}% on the Stats screen = ${fx(g.factors.souls)}`],
            ['"Game closed CpS Bonus"', `${int(g.factors.statsCpsPercent)}% = ${fx(g.factors.cps)}`],
            ['"Double"', `repeats the coins only${g.double.slayerPointBonus > 0 ? `, plus ${pc(g.double.slayerPointBonus, 0)} of the offline Slayer Points (your ad-bonus nodes)` : ''}; offered after more than ${dur(g.double.minSeconds)} away`],
            ['Temporal Rune', `${g.temporalRune.hours} h of offline rewards at once, in the dimension you stand in`],
          ])))),
    section('The rules', rulesCard(null, g.rules)),
  );
}

// ───────────────────────────── Armory drops ─────────────────────────────

function dropsTab(ctx) {
  const g = M.dropGuide(ctx.game, ctx.save), R = g.roll;
  const status = s => (s.active ? badge(s.kind === 'craft' ? 'craftable' : 'active', 'good') : badge('not active', 'warn'));
  return h('div', null,
    note(['This is the general rulebook. Which items to hunt for YOUR loadouts, and what to upgrade, is on the ', link(ctx, 'armory', 'Armory screen'), '.']),
    !g.armoryBuilt ? note('You have not crafted the Armory yet: no source drops an item before that.', 'warn') : null,
    grid('c4',
      stat('Excellent chance', `${dec(R.excellent, 1)}%`, `base ${R.baseExcellent} + ${dec(R.excellent - R.baseExcellent, 1)} from ${R.excellentSources.map(s => s.name).join(', ') || 'nothing yet'}`),
      stat('Chance per option', `${dec(R.option, 1)}%`, `base ${R.baseOption} + ${dec(R.option - R.baseOption, 1)} from ${R.optionSources.map(s => s.name).join(', ') || 'nothing yet'}`),
      stat('Level of a drop', `+${R.minLevel} to +${R.maxLevel}`, `${pc(R.levelChance, 0)} each`),
      stat('Free armory slots', g.slots.free == null ? '–' : `${g.slots.free} of ${g.slots.total}`, g.slots.free === 0 ? 'FULL: drops are lost' : `${g.slots.inBag ?? '?'} items in the bag; equipped items use no slot`)),
    g.slots.free != null && g.slots.free <= 1 ? note('Your armory is (almost) full. Chest Hunt and boss items are lost without a message when no slot is free, and the other activities do not even roll.', 'bad') : null,
    section('Where each equipment type comes from',
      table([
        { title: 'Source', wrap: true, minWidth: '340px', render: s => [h('b', null, s.activity), ' ', status(s),
          s.recipe ? h('div', { style: { fontSize: '12px' } }, 'Recipe: ', s.recipe.map(r => `${r.amount} ${r.name}`).join(', ')) : null,
          h('div', { class: 'muted', style: { fontSize: '12px' } }, s.note, ' ', conf(s.conf))] },
        { title: 'Gives', render: s => badge(s.equipment, 'info') },
        { title: 'One of', wrap: true, minWidth: '170px', render: s => s.pool.map(i => i.name).join(', ') },
        { title: 'Your chance', num: true, render: s => (s.kind === 'activity' ? [h('b', null, `${dec(s.chance, 2)}%`), h('div', { class: 'muted', style: { fontSize: '12px', whiteSpace: 'normal' } }, `per ${s.per}`)] : s.kind === 'boss' ? 'every kill' : 'every craft') },
      ], g.sources),
      small('Every pool is picked uniformly (1 in 3). All 33 bases belong to exactly one source.')),
    section('Odds of a perfect item',
      h('p', { class: 'lead', style: { margin: '0 0 10px' } }, `"Perfect" = one specific base, Excellent, with every option it can have. Example with your chances: a 3-option base is ${pc(R.example.perfect, 3)} per drop (${oneIn(R.example.perfect)}); Excellent with one specific option ${pc(R.example.excellentOneOption, 1)}; Excellent at all ${pc(R.example.excellentAny, 1)}.`),
      dataTable([
        { key: 'name', title: 'Base', render: b => h('b', null, b.name) },
        { key: 'equipment', title: 'Type' },
        { key: 'source', title: 'Source', render: b => [b.source, b.sourceActive ? null : [' ', badge('not active', 'warn')]] },
        { key: 'options', title: 'Options', num: true },
        { key: 'perfect', title: 'Perfect, per drop', num: true, render: b => [pc(b.perfect, 3), b.forcedExcellent ? [' ', badge('Excellent forced', 'good')] : null] },
        { key: 'perfectOneIn', title: 'One in', num: true, render: b => int(b.perfectOneIn) },
        { key: 'runsPerPerfect', title: 'Runs for one', num: true, render: b => (Number.isFinite(b.runsPerPerfect) ? [int(b.runsPerPerfect), muted(` ${b.runUnit === 'hunt' ? 'hunts' : b.runUnit === 'kill' ? 'kills' : b.runUnit === 'craft' ? 'crafts' : 'runs'}`)] : muted('–')) },
        { key: 'skillChance', title: 'One specific skill', num: true, render: b => (b.skillChance ? pc(b.skillChance, 0) : muted('–')) },
      ], g.bases, { ctx, stateKey: 'basesTable', search: true, limit: 40, sort: { key: 'equipment', dir: 'asc' } }),
      small('"Runs for one" = average number of runs (or crafts, kills) of the source until that perfect item drops, with your chest chance. Formula: (1 ÷ pool size) × Excellent × option chance ^ options. ', conf('D'))),
    section('The rules', rulesCard(null, g.rules)),
    h('details', { style: { marginTop: '14px' } }, h('summary', null, 'Smithy prices per upgrade step'),
      h('div', { style: { marginTop: '8px', maxWidth: '620px' } }, table([
        { title: 'To level', render: s => `+${s.toLevel}` }, { title: 'Divinity Points', num: true, render: s => int(s.divinityPoints) }, { title: 'Materials', render: s => s.materials.join(', ') || muted('–') },
      ], g.upgradeSteps), small('The table simply continues: there is no level cap in the code. ', conf('D')))),
  );
}

// ───────────────────────────── Slayers Lounge ─────────────────────────────

function loungeTab(ctx) {
  const g = M.loungeGuide(ctx.game, ctx.save), m = g.machine, D = g.roulette.display;
  const rouletteRow = (label, w) => ({ label, ...w });
  return h('div', null,
    grid('c4',
      stat('A spin costs you', `${m.cost} chips`, m.premiumPass ? `Premium Pass owned (normal price ${m.fullCost})` : `${m.fullCost - 2} with the Premium Pass`),
      stat('A spin wins something', pc(m.odds.winChance, 0), `average amount ${dec(m.odds.meanAmount, 1)}`),
      stat('Divinity Points per spin', dec(m.divinityPointsPerSpin, 2), `${dec(m.divinityPointsPerChip, 2)} per chip`),
      stat('Jewels of Soul per spin', dec(m.jewelsPerSpin, 3), `${dec(m.jewelsPerChip, 3)} per chip; 500 Jewels: ${oneIn(m.odds.jackpot.probability)}`)),
    section('How to use your chips', card(null, factList(g.recommendation)),
      small(`Your counters: ${int(g.counters.chipsSpent)} chips spent, ${int(g.counters.spins)} spins, roulette ${int(g.roulette.wins)} wins / ${int(g.roulette.losses)} losses. Your chip balance is kept on the server and is not in the save.`)),
    section('Slayers Machine',
      grid('c2',
        card('What a spin pays', table([
          { title: 'Reward', render: r => [h('b', { style: { whiteSpace: 'nowrap' } }, r.name), r.bagLimit ? h('div', { class: 'muted', style: { fontSize: '12px' } }, `bag limit ${int(r.bagLimit)}`) : null] },
          { title: 'Chance per spin', num: true, render: r => pc(r.anyChance, 2) },
          { title: 'Average per spin', num: true, render: r => dec(r.perSpin, 2) },
          { title: 'Per chip', num: true, render: r => dec(r.perChip, 3) },
        ], m.rewards, { bare: true }), small('Material wins above your bag limit are lost. ', conf('D'))),
        card('How much you win', table([
          { title: 'Amount', render: a => (a.amount ? h('b', null, int(a.amount)) : 'nothing') },
          { title: 'Chance', num: true, render: a => pc(a.probability, 2) },
          { title: '', width: '120px', render: a => bar(a.probability, 0.3) },
        ], m.odds.amounts, { bare: true }), small(`Exact, from the reel weights. A staged "near miss" plays on about ${pc(m.teaseChance, 0)} of all spins. `, conf('D'))))),
    section('Cashier',
      table([
        { title: 'Item', render: c => h('b', null, c.name) },
        { title: 'Chips', num: true, render: c => int(c.chips) },
        { title: 'or Jewels', num: true, render: c => (c.jewels ? int(c.jewels) : muted('–')) },
        { title: 'You', render: c => (c.repeatable ? muted('repeatable') : yes(c.owned)) },
        { title: 'What it gives', wrap: true, render: c => [c.gives, c.requires.length ? muted(` Needs ${c.requires.join(', ')}.`) : null] },
      ], g.cashier),
      small('Sorted by how much sense the purchase makes (permanent, compounding items first). Prices are from the game data. ', conf('D'), ' The order is a recommendation. ', conf('I'))),
    section('Roulette',
      note([h('b', null, 'The roulette is decided by the game\'s server.'), ' Your game only sends the colour and the bet and plays the animation for the number it receives. Payouts and real odds cannot be read from the game files, so no advice here can be better than "take the free roll". ', conf('D')], 'warn'),
      card('What the client displays as odds', table([
        { title: 'Bet', render: r => r.label }, { title: 'Green (0)', num: true, render: r => pc(r.green, 2) }, { title: 'Red (1 to 7)', num: true, render: r => pc(r.red, 2) }, { title: 'Black (8 to 14)', num: true, render: r => pc(r.black, 2) },
      ], [rouletteRow('Paid bet', D.paid), rouletteRow('Free Daily Roll, you pick red', D.freePickRed), rouletteRow('Free Daily Roll, you pick black', D.freePickBlack), rouletteRow('Free Daily Roll, you pick green', D.freePickGreen)], { bare: true }),
        small('That the server draws with exactly these weights is not known. ', conf('I')))),
    section('The rules', rulesCard(null, g.rules)),
  );
}

// ───────────────────────────── token minigames ─────────────────────────────

function minigamesTab(ctx) {
  const g = M.minigameGuide(ctx.game, ctx.save), A = g.ascendingHeights, G = g.grappleRun, T = g.itemTimer;
  const payCells = p => [['Coin tokens', int(p.coinTokens)], ['Coins', big(ctx, p.coins)], ['Soul tokens', int(p.soulTokens)], ['Slayer Points', sp(ctx, p.slayerPoints)]];
  return h('div', null,
    grid('c3',
      stat('Minigame item every', dur(T.mean), `${T.min} to ${T.max} s of runner time: about ${dec(T.perHour, 1)} per hour`),
      stat('Ascending Heights', T.ascendingHeights ? 'spawns' : 'does not spawn', T.bootsExtinct ? 'Soul Climbing Boots Extinction is active' : T.both ? '50 / 50 with Grapple Run' : T.ascendingHeights ? 'every item is a climb' : 'not unlocked'),
      stat('Grapple Run', T.grappleRun ? 'spawns' : 'does not spawn', T.capeExtinct ? 'Soul Grapple Cape Extinction is active' : T.both ? '50 / 50 with Ascending Heights' : T.grappleRun ? 'every item is a run' : 'not unlocked')),
    section('Ascending Heights: the finish chest',
      grid('c2',
        card('One finished climb pays you', kv(payCells(A.perClimb)),
          small(`Base ${int(A.baseTokens.coin.min)} to ${int(A.baseTokens.coin.max)} coin tokens and ${int(A.baseTokens.soul.min)} to ${int(A.baseTokens.soul.max)} soul tokens, × ${dec(A.bonus, 2)} (your "Ascending Heights coins and souls" bonuses)${A.climbs > 1 ? `, × ${dec(A.climbs, 1)} (Higher Altitudes)` : ''}. Priced with ${A.price.basis === 'loadout' ? `your ${A.price.loadoutName}` : 'the items you wear now'}. `, conf('D'))),
        card('Good to know', factList([
          { conf: 'D', text: 'A failed climb pays nothing: the chest is the only payout.' },
          { conf: 'D', text: A.higherAltitudes ? 'Higher Altitudes is active: the climb is twice as long and the chest twice as big.' : 'The dark divinity Higher Altitudes doubles the climb and the chest, and adds 25 points of dagger chance.' },
          { conf: 'D', text: `You have finished ${int(A.completions)} climbs.` },
        ])))),
    section('Grapple Run: speed is everything',
      grid('c2',
        card('Finish time decides the multiplier', table([
          { title: 'Finish within', render: t => `${dec(t.finishWithin, 1)} s` }, { title: 'Multiplier on all tokens', num: true, render: t => h('b', null, `×${t.multiplier}`) },
        ], [...G.thresholds].reverse(), { bare: true, rowStyle: t => (G.bestMultiplier === t.multiplier ? HIGHLIGHT : null) }),
          small(G.bestTime != null ? `Your best time: ${dec(G.bestTime, 1)} s = ×${G.bestMultiplier}. ` : '', `Time limit ${G.timeLimit} s${G.sprint ? ' (Grapple Run Sprint)' : ''}; the multiplier for a finish time is the same with and without Sprint. `, conf('D'))),
        card('What a clean run pays you', table([
          { title: 'Multiplier', render: r => h('b', null, r[0]) }, { title: 'Coins', num: true, render: r => big(ctx, r[1].coins) }, { title: 'Slayer Points', num: true, render: r => sp(ctx, r[1].slayerPoints) },
        ], [['×300', G.at300], ['×100', G.at100], ['×10', G.at10]], { bare: true }),
          small(`About ${int(G.tokens.track.coin)} coin tokens and ${int(G.tokens.track.soul)} soul tokens on the track plus the chest (${int(G.tokens.chest.coin)} and ${int(G.tokens.chest.soul)} on average). The track count is an upper estimate. `, conf('G')),
          !G.unlocked ? note('Grapple Run does not spawn for you right now.', 'warn') : null))),
    section('The rules', rulesCard(null, g.rules)),
  );
}

// ───────────────────────────── wiki vs the game ─────────────────────────────

function wikiTab(ctx) {
  const rows = M.wikiCorrections(), suffixes = M.numberSuffixes(ctx.game);
  return h('div', null,
    h('p', { class: 'lead' }, 'Things players and the wiki repeat that the game code contradicts. The wiki is often written for an older version; this list was read from version 7.4.4.'),
    dataTable([
      { key: 'topic', title: 'Topic', render: r => badge(r.topic, 'info') },
      { key: 'claim', title: 'What people say', render: r => h('span', { style: { whiteSpace: 'normal' } }, `"${r.claim}"`) },
      { key: 'rule', title: 'What the game does', render: r => h('span', { style: { whiteSpace: 'normal' } }, r.rule) },
      { key: 'conf', title: 'How sure', render: r => conf(r.conf) },
    ], rows, { ctx, stateKey: 'wikiTable', search: true, limit: 100 }),
    section('Number suffixes',
      card(null, h('div', { class: 'row', style: { gap: '6px' } }, suffixes.map(s => h('span', { class: 'badge', title: `1e${s.exponent}` }, `${s.symbol} = 1e${s.exponent}`))),
        small('The game cuts a number to three significant digits and never rounds up: 1.2399 Qav is shown as 1.23 Qav. ', conf('D')))),
  );
}

// ───────────────────────────── the screen ─────────────────────────────

export default {
  id: 'mechanics',
  title: TITLE,
  render(ctx) {
    job++;                                   // a redraw cancels background steps that belong to the old DOM
    const tab = (id, title, fn) => ({ id, title, render: () => safe(title, () => fn(ctx)) });
    return page(TITLE, LEAD,
      legend(),
      tabs(ctx, 'tab', [
        tab('chest', 'Chest Hunt', chestTab),
        tab('boxes', 'Random Boxes', boxesTab),
        tab('portals', 'Portals', portalsTab),
        tab('offline', 'Offline', offlineTab),
        tab('drops', 'Armory drops', dropsTab),
        tab('lounge', 'Slayers Lounge', loungeTab),
        tab('minigames', 'Token minigames', minigamesTab),
        tab('wiki', 'Wiki vs the game', wikiTab),
      ]));
  },
};
