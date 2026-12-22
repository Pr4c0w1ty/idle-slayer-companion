// Minigames & mechanics: rules read from the game's own code, turned into advice for the player's current state.
// Pure ES module, no dependencies; runs in the browser and in Node.
//
// SOURCES
//   research/reports/code_secrets.md / .json   rules read from GameAssembly.dll 7.4.4. Every constant below names the
//                                               method it was read from and carries the report's confidence mark:
//                                               [D] read directly, [G] read with gaps, [I] inferred.
//   gamedata.scene                              tuning values of the scene components (Chest Hunt board, events, drop
//                                               pools). Used where present; the named constants are the fallbacks.
//   engine/income.js                            the player's multipliers (token values, offline factors, event chances).
//
// WHAT IS HERE
//   chestHuntGuide     board rules, the player's protections, the opening policy found by simulation, payouts
//   randomBoxGuide     event probabilities (shuffle + independent rolls, ported exactly), box interval, Silver / Golden
//   portalForecast     the upcoming dimensions from the saved "Portals Cycle" bag
//   loungeGuide        Slayers Machine expected value (exact), cashier, Roulette (server side)
//   dropGuide          which activity yields which equipment, chest chances, roll odds, perfect-item odds
//   offlineGuide       seconds per kill, the damage gate per enemy, the best dimension to park in
//   minigameGuide      Grapple Run multiplier by finish time, Ascending Heights chest, in tokens
//   wikiCorrections    commonly repeated claims that the code contradicts
// Every guide returns plain data. Facts are { conf: 'D' | 'G' | 'I', text } so a screen can show the confidence.
// The simulations are deterministic (seeded mulberry32) and memoised per save.

import * as INC from './income.js';
import * as STONES from './stones.js';
import * as ARMORY from './armory.js';
import * as PROGRESS from '../state/progress.js';
import { indexSave } from '../core/game.js';

// ───────────────────────────── confidence ─────────────────────────────

/** Confidence marks of the code report. */
export const CONFIDENCE = Object.freeze({
  D: { label: 'read from the game code', short: 'D' },
  G: { label: 'read with gaps', short: 'G' },
  I: { label: 'inferred', short: 'I' },
});
const fact = (conf, text) => ({ conf, text });
const CONF_RANK = { D: 0, G: 1, I: 2 };
/** The weaker of two confidence marks. */
export const weakest = (...marks) => marks.filter(Boolean).reduce((a, b) => (CONF_RANK[b] > CONF_RANK[a] ? b : a), 'D');

// ───────────────────────────── constants from the code report ─────────────────────────────

/**
 * Chest Hunt. ChestHuntManager.GenerateChests (RVA 0x3df020), GenerateChest (0x3debf0), <ChestOpened>d__91 (0x3e41c0),
 * ChainLightningTarget (0x3de010), GeneratePerfectChests (0x3df740), MapController.CalculateChestHuntKey (0x3943b0).
 * chests / mimics / multiplier range are scene values (gamedata.scene.ChestHuntManager); the rest is code. [D]
 */
export const CHEST_HUNT_RULES = Object.freeze({
  chests: 30, mimics: 4, lowestMultiplier: 2, highestMultiplier: 10,     // scene level2 [D]
  baseForcedMultipliers: 2,                                              // minimumChestHuntMultipliers base [D]
  megaMultiplierFactor: 2,                                               // mega chest = 2 x highestMultiplier + additional [D]
  // roll r = Random.Range(0f, 100f) of a random chest: r <= 1 special / mega, <= 12 multiplier, <= 25 both, <= 50 souls, else coins [D]
  rollSpecial: 1, rollMultiplier: 12, rollBoth: 25, rollSouls: 50,
  perfectMultipliers: Object.freeze([2, 3, 4]),                          // slot i holds x(i + 2) once every permanent reward is unlocked [D]
  keyInterval: Object.freeze({ min: 90, max: 600 }),                     // seconds of runner time between keys [D]
  keyManifestInterval: Object.freeze({ min: 5, max: 60 }),               // with the temporary item Key Manifest [D]
  xpPerChest: 5, xpPerMimic: 25,                                         // minigame XP (scene) [D]
});
/** Souls Bonus event multiplier (integer U(10..20), x2 Silver, x3 Golden): SoulsBonus.OnEventStart 0x345fa0. [D] */
export const SOULS_EVENT_RANGE = Object.freeze({ min: 10, max: 20 });
/** What the report's author measured for this player with code_tmp/s1_sim.py (300,000 hunts, perfect chests x2 / x3 / x4). */
export const REPORT_CHEST_HUNT = Object.freeze({ best: 312, saverFirst: 256, ignoreLocator: 164, bestPolicy: 'saver3x2' });
/** Default size of the Chest Hunt simulation: a standard error of about 1 on a mean of 300 (about half a second). */
export const CHEST_HUNT_SIM = Object.freeze({ runs: 100000, seed: 20261222 });

/**
 * Random Box. MapController.CalculateRandomBoxTime (0x394480), SpawnRandomBox (0x399140), RandomEventManager.GetRandomEvent
 * (0x32f890), SilverRandomBoxManager (0x2d7aa0 / 0x2d8300), DualRandomness.OnEventStart (0x3217b0). [D]
 */
export const RANDOM_BOX_RULES = Object.freeze({
  interval: Object.freeze({ min: 38, max: 120 }),            // Random.Range(38f, 120f) / (1 + bonus / 100)
  specialCooldown: 400,                                      // scene MapController.specialRandomBoxCooldown, seconds
  specialPromiseHours: 8,                                    // dark divinity Special Promise (value)
  silverBaseAmount: 4,                                       // silverRandomBoxesAmount base
  silverClaimMinutes: 30, silverChargeCap: 1000,             // SilverRandomBoxManager.CanBeRedeemed
  tier: Object.freeze({ normal: 1, silver: 2, golden: 3 }),  // magnitude multiplier, durations unchanged
  dualBoxes: Object.freeze({ normal: 2, silver: 3, golden: 3 }),
  hordeTickSeconds: 0.05, megaHordeChance: 40, giantHordeChance: 3, furyCooldownShare: 0.5,
  skinRedirectChance: 7, bossChance: 50,                     // SpecialRandomBox.Activate 0x433e10
});
/** The ten events a box can roll, with the scene values as fallbacks (gamedata.scene.<component>[0]). */
export const RANDOM_EVENTS = Object.freeze([
  { id: 'LuckyCoins', name: 'Lucky Coins', chance: 100, duration: 0, conf: 'G', effect: 'Coins at once: your coin value x 20 to 70 coin / gem rolls (x5 with Coins In The Box); with Packed Souls also the souls of 40 to 75 average enemies of the dimension.' },
  { id: 'Frenzy', name: 'Frenzy', chance: 30, duration: 10, conf: 'D', effect: 'One coin every 0.025 s (2 from a Silver box, 3 from a Golden box).' },
  { id: 'Horde', name: 'Horde', chance: 25, duration: 7, conf: 'D', effect: 'One flying enemy every 0.05 s of event time (2 Silver, 3 Golden); Mega Horde adds a ground enemy on 40% of the ticks, Giant Horde a Giant on 3%.' },
  { id: 'CpSBonus', name: 'CpS Bonus', chance: 20, duration: 80, conf: 'D', effect: 'CpS x (9 + your "CpS Random Event multiplier" bonuses).' },
  { id: 'SoulsBonus', name: 'Souls Bonus', chance: 12, duration: 25, conf: 'D', effect: 'Souls x a whole number from 10 to 20.' },
  { id: 'GemstoneRush', name: 'Gemstone Rush', chance: 12, duration: 90, conf: 'D', effect: '+5 to +25 percentage points on every unlocked gem roll.' },
  { id: 'DualRandomness', name: 'Dual Randomness', chance: 10, duration: 0, conf: 'D', effect: 'Spawns 2 more boxes (3 from a Silver or Golden box); each of them rolls an event again.' },
  { id: 'CoinValueBonus', name: 'Coin Value Bonus', chance: 5, duration: 15, conf: 'D', effect: 'Picked-up coins x a whole number from 10 to 20.' },
  { id: 'EquipmentBonus', name: 'Equipment Bonus', chance: 4, duration: 40, conf: 'G', effect: 'CpS + (level of one random equipment x 4, plus bonuses) percent.' },
  { id: 'ExtremeCoins', name: 'Extreme Coins', chance: 1, duration: 0, conf: 'D', effect: '10% (Silver 15%, Golden 30%) of the best coin balance of this ascension.' },
]);
/** income.js event ids -> the component names used here. */
const INCOME_EVENT_KEYS = { coins: 'LuckyCoins', frenzy: 'Frenzy', horde: 'Horde', cps: 'CpSBonus', souls: 'SoulsBonus', gemstoneRush: 'GemstoneRush', dual: 'DualRandomness', coinValue: 'CoinValueBonus', equipment: 'EquipmentBonus', omg: 'ExtremeCoins' };

/** Portals. PortalButton.GetCD (0x32d390), MapController.SpawnPortal (0x398f30), RefreshMapCycle (0x397780). [D] */
export const PORTAL_RULES = Object.freeze({ staffOfMatterFactor: 0.5, fallbackHours: 4 });

/**
 * Slayers Machine. Reel weights from the serialized reels (bundle ultraascension_assets_all, component
 * SlayersMachineReel.symbolChances); rules from PopupSlayersMachine/<Roll>d__41 (0x534210). [D]
 */
export const SLAYERS_MACHINE = Object.freeze({
  cost: 10,
  reel1: Object.freeze({ '': 50, 1: 22, 2: 16, 5: 12 }),
  reel2: Object.freeze({ '': 40, 0: 20, '00': 20, 5: 20 }),
  reel3: Object.freeze({ Titanium: 25, 'Reptile Eyes': 20, Slime: 20, Wood: 15, Root: 14, 'Divinity Points': 5.5, 'Jewels of Soul': 0.5 }),
  // Lucky Respin: reel 1 lands on a uniform entry of its strip [1, empty, 2, empty, 5, empty]
  respin: Object.freeze({ '': 3, 1: 1, 2: 1, 5: 1 }),
  teaseChance: 0.4 * 0.5,       // two empty reels: 40% flagged, then 50% shows "0 / 00 + Jewels of Soul" and a forced-empty respin
  warningChance: 0.75,          // "WARNING!" animation on a real Jewels win or a Divinity Points win of 100 or more
});
/** Roulette: the weights the client DISPLAYS (PopupSlayersRoulette..ctor 0x52e0e0). The roll itself is made by the server. */
export const ROULETTE_DISPLAY = Object.freeze({
  numbers: 15,
  paid: Object.freeze({ green: 1 / 15, red: 7 / 15, black: 7 / 15 }),
  freePickGreen: Object.freeze({ green: 0.10, red: 0.45, black: 0.45 }),
  freePickRed: Object.freeze({ green: 0.0375, red: 0.70, black: 0.2625 }),
  freePickBlack: Object.freeze({ green: 0.0375, red: 0.2625, black: 0.70 }),
});

/** Armory rolls. WeaponsManager.RollRandomWeapon (0x45d510); the eight numbers are scene values of WeaponsManager. [D] */
export const ARMORY_ROLL = Object.freeze({ excellentChance: 3, optionChance: 18, skillChance: 75, maxRandomLevel: 4, maxSlots: 12, upgradeCostBase: 80, upgradeCostStep: 20 });

/** Offline. PlayerInventory.CalculateIdleGains (0x30cd90), <ApplyIdleRewardsBody>d__253 (0x331800), SweepIdleRewards (0x318180). [D] */
export const OFFLINE_RULES = Object.freeze({
  baseKillSeconds: 30,           // secondsToSlayEnemiesWhileIdle base
  noRewardGapSeconds: 200,       // a gap of 200 s or less pays nothing while an event or a timed item runs
  doubleOfferSeconds: 600,       // the "double" offer and the result popup need more than 600 s
  maxSlices: 512,                // SweepIdleRewards loop limit
  temporalRuneHours: 12,
});

/**
 * Grapple Run token multiplier. GrappleRunTokens.Continuous (0x4fed20) / Target (0x500960) / <Finish>d__44 (0x5068e0). [D]
 * reached = lo + (hi - lo) x (exp(curve x t) - 1) / (exp(curve) - 1), t = clamp01(share / topTargetAt),
 * share = (timeToFinish - finish time) / timeToFinish; the multiplier is the largest target <= reached.
 */
export const GRAPPLE_RUN = Object.freeze({
  timeToFinish: 150, lo: 10, hi: 300, curve: 1.6, topTargetAt: 0.6,
  targets: Object.freeze([10, 20, 30, 50, 80, 100, 120, 150, 200, 250, 300]),
  coinTokensPerPickup: 12, chestCoinTokens: Object.freeze({ min: 10, max: 20 }), chestSoulTokens: Object.freeze({ min: 10, max: 20 }),
  trackCoinTokens: 492, trackSoulTokens: 41,          // about 20 groups on a clean run: an upper estimate [G]
  fallPenaltySeconds: 6, shards: Object.freeze({ min: 10, max: 24 }),
});
/** Ascending Heights finish chest. AscendingHeightsFinishLineDetector/<OpenChest>d__6 (0x508f10). [D] */
export const ASCENDING_HEIGHTS = Object.freeze({ coinUnits: Object.freeze({ min: 2500, max: 2999, factor: 200 }), soulUnits: Object.freeze({ min: 800, max: 999 }), coinUnitsPerToken: 5, soulUnitsPerToken: 2 });
/** Minigame item timer. MapController.CalculateSoulClimbingBoots (0x3948e0): U(180, 600) s, 50 / 50 between the two minigames. [D] */
export const MINIGAME_ITEM_INTERVAL = Object.freeze({ min: 180, max: 600 });

/** Save keys that identify the account. Never read, copied or shown. */
const PRIVATE_KEYS = new Set(['Owner Id', 'Nexus Code', 'Nexus Name', 'Soul Resonance']);

// ───────────────────────────── small helpers ─────────────────────────────

const num = (v, fallback) => (v != null && Number.isFinite(Number(v)) ? Number(v) : fallback);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const mean = r => (r.min + r.max) / 2;
/** First component of a scene class (gamedata.scene), or {}. */
const sceneOf = (game, cls) => { const s = game?.scene?.[cls]; return (Array.isArray(s) ? s[0] : s) ?? {}; };
const termFactor = t => (t ? t.product * (1 + t.sum / 100) : 1);
const termSum = t => (t ? t.sum * t.product : 0);
const fields = text => String(text ?? '').split('#');

/**
 * Deterministic generator (mulberry32). `next()` is uniform on [0, 1); `s` can be set to restart a stream.
 * @param {number} seed
 */
