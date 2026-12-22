// Shared UI building blocks. Views are made only of these plus functions from engine/ and state/.
// View contract:  export default { id, title, render(ctx) -> HTMLElement }
//   ctx = { game, save, rawSave, gamedata, saveMtime, state, rerender(), navigate(id) }
//   ctx.state: a plain object for the view's settings (selected tab, filters, sorting); it survives save
//   refreshes and page reloads. After changing it call ctx.rerender() if the view should redraw.
import { fmt, pct } from '../core/game.js';
export { fmt, pct };

/** h('div', {class:'card', onclick: fn}, child, 'text', [list]) */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'html') el.innerHTML = v;                 // own markup only, never data
    else if (k in el && k !== 'list') { try { el[k] = v; } catch { el.setAttribute(k, v); } }
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  return el;
}
function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export const page = (title, lead, ...body) => h('div', { class: 'page' }, h('h1', null, title), lead ? h('p', { class: 'lead' }, lead) : null, body);
export const card = (title, ...body) => h('section', { class: 'card' }, title ? h('h3', null, title) : null, body);
export const grid = (cols, ...items) => h('div', { class: `grid ${cols}` }, items);            // cols: 'c2' | 'c3' | 'c4' | 'auto'
export const stat = (label, value, hint) => h('div', { class: 'card stat' }, h('div', { class: 'lbl' }, label), h('div', { class: 'val' }, value), hint ? h('div', { class: 'hint' }, hint) : null);
export const badge = (text, kind = '') => h('span', { class: `badge ${kind}` }, text);         // kind: good | bad | warn | accent | info
export const note = (content, kind = '') => h('div', { class: `note ${kind}` }, content);
export const empty = text => h('div', { class: 'empty' }, text);
export const row = (...items) => h('div', { class: 'row' }, items);
export const spacer = () => h('span', { class: 'spacer' });
export const kv = pairs => h('dl', { class: 'kv' }, pairs.filter(Boolean).map(([k, v]) => [h('dt', null, k), h('dd', null, v)]));

export function bar(value, max, kind = '') {
  const p = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  return h('div', { class: `bar ${kind}`, title: `${fmt(value)} / ${fmt(max)}` }, h('i', { style: { width: `${(p * 100).toFixed(1)}%` } }));
}

/** Tabs remembered in ctx.state[key]. tabs: [{id, title, render: () => Node}] */
export function tabs(ctx, key, list) {
  const active = list.some(t => t.id === ctx.state[key]) ? ctx.state[key] : list[0].id;
  const body = h('div');
  const bar_ = h('div', { class: 'tabs' }, list.map(t => h('button', {
    class: t.id === active ? 'active' : '', onclick: () => { ctx.state[key] = t.id; ctx.rerender(); },
  }, t.title)));
  body.append(list.find(t => t.id === active).render());
  return h('div', null, bar_, body);
}

/** Select remembered in ctx.state[key]. options: [{value, label}] or ['a','b'] */
export function select(ctx, key, options, { label, fallback } = {}) {
  const opts = options.map(o => (typeof o === 'object' ? o : { value: o, label: String(o) }));
  const cur = opts.some(o => String(o.value) === String(ctx.state[key])) ? ctx.state[key] : (fallback ?? opts[0]?.value);
  ctx.state[key] = cur;
  const el = h('select', { onchange: e => { ctx.state[key] = e.target.value; ctx.rerender(); } },
    opts.map(o => h('option', { value: o.value, selected: String(o.value) === String(cur) }, o.label)));
  return label ? h('label', { class: 'row' }, h('span', { class: 'muted' }, label), el) : el;
}

/** Checkbox remembered in ctx.state[key]. */
export function checkbox(ctx, key, label, fallback = false) {
  if (ctx.state[key] === undefined) ctx.state[key] = fallback;
  return h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!ctx.state[key],
    onchange: e => { ctx.state[key] = e.target.checked; ctx.rerender(); } }), label);
}

