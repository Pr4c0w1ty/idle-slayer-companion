// View: Stats check. The app's prediction of the game's own Stats screen, row by row, so a player can hold the two
// side by side. Rendering only: every value, label and game-style string comes from predictStats() in
// engine/income.js; what is compared in check mode is the string the game shows against the string the engine made
// (both read back with the engine's parseGameNumber). The only knowledge of the game kept here is the list of panel
// rows the engine does not return (GAME_ONLY_ROWS ...), so the screen has the same rows as the game.
// Settings in ctx.state: check (bool: check mode), entered { rowId: { text, at } } (what the player typed and the
// save time it was typed for), open { rowId: true } (expanded rows).
// The view never reads save keys itself except the game version for the report.
import { h, page, card, badge, note, checkbox, spacer, fmt, ago } from './ui.js';
import * as I from '../engine/income.js';

const TITLE = 'Stats check';
const LEAD = 'The app\'s prediction of every row of the game\'s Stats screen, in the game\'s order and notation. '
  + 'Open Stats in the game next to this page: where the numbers agree, the app models your game correctly.';

// Rows of the game's Stats panel that predictStats() does not return (see tests/stats.validation.test.mjs, MAP).
// Labels come from the game's localization (ui_info_stat_<labelKey>); `label` is only the fallback.
const GAME_ONLY_ROWS = [
  { section: 'grappleRun', before: 'grappleRun.completed', labelKey: 'grapple_run_distance', label: 'Distance', reason: 'The length of the run: map data, not part of the income model.' },
  { section: 'grappleRun', before: 'grappleRun.completed', labelKey: 'generic_time', label: 'Time', reason: 'The time limit of the run, not part of the income model.' },
  { section: 'bag', before: 'bag.temporaryItemsCrafted', labelKey: 'materials_discovered', label: 'Materials discovered', reason: 'A count over the materials inventory, which the income model does not read.' },
];
// A whole section the engine does not return. The game heads it "Bestiary" until the Journal is crafted.
const GAME_ONLY_SECTIONS = [
  { id: 'journal', before: 'armory', titleKeys: ['ui_info_stat_bestiary', 'craftable_item_journal'], title: 'Bestiary / Journal',
    rows: [{ labelKey: 'bestiary_entries', label: 'Entries', reason: 'The number of Bestiary entries, which the income model does not read.' }] },
];
// Rows the game repeats in other sections with the same value (the token values of Chest Hunt).
const REPEATED_ROWS = [
  { section: 'ascendingHeights', rows: ['chestHunt.coinTokenValue', 'chestHunt.soulTokenValue'] },
  { section: 'grappleRun', rows: ['chestHunt.coinTokenValue', 'chestHunt.soulTokenValue'] },
];
// Rows under a sub-heading of the game: label key prefix -> localization key of the sub-heading.
const SUB_HEADINGS = [{ prefix: 'ui_info_stat_current_ascension_', titleKey: 'ui_info_stat_current_ascension', title: 'Current Ascension' }];

// A counter read from the save counts as "the game is ahead" (not a mismatch) when the game shows a little more:
// the same allowance tests/stats.validation.test.mjs gives counters that moved on after the screenshots.
const COUNTER_SLACK = Object.freeze({ absolute: 600, relative: 0.001 });
const SAME = 1e-9;                // relative difference below which two displayed numbers are the same number
const SOURCES_NAMED = 3;          // sources named per term in an expanded row
const TYPED_MAX = 40;             // characters of a typed value quoted in the report

const VERDICT = {
  match: ['match', 'good', 'The game shows exactly what the app predicts.'],
  differs: ['differs', 'bad', ''],
  ahead: ['game is ahead', 'info', 'A counter: the game has counted on since this save was written. Expected, not a model gap.'],
  unreadable: ['not readable', 'warn', 'Type the value as the game shows it, for example 32.1 Nd, 7,300%, x207 or ~5m 45s.'],
  stale: ['earlier save', 'warn', 'Entered for an earlier save, so it is not compared with this one.'],
};