export function createRng(seed) {
  const rng = { s: seed >>> 0, next: null };
  rng.next = () => {
    const a = (rng.s = (rng.s + 0x6D2B79F5) | 0);
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return rng;
}

// per-save memo: save -> Map(key -> value). A failed computation is not stored.
const MEMO = new WeakMap();
function memo(save, key, make) {
  let m = MEMO.get(save);
  if (!m) MEMO.set(save, m = new Map());
  if (!m.has(key)) m.set(key, make());
  return m.get(key);
}

/**
 * A copy of the save in which exactly the items of one auto loadout are equipped, so the income model can be
 * evaluated "as the game does during that activity" (WeaponsManager.AutoEquipLoadout runs before the Chest Hunt board
 * is built and before offline rewards are computed, and is reverted after the payout [D]).
 * Returns null when the loadout does not exist, is empty, is switched off or the skill Armory Loadouts is missing.
 * That an auto loadout replaces the whole equipped set, and that the text before '#' in the save is the auto toggle,
 * are [I].
 */
function loadoutSave(game, save, typeName, skillOwned) {
  const lt = game.all('LoadoutType').find(l => l.m_Name === typeName);
  if (!lt || !skillOwned || typeof ARMORY.resolveArmory !== 'function') return null;
  let armory;
  try { armory = ARMORY.resolveArmory(game, save); } catch { return null; }
  const lo = (armory.loadouts ?? []).find(l => l.id === `auto_${lt.id}`);
  if (!lo || !lo.uids?.length || lo.flag === '0') return null;
  const name = game.label(lt);
  if (lo.sameAsEquipped) return { save, name, same: true };
  const want = new Set(lo.uids), str = new Map();
  for (const [k, v] of save.str) if (!PRIVATE_KEYS.has(k)) str.set(k, v);
  for (const key of ['Weapon Inventory', 'Key Items Inventory']) {
    const txt = save.text(key);
    if (!txt) continue;
    try {
      const data = JSON.parse(txt);
      for (const it of data.list ?? []) { if (want.has(it.uid)) it.slot = -1; else if (it.slot === -1) it.slot = 9999; }
      str.set(key, JSON.stringify(data));
    } catch { return null; }
  }
  const list = m => [...m].map(([Key, Value]) => ({ Key, Value }));
  return { save: indexSave({ IntData: list(save.int), StringData: list(str), FloatData: list(save.float) }), name, same: false };
}

/**
 * Everything the guides read about the player, once per save.
 * @returns {{game, save, model, state, derived, terms, has:(cls:string,name:string)=>boolean, skill, divinity, craft, upgrade, temporary, effect}}
 */
function context(game, save) {
  return memo(save, 'context', () => {
    const model = INC.buildIncomeModel(game, save), state = model.state;
    const byName = new Map();
    for (const cls of ['AscensionSkill', 'Divinity', 'PermanentCraftableItem', 'TemporaryCraftableItem', 'Upgrade']) for (const o of game.all(cls)) byName.set(`${cls}:${o.m_Name}`, o);
    const obj = (cls, name) => byName.get(`${cls}:${name}`) ?? null;
    const has = (cls, name) => { const o = obj(cls, name); return !!(o && state.owned[o.id]); };
    const skill = name => has('AscensionSkill', name);
    // Divinities.CheckUnlocked: unlocked AND (skill Divinities OR Blessing of Cronus) [D]
    const divinityGate = !obj('AscensionSkill', 'Divinities') || skill('Divinities') || skill('Blessing of Cronus');
    const keyOf = b => (INC.effectKey ? INC.effectKey(b) : b?.description ?? null);
    const keyById = new Map(game.all('NewBenefit').map(b => [b.id, keyOf(b)]));
    const soulUpgrade = new Map(game.all('SoulUpgrade').filter(s => s.upgrade).map(s => [s.upgrade.id, s]));
    /**
     * Sources of one effect type among what the player owns (for the effect types the income model does not keep):
     * upgrades, ascension nodes, divinities, crafted items, running temporary items and the Stones of Time.
     */
    const effect = key => {
      const out = [];
      for (const cls of ['Upgrade', 'AscensionSkill', 'Divinity', 'PermanentCraftableItem', 'TemporaryCraftableItem']) for (const o of game.all(cls)) {
        const nb = o.newBenefit;
        if (!nb?.benefit || keyById.get(nb.benefit.id) !== key) continue;
        const owned = cls === 'TemporaryCraftableItem' ? !!state.temporary?.[o.id] : cls === 'Divinity' ? divinityGate && !!state.owned[o.id] : !!state.owned[o.id];
        if (!owned) continue;
        const su = cls === 'Upgrade' ? soulUpgrade.get(o.id) : null, lvl = su ? state.soulUpgradeLevels?.[o.id] ?? 1 : 1;
        const value = (Number(nb.value) || 0) * (su && lvl > 1 ? 1 + (Number(su.enhancementBonusPerLevel) || 0) / 100 * (lvl - 1) : 1);
        out.push({ name: game.label(o), cls, value, map: nb.map ?? null });
      }
      if (typeof STONES.buildStoneModel === 'function' && typeof STONES.benefitValue === 'function') {
        try {
          for (const st of STONES.buildStoneModel(game).stones) {
            const rank = state.stoneRanks?.[st.key] ?? 0;
            if (!(rank > 0)) continue;
            for (const b of st.benefits) if (keyById.get(b.benefitId) === key) {
              const value = STONES.benefitValue(b, rank) * (b.unit === 'percent' ? 100 : 1);
              if (value) out.push({ name: `${st.name} (rank ${rank})`, cls: 'StoneOfTime', value, map: null });
            }
          }
        } catch { /* stones are optional here */ }
      }
      return out;
    };
    return {
      game, save, model, state, derived: model.derived, terms: model.terms, obj, has, skill, effect, divinityGate,
      divinity: name => divinityGate && has('Divinity', name),
      craft: name => has('PermanentCraftableItem', name),
      upgrade: name => has('Upgrade', name),
      temporary: name => { const o = obj('TemporaryCraftableItem', name); return !!(o && state.temporary?.[o.id]); },
      S: id => termSum(model.terms[id]), F: id => termFactor(model.terms[id]),
    };
  });
}

/**
 * The income model evaluated with one auto loadout equipped (see loadoutSave), or the model of the equipped items.
 * @returns {{model: object, basis: 'loadout'|'equipped', loadoutName: string|null}}
 */
function modelWithLoadout(game, save, typeName) {
  return memo(save, `loadout:${typeName}`, () => {
    const c = context(game, save);
    let alt = null;
    try { alt = loadoutSave(game, save, typeName, c.skill('Armory Loadouts')); } catch { alt = null; }
    if (!alt) return { model: c.model, basis: 'equipped', loadoutName: null };
    if (alt.same) return { model: c.model, basis: 'loadout', loadoutName: alt.name };
    try { return { model: INC.buildIncomeModel(game, alt.save), basis: 'loadout', loadoutName: alt.name }; }
    catch { return { model: c.model, basis: 'equipped', loadoutName: null }; }
  });
}

// ───────────────────────────── 1. Chest Hunt ─────────────────────────────

/**
 * @typedef {Object} ChestHuntSetup  the board and the protections of one player (every field can be overridden for a "what if")
 * @property {number} chests  @property {number} mimics  @property {number} low  @property {number} high   multiplier chest = integer U(low..high) + add
 * @property {number} savers      Saver chests (1 with the skill Chest Hunt Saver; its position is shown by the Saver Locator)
 * @property {number} x2          "x2 Next Pick" chests (1 with the divinity, 2 with the dark divinity x2 x2)
 * @property {boolean} x2x2       dark divinity x2 x2: a doubled Saver gives only one Saver and keeps the x2
 * @property {number} increasers  Multiplier Increaser chests  @property {number} incValue  what it adds to later multiplier chests
 * @property {number} forced      guaranteed multiplier chests (2, +2 with Multiplier Manifest)
 * @property {number} add         added to every multiplier chest (Chest Multiplier Bonus)
 * @property {number} armory      percent chance PER RANDOM CHEST of an armory chest (0 without Chest In a Chest)
 * @property {boolean} crystal    Crystal Saver (a mimic on manual pick 1 is slain)  @property {boolean} reinforced  the same for pick 2
 * @property {number} slay        Mimic Slay Chance in percent  @property {number} chain  Chain Lightning chance in percent (0 = not owned)
 * @property {boolean} greatLoot  coin and soul chests are always "both"
 * @property {boolean} skinPlaced the Skar skin is still locked: the first 1% special chest of a hunt holds it instead of a mega multiplier
 * @property {number[]} perfect   the three perfect chests: multiplier, or 0 for a permanent upgrade
 */

const BARE_SETUP = Object.freeze({
  chests: CHEST_HUNT_RULES.chests, mimics: CHEST_HUNT_RULES.mimics, low: CHEST_HUNT_RULES.lowestMultiplier, high: CHEST_HUNT_RULES.highestMultiplier,
  savers: 0, x2: 0, x2x2: false, increasers: 0, incValue: 4, forced: CHEST_HUNT_RULES.baseForcedMultipliers, add: 0, armory: 0,
  crystal: false, reinforced: false, slay: 0, chain: 0, greatLoot: false, skinPlaced: false, perfect: CHEST_HUNT_RULES.perfectMultipliers,
});
/** A setup with nothing bought: no Saver, 2 guaranteed multipliers, perfect chests x2 / x3 / x4. */
export const bareChestHuntSetup = (patch = {}) => ({ ...BARE_SETUP, perfect: [...BARE_SETUP.perfect], ...patch });

/**
 * The player's Chest Hunt board and protections, from his upgrades.
 * @param {object} game indexGame(...)  @param {object} save indexSave(...)
 * @returns {ChestHuntSetup}
 */
export function chestHuntSetup(game, save) {
  const c = context(game, save), sc = sceneOf(game, 'ChestHuntManager'), St = c.derived.stats ?? {};
  const x2 = c.divinity('x2 Next Pick'), x2x2 = x2 && c.divinity('x2 x2');
  const inc = c.obj('Divinity', 'Multiplier Increaser'), chain = c.obj('Upgrade', 'Chain Lightning');
  const locked = game.all('PerfectChestReward').filter(r => !(r.upgradeToUnlock && c.state.owned[r.upgradeToUnlock.id])).length;
  const skar = game.all('CharacterSkin').find(s => s.m_Name === 'Skar');
  return {
    chests: num(sc.chestAmount, CHEST_HUNT_RULES.chests), mimics: num(sc.mimicsAmount, CHEST_HUNT_RULES.mimics),
    low: num(sc.lowestMultiplier, CHEST_HUNT_RULES.lowestMultiplier), high: num(sc.highestMultiplier, CHEST_HUNT_RULES.highestMultiplier),
    savers: c.skill('Chest Hunt Saver') ? 1 : 0, x2: x2 ? (x2x2 ? 2 : 1) : 0, x2x2,
    increasers: c.divinity('Multiplier Increaser') ? 1 : 0, incValue: Math.trunc(num(inc?.newBenefit?.value, 4)),
    forced: CHEST_HUNT_RULES.baseForcedMultipliers + Math.max(0, Math.round(c.S('minigames.chestHuntMinMultipliers'))),
    add: Math.trunc(c.S('minigames.chestHuntMultiplier')),
    armory: c.skill('Chest In a Chest') ? num(St.chestHuntArmoryChance, c.S('armory.chestHuntChance')) : 0,
    crystal: c.craft('Crystal Saver'), reinforced: c.craft('Reinforced Crystal Saver'),
    slay: num(St.mimicSlayChance, c.S('minigames.mimicSlayChance')),
    chain: c.upgrade('Chain Lightning') ? num(chain?.newBenefit?.value, 20) : 0,
    greatLoot: c.skill('Great Loot'),
    // save value of a skin: "1#..." = unlocked [I]
    skinPlaced: !!skar && fields(save.text(skar.id))[0] !== '1',
    // slot i is a permanent upgrade while locked rewards remain, else x(i + 2) [D]; which rewards are locked is read from the upgrades owned [I]
    perfect: CHEST_HUNT_RULES.perfectMultipliers.map((m, i) => (i < locked ? 0 : m)),
  };
}

/**
 * The opening policies worth comparing for a setup. The board is exchangeable (every face-down chest has the same
 * distribution), so the only decision is WHEN to open the chest marked by the Saver Locator.
 *   kind 'never'  the located Saver is treated like any other chest
 *   kind 'at'     open n unknown chests first, then the Saver
 *   kind 'x2'     like 'at', but open the Saver at once while x2 Next Pick is active (it then gives 2 Savers)
 *   kind 'avoid'  like 'at', but never spend an active x2 on the Saver
 */
export function chestHuntPolicies(setup) {
  if (!(setup.savers > 0)) return [{ id: 'any', kind: 'never', n: 0, naive: false, label: 'Open the chests in any order' }];
  const out = [{ id: 'ignore', kind: 'never', n: 0, naive: true, label: 'Ignore the Saver Locator (open at random)' }];
  const ord = ['1st', '2nd', '3rd', '4th'];
  for (let n = 0; n < 4; n++) out.push({ id: `saver${n + 1}`, kind: 'at', n, naive: n === 0, label: n === 0 ? 'Open the located Saver first' : `Open ${n} unknown ${n === 1 ? 'chest' : 'chests'}, then the Saver (${ord[n]} pick)` });
  if (setup.x2 > 0 && !setup.x2x2) {
    for (let n = 1; n < 4; n++) out.push({ id: `saver${n + 1}x2`, kind: 'x2', n, naive: false, label: `Saver as ${ord[n]} pick, or at once when x2 Next Pick is up` });
    out.push({ id: 'saver3avoid', kind: 'avoid', n: 2, naive: false, label: 'Saver as 3rd pick, but never while x2 Next Pick is up' });
    out.push({ id: 'waitx2', kind: 'x2', n: 8, naive: true, label: 'Keep the Saver until x2 Next Pick shows up (8 picks at most)' });
  }
  return out;
}

const T_MIMIC = 0, T_SAVER = 1, T_X2 = 2, T_INC = 3, T_MULT = 4, T_COINS = 5, T_SOULS = 6, T_BOTH = 7, T_ARMORY = 8, T_SKIN = 9;

/**
 * Monte Carlo of the Chest Hunt exactly as ChestHuntManager plays it (code_secrets.md section 1; port of the report
 * author's s1_sim.py with coin / soul chests kept apart and the Skar chest added).
 *   Board: mimics, Saver, x2, Increaser and guaranteed multipliers at distinct uniform positions; every other chest:
 *   armory with `armory`%, else r = U(0, 100): <= 1 mega multiplier (2 x high + add), <= 12 multiplier, <= 25 both,
 *   <= 50 souls, else coins. Opening: k = multiplyNextPick or 1; tokens += k; multiplier += (value + increaser) x k;
 *   increaser = incValue x k; Saver += k (1 with x2 x2, which also keeps the x2); x2 chest: k = 2 or doubled.
 *   Mimic: free on manual pick 1 with Crystal Saver, on pick 2 with Reinforced; else a Saver; else the slay chance;
 *   else the hunt ends and pays. Chain Lightning: after a manually opened token chest, `chain`% opens one more random
 *   token chest. Perfect (no mimic or no safe chest left): the rest opens in list order, then one of the three
 *   perfect chests multiplies the total.
 * Every policy plays the SAME boards with the same random stream (common random numbers), so differences between
 * policies are far more precise than the means themselves. Opening unknown chests in list order is equivalent to any
 * other order because the board is exchangeable.
 * @param {ChestHuntSetup} setup  @param {object[]} policies chestHuntPolicies(setup) or a subset
 * @param {{runs?: number, seed?: number}} [opts]
 * @returns {{runs:number, seed:number, results: object[]}} results[i] for policies[i]:
 *   { id, value (mean token chests x final multiplier), se, coinValue, soulValue (mean coin / soul chests x multiplier),
 *     tokens, multiplier, safeOpened, perfect (probability), armoryItems, diff(j) -> {mean, se} against results[j] }
 */
export function simulateChestHunt(setup, policies, opts = {}) {
  const s = { ...BARE_SETUP, ...setup }, runs = Math.max(1, Math.floor(opts.runs ?? CHEST_HUNT_SIM.runs)), seed = (opts.seed ?? CHEST_HUNT_SIM.seed) >>> 0;
  const n = s.chests, P = policies.length, special = s.mimics + s.savers + s.x2 + s.increasers + s.forced;
  if (special > n) throw new Error(`Chest Hunt setup has ${special} fixed chests on a board of ${n}`);
  const type = new Int8Array(n), val = new Int16Array(n), perm = new Int32Array(n), opened = new Uint8Array(n);
  const board = createRng(seed), play = createRng(0), span = s.high - s.low + 1, perfectList = s.perfect?.length ? s.perfect : [0];
  const R = new Float32Array(runs * P);
  const acc = policies.map(() => ({ value: 0, sq: 0, coin: 0, soul: 0, tokens: 0, multiplier: 0, safe: 0, perfect: 0, armory: 0 }));
  // state of the hunt being played (shared by `open`)
  let Tn = 0, Tc = 0, Ts = 0, M = 0, k = 0, inc = 0, savers = 0, armory = 0, safeLeft = 0, safeOpened = 0;
  const open = i => {
    opened[i] = 1; safeLeft--; safeOpened++;
    const kk = k > 0 ? k : 1, t = type[i];
    if (t === T_BOTH) { Tn += kk; Tc += kk; Ts += kk; }
    else if (t === T_COINS) { Tn += kk; Tc += kk; }
    else if (t === T_SOULS) { Tn += kk; Ts += kk; }
    else if (t === T_MULT) M += (val[i] + inc) * kk;
    else if (t === T_INC) inc = s.incValue * kk;
    else if (t === T_ARMORY) armory += kk;
    else if (t === T_SAVER) { if (s.x2x2) { savers += 1; return; } savers += kk; }
    else if (t === T_X2) { k = k > 0 ? k * 2 : 2; return; }
    k = 0;
  };
  for (let h = 0; h < runs; h++) {
    // ── the board ──
    for (let i = 0; i < n; i++) perm[i] = i;
    for (let i = 0; i < special; i++) { const j = i + Math.floor(board.next() * (n - i)), x = perm[i]; perm[i] = perm[j]; perm[j] = x; }
    let p = 0, saverPos = -1, skin = !s.skinPlaced;
    for (let q = 0; q < s.mimics; q++) type[perm[p++]] = T_MIMIC;
    for (let q = 0; q < s.savers; q++) { saverPos = perm[p]; type[perm[p++]] = T_SAVER; }
    for (let q = 0; q < s.x2; q++) type[perm[p++]] = T_X2;
    for (let q = 0; q < s.increasers; q++) type[perm[p++]] = T_INC;
    for (let q = 0; q < s.forced; q++) { const i = perm[p++]; type[i] = T_MULT; val[i] = s.low + Math.floor(board.next() * span) + s.add; }
    for (; p < n; p++) {
      const i = perm[p];
      if (s.armory > 0 && s.armory >= board.next() * 100) { type[i] = T_ARMORY; continue; }
      const r = board.next() * 100;
      if (r <= CHEST_HUNT_RULES.rollSpecial) {
        if (!skin) { skin = true; type[i] = T_SKIN; } else { type[i] = T_MULT; val[i] = CHEST_HUNT_RULES.megaMultiplierFactor * s.high + s.add; }
      } else if (r <= CHEST_HUNT_RULES.rollMultiplier) { type[i] = T_MULT; val[i] = s.low + Math.floor(board.next() * span) + s.add; }
      else if (r <= CHEST_HUNT_RULES.rollBoth || s.greatLoot) type[i] = T_BOTH;
      else if (r <= CHEST_HUNT_RULES.rollSouls) type[i] = T_SOULS;
      else type[i] = T_COINS;
    }
    // ── every policy plays it ──
    const playSeed = (seed ^ Math.imul(h + 1, 0x9E3779B1)) >>> 0;
    for (let q = 0; q < P; q++) {
      const pol = policies[q], locate = pol.kind !== 'never' && saverPos >= 0;
      play.s = playSeed; opened.fill(0);
      Tn = Tc = Ts = M = k = inc = savers = armory = safeOpened = 0; safeLeft = n - s.mimics;
      let manual = 0, mimicsLeft = s.mimics, alive = true, ptr = 0;
      while (alive && mimicsLeft > 0 && safeLeft > 0) {
        let target = -1;
        if (locate && !opened[saverPos]) {
          if (pol.kind === 'at') { if (manual >= pol.n) target = saverPos; }
          else if (pol.kind === 'x2') { if (manual >= pol.n || k > 0) target = saverPos; }
          else if (manual >= pol.n && k === 0) target = saverPos;                    // 'avoid'
        }
        if (target < 0) {
          while (ptr < n && (opened[ptr] || (locate && ptr === saverPos))) ptr++;
          target = ptr < n ? ptr : saverPos;
        }
        manual++;
        const t = type[target];
        if (t === T_MIMIC) {
          opened[target] = 1; mimicsLeft--;
          if (s.crystal && manual === 1) continue;                                  // Crystal Saver: first manual pick
          if (s.reinforced && manual === 2) continue;                               // Reinforced Crystal Saver: second manual pick
          if (savers > 0) { savers--; continue; }
          if (s.slay > 0 && s.slay >= play.next() * 100) continue;                  // Mimic Slay Chance, rolled only without a Saver
          alive = false;
          continue;
        }
        open(target);
        if (s.chain > 0 && t >= T_COINS && t <= T_BOTH && mimicsLeft > 0 && play.next() * 100 < s.chain) {
          let cnt = 0;
          for (let i = 0; i < n; i++) if (!opened[i] && type[i] >= T_COINS && type[i] <= T_BOTH) cnt++;
          if (cnt) {
            let pick = Math.floor(play.next() * cnt);
            for (let i = 0; i < n; i++) if (!opened[i] && type[i] >= T_COINS && type[i] <= T_BOTH && pick-- === 0) { open(i); break; }
          }
        }
      }
      if (alive) for (let i = 0; i < n; i++) if (!opened[i] && type[i] !== T_MIMIC) open(i);
      let m = M;
      if (alive) { const v = perfectList[Math.floor(play.next() * perfectList.length)]; if (v > 0) m = m === 0 ? v : m * v; }
      if (m === 0) m = 1;
      const a = acc[q], value = Tn * m;
      R[h * P + q] = value;
      a.value += value; a.sq += value * value; a.coin += Tc * m; a.soul += Ts * m; a.tokens += Tn; a.multiplier += m; a.safe += safeOpened; a.perfect += alive ? 1 : 0; a.armory += armory;
    }
  }
  const results = policies.map((pol, q) => {
    const a = acc[q], mu = a.value / runs;
    return { id: pol.id, value: mu, se: Math.sqrt(Math.max(0, a.sq / runs - mu * mu) / runs), coinValue: a.coin / runs, soulValue: a.soul / runs, tokens: a.tokens / runs,
      multiplier: a.multiplier / runs, safeOpened: a.safe / runs, perfect: a.perfect / runs, armoryItems: a.armory / runs };
  });
  /** Paired difference results[a] - results[b] on the same boards: { mean, se }. */
  const diff = (a, b) => {
    let sum = 0, sq = 0;
    for (let h = 0; h < runs; h++) { const d = R[h * P + a] - R[h * P + b]; sum += d; sq += d * d; }
    const mu = sum / runs;
    return { mean: mu, se: Math.sqrt(Math.max(0, sq / runs - mu * mu) / runs) };
  };
  return { runs, seed, results, diff };
}

const POLICY_COMPLEXITY = { never: 0, at: 0, x2: 1, avoid: 2 };

/**
 * Runs every policy of a setup and picks the recommendation: the best mean; when a simpler policy is statistically
 * tied with it (paired difference below two standard errors), the simpler one.
 * @returns {{setup, runs, seed, policies: object[], recommended: object, best: object}}
 */
export function evaluateChestHunt(setup, opts = {}) {
  const policies = chestHuntPolicies(setup), sim = simulateChestHunt(setup, policies, opts);
  let bestIx = 0;
  sim.results.forEach((r, i) => { if (r.value > sim.results[bestIx].value) bestIx = i; });
  let pick = bestIx;
  policies.forEach((pol, i) => {
    if (i === bestIx || pol.naive && pol.kind === 'never') return;
    const d = sim.diff(bestIx, i), cx = POLICY_COMPLEXITY[pol.kind] * 10 + pol.n, cur = POLICY_COMPLEXITY[policies[pick].kind] * 10 + policies[pick].n;
    if (d.mean <= 2 * d.se && cx < cur) pick = i;
  });
  const rows = policies.map((pol, i) => {
    const d = i === pick ? { mean: 0, se: 0 } : sim.diff(pick, i);
    return { ...pol, ...sim.results[i], recommended: i === pick, behind: d.mean, behindSe: d.se, share: sim.results[pick].value > 0 ? sim.results[i].value / sim.results[pick].value : 1 };
  });
  return { setup, runs: sim.runs, seed: sim.seed, policies: rows, recommended: rows[pick], best: rows[bestIx] };
}

/** Expected composition of a board (exact, from the generation rules). */
export function chestHuntBoard(setup) {
  const s = { ...BARE_SETUP, ...setup }, fixed = s.mimics + s.savers + s.x2 + s.increasers + s.forced, random = Math.max(0, s.chests - fixed);
  const a = clamp(s.armory, 0, 100) / 100, rest = 1 - a, R = CHEST_HUNT_RULES;
  const pSpecial = rest * R.rollSpecial / 100, pMult = rest * (R.rollMultiplier - R.rollSpecial) / 100, pBoth = rest * (R.rollBoth - R.rollMultiplier) / 100;
  const pSouls = rest * (R.rollSouls - R.rollBoth) / 100, pCoins = rest * (100 - R.rollSouls) / 100;
  return {
    chests: s.chests, mimics: s.mimics, savers: s.savers, x2: s.x2, increasers: s.increasers, forcedMultipliers: s.forced, randomChests: random, safeChests: s.chests - s.mimics,
    odds: { armory: a, special: pSpecial, multiplier: pMult, both: s.greatLoot ? pBoth + pSouls + pCoins : pBoth, souls: s.greatLoot ? 0 : pSouls, coins: s.greatLoot ? 0 : pCoins },
    expected: { multiplierChests: s.forced + random * (pMult + pSpecial), megaChests: random * pSpecial, tokenChests: random * (pBoth + pSouls + pCoins), armoryChests: random * a },
    multiplierChest: { min: s.low + s.add, max: s.high + s.add, mean: (s.low + s.high) / 2 + s.add, mega: R.megaMultiplierFactor * s.high + s.add },
    // exact checks from the report: without protection 26 / 5 safe chests are opened on average, and a perfect hunt is 1 in C(30, 4)
    unprotectedSafeChests: (s.chests - s.mimics) / (s.mimics + 1),
    atLeastOneArmoryChest: 1 - (1 - a) ** random,
  };
}

/** The recommended order as plain numbered steps. */
function chestHuntSteps(setup, pol) {
  const steps = [], both = setup.crystal && setup.reinforced, covered = setup.crystal ? (both ? 'Crystal Saver covers a mimic on your 1st pick and Reinforced Crystal Saver on your 2nd' : 'Crystal Saver covers a mimic on your 1st pick') : null;
  if (!(setup.savers > 0)) {
    steps.push('Open chests in any order. The mimics were placed at random before you touched the board and nothing on screen tells them apart.');
    if (covered) steps.push(`${covered}: those picks are free, the rest is luck.`);
  } else {
    steps.push('Wait for the Saver Locator at the start of the hunt. On PC it runs by itself and stops on the chest that holds the Saver. Remember that chest.');
    if (pol.kind === 'never') steps.push('Open chests in any order.');
    else if (pol.n === 0) steps.push('Open the marked Saver chest first. It slays the next mimic you hit.');
    else {
      steps.push(`Open ${pol.n} unmarked ${pol.n === 1 ? 'chest' : 'chests'} first${covered ? `. ${covered}, so do not waste ${pol.n === 1 ? 'that pick' : 'those picks'} on a chest you know is safe` : ''}.`);
      if (pol.kind === 'x2') steps.push('Exception: if one of those picks is "x2 Next Pick", open the marked Saver chest at once. The x2 turns it into 2 Savers.');
      if (pol.kind === 'avoid') steps.push('If "x2 Next Pick" is active, open one more unmarked chest before the Saver.');
      steps.push(`Then open the marked Saver chest as pick ${pol.n + 1}.`);
    }
    steps.push('After that open the remaining chests in any order: every face-down chest is equally likely to be a mimic.');
  }
  steps.push('Never stop early. A mimic ends the hunt, but you keep everything found so far, and the total multiplier is applied to all of it at the end.');
  return steps;
}

/** The protections and board upgrades of Chest Hunt, each with the player's state. */
function chestHuntProtections(c, setup) {
  const row = (cls, name, owned, effect, conf, extra = {}) => { const o = c.obj(cls, name); return { id: name, name: o ? c.game.label(o) : name, kind: cls, owned: !!owned, effect, conf, cost: o?.cost ?? null, dark: !!o?.isDark, ...extra }; };
  const uot = c.game.all('UpgradeOfTime').find(u => u.upgrade?.name === 'Chain Lightning');
  return [
    row('AscensionSkill', 'Chest Hunt Saver', setup.savers > 0, 'One chest holds a Saver; a Saver slays the next mimic. With it the Saver Locator marks that chest at the start of every hunt (free on PC: the build runs with ads removed).', 'D'),
    row('PermanentCraftableItem', 'Crystal Saver', setup.crystal, 'A mimic on your 1st manual pick is slain for free.', 'D'),
    row('PermanentCraftableItem', 'Reinforced Crystal Saver', setup.reinforced, 'A mimic on your 2nd manual pick is slain for free.', 'D'),
    { id: 'Mimic Slay Chance', name: 'Mimic Slay Chance', kind: 'stat', owned: setup.slay > 0, effect: `${setup.slay}% chance to survive a mimic when no Saver is left (rolled only then).`, conf: 'D', value: setup.slay,
      sources: (c.terms['minigames.mimicSlayChance']?.sources ?? []).map(s => ({ name: s.name, value: s.value })) },
    row('Divinity', 'x2 Next Pick', setup.x2 > 0, 'One chest doubles the next chest you open: tokens, a multiplier, the Increaser, or the Saver (2 Savers).', 'D'),
    row('Divinity', 'x2 x2', setup.x2x2, 'A second x2 chest, but a doubled Saver gives only 1 Saver. On this kind of board it lowers the mean payout slightly.', 'D'),
    row('Divinity', 'Multiplier Increaser', setup.increasers > 0, `One chest adds +${setup.incValue} to every multiplier chest opened AFTER it. Chests already opened are not corrected.`, 'D'),
    row('Divinity', 'Chest Multiplier Bonus', setup.add > 0, `+${setup.add || 2} on every multiplier chest.`, 'D'),
    row('AscensionSkill', 'Multiplier Manifest', setup.forced > CHEST_HUNT_RULES.baseForcedMultipliers, `Guaranteed multiplier chests: ${setup.forced} instead of ${CHEST_HUNT_RULES.baseForcedMultipliers}.`, 'D'),
    row('AscensionSkill', 'Great Loot', setup.greatLoot, 'Coin chests and soul chests always hold both.', 'D'),
    row('AscensionSkill', 'Chest In a Chest', setup.armory > 0, `Each random chest has a ${setup.armory || 0.5}% chance to be an Armory chest (a shield). The chance is per chest, not per hunt.`, 'D'),
    row('Upgrade', 'Chain Lightning', setup.chain > 0, `After a coin / soul chest you open, ${setup.chain || 20}% chance to open one more random coin / soul chest for free. It can never hit a mimic.`, 'D', { cost: uot?.uspCost ?? null, currency: 'USP' }),
    row('Divinity', 'Divine Chest Souls', c.divinity('Divine Chest Souls'), 'Soul tokens per chest: +1 (the bonus is a percentage of a token and is rounded up).', 'D'),
    row('Divinity', 'Lockpicking 100', c.divinity('Lockpicking 100'), 'Chest Hunt animations run twice as fast. No effect on the result.', 'I'),
    row('Divinity', 'Chest Extinction', c.divinity('Chest Extinction'), 'The Chest Hunt key never spawns while this dark divinity is active.', 'D'),
  ];
}

/** Soul token value by dimension: the token rate includes the location souls bonus of the dimension you stand in. */
function soulTokenByDimension(model) {
  const now = model.derived.currentLocationSouls ?? 1;
  return (model.dimensions ?? []).filter(d => d.unlocked).map(d => {
    const f = termFactor(model.terms[`souls.location.${d.id}`]);
    return { id: d.id, name: d.name, current: !!d.current, locationFactor: f, relative: now > 0 ? f / now : 1 };
  }).sort((a, b) => b.locationFactor - a.locationFactor);
}

/**
 * Chest Hunt: rules, the player's protections, the best opening order for his upgrades and what a hunt pays.
 * The simulation takes about a second at the default size; pass { simulate: false } for the instant part only.
 * @param {object} game  @param {object} save
 * @param {{simulate?: boolean, runs?: number, seed?: number, setup?: Partial<ChestHuntSetup>}} [opts]
 *   setup: overrides on top of the player's setup (a "what if", or a synthetic player with bareChestHuntSetup())
 */
export function chestHuntGuide(game, save, opts = {}) {
  const key = `chestHunt:${JSON.stringify([opts.simulate !== false, opts.runs ?? null, opts.seed ?? null, opts.setup ?? null])}`;
  return memo(save, key, () => {
    const c = context(game, save), own = chestHuntSetup(game, save), setup = { ...own, ...(opts.setup ?? {}) };
    const board = chestHuntBoard(setup), D = c.derived;
    const priced = modelWithLoadout(game, save, 'Chest Hunt Loadout'), T = priced.model.derived.tokens ?? {}, Tnow = D.tokens ?? {};
    const keyMean = mean(CHEST_HUNT_RULES.keyInterval), unlocked = c.upgrade('Chest Hunt Key'), extinct = c.divinity('Chest Extinction');
    // Tokens per chest = ceil(1 + SUM(bonus %) / 100) [ChestHuntManager.TokensPerChest]: the bonuses add up and only a whole
    // step counts, so a source that does not carry the sum past the next multiple of 100 % changes nothing.
    const tokenStep = term => {
      const t = priced.model.terms?.[term], bonus = t ? INC.termSum(t) : 0;
      const perChest = Math.ceil(Math.round((1 + bonus / 100) * 1e4) / 1e4), nextAbove = (perChest - 1) * 100;
      return { bonusPercent: bonus, tokensPerChest: perChest, nextAbovePercent: nextAbove, missingPercent: Math.max(0, nextAbove - bonus),
        sources: (t?.sources ?? []).map(s => ({ name: s.name, cls: s.cls, value: s.value })) };
    };
    const tokens = {
      basis: priced.basis, loadoutName: priced.loadoutName, coinTokensPerChest: num(T.coinTokensPerChest, 1), soulTokensPerChest: num(T.soulTokensPerChest, 1),
      coinToken: num(T.coinToken, 0), soulTokenSlayerPoints: num(T.soulTokenSlayerPoints, 0), soulTokenSouls: num(T.soulTokenSouls, 0),
      equippedNow: { coinToken: num(Tnow.coinToken, 0), soulTokenSlayerPoints: num(Tnow.soulTokenSlayerPoints, 0), coinTokensPerChest: num(Tnow.coinTokensPerChest, 1), soulTokensPerChest: num(Tnow.soulTokensPerChest, 1) },
      byDimension: soulTokenByDimension(priced.model),
      steps: { soul: tokenStep('minigames.chestHuntSoulTokens'), coin: tokenStep('minigames.chestHuntCoinTokens') },
      soulsEvent: { min: SOULS_EVENT_RANGE.min, max: SOULS_EVENT_RANGE.max, mean: mean(SOULS_EVENT_RANGE), silver: RANDOM_BOX_RULES.tier.silver, golden: RANDOM_BOX_RULES.tier.golden },
    };
    const out = {
      unlocked, extinct, setup, ownSetup: own, board, protections: chestHuntProtections(c, setup), tokens,
      key: { min: CHEST_HUNT_RULES.keyInterval.min, max: CHEST_HUNT_RULES.keyInterval.max, mean: keyMean, huntsPerHour: unlocked && !extinct ? 3600 / keyMean : 0, manifest: { ...CHEST_HUNT_RULES.keyManifestInterval, active: c.temporary('Key Manifest') } },
      perfect: { chests: setup.perfect, lockedRewards: setup.perfect.filter(v => v === 0).length,
        rewards: game.all('PerfectChestReward').map(r => ({ name: r.upgradeToUnlock ? game.label(game.get(r.upgradeToUnlock) ?? r) : r.m_Name, owned: !!(r.upgradeToUnlock && c.state.owned[r.upgradeToUnlock.id]) })) },
      counters: { hunts: save.num('Chest Hunts', 0), perfect: save.num('Perfect Chest Hunts', 0), maxMultiplier: save.num('Chest Hunt Max Multiplier', 0), mimicsSlain: save.num('Mimics Slayed', 0) },
      rules: CHEST_HUNT_FACTS, tips: chestHuntTips(setup, tokens), report: REPORT_CHEST_HUNT,
      simulation: null, policies: null, recommended: null, steps: null, perHunt: null, perHour: null, differences: [],
    };
    if (opts.simulate === false) {
      // the order of the report's table for this kind of setup, shown until the simulation has run
      out.steps = null;
      return out;
    }
    const ev = evaluateChestHunt(setup, { runs: opts.runs, seed: opts.seed }), rec = ev.recommended;
    out.simulation = { runs: ev.runs, seed: ev.seed, standardError: rec.se };
    out.policies = ev.policies;
    out.recommended = rec;
    out.best = ev.best;
    out.steps = chestHuntSteps(setup, rec);
    const coinTokens = rec.coinValue * tokens.coinTokensPerChest, soulTokens = rec.soulValue * tokens.soulTokensPerChest;
    const sp = soulTokens * tokens.soulTokenSlayerPoints;
    out.perHunt = {
      value: rec.value, coinTokens, soulTokens, coins: coinTokens * tokens.coinToken, slayerPoints: sp,
      souls: typeof INC.soulsForSlayerPoints === 'function' ? INC.soulsForSlayerPoints(D.totalSP ?? 0, D.unclaimedSP ?? 0, sp) : null,
      safeOpened: rec.safeOpened, multiplier: rec.multiplier, perfect: rec.perfect, armoryItems: rec.armoryItems, conf: 'G',
    };
    const h = out.key.huntsPerHour;
    out.perHour = { hunts: h, coins: out.perHunt.coins * h, slayerPoints: sp * h, armoryItems: rec.armoryItems * h, note: 'Upper bound: the key timer only runs in the runner, and the hunt itself takes time.' };
    out.differences = chestHuntDifferences(setup, ev);
    return out;
  });
}

/** What differs between this run and the report's 312 / 256 / 164. */
function chestHuntDifferences(setup, ev) {
  const out = [], byId = Object.fromEntries(ev.policies.map(p => [p.id, p]));
  out.push(`This simulation: ${ev.runs.toLocaleString('en-US')} hunts per policy on shared boards (seed ${ev.seed}); the report used 300,000 independent hunts. The means carry a standard error of about ${ev.recommended.se.toFixed(1)}.`);
  if (setup.perfect.some(v => v === 0)) out.push(`The report took the perfect chests as x2 / x3 / x4. ${setup.perfect.filter(v => v === 0).length} of your perfect chests still hold a permanent upgrade instead of a multiplier, which lowers the mean by about 1 to 3%.`);
  if (setup.chain > 0) out.push('You own Chain Lightning, which the report\'s baseline did not include (about +12% payout).');
  if (setup.skinPlaced) out.push('The Skar skin is still locked, so the first 1% special chest of a hunt holds the skin instead of a mega multiplier.');
  const rep = REPORT_CHEST_HUNT;
  if (byId.saver3x2 && byId.saver1 && byId.ignore) out.push(`Report: ${rep.best} / ${rep.saverFirst} / ${rep.ignoreLocator} (best / Saver first / locator ignored). Here: ${byId.saver3x2.value.toFixed(0)} / ${byId.saver1.value.toFixed(0)} / ${byId.ignore.value.toFixed(0)} for the same three policies.`);
  return out;
}

const CHEST_HUNT_FACTS = Object.freeze([
  fact('D', 'The board is random and fixed before you touch it: 30 chests, 4 mimics. Mimics and the special chests (Saver, x2 Next Pick, Multiplier Increaser, guaranteed multipliers) get distinct uniformly random positions; every other chest is an independent roll. Nothing depends on position, on what you opened, or on time.'),
  fact('D', 'A random chest: 1% mega multiplier (2 x 10 + your bonus; the Skar skin if it is still locked), 11% multiplier, 13% coins and souls, 25% souls, 50% coins. With Great Loot the last three all hold both.'),
  fact('D', 'A multiplier chest is a whole number from 2 to 10, plus your Chest Multiplier Bonus, plus the Increaser if it was opened earlier.'),
  fact('D', 'Multipliers ADD up (x5 and x7 give x12), and the total multiplies everything at the end: both currencies, and also the chests you opened before you found the multiplier. Finding multipliers early or late makes no difference.'),
  fact('D', 'Only two things depend on order: x2 Next Pick (doubles the next chest) and the Multiplier Increaser (raises multiplier chests opened after it). Neither can be aimed, except at the located Saver.'),
  fact('D', 'A mimic is checked in this order: Crystal Saver (your 1st manual pick), Reinforced Crystal Saver (2nd manual pick), a Saver, the Mimic Slay Chance. If all fail the hunt ends and pays what you found with the current multiplier. A mimic never uses up the x2.'),
  fact('D', 'There is no reason to stop: a mimic costs you nothing you already found.'),
  fact('D', 'Perfect hunt: as soon as all 4 mimics are dead or every safe chest is open, the remaining safe chests open by themselves and you pick one of three perfect chests: a permanent upgrade while any of the five is locked, otherwise x2 / x3 / x4 on the whole multiplier.'),
  fact('D', 'Tokens per chest = 1 + the sum of your bonuses / 100, rounded UP. Any fraction is a whole extra token.'),
  fact('D', 'A coin token is 5 x the "Frozen Coins" value (45 x your coin value x your enemy-coin and Ascending Heights bonuses, x2 with Boost Coin), evaluated at every coin chest.'),
  fact('D', 'A soul token is paid in Slayer Points: the Slayer Points that the souls of one token would buy right now. That rate is fixed ONCE per hunt, at the first soul chest, and every later token is paid at the same rate.'),
  fact('D', 'Random event timers are frozen during a Chest Hunt, so a running event stays in force for the whole hunt.'),
  fact('D', 'The game equips your Chest Hunt loadout before the board is built and takes it off after the payout: tokens, the armory chest chance and the shield rolls all use that loadout.'),
  fact('D', 'The key appears a uniformly random 90 to 600 seconds of runner time after the previous one (5 to 60 s with a Key Manifest). The Stats row "5m 45s" is just the mean of that range.'),
  fact('G', 'Coin tokens follow your CpS, so a running CpS Bonus or Equipment Bonus event raises them the same way (the recalculation at the start of the hunt was not traced).'),
]);

function chestHuntTips(setup, tokens) {
  const tips = [
    fact('D', `Take the key while a Souls Bonus event is running. The soul-token rate is fixed at your first soul chest and includes the event: x${tokens.soulsEvent.min} to x${tokens.soulsEvent.max} on every soul token of that hunt (twice that from a Silver box, three times from a Golden box). The event timer is frozen during the hunt, so it cannot run out.`),
    fact('G', 'The same works for coins with a CpS Bonus or Equipment Bonus event: coin tokens are priced from your CpS at each coin chest.'),
    fact('D', 'Soul tokens also include the Location Souls Bonus of the dimension you stand in when the hunt starts. If you can choose, start hunts where that bonus is highest.'),
    fact('D', 'Put token lines in the Chest Hunt loadout: critical souls, "in-game" souls, bow souls, souls bonus for the soul tokens; CpS, enemy coins and "Ascending Heights coins and souls" for the coin tokens. "Ascending Heights coins and souls" multiplies every token of every minigame.'),
  ];
  if (setup.x2 > 0 && !setup.x2x2) tips.push(fact('D', 'x2 Next Pick on the Saver gives 2 Savers. On a multiplier chest it doubles that multiplier, on the Increaser it makes it +8. You cannot aim it at those, but you can aim it at the marked Saver.'));
  if (setup.armory > 0) tips.push(fact('D', 'An Armory chest opened under x2 Next Pick rolls two shields. Shields roll when the chest is opened and are handed over when the window closes: with a full armory they are lost without a message.'));
  if (!setup.greatLoot) tips.push(fact('D', 'Great Loot (ascension tree) turns every coin chest and every soul chest into both: it is the single biggest raise of what a hunt pays.'));
  return tips;
}

/**
 * "What if" boards around a setup: every owned piece removed and every missing piece added, one at a time.
 * Evaluate each with evaluateChestHunt (a screen can do that in steps) or all at once with chestHuntUpgradeValues.
 */
export function chestHuntVariations(setup) {
  const v = [], add = (id, label, owned, patch, note) => v.push({ id, label, owned, setup: { ...setup, ...patch }, note: note ?? null });
  const base = CHEST_HUNT_RULES.baseForcedMultipliers;
  add('saver', 'Chest Hunt Saver (with its locator)', setup.savers > 0, { savers: setup.savers > 0 ? 0 : 1 });
  add('crystal', 'Crystal Saver', setup.crystal, { crystal: !setup.crystal, ...(setup.crystal ? { reinforced: false } : {}) }, setup.crystal && setup.reinforced ? 'removed together with Reinforced' : null);
  add('reinforced', 'Reinforced Crystal Saver', setup.reinforced, { reinforced: !setup.reinforced });
  add('manifest', 'Multiplier Manifest (+2 guaranteed multipliers)', setup.forced > base, { forced: setup.forced > base ? base : base + 2 });
  add('bonus', 'Chest Multiplier Bonus (+2 per multiplier chest)', setup.add > 0, { add: setup.add > 0 ? 0 : 2 });
  add('increaser', 'Multiplier Increaser', setup.increasers > 0, { increasers: setup.increasers > 0 ? 0 : 1 });
  add('x2', 'x2 Next Pick', setup.x2 > 0, setup.x2 > 0 ? { x2: 0, x2x2: false } : { x2: 1 });
  if (setup.x2 > 0) add('x2x2', 'x2 x2 (dark divinity)', setup.x2x2, setup.x2x2 ? { x2: 1, x2x2: false } : { x2: 2, x2x2: true });
  add('chain', 'Chain Lightning (Upgrade of Time)', setup.chain > 0, { chain: setup.chain > 0 ? 0 : 20 });
  add('slay', 'Mimic Slay Chance +3 points', false, { slay: setup.slay + 3 });
  return v;
}

/**
 * Value of every Chest Hunt piece for this player: the best-policy payout with the piece removed (if owned) or added
 * (if missing), relative to the current board. `gain` is always "what owning it is worth": with / without - 1.
 * @param {object} game  @param {object} save  @param {{runs?: number, seed?: number, setup?: object}} [opts]
 */
export function chestHuntUpgradeValues(game, save, opts = {}) {
  const key = `chestHuntValues:${JSON.stringify([opts.runs ?? null, opts.seed ?? null, opts.setup ?? null])}`;
  return memo(save, key, () => {
    const setup = { ...chestHuntSetup(game, save), ...(opts.setup ?? {}) }, o = { runs: opts.runs ?? Math.round(CHEST_HUNT_SIM.runs / 2), seed: opts.seed };
    const base = evaluateChestHunt(setup, o);
    return { runs: base.runs, base: base.recommended.value, basePolicy: base.recommended.id, rows: chestHuntVariations(setup).map(v => chestHuntVariationValue(v, base, o)) };
  });
}
/** One row of chestHuntUpgradeValues: a variation against the evaluated base board. */
export function chestHuntVariationValue(variation, base, opts = {}) {
  const ev = evaluateChestHunt(variation.setup, opts), value = ev.recommended.value, b = base.recommended.value;
  const gain = variation.owned ? (value > 0 ? b / value - 1 : 0) : (b > 0 ? value / b - 1 : 0);
  return { id: variation.id, label: variation.label, owned: variation.owned, note: variation.note, value, policy: ev.recommended.id, policyLabel: ev.recommended.label, gain };
}

// ───────────────────────────── 2. Random Boxes ─────────────────────────────

/**
 * Probability of each Random Box event, from the procedure in RandomEventManager.GetRandomEvent (0x32f890) and
 * SelectRandomEvent (0x32fe40) [D]: shuffle all events uniformly, walk the list, give each event its own roll
 * (chance >= Random.Range(0f, 100f)); the first that passes is the candidate; if nobody passes, start again; if the
 * candidate fails its requirements, start again.
 *   one pass:  P_raw(i) = p_i x INTEGRAL_0^1 PRODUCT_(j != i) (1 - t p_j) dt      (p = chance / 100)
 *   final:     P(i) = P_raw(i) / SUM over eligible events of P_raw
 * Events that are locked still take part in the walk (they can win a pass that is then thrown away), which is why
 * `chances` must list them with their chance and `eligible` says which may be returned. The integral is exact: the
 * integrand is a polynomial, expanded and integrated term by term (port of the report's s6_events.py).
 * @param {Record<string, number>} chances  event -> chance in percent
 * @param {(id: string) => boolean | Record<string, boolean>} [eligible]  default: every event with a chance above 0
 * @returns {{probability: Record<string, number>, singlePass: Record<string, number>, weightModel: Record<string, number>}}
 */
export function randomEventProbabilities(chances, eligible) {
  const ids = Object.keys(chances), p = ids.map(id => clamp(Number(chances[id]) || 0, 0, 100) / 100);
  const ok = id => (typeof eligible === 'function' ? !!eligible(id) : eligible ? !!eligible[id] : true);
  const raw = ids.map((_, i) => {
    if (!(p[i] > 0)) return 0;
    let poly = [1];
    for (let j = 0; j < p.length; j++) {
      if (j === i || !(p[j] > 0)) continue;
      const next = new Array(poly.length + 1).fill(0);
      for (let d = 0; d < poly.length; d++) { next[d] += poly[d]; next[d + 1] -= poly[d] * p[j]; }
      poly = next;
    }
    return p[i] * poly.reduce((s, coef, d) => s + coef / (d + 1), 0);
  });
  const total = ids.reduce((s, id, i) => s + (ok(id) ? raw[i] : 0), 0), weights = ids.reduce((s, id, i) => s + (ok(id) ? p[i] : 0), 0);
  return {
    probability: Object.fromEntries(ids.map((id, i) => [id, ok(id) && total > 0 ? raw[i] / total : 0])),
    singlePass: Object.fromEntries(ids.map((id, i) => [id, raw[i]])),
    weightModel: Object.fromEntries(ids.map((id, i) => [id, ok(id) && weights > 0 ? p[i] / weights : 0])),      // the usual (wrong) "chance / sum of chances"
  };
}

/**
 * The procedure itself, for one box (used to cross-check randomEventProbabilities).
 * @param {Record<string, number>} chances  @param {(id: string) => boolean} eligible  @param {{next: () => number}} rng
 * @returns {string} the event id
 */
export function sampleRandomEvent(chances, eligible, rng) {
  const ids = Object.keys(chances), order = ids.slice(), n = order.length;
  for (let guard = 0; guard < 100000; guard++) {
    for (let i = 0; i < n; i++) { const j = i + Math.floor(rng.next() * (n - i)), x = order[i]; order[i] = order[j]; order[j] = x; }   // swap(events[i], events[Random.Range(i, n)])
    for (const id of order) {
      const chance = chances[id];
      if (chance > 0 && chance >= rng.next() * 100) { if (eligible(id)) return id; break; }      // requirements failed: everything starts again
    }
  }
  return ids[0];
}

/** Event chances and requirements for this player. */
function randomEventState(c) {
  const game = c.game, mapId = c.state.currentMap, map = game.all('Map').find(m => m.id === mapId);
  const flying = m => (m?.enemies ?? []).map(r => game.get(r)).some(e => e && e.isFlying);
  const megaHorde = c.skill('Mega Horde'), minus = c.S('events.nonCoins');
  const rows = RANDOM_EVENTS.map(ev => {
    const sc = sceneOf(game, ev.id), reqSkill = sc.ascensionSkillRequired ?? null, reqUps = (sc.upgradesRequired ?? []).map(u => u.upgrade).filter(Boolean);
    const base = num(sc.chance, ev.chance);
    const chance = ev.id === 'LuckyCoins' ? Math.max(0, base - minus) : base;      // LuckyCoins.GetChance: chance - decreaseRandomBoxCoinsChances
    const skillOk = !reqSkill || !!c.state.owned[reqSkill.id], upsOk = reqUps.every(u => !!c.state.owned[u.id]);
    const requires = [...(reqSkill ? [`ascension node ${reqSkill.name}`] : []), ...reqUps.map(u => `upgrade ${u.name}`)];
    return { id: ev.id, name: sc.name ?? ev.name, baseChance: base, chance, baseDuration: num(sc.duration, ev.duration), unlocked: skillOk && upsOk, requires, effect: ev.effect, conf: ev.conf };
  });
  const eligibleIn = where => id => {
    const r = rows.find(x => x.id === id);
    if (!r || !r.unlocked) return false;
    if (where === 'bonusStage') return id !== 'Frenzy' && id !== 'Horde';                    // CheckEventRequirements
    if (id === 'Horde') return megaHorde || flying(where === 'runner' ? map : where);        // needs a flying enemy on the map, or Mega Horde
    return true;
  };
  return { rows, chances: Object.fromEntries(rows.map(r => [r.id, r.chance])), eligibleIn, map, megaHorde, luckyMinus: minus,
    mapsWithoutFlying: game.all('Map').filter(m => !flying(m)).map(m => game.label(m)) };
}

/**
 * Random Boxes for this player: how often a box comes, which event it rolls, Silver / Golden / Special rules, and
 * the share of runner time each timed event is expected to be active.
 * @param {object} game  @param {object} save
 */
export function randomBoxGuide(game, save) {
  return memo(save, 'randomBox', () => {
    const c = context(game, save), D = c.derived, E = D.events ?? {}, St = D.stats ?? {}, R = RANDOM_BOX_RULES;
    const st = randomEventState(c);
    const runner = randomEventProbabilities(st.chances, st.eligibleIn('runner')), bonus = randomEventProbabilities(st.chances, st.eligibleIn('bonusStage'));
    const allUnlocked = randomEventProbabilities(Object.fromEntries(st.rows.map(r => [r.id, r.baseChance])));
    // interval
    const boxBonus = c.S('events.boxRate'), meanInterval = mean(R.interval) / (1 + boxBonus / 100), boxesPerHour = 3600 / meanInterval;
    // box kinds
    const silverLeft = save.num('Silver Random Boxes Left', 0), silverBank = c.divinity('Silver Bank'), boxOwned = c.upgrade('Random Box') || save.num('Random Boxes', 0) > 0;
    const golden = clamp(num(St.goldenBoxChance, c.S('events.goldenBoxChance')), 0, 100);
    const free = clamp(c.effect('benefit_increase_free_silver_random_box').reduce((s, x) => s + x.value, 0), 0, 100);
    const perClaim = R.silverBaseAmount + c.effect('benefit_increase_silver_random_box_amount').reduce((s, x) => s + x.value, 0);
    const silverNow = silverLeft > 0 && !silverBank;
    const special = num(St.specialBoxChance, c.S('events.specialBoxChance'));
    const specialEffective = special > 0 ? Math.min(100, Math.floor(special) + 1) : 0;           // integer roll 0..99 compared with >= : one point more than the text
    const bosses = c.effect('benefit_unlock_boss_fight_special_random_box');
    // events per hour and uptime
    const tier = silverNow ? 1 + (1 - golden / 100) * (R.tier.silver - 1) + golden / 100 * (R.tier.golden - 1) : 1;
    const dualP = runner.probability.DualRandomness ?? 0, spawned = silverNow ? R.dualBoxes.silver : R.dualBoxes.normal;
    const chain = dualP * spawned < 1 ? 1 / (1 - dualP * spawned) : 1;                            // every box of a Dual rolls again: expected rolls per natural box
    const durationFactor = num(E.durationFactor, c.F('events.duration')), soulsExtra = c.F('events.soulsDuration');
    const events = st.rows.map(r => {
      const p = runner.probability[r.id] ?? 0, duration = r.baseDuration * durationFactor * (r.id === 'SoulsBonus' ? soulsExtra : 1);
      const perHour = boxesPerHour * p * chain;
      return { ...r, probability: p, probabilityBonusStage: bonus.probability[r.id] ?? 0, weightModel: runner.weightModel[r.id] ?? 0, allUnlocked: allUnlocked.probability[r.id] ?? 0,
        duration, perHour, uptime: duration > 0 ? Math.min(1, perHour * duration / 3600) : null, eligibleNow: st.eligibleIn('runner')(r.id) };
    });
    const byId = Object.fromEntries(events.map(e => [e.id, e]));
    const magnitudes = {
      cpsMultiplier: num(E.cpsMultiplier, 9), equipmentPercentPerLevel: num(E.equipmentPercentPerLevel, 4), meanEquipmentLevel: num(E.meanEquipmentLevel, 0),
      souls: { ...SOULS_EVENT_RANGE, mean: mean(SOULS_EVENT_RANGE) }, tier,
    };
    const soulsUp = byId.SoulsBonus?.uptime ?? 0;
    return {
      unlocked: boxOwned, events, currentMap: st.map ? { id: st.map.id, name: game.label(st.map) } : null,
      interval: { min: R.interval.min / (1 + boxBonus / 100), max: R.interval.max / (1 + boxBonus / 100), mean: meanInterval, bonus: boxBonus, boxesPerHour,
        statsRow: typeof INC.formatEvery === 'function' ? INC.formatEvery(meanInterval) : `~${Math.round(meanInterval)}s`, sources: (c.terms['events.boxRate']?.sources ?? []).filter(s => s.value).map(s => ({ name: s.name, value: s.value })) },
      luckyCoins: { minus: st.luckyMinus, chance: st.chances.LuckyCoins, sources: (c.terms['events.nonCoins']?.sources ?? []).map(s => ({ name: s.name, value: s.value })) },
      duration: { factor: durationFactor, soulsFactor: soulsExtra },
      silver: { left: silverLeft, bank: silverBank, active: silverNow, goldenChance: golden, freeChance: free, perClaim, boxesPerCharge: free < 100 ? 1 / (1 - free / 100) : Infinity,
        boxesLeft: free < 100 ? silverLeft / (1 - free / 100) : Infinity, claimMinutes: R.silverClaimMinutes, cap: R.silverChargeCap, tripleSilvers: c.skill('Triple Silvers'),
        activated: save.num('Silver Random Boxes Activated', 0), goldenActivated: save.num('Golden Random Boxes Activated', 0) },
      special: { chance: special, effectiveChance: specialEffective, cooldown: R.specialCooldown, maxPerHour: 3600 / R.specialCooldown,
        // one Special box per cooldown plus the wait for the next successful roll
        perHour: specialEffective > 0 ? 3600 / (R.specialCooldown + meanInterval / (specialEffective / 100)) : 0, promise: c.divinity('Special Promise'), promiseHours: R.specialPromiseHours,
        bosses: bosses.map(b => ({ name: b.name, chance: b.value / Math.max(1, bosses.length) })), bossChance: bosses.length ? R.bossChance : 0, skinRedirectChance: R.skinRedirectChance },
      dual: { probability: dualP, boxes: spawned, eventsPerBox: chain * (1 - dualP), rollsPerBox: chain },
      horde: { megaHorde: st.megaHorde, giantHorde: c.skill('Giant Horde'), fury: c.skill('Fury'), mapsWithoutFlying: st.mapsWithoutFlying,
        enemiesBase: (byId.Horde?.baseDuration ?? 7) / R.hordeTickSeconds, enemies: (byId.Horde?.duration ?? 7) / R.hordeTickSeconds },
      magnitudes,
      soulsBonus: { uptime: soulsUp, meanFactor: 1 + soulsUp * (magnitudes.souls.mean * tier - 1) },
      boxes: save.num('Random Boxes', 0),
      rules: RANDOM_BOX_FACTS, tips: randomBoxTips({ silverBank, silverLeft, special, megaHorde: st.megaHorde, fury: c.skill('Fury') }),
    };
  });
}

const RANDOM_BOX_FACTS = Object.freeze([
  fact('D', 'After a box spawns, the next one comes a uniformly random 38 to 120 seconds later, divided by (1 + your Random Box bonus / 100). The Stats row "Random Box every ~X" is just 79 / (1 + bonus / 100).'),
  fact('D', 'The timer only runs in the runner and stops while any box is still on screen, so real gaps are a little longer. Opening a portal throws the current timer away and rolls a new one.'),
  fact('D', 'The event is NOT picked by "chance divided by the sum of chances". The game shuffles the ten events, walks the shuffled list and gives each its own roll; the first that passes wins. Lucky Coins has chance 100, so it wins whenever nothing in front of it passed.'),
  fact('D', 'Every point of "less Lucky Coins" (Less Coins More Fun, Random Box Cookie, Bunny Paw ...) lowers the Lucky Coins chance by one point and moves about 0.43 points of probability to the other events.'),
  fact('D', 'An event that is already running can be rolled again: it only gains time. Its strength is not re-rolled, and a Silver or Golden re-trigger does not upgrade it.'),
  fact('D', 'Event time only runs down in the runner, in Rage and in a Giant fight. It is frozen in Chest Hunts and other minigames.'),
  fact('D', 'A Silver box doubles and a Golden box triples the strength of the event, never its duration.'),
  fact('D', 'While silver charges are left, every natural box is Silver (unless the dark divinity Silver Bank is on). Each Silver box turns Golden with your Golden chance, and with your "free Silver box" chance it does not use a charge. A Golden box costs the same single charge.'),
  fact('D', 'Silver Bank does not lose charges: it only stops them from being spent. Switch it off (free) when you want to use them.'),
  fact('D', 'The Special Random Box roll is a whole number 0..99 compared with ">=", so every Special chance is one point higher than its text (5% is really 6%). At most one Special box per 400 s.'),
  fact('D', 'A Special Random Box always opens a portal: to a boss (50% when a boss dark divinity is active and the armory has a free slot), with 7% to a still-locked secret character\'s stage, otherwise to your Bonus Stage.'),
  fact('D', 'Dual Randomness: a normal box spawns 2 normal boxes; a Silver box 3 boxes (Silver, Silver, and a third that is Silver only with Triple Silvers); a Golden box 3 Golden boxes. The spawned boxes use no charge and roll events again, so Duals can chain.'),
  fact('D', 'CpS multipliers add with each other before they multiply CpS (CpS Bonus + Daily CpS Bonus + a paid bonus); Souls Bonus and a paid souls bonus add the same way.'),
  fact('D', 'The very first box of a save is always Frenzy, and right after Soul Gatherer one Horde is forced. Nothing else is scripted.'),
  fact('G', 'During Rage every box in range is opened automatically, and a Wind Dash through a box opens it.'),
]);

function randomBoxTips(s) {
  const tips = [
    fact('D', 'Do not use the portal just before a box is due: the portal re-rolls the box timer.'),
    fact('D', 'Stack on purpose: a Souls Bonus event is frozen during a Chest Hunt and multiplies every soul token of it; a CpS event raises every coin token.'),
  ];
  if (s.silverBank && s.silverLeft > 0) tips.push(fact('D', `Silver Bank is ON and you hold ${Math.floor(s.silverLeft).toLocaleString('en-US')} silver charges: no box is Silver right now. Switch Silver Bank off before the play you want to boost (souls runs, token minigames), on again to save charges.`));
  if (s.fury) tips.push(fact('D', 'Fury: every Horde (also an extension of a running one) removes half of the full Rage cooldown. Two Hordes make Rage ready.'));
  if (!s.megaHorde) tips.push(fact('D', 'Without Mega Horde a Horde can only be rolled in a dimension that has a flying enemy.'));
  return tips;
}

// ───────────────────────────── 3. Portals ─────────────────────────────

/**
 * The upcoming dimensions. The game keeps a shuffled queue of the available dimensions in the save ("Portals Cycle",
 * ids joined with '#'); each portal dequeues until the entry differs from the current dimension; when the queue is
 * empty a new shuffle of every available dimension except the current one is made and saved (MapController.SpawnPortal
 * 0x398f30, RefreshMapCycle 0x397780) [D]. So the saved queue is the exact order of the next portals; what follows
 * it is a fresh shuffle whose content is known and whose order is not.
 * @param {object} game  @param {object} save
 */
export function portalForecast(game, save) {
  return memo(save, 'portals', () => {
    const c = context(game, save), maps = new Map(game.all('Map').map(m => [m.id, m]));
    const available = game.all('Map').filter(m => !m.unlockedWith || !!c.state.owned[m.unlockedWith.id]);      // BaseMap.IsAvailable
    const currentId = save.text('Current Map ID') || null, current = maps.get(currentId) ?? null;
    const raw = fields(save.text('Portals Cycle')).filter(Boolean), unknown = raw.filter(id => !maps.has(id));
    const upcoming = [];
    let at = currentId;
    for (const id of raw) {
      if (!maps.has(id) || id === at) continue;               // dequeued and skipped: the same dimension you are in
      upcoming.push({ id, name: game.label(maps.get(id)), step: upcoming.length + 1, certain: true });
      at = id;
    }
    const lastId = upcoming.length ? upcoming[upcoming.length - 1].id : currentId;
    const nextCycle = available.filter(m => m.id !== lastId).map(m => ({ id: m.id, name: game.label(m) }));
    // cooldown: H hours x (0.5 with Staff of Matter); H = the lowest "portal cooldown" skill owned (PortalButton.GetCD)
    const hours = c.effect('benefit_decrease_portal_cd').map(x => x.value).filter(v => v > 0);
    const baseHours = hours.length ? Math.min(...hours) : null, staff = c.craft('Staff of Matter');
    const cooldown = baseHours == null ? null : baseHours * 3600 * (staff ? PORTAL_RULES.staffOfMatterFactor : 1);
    const left = save.has('Portal CD') ? Math.max(0, save.num('Portal CD', 0)) : null;
    return {
      unlocked: baseHours != null, current: current ? { id: current.id, name: game.label(current) } : null,
      upcoming, nextCycle, nextCycleChance: nextCycle.length ? 1 / nextCycle.length : 0,
      available: available.map(m => ({ id: m.id, name: game.label(m) })), unknownIds: unknown,
      cooldown: { seconds: cooldown, baseHours, staffOfMatter: staff, left, ready: left != null ? left <= 0 : null },
      portalsUsed: save.num('Portals', 0), showsDestination: c.skill('Map'), canChoose: c.skill('Portal Dominum'),
      rules: PORTAL_FACTS,
    };
  });
}

const PORTAL_FACTS = Object.freeze([
  fact('D', 'The portal does not pick a random dimension when you press it. The game keeps a shuffled bag of all your dimensions and stores it in the save; each portal takes the next entry.'),
  fact('D', 'You visit every dimension once per cycle and never the same one twice in a row. When the bag is empty a new shuffle of all dimensions except the current one is made.'),
  fact('D', 'The order survives restarts: it is loaded from the save when the game starts.'),
  fact('D', 'Cooldown = the hours of your best portal node (Portals 4 h, Portal Traveler 2 h, A.S.H.P.D. 1 h), halved with the crafted Staff of Matter.'),
  fact('G', 'The portal cooldown also runs down while the game is closed: the offline routine advances it together with the Rage and Boost cooldowns (the loading code of the saved cooldown itself was not read).'),
  fact('D', 'Opening a portal re-rolls the Random Box timer.'),
  fact('D', 'With the node Portal Dominum you choose the destination yourself. A chosen destination (and a Special Random Box portal) does not take an entry from the bag.'),
]);

// ───────────────────────────── 4. Slayers Lounge ─────────────────────────────

/**
 * Exact outcome distribution of one Slayers Machine spin (port of the report's s5_slot_ev.py).
 * The three reels are drawn independently; a Lucky Respin re-spins reel 1 when reel 2 shows 0 / 00 and reel 1 is
 * empty; the amount is the digits of reels 1 and 2 side by side; reel 3 says what the amount is paid in.
 * @param {typeof SLAYERS_MACHINE} [m]
 * @returns {{amounts: {amount:number, probability:number}[], winChance:number, meanAmount:number, meanAmountGivenWin:number,
 *            rewards: {name:string, chance:number, perSpin:number, anyChance:number}[], jackpot:{amount:number, reward:string, probability:number}}}
 */
export function slayersMachineOdds(m = SLAYERS_MACHINE) {
  const norm = o => { const t = Object.values(o).reduce((a, b) => a + b, 0); return Object.entries(o).map(([k, v]) => [k, v / t]); };
  const dist = new Map(), add = (a, p) => dist.set(a, (dist.get(a) ?? 0) + p);
  for (const [a, pa] of norm(m.reel1)) for (const [b, pb] of norm(m.reel2)) {
    const p = pa * pb;
    if (a) add(parseInt(a + b, 10), p);                                   // reel 1 shows a winning digit
    else if (b === '5') add(5, p);                                        // only reel 2 wins
    else if (b) for (const [d, pd] of norm(m.respin)) add(d ? parseInt(d + b, 10) : 0, p * pd);       // Lucky Respin of reel 1
    else add(0, p);
  }
  const amounts = [...dist].map(([amount, probability]) => ({ amount, probability })).sort((x, y) => x.amount - y.amount);
  const win = 1 - (dist.get(0) ?? 0), meanAmount = amounts.reduce((s, x) => s + x.amount * x.probability, 0), top = amounts[amounts.length - 1];
  const rewards = norm(m.reel3).map(([name, chance]) => ({ name, chance, perSpin: meanAmount * chance, anyChance: win * chance }));
  return { amounts, winChance: win, meanAmount, meanAmountGivenWin: win > 0 ? meanAmount / win : 0, rewards,
    jackpot: { amount: top.amount, reward: 'Jewels of Soul', probability: top.probability * (rewards.find(r => r.name === 'Jewels of Soul')?.chance ?? 0) } };
}

/** How the report ranks the cashier items (permanent, compounding items first). */
const CASHIER_PRIORITY = ['Daily Spin Card', 'VIP Pass', 'Souls Bomb', 'Golden Dice', 'Beast Claws', 'Miner Kit', 'Hades Helm', 'Ring of Luck', 'Coimbo Shield', 'Crooked Staff', 'Dark Charm', 'Slayers Machine Premium Pass', 'Reptile Eye'];
const CASHIER_NOTES = {
  'Daily Spin Card': 'One free Slayers Machine spin per day: a spin worth 10 chips, every day, for 75 chips once.',
  'VIP Pass': 'One extra chip for every Free Daily Roll you win (text of the item; the roll is server side).',
  'Slayers Machine Premium Pass': 'Spins cost 2 chips less. Pays for itself after 75 paid spins: only worth it if you spin a lot.',
  'Ring of Luck': 'Key armory item: armory chest chance (Bonus Stage +8, Chest Hunt +0.35 per chest) and Excellent +1 while it is in the loadout.',
  'Coimbo Shield': 'Key armory item (Coimbo Mode).',
  'Hades Helm': 'Dropped armory items never roll level +0.',
  'Reptile Eye': 'A material you can farm: the worst use of chips.',
};

/**
 * Slayers Lounge: what the Slayers Machine pays on average, what the cashier sells, and what cannot be known.
 * @param {object} game  @param {object} save
 */
export function loungeGuide(game, save) {
  return memo(save, 'lounge', () => {
    const c = context(game, save), odds = slayersMachineOdds();
    const pass = c.obj('Upgrade', 'Slayers Machine Premium Pass'), hasPass = c.upgrade('Slayers Machine Premium Pass');
    const cost = SLAYERS_MACHINE.cost - (hasPass ? num(pass?.newBenefit?.value, 2) : 0), fullCost = SLAYERS_MACHINE.cost;
    const caps = new Map(game.all('Drop').map(d => [d.m_Name, d.maxAmount ?? null]));
    const dropName = { 'Reptile Eyes': 'Reptile Eye' };
    const rewards = odds.rewards.map(r => ({ ...r, perChip: r.perSpin / cost, perChipFullPrice: r.perSpin / fullCost, bagLimit: caps.get(dropName[r.name] ?? r.name) ?? null }))
      .sort((a, b) => b.chance - a.chance);
    let keyItems = new Set();
    try { keyItems = new Set(ARMORY.resolveArmory(game, save).items.map(i => i.itemId)); } catch { /* optional */ }
    const rank = n => { const i = CASHIER_PRIORITY.indexOf(n); return i < 0 ? 99 : i; };
    const cashier = game.all('CasinoReward').map(r => {
      const up = r.upgradeToUnlock ? game.get(r.upgradeToUnlock) : null, keyItem = r.grantKeyArmoryItem ? game.get(r.grantKeyArmoryItem) : null;
      let gives = CASHIER_NOTES[r.m_Name] ?? '';
      if (!gives && up?.newBenefit?.benefit && typeof PROGRESS.describeEffect === 'function') { try { gives = PROGRESS.describeEffect(game, up.newBenefit, up).text; } catch { gives = ''; } }
      if (!gives && r.grantDrop) gives = `${r.value ?? 1} x ${r.grantDrop.name}`;
      const owned = up ? !!c.state.owned[up.id] : keyItem ? keyItems.has(keyItem.id) : false;
      const requires = [...(r.craftableItemsRequired ?? []), ...(r.ascensionsSkillRequired ?? [])].map(x => x.name);
      return { id: r.m_Name, name: game.label(up ?? keyItem ?? r) || r.m_Name, chips: r.slayerChipsNeeded ?? null, jewels: r.josNeeded ?? null, gives, owned, repeatable: !!r.grantDrop, requires,
        jewelsPerChip: r.josNeeded && r.slayerChipsNeeded ? r.josNeeded / r.slayerChipsNeeded : null, priority: rank(r.m_Name) };
    }).sort((a, b) => a.priority - b.priority || (a.chips ?? 0) - (b.chips ?? 0));
    const jos = rewards.find(r => r.name === 'Jewels of Soul'), dp = rewards.find(r => r.name === 'Divinity Points');
    const next = cashier.filter(x => !x.owned && !x.repeatable);
    return {
      machine: { cost, fullCost, premiumPass: hasPass, dailySpinCard: c.upgrade('Daily Spin Card'), odds, rewards,
        divinityPointsPerSpin: dp?.perSpin ?? 0, jewelsPerSpin: jos?.perSpin ?? 0, divinityPointsPerChip: dp?.perChip ?? 0, jewelsPerChip: jos?.perChip ?? 0,
        teaseChance: SLAYERS_MACHINE.teaseChance * (SLAYERS_MACHINE.reel1[''] / 100) * (SLAYERS_MACHINE.reel2[''] / 100), premiumPassBreakEvenSpins: num(game.all('CasinoReward').find(r => r.m_Name === 'Slayers Machine Premium Pass')?.slayerChipsNeeded, 150) / num(pass?.newBenefit?.value, 2) },
      cashier, nextToBuy: next.slice(0, 3),
      roulette: { serverSide: true, display: ROULETTE_DISPLAY, wins: save.num('Roulette Wins', 0), losses: save.num('Roulette Losses', 0), vipPass: c.upgrade('VIP Pass') },
      counters: { chipsSpent: save.num('Slayer Chips Spent', 0), spins: save.num('Slayers Machine Spins', 0), jewels: save.num('Jewels of Soul', 0), jewelsEarned: save.num('Jewels of Soul Earned', 0), divinityPoints: save.num('Divinity Points', 0) },
      recommendation: loungeRecommendation(next, cost, dp?.perChip ?? 0, jos?.perChip ?? 0),
      rules: LOUNGE_FACTS,
    };
  });
}

function loungeRecommendation(next, cost, dpPerChip, josPerChip) {
  const out = [];
  if (next.length) out.push(fact('I', `Spend chips at the cashier first: ${next.map(x => `${x.name} (${x.chips} chips)`).join(', ')}. Permanent items keep paying; the machine does not.`));
  else out.push(fact('I', 'You own every permanent cashier item. What is left for chips is the Slayers Machine (and Reptile Eyes, which are not worth chips).'));
  out.push(fact('D', `A spin costs you ${cost} chips and returns on average ${(dpPerChip * cost).toFixed(2)} Divinity Points and ${(josPerChip * cost).toFixed(3)} Jewels of Soul, plus materials. That is ${dpPerChip.toFixed(2)} Divinity Points and ${josPerChip.toFixed(3)} Jewels per chip.`));
  out.push(fact('D', 'As a source of Jewels of Soul the machine is poor: the cashier prices the same items at 0.25 to 2 Jewels per chip, the machine returns about 0.02 to 0.03 Jewels per chip.'));
  out.push(fact('I', 'Free Daily Roll: pick red or black. The client shows 70% for the colour you pick (10% when you pick green). Whether the server uses these exact weights cannot be read.'));
  return out;
}

const LOUNGE_FACTS = Object.freeze([
  fact('D', 'Roulette is decided by the game\'s server. The client sends colour and bet and receives the number, win or loss and the new chip balance. No local random call is involved, so nothing in your files can predict or influence a roll, and the payout multipliers are not in the client.'),
  fact('D', 'Slayer Chips are kept on the server too: they are not in the save file.'),
  fact('D', 'The wheel has 15 numbers: 0 green, 1 to 7 red, 8 to 14 black. For a paid bet the client displays 1/15 green and 7/15 for each colour.'),
  fact('I', 'If the server pays 2x on red / black and 14x on green, every paid bet returns 93.3% per chip. This is arithmetic on an assumption: one paid bet shows you the real multiplier.'),
  fact('D', 'The Slayers Machine is rolled on your machine with fixed reel weights; only the chip payment goes to the server. 70% of the spins win something.'),
  fact('D', 'Amount = the digits of reel 1 and reel 2 side by side (1, 2, 5, 10, 20, 50, 100, 200, 500, 15, 25, 55). Reel 3 decides what it is paid in; the reward type does not depend on the amount.'),
  fact('D', 'Fake near-miss: when the first two reels are both empty, the machine sometimes swaps the display to "0 / 00 + Jewels of Soul" and plays a "Lucky Respin!" that is forced to land on empty. It can never pay.'),
  fact('D', 'A real Lucky Respin (reel 1 empty, reel 2 shows 0 or 00) wins half of the time.'),
  fact('D', 'The "WARNING!" animation only plays on a real Jewels of Soul win or a Divinity Points win of 100 or more (75% of those). It never plays on a losing spin.'),
  fact('D', 'Material wins are capped by your bag (Titanium 70, Wood 350, Root and Slime 500 before capacity upgrades) and are never doubled.'),
]);

// ───────────────────────────── 5. Armory drops ─────────────────────────────

/** Armory items a Chest Hunt yields on average: armory chests that get opened (x2 Next Pick doubles one). Short simulation, memoised. */
function chestHuntArmoryPerHunt(game, save) {
  return memo(save, 'chestHuntArmory', () => {
    const setup = chestHuntSetup(game, save);
    if (!(setup.armory > 0)) return 0;
    return evaluateChestHunt(setup, { runs: 20000 }).recommended.armoryItems;
  });
}

/** Probability that an item of one base is Excellent with ALL its options: (1 / pool) x E x O^k. */
export const perfectItemChance = (poolSize, excellentPercent, optionPercent, options) => (1 / Math.max(1, poolSize)) * clamp(excellentPercent, 0, 100) / 100 * (clamp(optionPercent, 0, 100) / 100) ** options;

/** Divinity Points for the upgrade from level L to L + 1, and the materials it needs (PopupSmithy.SelectItem 0x52e820). [D] */
export function armoryUpgradeStep(level, rules = ARMORY_ROLL) {
  return { toLevel: level + 1, divinityPoints: rules.upgradeCostBase + rules.upgradeCostStep * level,
    materials: [...(level >= 6 ? ['4 Spirit Boost'] : []), ...(level >= 9 ? ['4 Dragon Scale'] : []), ...(level >= 12 ? ['3 Simurgh Feather'] : [])] };
}

/**
 * The general rulebook of armory drops for this player: which activity or craft yields which equipment, his chest
 * chance per activity, the roll of one item and the odds of a perfect item per base.
 * ("What should I hunt for my loadouts" is the Armory screen: engine/armoryPlan.js.)
 * @param {object} game  @param {object} save
 */
export function dropGuide(game, save) {
  return memo(save, 'drops', () => {
    const c = context(game, save), St = c.derived.stats ?? {}, wm = sceneOf(game, 'WeaponsManager');
    const E = num(St.armoryExcellentChance, num(wm.excellentChance, ARMORY_ROLL.excellentChance)), O = num(St.armoryOptionChance, num(wm.optionChance, ARMORY_ROLL.optionChance));
    const skillChance = num(wm.skillChance, ARMORY_ROLL.skillChance), maxLevel = num(wm.maxRandomLevel, ARMORY_ROLL.maxRandomLevel);
    const minLevel = Math.min(maxLevel, Math.round(c.effect('benefit_increase_armory_items_minimum_levels').reduce((s, x) => s + x.value, 0)));
    const pool = refs => (refs ?? []).map(r => game.get(r)).filter(Boolean);
    const lrw = c.divinity('Long Range Weapons'), armoryBuilt = c.craft('Armory'), setup = chestHuntSetup(game, save), board = chestHuntBoard(setup);
    const bm = sceneOf(game, 'BonusMapController'), ch = sceneOf(game, 'ChestHuntManager'), ah = sceneOf(game, 'AscendingHeightsController'), gr = sceneOf(game, 'ODMGearMapController');
    const M = c.derived.minigames ?? {}, sources = [];
    const add = (id, activity, items, o) => {
      if (!items.length) return;
      const eq = game.get(items[0].forEquipment);
      sources.push({ id, activity, equipment: eq ? game.label(eq) : '?', pool: items.map(i => ({ id: i.id, name: game.label(i) })), poolSize: items.length, conf: 'D', active: true, ...o });
    };
    add('bonusStage', 'Bonus Stage end chest', pool(bm.itemDrops), { kind: 'activity', chance: num(St.bonusStageArmoryChance, 0), per: 'completed Bonus Stage', active: !lrw,
      note: lrw ? 'Replaced by bows while the dark divinity Long Range Weapons is active.' : `Stage tier adds 0 / 2 / 4 points (Bonus Stage 1 / 2 / 3); you play Bonus Stage ${M.bonusStage?.stage ?? '?'}. The tier never changes which items drop. The very first item ever is guaranteed.` });
    add('bonusStageBows', 'Bonus Stage end chest with the dark divinity Long Range Weapons', pool(bm.longRangeWeaponDrops), { kind: 'activity', chance: num(St.bonusStageArmoryChance, 0), per: 'completed Bonus Stage', active: lrw,
      note: lrw ? 'Active: the chest rolls bows instead of swords.' : `Needs Long Range Weapons (${c.obj('Divinity', 'Long Range Weapons')?.cost ?? 500} Divinity Points allocated). It replaces the sword drops, it does not add to them. Bows have no other source.` });
    add('chestHunt', 'Chest Hunt armory chest', pool(ch.itemDrops), { kind: 'activity', chance: setup.armory, per: 'random chest of the board', active: setup.armory > 0,
      perRun: board.atLeastOneArmoryChest, note: setup.armory > 0 ? `Per chest, not per hunt: ${board.randomChests} random chests on your board, so ${(board.atLeastOneArmoryChest * 100).toFixed(1)}% of your boards hold at least one, and you still have to open it before a mimic ends the hunt. Opened under x2 Next Pick it rolls 2 items.` : 'Needs the ascension node Chest In a Chest; without it the chance is 0 whatever else you own.' });
    add('ascendingHeights', 'Ascending Heights finish chest', pool(ah.itemDrops), { kind: 'activity', chance: num(St.ascendingHeightsArmoryChance, 20), per: 'finished climb', active: !!M.ascendingHeights?.unlocked,
      note: M.ascendingHeights?.unlocked === false ? 'Ascending Heights does not spawn for you right now (not unlocked, or its Extinction dark divinity is active).' : 'Base 20; +25 with the dark divinity Higher Altitudes.' });
    add('grappleRun', 'Grapple Run finish', pool(gr.itemDrops), { kind: 'activity', chance: num(St.grappleRunArmoryChance, 20), per: 'finished run', active: !!M.grappleRun?.unlocked,
      note: M.grappleRun?.unlocked === false ? 'Grapple Run does not spawn for you right now (not unlocked, or the dark divinity Soul Grapple Cape Extinction is active).' : 'Base 20; +20 with the dark divinity Grapple Run Sprint.' });
    const bossDivs = c.effect('benefit_unlock_boss_fight_special_random_box');
    for (const b of game.all('BossMap')) {
      const items = pool(b.itemsDrop);
      if (!items.length) continue;
      const div = game.all('Divinity').find(d => d.newBenefit?.map?.id === b.id), on = !!div && bossDivs.some(x => x.map?.id === b.id), best = num(fields(save.text(b.id))[1], null);
      add(`boss:${b.id}`, `Boss kill: ${b.m_Name}`, items, { kind: 'boss', chance: 100, per: 'kill', active: on, forcedExcellentSeconds: b.maxTimeToStar ?? null, bestTime: best,
        forcedExcellentNow: best != null && b.maxTimeToStar != null ? best <= b.maxTimeToStar : null,
        note: `Always drops. Excellent is forced when the kill takes ${b.maxTimeToStar} s or less${best != null ? ` (your best: ${best.toFixed(1)} s)` : ''}. Reached through a Special Random Box (50%) while the dark divinity ${div ? game.label(div) : b.m_Name} is active${div ? ` (${div.cost} Divinity Points allocated)` : ''}${on ? ': active now' : ''}.` });
    }
    for (const t of game.all('TemporaryCraftableItem')) {
      const box = t.lootBoxOpen ? game.all('LootBox').find(l => l.m_Name === t.lootBoxOpen.name) : null, items = pool(box?.chestDrops);
      if (!items.length) continue;
      add(`craft:${t.id}`, `Craft "${game.label(t)}"`, items, { kind: 'craft', chance: 100, per: 'craft', recipe: (t.requirements ?? []).map(r => ({ name: r.material?.name ?? '?', amount: r.amount ?? 1 })),
        note: 'One chest, one item. The craft needs free armory space.' });
    }
    // Chest Hunt: armory items per hunt = armory chests actually opened (a short simulation of the recommended order)
    const chSource = sources.find(s => s.id === 'chestHunt');
    if (chSource && setup.armory > 0) chSource.itemsPerRun = chestHuntArmoryPerHunt(game, save);
    const where = new Map();
    for (const s of sources) for (const i of s.pool) where.set(i.id, s);
    const pExcellent = E / 100, pOption = O / 100;
    const bases = game.all('WeaponItem').map(w => {
      const src = where.get(w.id), k = (w.possibleOptions ?? []).length, skills = (w.possibleSkills ?? []).length, eq = game.get(w.forEquipment);
      const forced = src?.kind === 'boss' && src.forcedExcellentNow === true;         // a fast boss kill forces Excellent
      const perfect = perfectItemChance(src?.poolSize ?? 3, forced ? 100 : E, O, k), chance = src ? src.itemsPerRun ?? src.chance / 100 : 0;
      return { id: w.id, name: game.label(w), equipment: eq ? game.label(eq) : '?', source: src?.activity ?? 'no source found', sourceId: src?.id ?? null, sourceActive: !!src?.active, options: k, skills,
        skillChance: skills ? skillChance / 100 / skills : null, forcedExcellent: forced, runUnit: src?.id === 'chestHunt' ? 'hunt' : src?.per ?? null, perfect, perfectOneIn: perfect > 0 ? 1 / perfect : Infinity, excellentAny: pExcellent / (src?.poolSize ?? 3),
        runsPerPerfect: perfect > 0 && chance > 0 ? 1 / (perfect * chance) : Infinity, levelRequirement: w.levelRequirement ?? null, levelRequirementPerLevel: w.levelRequirementIncreasePerLevel ?? null };
    }).sort((a, b) => a.equipment.localeCompare(b.equipment) || a.name.localeCompare(b.name));
    const extra = c.effect('benefit_increase_armory_slots'), slots = num(wm.maxSlots, ARMORY_ROLL.maxSlots) + extra.reduce((s, x) => s + x.value, 0);
    let inBag = null;
    try { inBag = ARMORY.resolveArmory(game, save).items.filter(i => !i.equipped && !i.isKeyItem).length; } catch { inBag = null; }
    const levels = maxLevel - minLevel + 1;
    return {
      armoryBuilt, sources, bases,
      roll: { excellent: E, option: O, baseExcellent: num(wm.excellentChance, ARMORY_ROLL.excellentChance), baseOption: num(wm.optionChance, ARMORY_ROLL.optionChance), skillChance, minLevel, maxLevel, levelChance: 1 / levels,
        excellentSources: (c.terms['armory.excellentChance']?.sources ?? []).map(s => ({ name: s.name, value: s.value })), optionSources: (c.terms['armory.optionChance']?.sources ?? []).map(s => ({ name: s.name, value: s.value })),
        optionCount: [2, 3, 4, 5].map(k => ({ options: k, all: pOption ** k, none: (1 - pOption) ** k })),
        example: { options: 3, perfect: perfectItemChance(3, E, O, 3), excellentOneOption: perfectItemChance(3, E, O, 1), excellentAny: pExcellent / 3 } },
      slots: { total: slots, base: num(wm.maxSlots, ARMORY_ROLL.maxSlots), extra: extra.map(x => ({ name: x.name, value: x.value })), inBag, free: inBag != null ? Math.max(0, slots - inBag) : null },
      upgradeSteps: Array.from({ length: 20 }, (_, l) => armoryUpgradeStep(l, { upgradeCostBase: num(wm.divinitiesUpgradeCost, ARMORY_ROLL.upgradeCostBase), upgradeCostStep: num(wm.divinitiesCostIncrementPerLevel, ARMORY_ROLL.upgradeCostStep) })),
      found: save.num('Weapons Found', 0), broken: save.num('Weapons Broken', 0),
      rules: DROP_FACTS,
    };
  });
}

const DROP_FACTS = Object.freeze([
  fact('D', 'The base is decided by where the item comes from. Every source has its own fixed pool: one equipment type, three bases (or one ring), picked uniformly. Nothing else matters: not the dimension, not the Bonus Stage tier, not what you own.'),
  fact('D', 'Options cannot be targeted. Each possible option of the base gets its own roll with the same chance (18% + your bonus). No cap, no minimum, no pity.'),
  fact('D', 'Excellent is one more independent roll (3% + your bonus). Bonuses ADD percentage points to 3 and 18; they do not multiply them.'),
  fact('D', 'The level is uniform from your minimum level to +4, both included. It does not matter in the long run: levels can be bought.'),
  fact('D', 'Skills: bows get one of three shots with 25% each (25% none); spellbooks get Fire Wisp 75% of the time. No bonus changes this.'),
  fact('D', 'Perfect item: P = (1 / pool size) x Excellent chance x (option chance ^ number of options). The option chance enters with a power, so option bonuses (Talisman of Luck, Polar Necklace, Shiny Crystal Ball, Ring of Fortune) are the cheapest lever.'),
  fact('D', 'Normal items have NO maximum upgrade level in the code. +15 is only the last visual tier. The limits are the price (80 + 20 x level Divinity Points, plus materials from +7) and the equipment level the item needs (base + 50 per item level for most bases).'),
  fact('D', 'An item only gives its bonuses while your equipment level meets its requirement. A +15 sword needs Sword level 950.'),
  fact('D', 'A full armory loses items silently. Bonus Stage, Ascending Heights and Grapple Run do not even roll when no slot is free; Chest Hunt and boss items are rolled and then lost at hand-over. Equipped items do not use a slot.'),
  fact('D', 'A Ring of Luck inside the Bonus Stage / Chest Hunt loadouts counts for the chest chance and for the Excellent and option rolls of those drops: the loadout is equipped before the board is built and taken off after the chest is opened.'),
  fact('D', 'Breaking an item gives 4 Scrap (6 if Excellent) and a few Divinity Points up to level +6; from +7 it returns Divinity Points only with the node Dismantler (the price of every step from +7 upwards). The first six steps (780 Divinity Points) never come back.'),
  fact('D', 'Kishar Axe quirk: options are saved by effect type only, and this axe has two options of the same type. An axe that rolled only "Dark souls +0.4" is reloaded as "Electric souls +0.2" after the next game start (read from code, not tried in game).'),
]);

// ───────────────────────────── 6. Offline ─────────────────────────────

/**
 * Offline progress for this player: seconds per kill, which enemies of each dimension he kills fully (sword + bow
 * damage against HP), and the best dimension to park in. Numbers come from income.js (expectedOfflineSoulsPerSecond /
 * expectedOfflineCoinsPerSecond), evaluated with the Idle loadout when one is set to auto-equip.
 * @param {object} game  @param {object} save
 */
export function offlineGuide(game, save) {
  return memo(save, 'offline', () => {
    const c = context(game, save), priced = modelWithLoadout(game, save, 'Idle Loadout'), model = priced.model, D = model.derived, O = D.offline ?? {}, St = D.stats ?? {}, T = model.terms;
    const souls = INC.expectedOfflineSoulsPerSecond(model, { dimension: 'best' });
    const killInterval = num(O.killInterval, OFFLINE_RULES.baseKillSeconds), sword = num(D.swordDamage, 0), bowSmall = num(St.bowDamageSmall, 0), bowGiants = num(St.bowDamageGiants, 0);
    const critMean = e => (e.cantCrit ? 1 : 1 - D.critChance + D.critChance * D.critMultiplier);
    const sp = s => (typeof INC.slayerPointsFromSouls === 'function' ? INC.slayerPointsFromSouls(D.totalSP ?? 0, D.unclaimedSP ?? 0, s) : null);
    let portal = null;
    try { portal = portalForecast(game, save); } catch { portal = null; }
    const coinsOf = id => { try { return INC.expectedOfflineCoinsPerSecond(model, { dimension: id }); } catch { return null; } };
    const rows = (souls.byDimension ?? []).map(r => {
      const d = model.dimensions.find(x => x.id === r.dimension), g = r.giantShare ?? 0;
      const list = [...(d?.enemies ?? []).map(e => ({ e, killShare: d.enemies.length ? (1 - g) / d.enemies.length : 0 })), ...(d?.giant?.unlocked && g > 0 ? [{ e: d.giant, killShare: g }] : [])];
      const enemies = list.map(({ e, killShare }) => {
        const damage = sword + (e.giant ? bowGiants : bowSmall), blocked = !!e.spiritual && !D.flags?.enchantedArrows, share = blocked ? 0 : Math.min(1, damage / Math.max(1, e.hp));
        const typeFactor = e.type ? termFactor(T[`souls.enemyType.${e.type}`]) : 1, ownFactor = termFactor(T[`souls.enemy.${e.baseId}`]);
        const worth = e.souls * critMean(e) * (e.giant ? num(D.giants, 1) : 1) * typeFactor * ownFactor;
        return { name: e.name, giant: !!e.giant, hp: e.hp, damage, share, full: share >= 1, blocked, spiritual: !!e.spiritual, baseSouls: e.souls, element: e.type, typeFactor, ownFactor, killShare, weight: worth * share * killShare, lost: worth * (1 - share) * killShare };
      });
      const total = enemies.reduce((s, x) => s + x.weight, 0), lost = enemies.reduce((s, x) => s + x.lost, 0);
      for (const x of enemies) x.soulsShare = total > 0 ? x.weight / total : 0;
      const step = portal?.upcoming?.find(u => u.id === r.dimension)?.step ?? null;
      return { id: r.dimension, name: r.name, current: !!r.current, soulsPerSecond: r.perSecond, soulsPerHour: r.perSecond * 3600, slayerPointsPerHour: sp(r.perSecond * 3600), soulsPerKill: r.soulsPerKill,
        locationFactor: termFactor(T[`souls.location.${r.dimension}`]), meanEnemyWorth: total, lostToDamage: total + lost > 0 ? lost / (total + lost) : 0,
        fullKills: enemies.filter(x => x.full).length, partial: enemies.filter(x => !x.full && !x.blocked).length, blockedEnemies: enemies.filter(x => x.blocked).length, enemies,
        coinsPerSecond: coinsOf(r.dimension)?.perSecond ?? null, portalStep: step, inNextCycle: step == null && !r.current };
    }).sort((a, b) => b.soulsPerSecond - a.soulsPerSecond);
    const best = rows[0] ?? null, current = rows.find(r => r.current) ?? null;
    for (const r of rows) r.relative = best && best.soulsPerSecond > 0 ? r.soulsPerSecond / best.soulsPerSecond : 0;
    const bestCoins = rows.reduce((a, r) => (!a || (r.coinsPerSecond ?? 0) > (a.coinsPerSecond ?? 0) ? r : a), null);
    const adSources = c.effect('benefit_increase_offline_sp_ad_bonus'), adFactor = adSources.reduce((f, x) => f * (1 + x.value / 100), 1);
    const reasons = [];
    if (best) {
      const ref = current && current.id !== best.id ? current : rows[1] ?? null, vs = ref ? ` (${ref.name}: ` : '';
      reasons.push(fact('G', `Location Souls Bonus x${best.locationFactor.toFixed(2)}${ref ? `${vs}x${ref.locationFactor.toFixed(2)})` : ''}. The location bonus of the dimension you are parked in is part of the offline souls.`));
      reasons.push(fact('G', `Its enemies are worth more per offline kill: ${fmtShort(best.meanEnemyWorth)} base souls on average after criticals, element and Specialist bonuses and the damage gate${ref ? `${vs}${fmtShort(ref.meanEnemyWorth)})` : ''}.`));
      const weak = best.enemies.filter(x => !x.full).map(x => x.name);
      reasons.push(fact('D', weak.length === 0 ? 'You kill every enemy there fully: your sword + bow damage is at least their HP.' : `Only ${(best.lostToDamage * 100).toFixed(0)}% of its souls are lost to the damage gate (${weak.join(', ')} not killed fully).`));
    }
    return {
      basis: priced.basis, loadoutName: priced.loadoutName,
      killInterval, killsPerHour: killInterval > 0 ? 3600 / killInterval : 0, giantShare: num(O.giantChance, 0),
      killSources: (T['offline.killInterval']?.sources ?? []).map(s => ({ name: s.name, value: s.value })),
      damage: { sword, bowSmall, bowGiants, small: sword + bowSmall, giants: sword + bowGiants },
      factors: { souls: num(O.soulsFactor, 1), cps: num(O.cpsFactor, 1), statsSoulsPercent: (num(O.soulsFactor, 1) - 1) * 100, statsCpsPercent: (num(O.cpsFactor, 1) - 1) * 100 },
      dimensions: rows, best, current, gain: best && current && current.soulsPerSecond > 0 ? best.soulsPerSecond / current.soulsPerSecond : null,
      coins: { best: best ? coinsOf(best.id) : null, current: current ? coinsOf(current.id) : null, bestDimension: bestCoins ? { id: bestCoins.id, name: bestCoins.name, perSecond: bestCoins.coinsPerSecond } : null },
      reasons, canChoosePortal: !!portal?.canChoose,
      double: { coinsOnly: true, slayerPointBonus: adFactor - 1, sources: adSources.map(x => ({ name: x.name, value: x.value })), minSeconds: OFFLINE_RULES.doubleOfferSeconds, timesUsed: save.num('Offline Earnings Doubled', 0) },
      temporalRune: { hours: OFFLINE_RULES.temporalRuneHours, soulsNow: current ? current.soulsPerSecond * OFFLINE_RULES.temporalRuneHours * 3600 : null },
      enchantedArrows: !!D.flags?.enchantedArrows, idleKills: save.num('Enemies Slayed While Idle', 0),
      rules: OFFLINE_FACTS, counts: OFFLINE_COUNTS, confidence: 'G',
    };
  });
}
const fmtShort = n => (n >= 1000 ? Math.round(n).toLocaleString('en-US') : n >= 10 ? n.toFixed(1) : n.toFixed(2));

