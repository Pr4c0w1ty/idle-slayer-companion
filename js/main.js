// App shell: navigation, data loading, refresh when the game writes its save.
import { loadGamedata, probeServer, loadServerSave, loadFileSave, loadStoredSave, pickSaveFile, fileFromDrop,
  watchServer, watchFile, SAVE_FOLDER_HINT } from './core/api.js';
import { h, ago } from './views/ui.js';
import { record } from './core/historyStore.js';

// Views load lazily on first visit; an error in one does not break the others.
const VIEWS = [
  { id: 'home', title: 'Start', file: 'home.js' },
  { group: 'Planning' },
  { id: 'advisor', title: 'What to buy next', file: 'advisor.js' },
  { id: 'armory', title: 'Armory', file: 'armory.js' },
  { id: 'stones', title: 'Stones of Time', file: 'stones.js' },
  { id: 'divinities', title: 'Divinities', file: 'divinities.js' },
  { id: 'mechanics', title: 'Minigames & mechanics', file: 'mechanics.js' },
  { group: 'Progress' },
  { id: 'upgrades', title: 'Upgrades', file: 'upgrades.js' },
  { id: 'ascension', title: 'Ascension tree', file: 'ascension.js' },
  { id: 'quests', title: 'Quests & achievements', file: 'quests.js' },
  { id: 'crafting', title: 'Materials & crafting', file: 'crafting.js' },
  { id: 'world', title: 'Dimensions & enemies', file: 'world.js' },
  { id: 'history', title: 'History', file: 'history.js' },
  { group: 'Other' },
  { id: 'stats', title: 'Stats check', file: 'statscheck.js' },
  { id: 'about', title: 'Data & versions', file: 'about.js' },
];
const STATE_KEY = 'companion.viewState.v1';
const main = document.getElementById('main'), nav = document.getElementById('nav'), statusEl = document.getElementById('status');
let data = null, viewState = {}, currentId = null, renderToken = 0, sourceError = null;
let hasServer = false, stopWatch = null, notice = null;
try { viewState = JSON.parse(localStorage.getItem(STATE_KEY) || '{}') || {}; } catch { viewState = {}; }
// Writes only the current view's state on top of the freshly read stored state, so several open tabs do not overwrite each other.
const persist = () => {
  try {
    let stored = {};
    try { stored = JSON.parse(localStorage.getItem(STATE_KEY) || '{}') || {}; } catch { stored = {}; }
    if (currentId) stored[currentId] = viewState[currentId] ?? {};
    localStorage.setItem(STATE_KEY, JSON.stringify(stored));
  } catch { /* storage full or unavailable */ }
};

function drawNav() {
  nav.replaceChildren(...VIEWS.map(v => v.group
    ? h('div', { class: 'group' }, v.group)
    : h('a', { href: `#${v.id}`, class: v.id === currentId ? 'active' : '' }, v.title)));
}

function drawStatus() {
  if (!data) return;
  const src = data.source, lines = [];
  if (!data.save) lines.push(h('div', null, 'No save loaded'));
  else {
    const label = src.kind === 'server' ? 'Live save from this computer'
      : src.live ? `${src.name}: refreshes when the game saves` : `${src.name}: loaded once`;
    lines.push(h('div', null, h('span', { class: `dot ${sourceError ? 'err' : src.live ? '' : 'idle'}` }), sourceError ? 'Lost access to the save' : label));
    lines.push(h('div', null, `Game saved ${ago(data.saveMtime)}`));
    lines.push(h('div', null, `Game ${data.save.text('Last Played Version', '?')} · data ${data.game.meta?.gameVersion ?? '?'}`));
  }
  const buttons = [h('button', { class: 'small', onclick: chooseFile }, data.save ? 'Load another save…' : 'Choose save file…')];
  if (hasServer && src?.kind !== 'server') buttons.push(h('button', { class: 'small', onclick: useServer }, 'Use live save'));
  statusEl.replaceChildren(...[...lines, h('div', { class: 'row', style: { marginTop: '8px' } }, buttons),
    notice ? h('div', { class: 'bad', style: { marginTop: '6px' } }, notice) : null].filter(Boolean));
}

// Shown when there is no server and no save yet: the player drops in the file.
function landing() {
  return h('div', { class: 'page' }, h('h1', null, 'Idle Slayer Companion'),
    h('p', { class: 'lead' }, 'Drop your save file here to see what to do next: best Armory loadouts, where to spend Ultra Slayer Points, and your progress.'),
    h('div', { class: 'dropzone', onclick: chooseFile },
      h('div', { class: 'big' }, 'Drop savedata.sav here'),
      h('div', { class: 'muted' }, 'or click to choose the file'),
      h('div', { class: 'muted', style: { marginTop: '14px' } }, 'On Windows the game keeps it in'),
      h('code', null, SAVE_FOLDER_HINT),
      h('div', { class: 'muted', style: { marginTop: '6px' } }, 'Paste that into the file window\'s address bar.')),
    notice ? h('div', { class: 'note bad' }, notice) : null,
    h('p', { class: 'muted' }, 'The file is read in your browser and never uploaded. Account identifiers in it are discarded. In Chrome and Edge the page can keep reading the file, so it refreshes when the game saves.'),
    h('p', { class: 'muted' }, `Works with the save of the PC (Steam) version. Game data in this build: version ${data?.game?.meta?.gameVersion ?? '?'}; after a game update the advice can be off until the data is refreshed. `,
      'So far it was checked in depth on one late-game account, so treat odd numbers as a bug rather than as advice.'),
    h('p', { class: 'muted' }, 'An unofficial, fan-made tool: not affiliated with or endorsed by the developer of Idle Slayer. Names and numbers of game content belong to the game. ',
      'It builds on community work: the Armory-Rage Calculator by Wanwan, the Stones of Time Megasheet by Nesth and cdjblue, and the Idle Slayer wiki.'));
}

