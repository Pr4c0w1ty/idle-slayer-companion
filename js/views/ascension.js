// Ascension tree: a map of the nodes (SVG drawn from the positions stored in the game files) plus the lists
// "Available" / "Missing" / "All". The view only draws and does no arithmetic of its own: states, costs, lock
// reasons, Slayer Point shortfalls and totals come from state/progress.js (ascensionTree, overview).
// The map is built once per render. Panning, zooming, hovering and selecting a node only change attributes of the
// existing elements (no ctx.rerender()); the final values go to ctx.state:
//   map = { cx, cy, k } (view centre in map units and scale; null = "whole tree"), sel = id of the selected node,
//   tree = highlighted tree (all | normal | ultra | astral), onlyMissing = dim owned nodes, tab = active tab.
// The three trees (normal / ultra / astral as split by the module) share one coordinate space and are connected by
// edges, so there is one map with a legend and a highlight switch instead of three separate maps.
import { h, page, grid, stat, badge, note, tabs, dataTable, kv, bar, empty, fmt } from './ui.js';
import { ascensionTree, overview } from '../state/progress.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Like h(), but for SVG elements. */
function s(tag, attrs, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) el.setAttribute(k, v);
  for (const c of kids.flat(3)) if (c != null && c !== false) el.append(c);
  return el;
}

const ASTRAL = '#b58cf0';                 // ring of Astral nodes (app.css has no violet)
const PAD = 150;                          // margin around the tree, in game units
const R_NODE = 34, R_LEGENDARY = 46;      // radii in game units; neighbouring nodes are >= ~112 apart
const R_HIT = 56;                         // pointer hit area (half of the smallest node distance)
const LABEL_K = 0.5;                      // node names are shown from this scale (px per game unit)
const LABEL_PX = 11, LABEL_MIN = 17, LABEL_MAX = 24;   // names: ~11 px on screen, between 17 and 24 game units
const FOCUS_K = 0.62;                     // scale after centring on a node picked from a list
const K_MAX = 3;

/** Node look by state. Key: the module's state; "buyable" is split by whether Slayer Points cover the cost. */
const LOOK = {
  owned: { label: 'owned', fill: 'var(--good)', stroke: 'var(--bg)', badge: 'good' },
  ownedAstral: { label: 'owned, astral lock removed', fill: 'var(--info)', stroke: 'var(--bg)', badge: 'info' },
  affordable: { label: 'available, affordable', fill: 'var(--accent)', stroke: 'var(--text)', badge: 'accent' },
  buyable: { label: 'available, too expensive', fill: 'var(--panel2)', stroke: 'var(--accent)', badge: 'warn' },
  locked: { label: 'locked', fill: 'var(--panel2)', stroke: 'var(--muted)', strokeOpacity: 0.75, badge: '' },
};
const NEUTRAL = { fill: 'var(--panel2)', stroke: 'var(--text)' };       // for the shape legend
const TREE = { normal: 'Normal', ultra: 'Ultra', astral: 'Astral' };
const lookOf = n => LOOK[n.state === 'buyable' && n.affordable ? 'affordable' : n.state] || LOOK.locked;
const isOwned = n => n.state === 'owned' || n.state === 'ownedAstral';
const sp = v => `${fmt(v)} SP`;

/** Node mark around (0,0): diamond = Legendary, square = requires Ultra Ascension, circle = the rest; ring = Astral. */
function glyph(look, flags = {}, astralUnlocked = false) {
  const R = flags.legendary ? R_LEGENDARY : R_NODE, out = [];
  if (look === LOOK.affordable) out.push(s('circle', { r: R + 20, fill: 'var(--accent)', 'fill-opacity': 0.22 }));
  if (flags.astral) {
    out.push(s('circle', { r: R + (flags.legendary ? 8 : 11), fill: 'none', stroke: ASTRAL, 'stroke-width': 5,
      'stroke-dasharray': flags.astralLock && !astralUnlocked ? '13 10' : null }));
  }
  const paint = { fill: look.fill, stroke: look.stroke, 'stroke-width': 5, 'stroke-opacity': look.strokeOpacity ?? 1, 'stroke-linejoin': 'round' };
  const q = R * 0.86;
  out.push(flags.legendary ? s('path', { d: `M0 ${-R}L${R} 0L0 ${R}L${-R} 0Z`, ...paint })
    : flags.ultraRequired ? s('rect', { x: -q, y: -q, width: 2 * q, height: 2 * q, rx: 8, ...paint })
      : s('circle', { r: R, ...paint }));
  return out;
}