/** Which multipliers count while the game is closed. */
const OFFLINE_COUNTS = Object.freeze([
  { name: 'Base souls of the enemy (its current evolution)', counts: true, conf: 'D' },
  { name: 'Criticals, as an exact share of the kills (chance capped at 100%)', counts: true, conf: 'D' },
  { name: 'Giant souls bonus (for the Giant share of the kills)', counts: true, conf: 'D' },
  { name: 'Element souls ("+% souls from Fire / Ice / Electric / Dark enemies")', counts: true, conf: 'D' },
  { name: 'The enemy\'s own bonuses (Specialist upgrades)', counts: true, conf: 'D' },
  { name: '"Game closed Souls Bonus" (every offline-souls source, multiplied)', counts: true, conf: 'D' },
  { name: 'The global souls multiplier: Soul Reaper, the souls list, the Location Souls Bonus of the dimension', counts: true, conf: 'D' },
  { name: 'A Souls Bonus event that was still running when you left (until it runs out)', counts: true, conf: 'D' },
  { name: 'Sword + bow DAMAGE, through the damage gate', counts: true, conf: 'D' },
  { name: '"In-game" slay souls (Ultra Instinct and the like)', counts: false, conf: 'D' },
  { name: 'Boost Kill', counts: false, conf: 'D' },
  { name: 'Wind Dash souls', counts: false, conf: 'D' },
  { name: 'Bow souls (Wind Waker, Dark Projectiles ...)', counts: false, conf: 'D' },
  { name: 'Rage Mode souls', counts: false, conf: 'D' },
  { name: 'Shiny enemies (x5): offline shinies only count for the shiny quest', counts: false, conf: 'D' },
]);