const muted = (...c) => h('span', { class: 'muted' }, c);
const small = (...c) => h('div', { class: 'muted', style: { fontSize: '12px' } }, c);
const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;
const PLAIN_BUTTON = { background: 'none', border: '0', padding: '0', font: 'inherit', color: 'inherit', textAlign: 'left', cursor: 'pointer' };

// ───────────────────────────── the panel layout ─────────────────────────────

/**
 * The engine's sections as the game's panel shows them: plus the rows and the section the engine leaves out, the
 * repeated token rows and the sub-headings.
 * Item kinds: 'row' (an engine row), 'repeat' (an engine row shown again), 'gameOnly' (not modelled), 'sub' (heading).
 */
function layout(game, predicted) {
  const loc = (key, fallback) => (game.loc(key) ?? fallback).replace(/:\s*$/, '');
  const gameOnly = (sectionTitle, g) => { const label = loc(`ui_info_stat_${g.labelKey}`, g.label); return { kind: 'gameOnly', label, reason: g.reason, path: `${sectionTitle} / ${label}` }; };
  const sections = [];
  for (const s of predicted.sections) {
    for (const extra of GAME_ONLY_SECTIONS.filter(x => x.before === s.id)) {
      const title = extra.titleKeys.map(k => game.loc(k)).filter(Boolean).join(' / ') || extra.title;
      sections.push({ id: extra.id, title, items: extra.rows.map(g => gameOnly(title, g)) });
    }
    const items = [];
    let sub = null;
    for (const r of s.rows) {
      for (const g of GAME_ONLY_ROWS.filter(x => x.section === s.id && x.before === r.id)) items.push(gameOnly(s.title, g));
      const heading = SUB_HEADINGS.find(x => r.labelKey?.startsWith(x.prefix)) ?? null;
      if (heading !== sub) { sub = heading; if (heading) items.push({ kind: 'sub', title: loc(heading.titleKey, heading.title) }); }
      items.push({ kind: 'row', r, path: `${s.title} / ${sub ? `${loc(sub.titleKey, sub.title)} / ` : ''}${r.label}` });
    }
    for (const rep of REPEATED_ROWS.filter(x => x.section === s.id)) for (const id of rep.rows) {
      const r = predicted.rows[id], from = predicted.sections.find(x => x.id === r?.section);
      if (r && from) items.push({ kind: 'repeat', r, from: from.title });
    }
    sections.push({ id: s.id, title: s.title, items });
  }
  return sections;
}

// ───────────────────────────── comparing with what the game shows ─────────────────────────────

/** The number behind a string of the Stats screen, forgiving about spacing, letter case of the symbol and a decimal comma. */
function readShown(text, r, env) {
  let s = String(text).trim().replace(/\s+/g, ' ');
  const sentence = /every\s+([\d.,]+)\s+second/i.exec(s);                       // the whole offline sentence pasted
  if (sentence) s = sentence[1].replace(/[.,]$/, '');
  if (r.unit === 'm' && env.meters && s.endsWith(env.meters)) s = s.slice(0, -env.meters.length).trim();   // "1,000m" is metres, not minutes
  const comma = /^([~x]?\s*-?\d+),(\d{1,2})(?!\d)(.*)$/.exec(s);                // "0,5%": a decimal comma, not a thousands group
  if (comma) s = `${comma[1]}.${comma[2]}${comma[3]}`;
  const sym = /^([~x]?\s*-?[\d,]*\.?\d+)\s*([A-Za-z]+)(\s*%?)$/.exec(s);        // "32.1 nd" -> "32.1 Nd"; "m" stays minutes
  if (sym && !env.symbols.includes(sym[2]) && !/^[dhms]$/.test(sym[2])) {
    const fixed = env.symbols.find(x => x.toLowerCase() === sym[2].toLowerCase());
    if (fixed) s = `${sym[1]} ${fixed}${sym[3]}`;
  }
  return I.parseGameNumber(s, env.symbols);
}