/** Node name in at most two lines (the label under a node). */
function wrapName(name, max = 13) {
  const lines = [''];
  for (const w of String(name).split(/\s+/)) {
    const cur = lines[lines.length - 1];
    if (!cur) lines[lines.length - 1] = w;
    else if (`${cur} ${w}`.length <= max || lines.length === 2) lines[lines.length - 1] = `${cur} ${w}`;
    else lines.push(w);
  }
  return lines.map(l => (l.length > max + 3 ? `${l.slice(0, max + 2)}…` : l));
}

const smallBtn = { padding: '1px 9px', fontSize: '12px', borderRadius: '99px', lineHeight: '1.6' };

/** Dot in the state colour (for lists and buttons). */
function dot(n) {
  const look = lookOf(n);
  return h('span', { style: { display: 'inline-block', width: '9px', height: '9px', marginRight: '6px', verticalAlign: 'baseline',
    background: look.fill, border: `1px solid ${look === LOOK.owned || look === LOOK.ownedAstral ? look.fill : look.stroke}`,
    borderRadius: n.flags.legendary ? '1px' : n.flags.ultraRequired ? '2px' : '50%', transform: n.flags.legendary ? 'rotate(45deg)' : '' } });
}

/** Edge look by the child's state: locked child = dimmed, available child = emphasised. */
function edgeLook(child) {
  if (isOwned(child)) return { stroke: 'var(--good)', opacity: 0.42, width: 1.6 };
  if (child.state === 'buyable') return { stroke: 'var(--accent)', opacity: 0.95, width: 2 };
  return { stroke: 'var(--muted)', opacity: 0.24, width: 1.3, dash: '5 5' };
}

// ------------------------------------------------------------------------------------------------------------------
// Map + details panel