const OFFLINE_FACTS = Object.freeze([
  fact('D', 'One kill every 30 s x PRODUCT(1 - v / 100) over your "offline slay speed" sources. The texts say "+v% more quickly", but each source shortens the interval by v% and the sources multiply.'),
  fact('D', 'The kills go to the enemies of the dimension you are in (current evolution of each). A fixed share, your Giant Slay Chance, goes to the Giant; the rest is split EVENLY over the small enemies. No randomness.'),
  fact('D', 'Damage gate: the kills of each enemy are scaled by min(1, (sword damage + bow damage) / enemy HP). Below an enemy\'s HP you get proportionally fewer kills of it, and that share is simply lost.'),
  fact('D', 'An enemy flagged "spiritual" only counts with the node Enchanted Arrows; without it its share of the kills is lost, not redistributed.'),
  fact('D', 'No time cap exists in the code: offline time = now - last played - time spent in ads, with no upper limit. The clock is the game\'s online time, so changing the PC clock does nothing.'),
  fact('D', 'One exception: if you were away 200 s or less while a random event or a timed crafted item was running, nothing is paid for that gap.'),
  fact('D', 'Coins: (CpS x time + coins from the kills) x your "Game closed CpS Bonus".'),
  fact('D', 'The Stats numbers are products shown as percentages: "Game closed Souls Bonus 682,159%" means a factor of 6,822.59.'),
  fact('D', 'With the node Armory Loadouts and an auto-equipped Idle loadout, the game equips it before computing the rewards and reverts afterwards: offline uses the Idle loadout, not what you wore.'),
  fact('D', '"Double" is offered only after more than 600 s away and only if coins were earned. It pays the offline COINS a second time. Souls are not doubled. With "offline Slayer Points ad bonus" sources (Book of Efficiency nodes, Book of Optimization, Devil\'s Trident) it also pays that percentage of the offline Slayer Points.'),
  fact('D', 'Offline kills count for bestiary mastery and kill quests, and drop materials with your Offline Drop chance (needs Bag or Magic Bag).'),
  fact('D', 'Temporal Rune (crafted): the same calculation for 12 hours at once, but running events and timed items are ignored and no timers move.'),
  fact('D', 'Elemental Locks pin the evolution stage offline too: Ice-Lock makes the Wraith worth 3 souls instead of 30.'),
  fact('G', 'Every enemy\'s kills are rounded down separately, so very short absences lose fractions. The numbers here are per hour, without that rounding.'),
]);