/** What the player typed for a row against the app's string for it. */
function compare(r, typed, env) {
  const g = readShown(typed, r, env), a = readShown(r.text, r, env);
  const squash = t => String(t).replace(/\s+/g, '').toLowerCase();
  if (squash(typed) === squash(r.text)) return { verdict: 'match' };
  if (!Number.isFinite(g) || !Number.isFinite(a)) return { verdict: 'unreadable' };
  if (g === a || Math.abs(g - a) <= SAME * Math.max(Math.abs(g), Math.abs(a))) return { verdict: 'match' };
  const ratio = g !== 0 ? a / g : null;
  if (r.basis === 'save' && g > a && g - a <= Math.max(COUNTER_SLACK.absolute, COUNTER_SLACK.relative * g)) return { verdict: 'ahead', gap: g - a };
  return { verdict: 'differs', ratio };
}

/** The state of one row's entry: null (nothing typed), or { verdict, typed, ratio? (differs: app / game), gap? (ahead: game - app) }. */
function entryState(r, env) {
  const e = env.entered[r.id];
  if (!e || typeof e.text !== 'string' || !e.text.trim()) return null;
  if (e.at !== env.stamp) return { verdict: 'stale', typed: e.text.trim() };
  return { ...compare(r, e.text, env), typed: e.text.trim() };
}

function verdictBadge(r, state) {
  if (!state) return null;
  const [text, kind, tip] = VERDICT[state.verdict];
  let title = tip;
  if (state.verdict === 'differs') {
    title = `${r.basis === 'save' ? 'This row is read from the save: a difference usually means the game moved on after the save was written.' : 'The model has a gap for this row: please report it.'}`
      + `${state.ratio != null ? ` App ÷ game = ${fmt(state.ratio, 4)}.` : ''}`;
  }
  const b = badge(text, kind);
  b.title = title;
  return b;
}

/** Counts over every row that can be checked. */
function tally(env) {
  const t = { match: 0, differs: 0, ahead: 0, unreadable: 0, stale: 0, list: [] };
  for (const { r, path } of env.checkable) {
    const state = entryState(r, env);
    if (!state) continue;
    t[state.verdict]++;
    t.list.push({ r, path, ...state });
  }
  t.checked = t.match + t.differs + t.ahead;
  return t;
}

// ───────────────────────────── the report ─────────────────────────────

/** Plain text for the app's author: the rows that differ, with what the game shows and what the app predicts. No save keys. */
function reportText(ctx, env) {
  const t = tally(env), meta = ctx.game.meta ?? {};
  const quote = s => `"${s.length > TYPED_MAX ? `${s.slice(0, TYPED_MAX)}…` : s}"`;
  const line = x => `- ${x.path} [${x.r.id}, ${x.r.basis === 'model' ? 'computed' : 'read from the save'}]: game ${quote(x.typed)} | app "${x.r.text}"${x.ratio != null ? ` | app/game ${fmt(x.ratio, 4)}` : ''}${x.gap != null ? ` | game +${fmt(x.gap)}` : ''}`;
  const of = v => t.list.filter(x => x.verdict === v);
  const out = [
    'Idle Slayer Companion: Stats check report',
    `Game version (from the save): ${ctx.save.text('Last Played Version', '?')}`,
    `Data pack: game ${meta.gameVersion ?? '?'}, extractor ${meta.extractorVersion ?? '?'}`,
    `Rows checked against this save: ${t.checked} (${t.match} match, ${t.differs} differ, ${t.ahead} counters ahead of the save)`,
    '',
  ];
  if (of('differs').length) out.push('Rows that differ (what the game shows | what the app predicts):', ...of('differs').map(line), '');
  else out.push(t.checked ? 'No row differs.' : 'No row has been checked yet.', '');
  if (of('ahead').length) out.push('Counters the game has counted on since the save was written (expected, not a model gap):', ...of('ahead').map(line), '');
  if (of('match').length) out.push(`Rows that match: ${of('match').map(x => x.r.id).join(', ')}`);
  if (t.unreadable) out.push(`Entries the app could not read as a number: ${of('unreadable').map(x => `${x.r.id} ${quote(x.typed)}`).join(', ')}`);
  if (t.stale) out.push(`Entries typed for an earlier save (not compared): ${t.stale}`);
  return out.join('\n').trimEnd() + '\n';
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* no permission or no focus: try the old way */ }
  const area = h('textarea', { value: text, style: { position: 'fixed', top: '0', left: '-9999px' } });
  document.body.append(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  area.remove();
  return ok;
}