/** Number input remembered in ctx.state[key]. */
export function numberInput(ctx, key, { label, fallback = 0, min, max, step = 1, width = 90 } = {}) {
  if (ctx.state[key] === undefined) ctx.state[key] = fallback;
  const el = h('input', { type: 'number', value: ctx.state[key], min, max, step, style: { width: `${width}px` },
    onchange: e => { const v = Number(e.target.value); ctx.state[key] = Number.isFinite(v) ? v : fallback; ctx.rerender(); } });
  return label ? h('label', { class: 'row' }, h('span', { class: 'muted' }, label), el) : el;
}

/**
 * Table with click-to-sort headers, a text filter and a row limit.
 * columns: [{ key, title, num?: bool, value?: row => value used for sorting/filtering, render?: row => Node|string, width? }]
 * opts: { ctx, stateKey (remembers sorting and filter), search: bool, limit: rows shown (default 200),
 *         sort: { key, dir: 'asc'|'desc' }, onRow: row => void, emptyText, rowClass: row => string }
 */
export function dataTable(columns, rows, opts = {}) {
  const { ctx, stateKey, search = false, limit = 200, onRow, emptyText = 'Nothing here.', rowClass } = opts;
  const mem = ctx && stateKey ? (ctx.state[stateKey] ??= {}) : {};
  let sort = mem.sort ?? opts.sort ?? null, query = mem.query ?? '', shown = limit;
  const valueOf = (col, r) => (col.value ? col.value(r) : r[col.key]);
  const wrap = h('div');
  const input = search ? h('input', { type: 'search', placeholder: 'Search…', value: query,
    oninput: e => { query = e.target.value; mem.query = query; shown = limit; draw(); } }) : null;
  const holder = h('div', { class: 'table-wrap' }), foot = h('div', { class: 'table-foot' });
  function draw() {
    let list = rows;
    if (query) {
      const q = query.toLowerCase();
      list = list.filter(r => columns.some(c => String(valueOf(c, r) ?? '').toLowerCase().includes(q)));
    }
    if (sort) {
      const col = columns.find(c => c.key === sort.key);
      if (col) {
        const dir = sort.dir === 'desc' ? -1 : 1;
        list = [...list].sort((a, b) => {
          const x = valueOf(col, a), y = valueOf(col, b);
          if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1;
          return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'en', { numeric: true })) * dir;
        });
      }
    }
    const head = h('tr', null, columns.map(c => h('th', {
      class: `sortable ${c.num ? 'num' : ''}`, style: c.width ? { width: c.width } : null,
      onclick: () => { sort = sort?.key === c.key ? { key: c.key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key: c.key, dir: c.num ? 'desc' : 'asc' }; mem.sort = sort; draw(); },
    }, c.title, sort?.key === c.key ? h('span', { class: 'arrow' }, sort.dir === 'asc' ? '▲' : '▼') : null)));
    const body = list.slice(0, shown).map(r => h('tr', { class: `${onRow ? 'clickable' : ''} ${rowClass ? rowClass(r) : ''}`, onclick: onRow ? () => onRow(r) : null },
      columns.map(c => h('td', { class: c.num ? 'num' : '' }, c.render ? c.render(r) : (c.num && typeof r[c.key] === 'number' ? fmt(r[c.key]) : (valueOf(c, r) ?? ''))))));
    holder.replaceChildren(list.length ? h('table', { class: 'data' }, h('thead', null, head), h('tbody', null, body)) : empty(emptyText));
    foot.replaceChildren(list.length > shown
      ? h('span', null, `Showing ${shown} of ${list.length}. `, h('a', { href: '#', onclick: e => { e.preventDefault(); shown += limit * 2; draw(); } }, 'Show more'))
      : `${list.length} ${list.length === 1 ? 'row' : 'rows'}`);
  }
  draw();
  wrap.append(...[input ? h('div', { class: 'row', style: { marginBottom: '8px' } }, input) : null, holder, foot].filter(Boolean));
  return wrap;
}

/** Time since an event: "3 min ago". */
export function ago(unixSeconds) {
  const s = Math.max(0, Date.now() / 1000 - unixSeconds);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