// ───────────────────────────── 7. the token minigames ─────────────────────────────

/**
 * Grapple Run payout multiplier for a finish time (GrappleRunTokens.Continuous / Target) [D]. The dark divinity
 * Grapple Run Sprint shortens the limit by 30 s but credits those seconds, so the multiplier for a finish time is
 * the same with and without it.
 * @param {number} finishSeconds  @param {typeof GRAPPLE_RUN} [g]
 */
export function grappleRunMultiplier(finishSeconds, g = GRAPPLE_RUN) {
  if (!(finishSeconds >= 0) || finishSeconds > g.timeToFinish) return 1;                      // not finished: collected tokens at x1, no chest
  const share = clamp((g.timeToFinish - finishSeconds) / g.timeToFinish, 0, 1), t = clamp(share / g.topTargetAt, 0, 1);
  const reached = g.lo + (g.hi - g.lo) * (Math.exp(g.curve * t) - 1) / (Math.exp(g.curve) - 1);
  let m = g.targets[0];
  for (const target of g.targets) if (reached + 1e-6 >= target) m = target;
  return m;
}
/** The slowest finish time that still reaches each multiplier target. */
export function grappleRunThresholds(g = GRAPPLE_RUN) {
  return g.targets.map(target => {
    const x = (target - g.lo) / (g.hi - g.lo) * (Math.exp(g.curve) - 1), t = Math.log(1 + x) / g.curve;
    return { multiplier: target, finishWithin: g.timeToFinish * (1 - t * g.topTargetAt) };
  });
}