// ───────────────────────────── expanded rows: where a value comes from ─────────────────────────────

/** A term's value as the engine reads it (term.kind, term.value, term.unit). */
function termValue(t) {
  if (t.kind === 'info' || t.value == null) return muted('owned');
  const text = t.kind === 'factor' || t.kind === 'share' ? `×${fmt(t.value)}` : t.kind === 'chance' ? `${fmt(t.value * 100)}%` : t.kind === 'time' ? `${fmt(t.value, 1)} s` : fmt(t.value);
  const unit = !t.unit || ['x', 'probability', 'seconds'].includes(t.unit) ? null : t.unit.replace(/^x /, '');
  return [text, unit ? [' ', muted(unit)] : null];
}

/** "rates.rageCooldown" -> "Rage cooldown": the name of a term nothing feeds, which the model therefore does not hold. */
const termName = id => { const words = (id.split('.')[1] ?? id).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase(); return words.charAt(0).toUpperCase() + words.slice(1); };

function termRows(r, env) {
  const model = env.model();
  if (!model) return small('The model terms are not available for this save.');
  const game = env.ctx.game, all = Object.values(model.terms);
  const names = new Map([...model.dimensions.map(d => [d.id, d.name]), ...(model.derived.cpsPieces ?? []).map(p => [p.id, p.name])]);
  const nameOf = key => names.get(key) ?? (game.get(key) ? game.label(game.get(key)) : null)
    ?? (game.all('EnemyType').find(e => e.m_Name === key) ? game.label(game.all('EnemyType').find(e => e.m_Name === key)) : key);
  const targetOf = id => { const parts = id.split('.'); return parts.length > 2 ? nameOf(parts.slice(2).join('.')) : ''; };
  const strength = s => Math.abs(s.factor != null ? s.factor - 1 : s.value ?? 0);
  const listed = (items, n) => `${items.slice(0, SOURCES_NAMED).join(', ')}${n > SOURCES_NAMED ? ` and ${fmt(n - SOURCES_NAMED)} more` : ''}`;
  // one wrapping line per term (not a table: in a narrow column the sources drop under the name instead of widening the card)
  const line = (title, value, from) => h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '0 14px', padding: '1px 0' } },
    h('span', { style: { flex: '0 0 170px' } }, title), h('span', { style: { flex: '0 1 auto', minWidth: '110px' } }, value), h('span', { class: 'muted', style: { flex: '1 1 200px' } }, from));
  return h('div', { style: { marginTop: '4px' } }, r.terms.map(id => {
    const t = model.terms[id], target = targetOf(id);
    if (t) {
      const top = [...t.sources].sort((x, y) => strength(y) - strength(x)).map(s => s.name);
      return line(`${t.label}${target ? `: ${target}` : ''}`, termValue(t), top.length ? listed(top, top.length) : 'no sources');
    }
    // not a term of its own: either a family with one term per equipment piece / location / enemy, or nothing feeds it
    const family = all.filter(x => x.id.startsWith(`${id}.`));
    if (family.length) {
      const values = family.map(x => x.value).filter(v => v != null), low = Math.min(...values), high = Math.max(...values);
      const value = !values.length ? '' : low === high ? termValue(family[0]) : `×${fmt(low)} to ×${fmt(high)}`;
      return line(family[0].label, value, `${plural(family.length, 'term', 'terms')}, one each: ${listed(family.map(x => targetOf(x.id)), family.length)}`);
    }
    const kin = all.find(x => x.id.startsWith(`${id.split('.').slice(0, 2).join('.')}.`));
    return line(`${kin?.label ?? termName(id)}${target ? `: ${target}` : ''}`, muted('base value'), 'nothing you own changes it');
  }));
}

