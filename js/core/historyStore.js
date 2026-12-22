// Snapshot history: where the records of engine/history.js are kept, in both modes of the app.
//
// IN THE BROWSER: localStorage, one key (`companion.history.v1`) holding { v: 1, snaps: [record...] } for all accounts.
//   Why localStorage and not IndexedDB: the history is small by design (engine/history.js thins it to a few hundred
//   records, about 1.6 kB each, so around half a megabyte against a quota of 5 MB or more), screens draw synchronously
//   and need the list right away (views/advisor.js measures income while it renders), and other tabs see a change at
//   once. IndexedDB would add an asynchronous start-up to every screen for no extra durability: both are erased by
//   "clear site data". Durability beyond the browser comes from the two things below.
// ON DISK, in live mode: the local server keeps the same list in companion/history/history.json (GET / POST
//   /api/history, see server.py). The page merges both sides and posts the result, so the history survives clearing
//   the browser and is shared between browsers on this computer. A server without these endpoints (an older one still
//   running) or no server at all (static site) is fine: the page asks /api/status first and only when the save itself
//   comes from the server, so no request ever fails.
// AS A FILE: exportText() / importText() for backups and for moving the history to another browser.
//
// Records are keyed per account by record.acct (engine/history.js accountKey: a hash of the account's start date, not
// a private value). Only snapshots are stored or sent, never the save; every record that enters (from storage, a file
// or the server) is rebuilt by sanitizeRecord from known fields.
//
// The storage and the server are behind two small interfaces so tests can pass fakes:
//   storage    { getItem(key) -> string|null, setItem(key, string), removeItem(key) }   (the Web Storage subset)
//   transport  { available() -> Promise<boolean>, load() -> Promise<record[]>, save(record[]) -> Promise<void> }
import { capture, accountKey, mergeRecords, thin, measureWindows, observedFrom, sanitizeRecord } from '../engine/history.js';

export const STORE_KEY = 'companion.history.v1';
export const FILE_FORMAT = 'idle-slayer-companion-history';
/** Largest file accepted by importText, and the most records kept in total (all accounts; the server accepts 2500). */
export const LIMITS = Object.freeze({ importChars: 8_000_000, records: 2000 });
/** Delay between a new snapshot and its upload, so a burst of saves is one request. */
const SYNC_DELAY_MS = 4000;

const keyOf = r => `${r.acct}|${r.time}|${r.m ? 1 : 0}`;
const sameSet = (a, b) => a.length === b.length && a.every((r, i) => keyOf(r) === keyOf(b[i]));

/** The server side of the history over HTTP (relative URLs: the page is served by the same local server). */
export function httpTransport(base = 'api/') {
  const json = async (url, init = {}) => {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 15000);
    try {
      const res = await fetch(url, { cache: 'no-store', signal: ctl.signal, ...init });
      const data = await res.json().catch(() => null);
      if (!res.ok || data == null) throw new Error(data?.error || `${url}: ${res.status}`);
      return data;
    } finally { clearTimeout(timer); }
  };
  return {
    /** True when the local server is there AND knows the history endpoints (an older server answers without `history`). */
    available: async () => { try { return (await json(`${base}status`)).history === true; } catch { return false; } },
    load: async () => { const data = await json(`${base}history`); if (!Array.isArray(data.snaps)) throw new Error('Unexpected answer from the local server.'); return data.snaps; },
    save: async snaps => { await json(`${base}history`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ v: 1, snaps }) }); },
  };
}

/**
 * A history store.
 * @param {{storage?: object|null, transport?: object|null, schedule?: (fn: Function, ms: number) => void}} [deps]
 *   storage null = keep the list in memory only (storage blocked); transport null = never talk to a server.
 */