/**
 * Ascending Heights and Grapple Run in tokens, priced for this player (each with its own auto loadout), next to a
 * Chest Hunt. Bonus Stage pays no tokens: ordinary coins and kills for the seconds of each finished section.
 * @param {object} game  @param {object} save
 */
export function minigameGuide(game, save) {
  return memo(save, 'minigames', () => {
    const c = context(game, save), M = c.derived.minigames ?? {}, D = c.derived;
    const sp = s => (typeof INC.slayerPointsFromSouls === 'function' ? INC.slayerPointsFromSouls(D.totalSP ?? 0, D.unclaimedSP ?? 0, s) : null);
    const price = type => { const p = modelWithLoadout(game, save, type), T = p.model.derived.tokens ?? {}; return { basis: p.basis, loadoutName: p.loadoutName, coinToken: num(T.coinToken, 0), soulTokenSouls: num(T.soulTokenSouls, 0) }; };
    const pay = (p, coinTokens, soulTokens) => ({ coinTokens, soulTokens, coins: coinTokens * p.coinToken, souls: soulTokens * p.soulTokenSouls, slayerPoints: sp(soulTokens * p.soulTokenSouls) });
    // Ascending Heights
    const A = ASCENDING_HEIGHTS, ahP = price('Ascending Heights Loadout'), bonus = num(M.ascendingHeights?.bonus, 1), climbs = num(M.ascendingHeights?.climbs, 1);
    const ahCoin = mean(A.coinUnits) * A.coinUnits.factor / A.coinUnitsPerToken, ahSoul = mean(A.soulUnits) / A.soulUnitsPerToken;
    const interval = mean(MINIGAME_ITEM_INTERVAL), ahOn = !!M.ascendingHeights?.unlocked, grOn = !!M.grappleRun?.unlocked;
    // Grapple Run
    const G = GRAPPLE_RUN, grP = price('Grapple Run Loadout'), sprint = c.divinity('Grapple Run Sprint');
    const chestCoin = mean(G.chestCoinTokens) * G.coinTokensPerPickup, chestSoul = mean(G.chestSoulTokens);
    const best = num(fields(save.text('grapplerun'))[1], null);
    const runAt = m => pay(grP, (G.trackCoinTokens + chestCoin) * m, (G.trackSoulTokens + chestSoul) * m);
    return {
      itemTimer: { min: MINIGAME_ITEM_INTERVAL.min, max: MINIGAME_ITEM_INTERVAL.max, mean: interval, both: ahOn && grOn, perHour: ahOn || grOn ? 3600 / interval : 0,
        ascendingHeights: ahOn, grappleRun: grOn, bootsExtinct: c.divinity('Soul Climbing Boots Extinction'), capeExtinct: c.divinity('Soul Grapple Cape Extinction') },
      ascendingHeights: { unlocked: ahOn, price: ahP, bonus, climbs, higherAltitudes: c.divinity('Higher Altitudes'), perClimb: pay(ahP, ahCoin * bonus * climbs, ahSoul * bonus * climbs),
        baseTokens: { coin: { min: A.coinUnits.min * A.coinUnits.factor / A.coinUnitsPerToken, max: A.coinUnits.max * A.coinUnits.factor / A.coinUnitsPerToken }, soul: { min: A.soulUnits.min / A.soulUnitsPerToken, max: A.soulUnits.max / A.soulUnitsPerToken } },
        completions: num(fields(save.text('ah_1'))[0], 0) },
      grappleRun: { unlocked: grOn, price: grP, sprint, timeLimit: G.timeToFinish - (sprint ? 30 : 0), thresholds: grappleRunThresholds(), bestTime: best, bestMultiplier: best != null ? grappleRunMultiplier(best) : null,
        tokens: { track: { coin: G.trackCoinTokens, soul: G.trackSoulTokens }, chest: { coin: chestCoin, soul: chestSoul } }, atBest: best != null ? runAt(grappleRunMultiplier(best)) : null, at300: runAt(300), at100: runAt(100), at10: runAt(10),
        completions: num(fields(save.text('grapplerun'))[0], 0) },
      bonusStage: { stage: M.bonusStage?.stage ?? null, rewards: num(M.bonusStage?.rewards, 1), hardMode: c.divinity('Hard Mode'), completed: save.num('Bonus Stage Completed', 0) },
      rules: MINIGAME_FACTS,
    };
  });
}