function detailBody(r, env) {
  const lines = [];
  if (r.basis === 'save') lines.push(h('div', null, 'Read straight from the save: a value the game stores, not a formula.'));
  else if (r.terms.length) lines.push(h('div', null, `Computed by the model from ${plural(r.terms.length, 'term', 'terms')}${r.unit ? ` (${r.unit})` : ''}:`), termRows(r, env));
  else lines.push(h('div', null, 'Computed from the save and the game data directly, without multiplier terms.'));
  if (r.note) lines.push(h('div', null, r.note));
  if (r.field) lines.push(small('What the game prints here: ', h('code', null, r.field)));
  if (r.terms.length) lines.push(small('Every term with all of its sources is listed under ', h('a', { href: '#advisor' }, 'What to buy next'), '.'));
  return h('div', { style: { fontSize: '12px', whiteSpace: 'normal', overflowWrap: 'anywhere' } }, lines);
}

// ───────────────────────────── rows and sections ─────────────────────────────

function statRow(item, env) {
  const { r } = item, st = env.ctx.state, has = r.text != null, cols = env.check ? 4 : 2;
  const template = r.labelKey ? env.ctx.game.loc(r.labelKey) : null;
  const sentence = has && template && template.includes('{0}') && !/:\s*$/.test(template) ? template.split('{0}') : null;   // the offline line is a sentence in the game
  const arrow = h('span', { class: 'muted', style: { display: 'inline-block', width: '14px' } }, '▸');
  const detail = h('tr', { style: { display: 'none' } }, h('td', { colSpan: cols, style: { background: 'var(--bg)' } }));
  let body = null;
  const show = open => {
    if (open && !body) detail.firstChild.append(body = detailBody(r, env));
    detail.style.display = open ? '' : 'none';
    arrow.textContent = open ? '▾' : '▸';
    toggle.setAttribute('aria-expanded', String(open));
  };
  const labelText = sentence ? [sentence[0], h('strong', null, r.text), sentence[1] ?? ''] : r.label;
  const toggle = has
    ? h('button', { style: PLAIN_BUTTON, 'aria-expanded': 'false', title: r.basis === 'model' ? 'Computed by the model: show from what' : 'Read from the save',
      onclick: () => { const open = detail.style.display === 'none'; if (open) (st.open ??= {})[r.id] = true; else delete st.open?.[r.id]; show(open); } },
    r.basis === 'model' ? arrow : h('span', { style: { display: 'inline-block', width: '14px' } }), labelText)
    : h('span', { style: { paddingLeft: '14px' } }, r.label);
  const cells = [h('td', sentence ? { colSpan: 2 } : null, toggle)];
  if (!sentence) cells.push(h('td', { class: 'num' }, has ? h('strong', null, r.text)
    : h('span', { class: 'muted', title: 'The model has no value for this row in this save; the game may not show the row either.' }, 'no value for this save')));
  if (env.check) {
    if (!has) cells.push(h('td', { colSpan: 2 }));
    else {
      const mark = h('td', { style: { width: '112px' } }, verdictBadge(r, entryState(r, env)));
      const input = h('input', { type: 'text', value: env.entered[r.id]?.text ?? '', placeholder: 'in the game', spellcheck: false, autocomplete: 'off',
        'aria-label': `${item.path}: the value the game shows`, style: { width: '112px', padding: '2px 7px' },
        oninput: e => {
          const text = e.target.value;
          if (text.trim()) env.entered[r.id] = { text, at: env.stamp }; else delete env.entered[r.id];
          mark.replaceChildren(...[verdictBadge(r, entryState(r, env))].filter(Boolean));
          env.refreshSummary();
        },
        onkeydown: e => { if (e.key === 'Enter') { const i = env.inputs.indexOf(input); env.inputs[i + 1]?.focus(); } } });
      env.inputs.push(input);
      cells.push(h('td', { style: { width: '124px' } }, input), mark);
    }
  }
  if (has && st.open?.[r.id]) show(true);
  return [h('tr', null, cells), detail];
}

