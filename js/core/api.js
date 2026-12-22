// Where the save comes from. Three sources, same result shape:
//   server  the local Python server reads savedata.sav from disk and the page polls it (run.py);
//   file    the player picks or drops a save file; in Chromium browsers the page keeps the file handle and
//           re-reads the file when the game writes it, so the screen still refreshes by itself;
//   stored  the last file loaded in this browser, kept in localStorage so a reload does not lose it.
// With "file" and "stored" the app needs no server at all, so it can be hosted as a static site.
// The save is decoded here in the browser; nothing is uploaded anywhere.
import { indexGame, indexSave } from './game.js';

const XOR_KEY = 'If you manage to get this string you are allowed to hack the game all you want';
// Account identifiers: dropped right after decoding, never kept or shown.
const PRIVATE_KEYS = new Set(['Owner Id', 'Nexus Code', 'Nexus Name', 'Soul Resonance']);
const STORE_KEY = 'companion.save.v1';
export const NOT_A_SAVE = 'This is not an Idle Slayer save file. Choose savedata.sav from the game\'s save folder.';
export const SAVE_FOLDER_HINT = '%USERPROFILE%\\AppData\\LocalLow\\Pablo Leban\\Idle Slayer';

async function getJson(url, { timeout = 15000 } = {}) {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ctl.signal });
    const data = await res.json().catch(() => null);
    if (!res.ok || data == null) throw new Error(data?.error || `${url}: ${res.status}`);
    return data;
  } finally { clearTimeout(timer); }
}

/** Decodes save bytes (XOR + JSON; already-decoded JSON is accepted too) and removes account identifiers. */
export function decodeSave(buffer) {
  const b = new Uint8Array(buffer.slice ? buffer.slice(0) : buffer);
  if (b.length && b[0] !== 0x7b) {
    const key = new TextEncoder().encode(XOR_KEY);
    for (let i = 0; i < b.length; i++) b[i] ^= key[i % key.length];
  }
  let save = null;
  try { save = JSON.parse(new TextDecoder().decode(b)); } catch { /* not JSON */ }
  if (!save || !Array.isArray(save.IntData) || !Array.isArray(save.StringData)) throw new Error(NOT_A_SAVE);
  for (const [section, entries] of Object.entries(save)) {
    if (Array.isArray(entries)) save[section] = entries.filter(e => !PRIVATE_KEYS.has(e?.Key));
  }
  return save;
}

const result = (rawSave, saveMtime, source) => ({ rawSave, save: indexSave(rawSave), saveMtime, source });

export async function loadGamedata() {
  const gamedata = await getJson('data/gamedata.json');
  return { gamedata, game: indexGame(gamedata) };
}

/** True when the local server is there (a static host answers 404 or HTML instead of the status JSON). */
export async function probeServer() {
  // A release build (release.py) marks the page as a static site: there is no local server to ask, and asking would
  // only leave a failed request in the console.
  if (typeof document !== 'undefined' && document.querySelector('meta[name="companion-mode"][content="static"]')) return false;
  try { return 'saveMtime' in await getJson('api/status', { timeout: 2500 }); } catch { return false; }
}

export async function loadServerSave() {
  const saved = await getJson('api/save');
  return result(saved.save, saved.mtime, { kind: 'server', name: 'savedata.sav', live: true });
}

/** Loads a File (picked or dropped). `handle` (FileSystemFileHandle), when given, allows live re-reading. */
export async function loadFileSave(file, handle = null) {
  if (file.size > 20_000_000) throw new Error(NOT_A_SAVE);
  const rawSave = decodeSave(await file.arrayBuffer());
  const saveMtime = file.lastModified / 1000;
  try { localStorage.setItem(STORE_KEY, JSON.stringify({ name: file.name, mtime: saveMtime, save: rawSave })); } catch { /* storage full */ }
  return result(rawSave, saveMtime, { kind: 'file', name: file.name, live: !!handle, handle });
}

/** The save loaded earlier in this browser, or null. */
export function loadStoredSave() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    return s?.save ? result(s.save, s.mtime, { kind: 'stored', name: s.name, live: false }) : null;
  } catch { return null; }
}
export function clearStoredSave() { try { localStorage.removeItem(STORE_KEY); } catch { /* ignore */ } }

/** Opens the file picker. Returns { file, handle } or null when cancelled. Falls back to a plain file input. */
export async function pickSaveFile() {
  if (window.showOpenFilePicker) {
    try {
      const [handle] = await window.showOpenFilePicker({
        id: 'idle-slayer-save', types: [{ description: 'Idle Slayer save', accept: { 'application/octet-stream': ['.sav'] } }],
      });
      return { file: await handle.getFile(), handle };
    } catch (e) { if (e.name === 'AbortError') return null; /* otherwise fall through to the input */ }
  }
  return new Promise(resolve => {
    const input = Object.assign(document.createElement('input'), { type: 'file', accept: '.sav' });
    input.addEventListener('change', () => resolve(input.files?.[0] ? { file: input.files[0], handle: null } : null), { once: true });
    input.addEventListener('cancel', () => resolve(null), { once: true });
    input.click();
  });
}

/** The first dropped file with its handle when the browser provides one. */
export async function fileFromDrop(event) {
  const item = [...(event.dataTransfer?.items || [])].find(i => i.kind === 'file');
  if (!item) return null;
  const file = item.getAsFile();
  let handle = null;
  try { handle = (await item.getAsFileSystemHandle?.()) ?? null; } catch { /* no handle: one-off load */ }
  return file ? { file, handle: handle?.kind === 'file' ? handle : null } : null;
}

/** Server source: calls onChange({saveChanged, packChanged}) when the game writes its save or the pack is rebuilt. */
export function watchServer(current, onChange, onError, intervalMs = 3000) {
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const s = await getJson('api/status');
      const first = current.packMtime === undefined;
      const packChanged = !first && s.packMtime !== current.packMtime, saveChanged = s.saveMtime !== current.saveMtime;
      current.packMtime = s.packMtime;
      if (saveChanged || packChanged) { current.saveMtime = s.saveMtime; onChange({ saveChanged, packChanged }); }
      onError?.(null);
    } catch (e) { onError?.(e); }
    if (!stopped) setTimeout(tick, intervalMs);
  };
  tick();
  return () => { stopped = true; };
}

/** File source with a handle: re-reads the file when its modification time changes. */
export function watchFile(handle, current, onChange, onError, intervalMs = 3000) {
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const file = await handle.getFile();
      if (file.lastModified / 1000 !== current.saveMtime) { current.saveMtime = file.lastModified / 1000; onChange(file); }
      onError?.(null);
    } catch (e) { onError?.(e); if (e.name === 'NotAllowedError' || e.name === 'NotFoundError') return; }
    if (!stopped) setTimeout(tick, intervalMs);
  };
  setTimeout(tick, intervalMs);
  return () => { stopped = true; };
}