const MINIGAME_FACTS = Object.freeze([
  fact('D', 'Everything big is paid in tokens. Chest Hunt, Grapple Run and Ascending Heights all use the same coin token (5 x Frozen Coins value) and soul token (the souls of two "Frozen Souls").'),
  fact('D', 'Grapple Run: tokens picked up on the way (a coin pick-up = 12 coin tokens, a soul pick-up = 1 soul token) plus a finish chest (120 to 240 coin tokens, 10 to 20 soul tokens), ALL multiplied by x10 to x300 depending only on how fast you finish.'),
  fact('D', 'Finishing 20 seconds faster is worth more than every token on the track. A lost run still pays the collected tokens at x1, without the chest. Falling off costs 6 s.'),
  fact('G', 'A clean fast run holds roughly 490 coin tokens and 41 soul tokens on the track (blocked positions were not followed, so this is an upper estimate).'),
  fact('D', 'Grapple Run Sprint only shortens the limit to 120 s and adds 20 points of armory chance. The multiplier for a given finish time is unchanged.'),
  fact('D', 'Ascending Heights finish chest: 100,000 to 120,000 coin tokens and 400 to 500 soul tokens per climb, times (1 + the SUM of your "Ascending Heights coins and souls" bonuses). Higher Altitudes doubles the climb and the chest. A failed climb pays nothing.'),
  fact('D', '"Ascending Heights coins and souls" bonuses (Crystal Ring, Frozen Jar, Amauti ...) also multiply every token of Chest Hunt and Grapple Run, and count twice in the Ascending Heights chest.'),
  fact('D', 'Each minigame is priced with its own auto loadout, which stays on until after the payout. The Stats screen shows token values for the loadout you wear at that moment.'),
  fact('D', 'Souls of Grapple Run and Ascending Heights arrive as one lump with the full souls multiplier and are converted at the rising price of a Slayer Point; Chest Hunt pays Slayer Points linearly at a rate fixed at the first soul chest.'),
  fact('D', 'Bonus Stage pays no tokens: a finished section opens a reward zone where coins and enemies rain for the section\'s seconds (x your Bonus Stage rewards, x1.4 with Hard Mode). The spawn loop is frame based: a higher frame rate gives slightly more.'),
  fact('D', 'The minigame item comes every 180 to 600 s of runner time. With both minigames available it is 50 / 50; the two "Extinction" dark divinities force every item to be the other minigame.'),
]);