function itemRows(item, env) {
  const cols = env.check ? 4 : 2, indent = { paddingLeft: '14px' };
  if (item.kind === 'sub') return h('tr', null, h('td', { colSpan: cols, class: 'muted', style: { fontWeight: '600' } }, h('span', { style: indent }, item.title)));
  if (item.kind === 'gameOnly') return h('tr', null,
    h('td', null, h('div', { style: indent }, item.label, small(item.reason))),
    h('td', { class: 'num muted' }, 'not modelled'), env.check ? h('td', { colSpan: 2 }) : null);
  if (item.kind === 'repeat') return h('tr', null,
    h('td', null, h('span', { style: indent }, item.r.label)),
    h('td', { class: 'num' }, item.r.text != null ? h('strong', null, item.r.text) : muted('no value for this save')),
    env.check ? h('td', { colSpan: 2, class: 'muted' }, `same as in ${item.from}`) : null);
  return statRow(item, env);
}

function sectionCard(section, env) {
  try {
    return card(section.title, h('table', { class: 'data', style: { margin: '0 -10px', width: 'calc(100% + 20px)' } }, h('tbody', null, section.items.map(item => itemRows(item, env)))));
  } catch (e) {
    console.error(e);
    return card(section.title, h('div', { class: 'note bad' }, `This section could not be shown for this save: ${e.message}`));
  }
}

/** Two columns that read top to bottom, split where the rows are about half. */
function columns(sections, env) {
  const size = s => s.items.length + 2, total = sections.reduce((a, s) => a + size(s), 0);
  const left = [], right = [];
  let seen = 0;
  for (const s of sections) { (seen + size(s) / 2 <= total / 2 ? left : right).push(s); seen += size(s); }
  const column = list => h('div', { class: 'grid', style: { alignContent: 'start' } }, list.map(s => sectionCard(s, env)));
  return h('div', { class: 'grid', style: { gridTemplateColumns: `repeat(auto-fit, minmax(min(${env.check ? 500 : 340}px, 100%), 1fr))`, alignItems: 'start' } },
    column(left), right.length ? column(right) : null);
}

// ───────────────────────────── the screen ─────────────────────────────

/** The line under the controls: how many checked rows match, and what to do with entries from an earlier save. */
function summary(env) {
  const t = tally(env), ctx = env.ctx, parts = [];
  if (!t.list.length) return [muted('Nothing checked yet: type what the game shows next to a row. Enter moves to the next row.')];
  parts.push(h('strong', { class: t.checked && t.match === t.checked ? 'good' : '' }, `${fmt(t.match)} of ${plural(t.checked, 'row', 'rows')} checked ${t.match === 1 && t.checked === 1 ? 'matches' : 'match'}`));
  if (t.differs) parts.push(badge(plural(t.differs, 'differs', 'differ'), 'bad'));
  if (t.ahead) { const b = badge(`${plural(t.ahead, 'counter', 'counters')} ahead in the game`, 'info'); b.title = VERDICT.ahead[2]; parts.push(b); }
  if (t.unreadable) parts.push(badge(`${fmt(t.unreadable)} not readable`, 'warn'));
  if (t.stale) parts.push(badge(`${fmt(t.stale)} entered for an earlier save`, 'warn'),
    h('button', { class: 'small', title: 'Use these entries for the save that is loaded now', onclick: () => { for (const e of Object.values(env.entered)) e.at = env.stamp; ctx.rerender(); } }, 'Compare them with this save'),
    h('button', { class: 'small', onclick: () => { for (const [id, e] of Object.entries(env.entered)) if (e.at !== env.stamp) delete env.entered[id]; ctx.rerender(); } }, 'Clear them'));
  return parts;
}