export function createHistoryStore({ storage = null, transport = null, schedule = (fn, ms) => setTimeout(fn, ms) } = {}) {
  let cacheRaw = null, cache = [], memory = [];             // memory: the list when there is no storage or it is full
  let serverState = 'unknown';                               // 'unknown' | 'absent' | 'on' | 'error'
  let serverError = null, persistError = null, syncQueued = false, syncing = null;
  const captured = new WeakMap();                            // save object -> its record (a screen redraws often with the same save)
  const listeners = new Set();

  const tidy = records => {
    let list = thin(mergeRecords(records));
    while (list.length > LIMITS.records) list = list.slice(Math.ceil(list.length - LIMITS.records));     // oldest go first
    return list;
  };

  function read() {
    if (!storage) return memory;
    let raw = null;
    try { raw = storage.getItem(STORE_KEY); } catch { return memory; }
    if (raw === cacheRaw) return cache;                      // unchanged since the last read (also by other tabs)
    let list = [];
    try { const data = JSON.parse(raw || 'null'); if (data?.v === 1 && Array.isArray(data.snaps)) list = mergeRecords(data.snaps); } catch { list = []; }
    if (!raw && persistError && memory.length) list = memory;      // storage refused the last write: keep working from memory
    cacheRaw = raw; cache = list;
    return list;
  }

  function write(list) {
    memory = list; persistError = null;
    if (storage) {
      try {
        if (list.length) { const raw = JSON.stringify({ v: 1, snaps: list }); storage.setItem(STORE_KEY, raw); cacheRaw = raw; }
        else { storage.removeItem(STORE_KEY); cacheRaw = null; }
        cache = list;
      } catch (e) { persistError = e?.message || 'The browser refused to store the history.'; cacheRaw = null; cache = list; }
    }
    notify();
  }
  function notify() { for (const fn of listeners) { try { fn(); } catch { /* a listener must not break the store */ } } }

  /** Brings the browser and the local server to the same list. Never throws; the outcome is in info().server. */
  async function sync() {
    if (!transport || serverState === 'absent') return serverState;
    if (syncing) return syncing;
    syncing = (async () => {
      try {
        if (serverState === 'unknown' && !(await transport.available())) { serverState = 'absent'; return serverState; }
        const remote = mergeRecords(await transport.load()), local = read();
        const merged = tidy([...remote, ...local]);
        if (!sameSet(merged, local)) write(merged);
        if (!sameSet(merged, remote)) await transport.save(merged);
        serverState = 'on'; serverError = null;
      } catch (e) { serverState = 'error'; serverError = e?.message || String(e); }
      return serverState;
    })();
    const before = serverState;
    try { return await syncing; } finally { syncing = null; if (serverState !== before) notify(); }
  }

  function queueSync() {
    if (!transport || serverState === 'absent' || syncQueued) return;
    syncQueued = true;
    schedule(() => { syncQueued = false; sync(); }, SYNC_DELAY_MS);
  }

  /** Adds records (already made by capture, or from a file). Returns how many are new. */
  function add(records) {
    const before = read(), have = new Set(before.map(keyOf));
    const incoming = mergeRecords(records).filter(r => !have.has(keyOf(r)));
    if (!incoming.length) return { added: 0, total: before.length };
    const after = tidy([...before, ...incoming]);
    write(after);
    return { added: incoming.length, total: after.length };
  }

  return {
    /** Every stored record, oldest first (all accounts). */
    all: () => read(),
    /** The records of one account (engine/history.js accountKey), oldest first. */
    list: acct => read().filter(r => r.acct === acct),
    add,
    /**
     * Records the save on screen. Call it whenever a save is loaded or refreshed; calling it again with the same
     * save does nothing. `source` is the save source of core/api.js ({ kind: 'server' | 'file' | 'stored' }): only a
     * save that comes from the local server starts the copy on disk.
     * @returns {{record: object|null, added: boolean, list: object[]}} list: this account's records, oldest first
     */
    record(game, save, source = null) {
      let record = captured.get(save);
      const isNew = record === undefined;
      if (isNew) { record = capture(game, save); captured.set(save, record); }
      if (!record) return { record: null, added: false, list: [] };
      // the same save again: nothing to do, unless the history was cleared in the meantime
      const added = isNew || !read().some(r => r.acct === record.acct) ? add([record]).added > 0 : false;
      if (source?.kind === 'server' && (added || serverState === 'unknown')) queueSync();
      return { record, added, list: read().filter(r => r.acct === record.acct) };
    },
    /**
     * Measured income from the earlier snapshots of this account to the save on screen: what views/advisor.js needs.
     * Records the save first. Same result shape as engine/history.js measureWindows, plus `observed` (the object
     * engine/advisor.js rankPurchases accepts, from the chosen window, or null).
     * @param {{windowTime?: number}} [opts] the window the player picked (time of its first snapshot)
     */
    measure(game, save, source = null, opts = {}) {
      const { record, list } = this.record(game, save, source);
      const result = measureWindows(list, record, opts);
      return { ...result, observed: observedFrom(result.chosen) };
    },
    /** Forgets everything, or one account. Also on the local server when it keeps a copy. */
    async clear(acct = null) {
      const left = acct == null ? [] : read().filter(r => r.acct !== acct);
      write(left);
      if (transport && serverState !== 'absent') {
        try {
          if (serverState === 'unknown' && !(await transport.available())) { serverState = 'absent'; return; }
          await transport.save(left); serverState = 'on'; serverError = null;
        } catch (e) { serverState = 'error'; serverError = e?.message || String(e); }
      }
    },
    /** The history as the text of a JSON file (all accounts, or one). */
    exportText(acct = null) {
      const snaps = acct == null ? read() : read().filter(r => r.acct === acct);
      return JSON.stringify({ format: FILE_FORMAT, v: 1, exported: new Date().toISOString(), snaps });
    },
    /**
     * Merges an exported file into the history. Throws an Error with a message for the player when the text is not
     * a history file. @returns {{added: number, total: number, rejected: number}}
     */
    importText(text) {
      if (typeof text !== 'string' || text.length > LIMITS.importChars) throw new Error('This file is too large to be a history export.');
      let data = null;
      try { data = JSON.parse(text); } catch { /* not JSON */ }
      const snaps = Array.isArray(data?.snaps) ? data.snaps : null;
      if (!snaps || data.v !== 1 || (data.format !== undefined && data.format !== FILE_FORMAT)) throw new Error('This is not a history file exported by this app.');
      const clean = snaps.map(sanitizeRecord).filter(Boolean), result = add(clean);
      if (result.added) queueSync();
      return { ...result, rejected: snaps.length - clean.length };
    },
    sync,
    /** Redraw hook: fn() runs after every change of the list or of the server state. Returns the function that removes it. */
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    /** State for the screen: record count, where the list is kept, and whether the copy on disk works. */
    info: () => ({ count: read().length, persistent: !!storage && !persistError, persistError, server: serverState, serverError }),
  };
}

function browserStorage() {
  try { const s = globalThis.localStorage; if (!s) return null; s.getItem(STORE_KEY); return s; } catch { return null; }
}

let defaultStore = null;
/** The app's one store: localStorage plus the local server when it is there. */
export function historyStore() {
  defaultStore ??= createHistoryStore({ storage: browserStorage(), transport: typeof fetch === 'function' ? httpTransport() : null });
  return defaultStore;
}

/** Records the save on screen in the app's store. The shell should call this on every loaded or refreshed save. */
export const record = (game, save, source = null) => historyStore().record(game, save, source);
/** Measured income to now from the app's store (see createHistoryStore().measure). */
export const measure = (game, save, source = null, opts = {}) => historyStore().measure(game, save, source, opts);
/** This account's stored snapshots, oldest first. */
export const snapshotsFor = save => historyStore().list(accountKey(save));