// ───────────────────────────── 8. wiki vs the game ─────────────────────────────

const WIKI_CORRECTIONS = Object.freeze([
  { topic: 'Chest Hunt', claim: 'Mimic positions follow a pattern; some chests are safer.', rule: 'Positions are uniform, independent and fixed when the hunt starts. The only reliable knowledge is the chest marked by the Saver Locator.', conf: 'D' },
  { topic: 'Chest Hunt', claim: 'Multipliers multiply each other.', rule: 'Chest multipliers add (x5 and x7 give x12). Only the perfect chest (x2 / x3 / x4) multiplies.', conf: 'D' },
  { topic: 'Chest Hunt', claim: 'Find the multipliers first.', rule: 'Irrelevant: the total multiplier is applied to the whole hunt at the end. Only x2 Next Pick and the Increaser depend on order.', conf: 'D' },
  { topic: 'Chest Hunt', claim: 'Always open the Saver first.', rule: 'Only right without Crystal Savers. With Crystal Saver the Saver belongs on pick 2, with Reinforced as well on pick 3.', conf: 'D' },
  { topic: 'Chest Hunt', claim: 'The armory chest chance is per Chest Hunt.', rule: 'It is rolled per random chest of the board, and it is 0 without Chest In a Chest.', conf: 'D' },
  { topic: 'Chest Hunt', claim: 'Chest Hunt pays seconds of CpS or a percentage of souls.', rule: 'That was before 7.4. The code pays tokens: a coin token is 5 x the Frozen Coins value, a soul token a fixed number of Slayer Points per hunt.', conf: 'D' },
  { topic: 'Chest Hunt', claim: 'x2 x2 is an upgrade.', rule: 'The second x2 chest replaces a reward chest and the Saver can no longer be doubled: on a full board it lowers the mean payout by about 4%.', conf: 'D' },
  { topic: 'Armory', claim: 'Armory items max out at +15.', rule: 'Normal items have no level cap in 7.4.4 code; +15 is the last visual tier. Price and equipment level are the real limits.', conf: 'D' },
  { topic: 'Armory', claim: 'A higher Bonus Stage gives better items.', rule: 'The tier adds 0 / 2 / 4 points to the chest chance. It never changes which items drop or their quality.', conf: 'D' },
  { topic: 'Armory', claim: 'Excellent and option bonuses multiply the base chance.', rule: 'They add percentage points to 3 and 18.', conf: 'D' },
  { topic: 'Armory', claim: 'Long Range Weapons adds bow drops.', rule: 'It replaces the sword drops of the Bonus Stage chest with bows. Bows have no other source.', conf: 'D' },
  { topic: 'Armory', claim: 'A higher minimum level means better levels overall.', rule: 'Hades Helm only removes +0 from the level roll; the maximum random level stays +4.', conf: 'D' },
  { topic: 'Minigames', claim: 'Grapple Run rewards depend on how many tokens you grab.', rule: 'Only partly: the finish-time multiplier (x10 to x300) outweighs the tokens.', conf: 'D' },
  { topic: 'Minigames', claim: 'Ascending Heights bonuses only matter in Ascending Heights.', rule: 'They are part of the Frozen Coins / Frozen Souls value and so multiply Chest Hunt and Grapple Run tokens too.', conf: 'D' },
  { topic: 'Minigames', claim: 'Minigame rewards use your normal gear.', rule: 'They use the minigame\'s auto loadout, which stays on until after the payout.', conf: 'D' },
  { topic: 'Minigames', claim: 'Bonus Stage reward seconds are a fixed number of coins.', rule: 'The spawn loop is frame-rate dependent.', conf: 'D' },
  { topic: 'Random Boxes', claim: 'Event chances are weights: chance / sum of chances.', rule: 'Shuffle plus independent rolls. With everything unlocked Lucky Coins is 56.7% (not 45.7%) and every other event is rarer than its weight (Souls Bonus 4.26%, not 5.48%).', conf: 'D' },
  { topic: 'Random Boxes', claim: 'Special Random Box chance is 5%.', rule: 'The roll is a whole number 0..99 compared with ">=", so 5% is really 6% (9% with Specialist), limited to one per 400 s.', conf: 'D' },
  { topic: 'Random Boxes', claim: 'Extreme Coins gives a share of your best coins ever.', rule: 'It uses the coin record of the current ascension only, so it is worth almost nothing right after an ascension.', conf: 'D' },
  { topic: 'Random Boxes', claim: 'Silver boxes last longer.', rule: 'Silver doubles and Golden triples the strength of the event. Durations are unchanged.', conf: 'D' },
  { topic: 'Portals', claim: 'The portal picks a random dimension.', rule: 'It is a shuffled bag saved in the save file: every dimension once per cycle, and the remaining order is fixed.', conf: 'D' },
  { topic: 'Offline', claim: 'Offline progress is capped (8 h, 12 h ...).', rule: 'No cap exists in the code path.', conf: 'D' },
  { topic: 'Offline', claim: '"+X% offline slay speed" adds up.', rule: 'Each source shortens the kill interval by X% and the sources multiply.', conf: 'D' },
  { topic: 'Offline', claim: 'Boost, bow, Wind Dash and shiny bonuses work offline.', rule: 'They do not. Criticals do, as an exact share; shinies give no extra souls.', conf: 'D' },
  { topic: 'Offline', claim: 'Doubling doubles everything.', rule: 'It doubles the coins only (plus a percentage of the offline Slayer Points if you own ad-bonus sources). Souls are not doubled.', conf: 'D' },
  { topic: 'Offline', claim: 'Damage does not matter offline.', rule: 'Kills of each enemy are scaled by (sword + bow damage) / HP, up to 1.', conf: 'D' },
  { topic: 'Divinities', claim: 'Dark divinities cost Divinity Points.', rule: 'Points are allocated, not spent. A dark divinity can be switched off again for free at any time; a normal one only through Reset Divinities (20 points lost for good).', conf: 'D' },
  { topic: 'Divinities', claim: 'Quick Slash increases attack speed.', rule: 'No stat changes. It removes the third hit of the Giant-fight combo, which is the strong one (2.25 x sword damage).', conf: 'G' },
  { topic: 'Divinities', claim: 'Golden Accuracy: +100% of your CpS per coin.', rule: 'The code doubles the pick-up value of a coin instead (and switches the magnet off).', conf: 'D' },
  { topic: 'Divinities', claim: 'Dark Projectiles: +60% souls with the bow.', rule: 'It is its own x1.6 factor on the bow list, which also multiplies soul tokens of the minigames. The price is the loss of all arrow-speed bonuses.', conf: 'D' },
  { topic: 'Divinities', claim: 'Elemental Locks change which enemies spawn.', rule: 'They only pin the evolution stage. Dark-Lock changes nothing once every evolution is bought.', conf: 'D' },
  { topic: 'Slayers Lounge', claim: 'The roulette can be predicted or timed.', rule: 'The result comes from the server; there is no seed and no local random call.', conf: 'D' },
  { topic: 'Slayers Lounge', claim: 'Two empty reels and then "0 + Jewels" was a near win.', rule: 'That display is staged and the following respin is forced to lose.', conf: 'D' },
  { topic: 'Numbers', claim: 'Big numbers are rounded.', rule: 'The mantissa is truncated to three significant digits, never rounded up: 1.2399 Qav shows as 1.23 Qav.', conf: 'D' },
  { topic: 'Stats screen', claim: 'The "every ~X" rows are measured.', rule: 'They are fixed means of the timers: 79 s / (1 + bonus) for boxes, 345 s for the Chest Hunt key, 390 s for the minigame item.', conf: 'D' },
]);

/**
 * Commonly repeated claims that the game code contradicts.
 * @returns {{topic:string, claim:string, rule:string, conf:'D'|'G'|'I'}[]}
 */
export const wikiCorrections = () => WIKI_CORRECTIONS.map(x => ({ ...x }));

/** The number suffixes of the game (AbbreviationUtility.ReloadSymbols): [{ exponent, symbol }], K = 1e3 ... Qqg = 1e135. [D] */
export function numberSuffixes(game) {
  const symbols = typeof INC.numberSymbols === 'function' ? INC.numberSymbols(game) : INC.NUMBER_SYMBOLS_FALLBACK ?? [];
  return symbols.map((symbol, i) => ({ exponent: 3 * i + 3, symbol }));
}