async function render({ keepScroll = false } = {}) {
  const id = VIEWS.some(v => v.id === location.hash.slice(1)) ? location.hash.slice(1) : 'home';
  const def = VIEWS.find(v => v.id === id), token = ++renderToken, scroll = keepScroll ? window.scrollY : 0;
  currentId = id; drawNav();
  if (!data.save) { main.replaceChildren(landing()); return; }
  const ctx = {
    ...data, state: (viewState[id] ??= {}),
    rerender: () => { persist(); render({ keepScroll: true }); },
    navigate: target => { location.hash = target; },
  };
  let node;
  try {
    const mod = await import(`./views/${def.file}`);
    node = await mod.default.render(ctx);
  } catch (e) {
    console.error(e);
    node = h('div', null, h('h1', null, def.title),
      /Failed to fetch dynamically imported module|Cannot find module|404/.test(String(e))
        ? h('div', { class: 'empty' }, 'This screen is not built yet.')
        : h('div', { class: 'error-box' }, `Error in the "${def.title}" screen:\n${e.stack || e}`));
  }
  if (token !== renderToken) return;
  main.replaceChildren(node);
  window.scrollTo(0, scroll);
  persist();
}

// A new save does not redraw the view while the user is typing: wait until the field loses focus.
function refreshWhenIdle() {
  const el = document.activeElement;
  const typing = el && main.contains(el) && /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName);
  if (!typing) return render({ keepScroll: true });
  el.addEventListener('blur', () => setTimeout(refreshWhenIdle, 150), { once: true });
}

const onSourceError = err => { if (!!err !== !!sourceError) { sourceError = err; drawStatus(); } };

/** Keeps a snapshot of the save on screen for the History screen; a storage problem must never break the app. */
function remember() {
  try { if (data.game && data.save) record(data.game, data.save, data.source); } catch (e) { console.error(e); }
}

/** Puts a loaded save in place, (re)starts watching its source and redraws. */
function setSave(loaded, { fresh = true } = {}) {
  Object.assign(data, loaded);
  remember();
  notice = null; sourceError = null;
  stopWatch?.(); stopWatch = null;
  const current = { saveMtime: loaded.saveMtime }, src = loaded.source;
  if (src.kind === 'server') {
    stopWatch = watchServer(current, async change => {
      try {
        if (change.packChanged) Object.assign(data, await loadGamedata());
        const again = await loadServerSave();
        Object.assign(data, again); remember(); drawStatus(); refreshWhenIdle();
      } catch (e) { console.error(e); }
    }, onSourceError);
  } else if (src.handle) {
    stopWatch = watchFile(src.handle, current, async file => {
      try { Object.assign(data, await loadFileSave(file, src.handle)); remember(); drawStatus(); refreshWhenIdle(); }
      catch (e) { console.error(e); }
    }, onSourceError);
  }
  drawStatus();
  return render({ keepScroll: !fresh });
}

async function loadPicked(picked) {
  if (!picked) return;
  try { await setSave(await loadFileSave(picked.file, picked.handle)); }
  catch (e) { notice = e.message; drawStatus(); if (!data.save) render(); }
}
const chooseFile = async () => loadPicked(await pickSaveFile());
async function useServer() {
  try { await setSave(await loadServerSave()); } catch (e) { notice = e.message; drawStatus(); }
}

function installDrop() {
  const overlay = h('div', { class: 'drop-overlay' }, h('div', null, 'Drop the save file to load it'));
  let depth = 0;
  const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', e => { if (hasFiles(e)) { e.preventDefault(); if (depth++ === 0) document.body.append(overlay); } });
  window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', e => { if (hasFiles(e) && --depth <= 0) { depth = 0; overlay.remove(); } });
  window.addEventListener('drop', async e => {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; overlay.remove();
    loadPicked(await fileFromDrop(e));
  });
}

async function start() {
  try {
    data = { ...(await loadGamedata()), rawSave: null, save: null, saveMtime: null, source: null };
  } catch (e) {
    main.replaceChildren(h('div', { class: 'error-box' }, `Could not load the game data:\n${e.message}`));
    return;
  }
  // State changed without a redraw (e.g. panning the map) is persisted on navigation and when the tab closes.
  window.addEventListener('hashchange', () => { persist(); render(); });
  window.addEventListener('pagehide', persist);
  installDrop();
  // The Stones of Time valuation takes the player's playstyle shares from the income model. stones.js cannot
  // import that model itself (the model imports stones.js), so the app wires the two together once, here.
  try {
    const [stones, div, progress] = await Promise.all([
      import('./engine/stones.js'), import('./engine/divinities.js'), import('./state/progress.js')]);
    stones.setIncomeAdapter(stones.incomeAdapterFrom({ evaluateDivinitySet: div.evaluateDivinitySet, divinities: progress.divinities }));
  } catch (e) { console.error('Income adapter not registered; Stones of Time falls back to the sheet\'s default shares.', e); }
  setInterval(drawStatus, 30000);
  hasServer = await probeServer();
  let loaded = null;
  if (hasServer) { try { loaded = await loadServerSave(); } catch (e) { notice = e.message; } }
  loaded ??= loadStoredSave();
  if (loaded) await setSave(loaded);
  else { drawStatus(); await render(); }
}
start();