function createMap(ctx, T, O, model) {
  const st = ctx.state, { byId, unlocks, neededBy } = model;
  if (!['all', 'normal', 'ultra', 'astral'].includes(st.tree)) st.tree = 'all';
  st.onlyMissing = !!st.onlyMissing;
  // In the game data (Unity) the Y axis grows upwards, on screen downwards: flip it so the root is at the top as in the game.
  const pos = n => ({ x: n.position.x, y: -n.position.y });
  const world = { x0: T.bounds.minX - PAD, x1: T.bounds.maxX + PAD, y0: -T.bounds.maxY - PAD, y1: -T.bounds.minY + PAD };

  // --- SVG layers (built once) ---
  const edgeRecs = [], edgesOf = new Map();
  const gEdges = s('g', { fill: 'none', 'stroke-linecap': 'round' });
  for (const e of T.edges) {
    const a = byId.get(e.from), b = byId.get(e.to);
    if (!a || !b) continue;
    const pa = pos(a), pb = pos(b);
    const rec = { el: s('line', { x1: pa.x, y1: pa.y, x2: pb.x, y2: pb.y, 'vector-effect': 'non-scaling-stroke' }), base: edgeLook(b), child: b.id };
    edgeRecs.push(rec);
    for (const [id, role] of [[a.id, 'out'], [b.id, 'in']]) { if (!edgesOf.has(id)) edgesOf.set(id, []); edgesOf.get(id).push({ rec, role }); }
    gEdges.append(rec.el);
  }
  const nodeEls = new Map(), labelEls = new Map();
  const gNodes = s('g'), gLabels = s('g', { 'text-anchor': 'middle', 'font-size': 18, fill: 'var(--text)', stroke: 'var(--bg)', 'stroke-width': 5,
    'paint-order': 'stroke', 'stroke-linejoin': 'round', 'pointer-events': 'none', display: 'none', style: 'user-select:none' });
  for (const n of T.nodes) {
    const p = pos(n), R = n.flags.legendary ? R_LEGENDARY : R_NODE;
    const g = s('g', { 'data-id': n.id, transform: `translate(${p.x} ${p.y})`, style: 'cursor:pointer' },
      s('circle', { r: R_HIT, fill: 'transparent' }), glyph(lookOf(n), n.flags, n.astralUnlocked));
    nodeEls.set(n.id, g); gNodes.append(g);
    const t = s('text', { x: p.x, y: p.y + R + (n.flags.astral ? 16 : 8) }, wrapName(n.name).map((l, i) => s('tspan', { x: p.x, dy: i ? '1.1em' : '0.95em' }, l)));
    labelEls.set(n.id, t); gLabels.append(t);
  }
  const ring = (r, attrs) => s('circle', { r, fill: 'none', 'vector-effect': 'non-scaling-stroke', 'pointer-events': 'none', display: 'none', ...attrs });
  const hoverRing = ring(63, { stroke: 'var(--text)', 'stroke-opacity': 0.55, 'stroke-width': 1.5 });
  const selRing = ring(68, { stroke: 'var(--text)', 'stroke-width': 2.5 });
  const worldG = s('g', null, gEdges, gNodes, s('g', null, hoverRing, selRing), gLabels);
  const svg = s('svg', { width: '100%', height: '100%', role: 'img', 'aria-label': 'Ascension tree map',
    style: 'display:block;touch-action:none;cursor:grab;user-select:none' }, worldG);

  const tooltip = h('div', { style: { position: 'absolute', display: 'none', pointerEvents: 'none', zIndex: '2', maxWidth: '260px', padding: '5px 9px',
    fontSize: '12px', background: 'var(--panel)', border: '1px solid var(--line)', borderRadius: '6px', boxShadow: '0 4px 14px rgba(0,0,0,.5)' } });
  const MAP_H = 'clamp(420px, 68vh, 680px)';
  const viewport = h('div', { style: { position: 'relative', flex: '3 1 460px', minWidth: '0', height: MAP_H, overflow: 'hidden',
    background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 'var(--radius)' } }, svg, tooltip);
  const panel = h('div', { style: { flex: '1 1 270px', minWidth: '0', maxHeight: MAP_H, overflow: 'auto', padding: '2px 4px 2px 2px' } });
  const zoomText = h('span', { class: 'muted num', style: { minWidth: '48px' }, title: 'Zoom relative to the whole-tree view' }, '');

  // --- view: centre (cx, cy) in map units + scale k ---
  let size = { w: 0, h: 0 }, kFit = 0.15, view = null, goal = null, anim = 0, labelsOn = false, fit = false;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const normalise = v => ({ cx: clamp(v.cx, world.x0, world.x1), cy: clamp(v.cy, world.y0, world.y1), k: clamp(v.k, kFit * 0.6, K_MAX) });
  const fitted = () => ({ cx: (world.x0 + world.x1) / 2, cy: (world.y0 + world.y1) / 2, k: kFit });
  function apply() {
    const { cx, cy, k } = view;
    worldG.setAttribute('transform', `translate(${(size.w / 2 - cx * k).toFixed(2)} ${(size.h / 2 - cy * k).toFixed(2)}) scale(${k.toFixed(5)})`);
    if ((k >= LABEL_K) !== labelsOn) { labelsOn = k >= LABEL_K; gLabels.setAttribute('display', labelsOn ? 'inline' : 'none'); }
    if (labelsOn) gLabels.setAttribute('font-size', clamp(LABEL_PX / k, LABEL_MIN, LABEL_MAX).toFixed(1));
    zoomText.textContent = `${Math.round((k / kFit) * 100)}%`;
  }
  /**
   * Sets the view (with a short animation or at once) and stores the target in ctx.state.
   * isFit: this is the "whole tree" view; it is not stored as numbers, so it still fits after the window is resized.
   */
  function moveTo(target, animate = false, isFit = false) {
    if (!size.w) return;
    fit = isFit; goal = normalise(target); st.map = fit ? null : { ...goal };
    cancelAnimationFrame(anim);
    if (!animate || !view) { view = { ...goal }; apply(); return; }
    const from = { ...view }, to = goal, t0 = performance.now();
    const step = now => {
      const t = Math.min(1, (now - t0) / 220), e = t * (2 - t);
      view = { cx: from.cx + (to.cx - from.cx) * e, cy: from.cy + (to.cy - from.cy) * e, k: from.k * Math.pow(to.k / from.k, e) };
      apply();
      if (t < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  }
  function zoomAt(px, py, factor) {
    const k = clamp(view.k * factor, kFit * 0.6, K_MAX), ox = px - size.w / 2, oy = py - size.h / 2;
    moveTo({ cx: view.cx + ox / view.k - ox / k, cy: view.cy + oy / view.k - oy / k, k });
  }
  const zoomBy = factor => { if (goal) moveTo({ ...goal, k: goal.k * factor }, true); };
  new ResizeObserver(entries => {
    const r = entries[0].contentRect;
    if (!r.width || !r.height) return;
    size = { w: r.width, h: r.height };
    kFit = Math.min(r.width / (world.x1 - world.x0), r.height / (world.y1 - world.y0));
    const m = st.map, saved = m && [m.cx, m.cy, m.k].every(Number.isFinite) ? m : null;
    if (goal ? fit : !saved) moveTo(fitted(), false, true);   // first time without a stored view: the whole tree
    else moveTo(goal ?? saved);
  }).observe(viewport);

  // --- selection, hover, dimming ---
  let selId = byId.has(st.sel) ? st.sel : null, hoverId = null, lit = [];
  const dimmed = new Set();
  const setAttrs = (el, attrs) => { for (const [k, v] of Object.entries(attrs)) { if (v == null) el.removeAttribute(k); else el.setAttribute(k, v); } };
  const paintEdge = rec => setAttrs(rec.el, { stroke: rec.base.stroke, 'stroke-width': rec.base.width, 'stroke-dasharray': rec.base.dash,
    'stroke-opacity': rec.base.opacity * (dimmed.has(rec.child) ? 0.3 : 1) });
  function placeRing(el, id) {
    const n = id ? byId.get(id) : null;
    if (!n) { el.setAttribute('display', 'none'); return; }
    const p = pos(n);
    setAttrs(el, { cx: p.x, cy: p.y, display: null });
  }
  function paintSelection() {
    for (const { rec } of lit) paintEdge(rec);
    lit = selId ? edgesOf.get(selId) || [] : [];
    for (const { rec, role } of lit) {
      setAttrs(rec.el, { stroke: role === 'in' ? 'var(--info)' : 'var(--text)', 'stroke-width': 2.75, 'stroke-opacity': 1, 'stroke-dasharray': null });
      gEdges.append(rec.el);                             // bring to front
    }
    placeRing(selRing, selId);
  }
  const treeButtons = new Map();
  function applyFilter() {
    dimmed.clear();
    for (const n of T.nodes) {
      const dim = (st.tree !== 'all' && n.tree !== st.tree) || (st.onlyMissing && isOwned(n));
      if (dim) dimmed.add(n.id);
      setAttrs(nodeEls.get(n.id), { opacity: dim ? 0.13 : null });
      setAttrs(labelEls.get(n.id), { opacity: dim ? 0.3 : null });
    }
    for (const rec of edgeRecs) paintEdge(rec);
    lit = []; paintSelection();
    for (const [id, b] of treeButtons) b.className = id === st.tree ? 'active' : '';
  }
  function showDetails() {
    const id = hoverId ?? selId;
    panel.replaceChildren(id ? details(byId.get(id), hoverId != null && hoverId !== selId) : placeholder());
  }
  /** Selects a node (or clears the selection). center: centre the map on it, scroll: scroll the page to the map. */
  function select(id, { center = false, scroll = false } = {}) {
    selId = id && byId.has(id) ? id : null; st.sel = selId;
    if (hoverId === selId) placeRing(hoverRing, null);
    paintSelection(); showDetails();
    if (selId && center && goal) { const p = pos(byId.get(selId)); moveTo({ cx: p.x, cy: p.y, k: Math.max(goal.k, FOCUS_K) }, true); }
    if (scroll) viewport.scrollIntoView({ block: 'center' });      // no animation: smooth scrolling can be paused in the background
  }
  function setHover(id, e) {
    if (id !== hoverId) {
      hoverId = id;
      placeRing(hoverRing, id && id !== selId ? id : null);
      showDetails();
      if (id) { const n = byId.get(id); tooltip.replaceChildren(h('strong', null, n.name), h('br'), h('span', { class: 'muted' }, `${lookOf(n).label} · ${sp(n.cost)}`)); }
      tooltip.style.display = id ? 'block' : 'none';
    }
    if (id && e) {
      const r = viewport.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top, left = x > r.width - 250, up = y > r.height - 80;
      tooltip.style.left = `${x + (left ? -14 : 14)}px`; tooltip.style.top = `${y + (up ? -12 : 16)}px`;
      tooltip.style.transform = `translate(${left ? '-100%' : '0'}, ${up ? '-100%' : '0'})`;
    }
  }

  // --- mouse / touch ---
  const idAt = t => t?.closest?.('[data-id]')?.getAttribute('data-id') ?? null;
  let drag = null;
  svg.addEventListener('wheel', e => {
    if (!view) return;
    e.preventDefault();
    const r = svg.getBoundingClientRect(), unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? size.h : 1;
    zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.0016)));
  }, { passive: false });
  svg.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !view) return;
    cancelAnimationFrame(anim);
    drag = { x: e.clientX, y: e.clientY, cx: view.cx, cy: view.cy, moved: false, id: idAt(e.target), pid: e.pointerId };
    try { svg.setPointerCapture(e.pointerId); } catch { /* pointer already released */ }
  });
  svg.addEventListener('pointermove', e => {
    if (!drag) { setHover(idAt(e.target), e); return; }
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    if (!drag.moved) { drag.moved = true; svg.style.cursor = 'grabbing'; setHover(null); }
    moveTo({ cx: drag.cx - dx / view.k, cy: drag.cy - dy / view.k, k: view.k });
  });
  const endDrag = e => {
    if (!drag) return;
    const d = drag; drag = null; svg.style.cursor = 'grab';
    try { svg.releasePointerCapture(d.pid); } catch { /* nothing to release */ }
    if (!d.moved && e.type === 'pointerup') { setHover(d.id, e); select(d.id); }      // a click on empty space clears the selection
  };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);
  svg.addEventListener('pointerleave', () => { if (!drag) setHover(null); });
  svg.addEventListener('dblclick', e => { if (!view) return; const r = svg.getBoundingClientRect(); zoomAt(e.clientX - r.left, e.clientY - r.top, 1.7); });

  // --- details panel ---
  const chip = n => h('button', { type: 'button', title: `${lookOf(n).label} · ${sp(n.cost)}`, style: { ...smallBtn, margin: '0 4px 4px 0' },
    onclick: () => select(n.id, { center: true }) }, dot(n), n.name);
  const mark = ok => h('span', { class: ok ? 'good' : 'bad', style: { display: 'inline-block', width: '16px', fontWeight: '700' } }, ok ? '✓' : '✗');
  const line = (...c) => h('div', { style: { margin: '3px 0' } }, c);
  const heading = text => h('h3', { style: { margin: '14px 0 6px', color: 'var(--muted)', fontSize: '12px', textTransform: 'uppercase', letterSpacing: '.06em' } }, text);

  function placeholder() {
    return h('div', { class: 'muted' },
      h('p', { style: { marginTop: '0' } }, 'Hover a node to preview its details, or click it to keep it selected.'),
      h('p', null, 'Drag the map to pan. The mouse wheel zooms in and out; node names appear once you zoom in.'),
      h('p', null, 'With a node selected, blue lines lead to its parents and bright lines to the nodes it unlocks.'));
  }

  function requirements(n) {
    const out = [], owned = isOwned(n);
    if (n.parentsMode === 'none') out.push(line(h('span', { class: 'muted' }, 'No parents: this node starts a branch.')));
    else {
      out.push(line(h('span', { class: 'muted' }, n.parents.length === 1 ? 'Parent:' : n.parentsMode === 'all' ? 'Parents (all required):' : 'Parents (any one is enough):')));
      for (const p of n.parents) { const pn = byId.get(p.id); out.push(line(mark(p.owned), pn ? chip(pn) : p.name)); }
    }
    if (n.requiredNode) { const rn = byId.get(n.requiredNode.id); out.push(line(mark(n.requiredNode.owned), 'Ascension Upgrade: ', rn ? chip(rn) : n.requiredNode.name)); }
    if (n.requiredUpgrade) out.push(line(mark(n.requiredUpgrade.state === 'owned'), `Upgrade "${n.requiredUpgrade.name}"`));
    for (const c of n.requiredCraftables || []) out.push(line(mark(c.crafted), `Craftable Item "${c.name}"`));
    if (n.flags.ultraRequired) {
      const lack = n.missing.find(m => m.kind === 'ultraAscension'), have = lack?.have ?? O.ascension.ultraAscensions;
      out.push(line(mark(owned || !lack), `Ultra Ascension: at least ${lack?.need ?? 1}`, have != null ? h('span', { class: 'muted' }, ` (you have ${fmt(have)})`) : null));
    }
    return out;
  }

  function details(n, preview) {
    const look = lookOf(n), owned = isOwned(n), kids = unlocks.get(n.id) || [], extra = neededBy.get(n.id) || [];
    return h('div', null,
      h('div', { class: 'row', style: { gap: '8px', alignItems: 'baseline' } },
        h('strong', { style: { fontSize: '16px' } }, n.name),
        preview ? h('span', { class: 'muted', style: { fontSize: '12px' } }, 'preview') : null),
      h('div', { class: 'row', style: { gap: '6px', margin: '6px 0 8px' } },
        badge(look.label, look.badge), badge(`tree: ${TREE[n.tree]}`),
        n.flags.legendary ? badge('Legendary', 'accent') : null,
        n.flags.astral ? h('span', { class: 'badge', style: { color: ASTRAL, borderColor: ASTRAL } }, 'Astral') : null,
        n.flags.astralLock ? badge(n.astralUnlocked ? 'astral lock removed' : owned ? 'astral lock in place' : 'has an astral lock', n.astralUnlocked ? 'info' : '') : null),
      h('p', { style: { margin: '0 0 10px' } }, n.effect.text),
      kv([
        ['Cost', sp(n.cost)],
        owned ? null : ['You have', sp(T.slayerPoints)],
        !owned && n.spShort > 0 ? ['Short by', h('span', { class: 'bad' }, sp(n.spShort), n.costCoveredAfterAscension ? h('span', { class: 'muted' }, ' (enough after ascending)') : null)] : null,
        n.flags.astral ? ['After Ultra Ascension', owned ? (n.keptAfterUltraAscension ? 'kept' : 'lost (astral lock not removed)')
          : n.flags.astralLock ? 'once bought, kept only after you remove the astral lock' : 'kept once bought (Astral node without a lock)'] : null,
      ]),
      n.state === 'buyable' ? note(n.affordable ? 'All requirements met and affordable: you can buy it now.' : 'All requirements met; only Slayer Points are missing.', n.affordable ? 'good' : 'warn') : null,
      n.missing.length ? note([h('strong', null, 'Missing:'), h('ul', { style: { margin: '4px 0 0', paddingLeft: '18px' } }, n.missing.map(m => h('li', null, m.text)))], 'bad') : null,
      heading('Requirements'), requirements(n),
      heading(`Unlocks (${kids.length})`),
      kids.length ? h('div', null, kids.map(chip)) : h('div', { class: 'muted' }, 'Nothing: this is the end of the branch.'),
      extra.length ? [heading('Also an extra requirement for'), h('div', null, extra.map(chip))] : null,
      h('div', { class: 'row', style: { marginTop: '12px' } },
        h('button', { type: 'button', style: smallBtn, onclick: () => select(n.id, { center: true }) }, preview ? 'Select and center' : 'Center on map'),
        !preview ? h('button', { type: 'button', style: smallBtn, onclick: () => select(null) }, 'Deselect') : null));
  }

  // --- toolbar and legend ---
  const treeBtn = (id, label) => { const b = h('button', { type: 'button', onclick: () => { st.tree = id; applyFilter(); } }, label); treeButtons.set(id, b); return b; };
  const bt = T.totals.byTree;
  const toolbar = h('div', { class: 'row', style: { marginBottom: '10px' } },
    h('button', { type: 'button', title: 'Zoom out', 'aria-label': 'Zoom out', onclick: () => zoomBy(1 / 1.4) }, '−'),
    h('button', { type: 'button', title: 'Zoom in', 'aria-label': 'Zoom in', onclick: () => zoomBy(1.4) }, '+'),
    h('button', { type: 'button', title: 'Show the whole tree', onclick: () => moveTo(fitted(), true, true) }, 'Fit'),
    zoomText,
    h('span', { class: 'spacer' }),
    h('span', { class: 'muted' }, 'Highlight:'),
    treeBtn('all', 'All'), treeBtn('normal', `Normal (${bt.normal.total})`), treeBtn('ultra', `Ultra (${bt.ultra.total})`), treeBtn('astral', `Astral (${bt.astral.total})`),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.onlyMissing, onchange: e => { st.onlyMissing = e.target.checked; applyFilter(); } }), 'Dim owned'));
  const key = (look, flags, unlocked, text) => h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', whiteSpace: 'nowrap' } },
    s('svg', { width: 20, height: 20, viewBox: '-70 -70 140 140' }, glyph(look, flags, unlocked)), text);
  const legend = h('div', { class: 'row muted', style: { gap: '6px 16px', fontSize: '12px', marginTop: '10px' } },
    key(LOOK.owned, {}, false, LOOK.owned.label),
    key(LOOK.ownedAstral, { astral: true, astralLock: true }, true, LOOK.ownedAstral.label),
    key(LOOK.affordable, {}, false, LOOK.affordable.label),
    key(LOOK.buyable, {}, false, LOOK.buyable.label),
    key(LOOK.locked, {}, false, LOOK.locked.label),
    h('span', { style: { color: 'var(--line)' } }, '|'),
    key(NEUTRAL, { legendary: true }, false, 'Legendary'),
    key(NEUTRAL, { ultraRequired: true }, false, 'requires Ultra Ascension'),
    key(NEUTRAL, { astral: true }, false, 'Astral'),
    key(NEUTRAL, { astral: true, astralLock: true }, false, 'Astral, lock in place'));

  applyFilter(); showDetails();
  const el = h('section', { class: 'card' }, toolbar,
    h('div', { style: { display: 'flex', gap: '14px', flexWrap: 'wrap', alignItems: 'flex-start' } }, viewport, panel), legend);
  return { el, select };
}