function controls(env) {
  const ctx = env.ctx, toggle = checkbox(ctx, 'check', 'Check mode: type what the game shows next to each row');
  if (!env.check) return h('div', { class: 'row', style: { margin: '12px 0 4px' } }, toggle);
  const line = h('div', { class: 'row', style: { marginTop: '8px' } });
  env.refreshSummary = () => line.replaceChildren(...summary(env));
  env.refreshSummary();
  const manual = h('div');
  const copy = h('button', { class: 'small', title: 'A plain-text list of the rows that differ, to send to the app\'s author. It holds the compared rows and the versions, nothing else from your save.',
    onclick: async () => {
      const text = reportText(ctx, env), ok = await copyText(text);
      copy.textContent = ok ? 'Copied' : 'Copy report';
      if (ok) setTimeout(() => { copy.textContent = 'Copy report'; }, 2000);
      manual.replaceChildren(...(ok ? [] : [small('The browser did not allow copying. Select the text below and copy it:'),
        h('textarea', { value: text, readOnly: true, rows: 8, style: { width: '100%', marginTop: '4px', fontFamily: 'var(--mono)', fontSize: '12px', background: 'var(--panel2)', color: 'var(--text)', border: '1px solid var(--line)', borderRadius: '6px' }, onfocus: e => e.target.select() })]));
    } }, 'Copy report');
  const clear = h('button', { class: 'small', onclick: () => { for (const id of Object.keys(env.entered)) delete env.entered[id]; ctx.rerender(); } }, 'Clear all entries');
  return h('section', { class: 'card', style: { margin: '12px 0 14px' } }, h('div', { class: 'row' }, toggle, spacer(), copy, clear), line, manual);
}

export default {
  id: 'stats', title: TITLE,
  render(ctx) {
    const st = ctx.state;
    if (!st.entered || typeof st.entered !== 'object' || Array.isArray(st.entered)) st.entered = {};
    const written = ctx.saveMtime ? `${new Date(ctx.saveMtime * 1000).toLocaleString('en-US')} (${ago(ctx.saveMtime)})` : 'at an unknown time';
    const howTo = note([
      h('div', null, 'Open the Stats panel in the game right after the game saved. The save holds your game as it was the last time the game wrote it: ', h('strong', null, written), ' (the save status of the app shows it too).'),
      h('div', null, 'Numbers that keep counting while you play (kills, coins, boxes) will be slightly ahead in the game. Rows marked ▸ are computed by the model: click one to see what it is built from. The other rows are counters read from the save.'),
    ]);
    let predicted;
    try { predicted = I.predictStats(ctx.game, ctx.save); } catch (e) {
      console.error(e);
      return page(TITLE, LEAD, howTo, h('div', { class: 'note bad' }, `The model could not read this save, so there is nothing to compare: ${e.message}`));
    }
    let model;
    const env = {
      ctx, check: !!st.check, entered: st.entered, stamp: ctx.saveMtime ?? 0, inputs: [], refreshSummary: () => {},
      symbols: I.numberSymbols(ctx.game), meters: ctx.game.loc('meters_symbol') ?? 'm',
      model: () => { if (model === undefined) { try { model = I.buildIncomeModel(ctx.game, ctx.save); } catch (e) { console.error(e); model = null; } } return model; },
    };
    let sections;
    try { sections = layout(ctx.game, predicted); } catch (e) {
      console.error(e);
      return page(TITLE, LEAD, howTo, h('div', { class: 'note bad' }, `The Stats rows could not be laid out for this save: ${e.message}`));
    }
    env.checkable = sections.flatMap(s => s.items.filter(i => i.kind === 'row' && i.r.text != null));
    const computed = env.checkable.filter(i => i.r.basis === 'model').length, missing = sections.flatMap(s => s.items).filter(i => i.kind === 'gameOnly').length;
    return page(TITLE, LEAD,
      howTo,
      controls(env),
      h('p', { class: 'muted', style: { margin: '0 0 14px', maxWidth: '100ch' } },
        h('strong', null, 'What a mismatch means: '), 'a computed row that differs from the game is a gap in the model for that row. Please report it',
        env.check ? ' with Copy report.' : ' (check mode has a Copy report button).',
        ` This save: ${plural(computed, 'row', 'rows')} computed, ${fmt(env.checkable.length - computed)} read from the save, ${fmt(missing)} not modelled.`),
      columns(sections, env));
  },
};
