// Shared indexes over the game data pack and the save. No dependencies; runs in the browser and in Node.
//
// gamedata = { meta, classes: { ClassName: [obj...] }, loc: { key: english_text }, enums }
//   obj: { id, m_Name, name (localization key, may be absent), _display, ...class fields }
//   reference to another data object: { ref: 'ClassName', name: target m_Name, id }
// save (raw, decoded) = { StringData: [{Key, Value}], IntData: [...], FloatData: [...] }

export function indexGame(gamedata) {
  const byId = new Map(), byClass = gamedata.classes, byKey = new Map();
  for (const [cls, list] of Object.entries(byClass)) {
    for (const o of list) {
      o._class = cls;
      if (o.id) byId.set(o.id, o);
      if (o.name) byKey.set(o.name, o);
    }
  }
  const loc = gamedata.loc || {};
  return {
    meta: gamedata.meta, byId, byClass, byKey,
    /** Gameplay tuning read from the scene files: { ComponentClass: [objects] } (empty in old packs). */
    scene: gamedata.scene || {},
    /** Enum tables from the game: { EnumName: {...} }. */
    enums: gamedata.enums || {},
    /** All objects of a class (empty when the class does not exist). */
    all: cls => byClass[cls] || [],
    /** The object a reference {ref,id} or a bare id points to. */
    get: ref => (ref ? byId.get(typeof ref === 'string' ? ref : ref.id) ?? null : null),
    /** Display name: localized text, falling back to the data name. */
    label: o => (o ? loc[o.name] || o._display || o.m_Name || o.id : ''),
    /** Localized text for a key, or undefined. */
    loc: key => loc[key],
  };
}

export function indexSave(save) {
  const toMap = list => new Map((list || []).map(e => [e.Key, e.Value]));
  const int = toMap(save.IntData), str = toMap(save.StringData), float = toMap(save.FloatData);
  return {
    int, str, float,
    /** Number stored under a key: IntData, then StringData (big numbers are text like "1.5e+30"), then FloatData. */
    num(key, fallback = 0) {
      const v = int.has(key) ? int.get(key) : str.has(key) ? str.get(key) : float.get(key);
      const n = Number(v);
      return v == null || Number.isNaN(n) ? fallback : n;
    },
    text: (key, fallback = '') => (str.has(key) ? String(str.get(key)) : fallback),
    has: key => int.has(key) || str.has(key) || float.has(key),
  };
}

/** Game numbers in readable form: 1234 -> "1,234", 1.5e30 -> "1.50e30". */
export function fmt(n, digits = 2) {
  if (n == null || Number.isNaN(n)) return '-';
  const a = Math.abs(n);
  if (a !== 0 && (a >= 1e9 || a < 1e-3)) {
    const [m, e] = n.toExponential(digits).split('e');
    return `${m}e${+e}`;
  }
  return n.toLocaleString('en-US', { maximumFractionDigits: a < 100 ? digits : 0 });
}
/** Fraction as a signed percentage: 0.1325 -> "+13.25%". */
export const pct = (x, digits = 2) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(digits)}%`;