// ------------------------------------------------------------------------------------------------------------------
// View

export default {
  id: 'ascension', title: 'Ascension tree',
  render(ctx) {
    const T = ascensionTree(ctx.game, ctx.save), O = overview(ctx.game, ctx.save);
    const title = 'Ascension tree';
    if (!T.nodes.length) return page(title, null, empty('The game data pack has no ascension tree nodes (AscensionSkill).'));

    const byId = new Map(T.nodes.map(n => [n.id, n]));
    const unlocks = new Map(), neededBy = new Map();     // id -> nodes that have it as a parent / as an extra requirement
    const push = (m, id, n) => { if (!m.has(id)) m.set(id, []); if (!m.get(id).includes(n)) m.get(id).push(n); };
    for (const e of T.edges) if (byId.has(e.to)) push(unlocks, e.from, byId.get(e.to));
    for (const n of T.nodes) if (n.requiredNode && !n.parents.some(p => p.id === n.requiredNode.id)) push(neededBy, n.requiredNode.id, n);
    for (const list of [...unlocks.values(), ...neededBy.values()]) list.sort((a, b) => a.cost - b.cost);
    const map = createMap(ctx, T, O, { byId, unlocks, neededBy });

    // --- header ---
    const tot = T.totals, bt = tot.byTree, allOwned = tot.owned === tot.total;
    const lockNodes = T.nodes.filter(n => n.flags.astralLock).length;
    const treeStat = (label, t, extra) => h('div', { class: 'card stat' },
      h('div', { class: 'lbl' }, label),
      h('div', { class: 'val' }, `${fmt(t.owned)} / ${fmt(t.total)}`),
      h('div', { style: { margin: '6px 0 4px' } }, bar(t.owned, t.total, t.owned === t.total ? 'good' : '')),
      h('div', { class: 'hint' }, t.owned === t.total ? 'complete' : `available: ${t.buyable} · locked: ${t.locked}`, extra ? [h('br'), extra] : null));
    const header = grid('auto',
      treeStat('Normal tree', bt.normal),
      treeStat('Ultra tree', bt.ultra),
      treeStat('Astral tree', bt.astral, lockNodes ? `astral locks removed: ${tot.astralUnlocked} / ${lockNodes}` : null),
      treeStat('Total', tot),
      stat('Slayer Points', fmt(T.slayerPoints), `after ascending now: ${fmt(T.slayerPointsAfterAscension)} (+${fmt(T.pendingSlayerPoints)})`),
      stat('SP for everything missing', fmt(tot.spForMissing), `nodes available now: ${fmt(tot.spForBuyable)}`),
      stat('Available now', fmt(tot.buyable), tot.buyable ? `affordable: ${tot.affordable} · after ascending: ${tot.affordableAfterAscension}` : allOwned ? 'everything is owned' : 'no node has its requirements met'),
      T.astralKeys != null ? stat('Astral Keys', fmt(T.astralKeys), 'material used to remove astral locks') : null);

    // --- lists ---
    const go = n => map.select(n.id, { center: true, scroll: true });
    const reason = n => (n.state === 'locked' ? n.missing.map(m => m.text).join('; ')
      : n.affordable ? 'Nothing: can be bought now'
        : `Slayer Points: short by ${fmt(n.spShort)}${n.costCoveredAfterAscension ? ' (enough after ascending)' : ''}`);
    const cName = { key: 'name', title: 'Name', render: n => [h('span', { style: { whiteSpace: 'nowrap' } }, dot(n), n.name),
      n.flags.legendary ? [' ', badge('Legendary', 'accent')] : null, n.flags.astralLock && !n.astralUnlocked ? [' ', badge('astral lock')] : null] };
    const cTree = { key: 'tree', title: 'Tree', value: n => TREE[n.tree] };
    const cCost = { key: 'cost', title: 'Cost (SP)', num: true };
    const cState = { key: 'state', title: 'State', value: n => lookOf(n).label, render: n => badge(lookOf(n).label, lookOf(n).badge) };
    const cEffect = { key: 'effect', title: 'Effect', width: '30%', value: n => n.effect.text };
    const cAfford = { key: 'afford', title: 'Affordable?', value: n => n.spShort,
      render: n => (n.affordable ? badge('yes', 'good') : [badge(`short by ${fmt(n.spShort)} SP`, 'bad'), n.costCoveredAfterAscension ? [' ', badge('enough after ascending', 'info')] : null]) };
    const cReason = { key: 'reason', title: 'Missing', width: '26%', value: reason };
    const buyable = T.nodes.filter(n => n.state === 'buyable'), missing = T.nodes.filter(n => !isOwned(n));
    const hint = text => h('p', { class: 'muted', style: { margin: '0 0 8px' } }, text);
    const lists = tabs(ctx, 'tab', [
      { id: 'buy', title: `Available (${buyable.length})`, render: () => h('div', null,
        hint('Nodes with all requirements met, cheapest first. Click a row to show the node on the map.'),
        dataTable([cName, cTree, cCost, cAfford, cEffect], buyable, { ctx, stateKey: 'tBuy', sort: { key: 'cost', dir: 'asc' }, onRow: go,
          emptyText: allOwned ? 'Everything is owned: nothing left to buy.' : 'No node has its requirements met right now. See the "Missing" tab.' })) },
      { id: 'missing', title: `Missing (${missing.length})`, render: () => h('div', null,
        hint('Everything you do not own yet, with the reason. Click a row to show the node on the map.'),
        dataTable([cName, cTree, cCost, cState, cReason, cEffect], missing, { ctx, stateKey: 'tMissing', search: true, sort: { key: 'cost', dir: 'asc' }, onRow: go,
          emptyText: allOwned ? 'Nothing is missing: you own the whole tree.' : 'No matches.' })) },
      { id: 'all', title: `All (${T.nodes.length})`, render: () => h('div', null,
        hint('The full list, searchable by name or effect. Click a row to show the node on the map.'),
        dataTable([cName, cTree, cCost, cState, cEffect], T.nodes, { ctx, stateKey: 'tAll', search: true, limit: 100, sort: { key: 'cost', dir: 'asc' }, onRow: go,
          emptyText: 'No matches.' })) },
    ]);

    return page(title, 'Map of all Ascension Upgrades, drawn from the positions stored in the game files: what you own, what you can buy with Slayer Points and what is blocking the rest.',
      allOwned ? note('You own every node of the ascension tree. The map and the lists remain for browsing.', 'good') : null,
      header,
      h('h2', null, 'Map'),
      map.el,
      h('h2', null, 'Lists'),
      lists,
      T.violations.length ? [
        h('h2', null, 'Owned nodes with unmet requirements'),
        note('This is information, not an error: an Ultra Ascension removes Normal nodes while Astral ones stay, so a node can be left without its parent.'),
        dataTable([{ key: 'name', title: 'Name' }, { key: 'missing', title: 'Missing', value: v => v.missing.join('; ') }], T.violations, { onRow: v => go(v) }),
      ] : null,
      h('h2', null, 'Notes'),
      T.notes.map(t => note(t)),
      note('The map flips the Y axis of the game data (it grows upwards in the files) so the layout matches the in-game screen.'));
  },
};
