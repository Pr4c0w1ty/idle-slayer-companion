// Divinities and Dark Divinities: what each one does to income, which set is best for a way of playing, and the plain
// answers ("is Quick Slash worth switching on?"). Pure ES module, no dependencies; runs in the browser and in Node.
//
// RULES OF THE SYSTEM (game code, research/reports/code_secrets.md section 4)
//   - Divinity Points are ALLOCATED, not spent: points left = pool - cost of everything active.
//   - A Dark Divinity can be switched off again for free. A normal one leaves only through "Reset Divinities", which
//     costs 20 Divinity Points for good and clears everything.
//   - At most one boss Dark Divinity and at most one Elemental Lock.
//   - An effect with a type is one more entry of that effect (lists multiply, scalars add); the others act through
//     code of their own (SPECIAL below).
//
// HOW A SET IS VALUED
//   The income model (engine/income.js) is evaluated again with exactly that set active. Nothing is approximated per
//   effect. Buckets: kills in active play, Rage, each minigame, coins, and the game closed (souls and coins). The
//   total uses an explicit profile (hours of active play and hours closed per day). Effects the model has no term for
//   (quality of life, the Bonus Stage, drop chances, bosses, minions) are LISTED as side effects, never given a number,
//   and never recommended for income.
//
// LIMITS: minigames and the closed game use their own auto loadouts in the game; the model prices everything with
// the loadout that is equipped in the save. Habits that a Divinity changes (bow use without arrow speed, pick-ups
// without the magnet) are assumptions with stated defaults (ASSUME).
import { divinities as divinityState } from '../state/progress.js';
import {
  buildIncomeModel, computeModel, resolveActivity, expectedSoulsPerSecond, expectedCoinsPerSecond, expectedOfflineSoulsPerSecond,
  expectedOfflineCoinsPerSecond, expectedMinigameIncome, EFFECT_RULES, STAT_RULES, effectKey,
} from './income.js';

/** Where an effect applies. */
export const SCOPES = Object.freeze(['activeKills', 'rage', 'bow', 'windDash', 'offline', 'coins', 'chestHunt', 'ascendingHeights', 'grappleRun', 'bonusStage', 'drops', 'minions', 'bosses', 'qualityOfLife']);
/** Income buckets of evaluateDivinitySet. */
export const BUCKETS = Object.freeze(['activeKills', 'rage', 'chestHunt', 'ascendingHeights', 'grappleRun', 'coins', 'offlineSouls', 'offlineCoins']);

/** Changes of the goal below this size (0.1%) are treated as no change: such a Divinity keeps its state and is not recommended. */
export const MIN_GAIN = 1e-3;

/** Assumptions about habits a Divinity changes. Every one can be overridden through opts.assume. */
export const ASSUME = Object.freeze({
  darkProjectilesBowKeep: null,     // share of bow kills kept without arrow speed; null = the pessimistic bound 1 / (1 + arrow speed / 100)
  goldenAccuracyPickupKeep: 0.5,    // share of pick-ups kept with the magnet off; 0.5 is the break-even of the x2 [guess]
  shortBurstDashGain: 0.65 / 0.38,  // Wind Dash uptime ratio: duration x0.65, cooldown x0.38 [code D]
});

/** Effect types (with a data effect): where they apply and whether the income model has the term. */
const KEY_INFO = {
  'benefit_increase_souls': { scopes: ['activeKills', 'rage', 'bow', 'windDash', 'offline', 'chestHunt', 'ascendingHeights', 'grappleRun'] },
  'benefit_increase_slay_soul_multiplier': { scopes: ['activeKills', 'rage', 'bow', 'windDash', 'chestHunt', 'ascendingHeights', 'grappleRun'], note: 'Not applied while the game is closed.' },
  'benefit_increase_bow_souls_bonus': { scopes: ['bow', 'chestHunt', 'ascendingHeights', 'grappleRun'], note: 'Bow kills and every minigame soul reward; not sword, Rage or offline kills.' },
  'benefit_increase_critical_gather_yield': { scopes: ['activeKills', 'rage', 'bow', 'windDash', 'offline', 'chestHunt', 'ascendingHeights', 'grappleRun'] },
  'benefit_increase_cps': { scopes: ['coins', 'offline', 'chestHunt', 'ascendingHeights', 'grappleRun'] },
  'benefit_increase_coin_value_by_cps': { scopes: ['coins', 'offline', 'chestHunt', 'ascendingHeights', 'grappleRun'] },
  'benefit_increase_coins_value_pick_up_only': { scopes: ['coins'] },
  'benefit_increase_idle_cps': { scopes: ['offline'] },
  'benefit_increase_idle_souls_bonus': { scopes: ['offline'] },
  'benefit_slay_while_idle_bonus': { scopes: ['offline'] },
  'benefit_increase_giants_spawn_rate': { scopes: ['activeKills'] },
  'benefit_decrease_boost_cd': { scopes: ['activeKills', 'windDash'], note: 'Through Boost Kill uptime and run speed.' },
  'benefit_decrease_random_box_coins_chances': { scopes: ['activeKills', 'rage', 'coins'], note: 'Fewer Lucky Coins events, more of the others.' },
  'benefit_increase_emerald_chance': { scopes: ['coins'] },
  'benefit_increase_sword_damage_modifier': { scopes: ['rage', 'offline'], status: 'partial', note: 'Modelled where damage decides a kill (Rage one-hit gate, offline kill share); faster Giant fights are not.' },
  'benefit_increase_bow_damage_small_enemies': { scopes: ['offline', 'bow'], status: 'partial', note: 'Modelled for the offline kill share; faster bow kills in play are not.' },
  'benefit_additional_chest_hunt_multiplier': { scopes: ['chestHunt'] },
  'benefit_increase_chest_hunt_souls_bonus': { scopes: ['chestHunt'] },
  'benefit_increase_bonus_stage_rewards': { scopes: ['bonusStage'], status: 'not modelled', note: 'Bonus Stage rewards are not in the income model.' },
  'benefit_increase_spirit_boost': { scopes: ['bonusStage'], status: 'not modelled', note: 'Spirit Boost chance in the Bonus Stage.' },
  'benefit_increase_special_random_box_chance': { scopes: ['bonusStage'], status: 'not modelled', note: 'More Special Random Boxes (Bonus Stages, bosses).' },
  'benefit_increase_drop_chance': { scopes: ['drops'], status: 'not modelled', note: 'Material drop chance of in-game kills (+percentage points); matters for crafting and the Armory, not for income.' },
  'benefit_minion_time_bonus': { scopes: ['minions'], status: 'not modelled', note: 'Shorter Minion missions; Minion rewards are not in the income model.' },
  'benefit_increase_minion_souls_bonus': { scopes: ['minions'], status: 'not modelled', note: 'Larger Minion mission rewards (Slayer Points); not in the income model.' },
  'benefit_increase_sword_damage_bosses': { scopes: ['bosses'], status: 'not modelled', note: 'Boss fights only.' },
  'benefit_decrease_arrows_spread': { scopes: ['bow', 'qualityOfLife'], status: 'not modelled', note: 'Tighter arrow spread (20 degrees x 0.5 / x 0.4): aim, not income.' },
  'benefit_unlock_boss_fight_special_random_box': { scopes: ['bosses', 'drops', 'bonusStage'], status: 'not modelled',
    note: 'Half of the Special Random Boxes lead to this boss instead of the Bonus Stage; a boss kill always drops an Armory item. Only one boss Dark Divinity can be active.' },
  'benefit_elemental_lock': { scopes: ['activeKills', 'rage', 'bow', 'windDash', 'offline'], status: 'modelled', note: 'Pins enemy chains to their form of this element: its "+% Souls from" lines apply, but the base souls and coins of those enemies are the lower ones of that form.' },
  'benefit_increase_armory_chest_chance_from_ascending_heights': { scopes: ['ascendingHeights', 'drops'] },
  'nokey:Increase Armory Chest Chance From Grapple Run': { scopes: ['grappleRun', 'drops'] },
};

const MINIGAME_NOTE = 'The two minigames share one item timer. Valued with your Grapple Run finish time and the share of its tokens you collect, assuming every climb is finished.';

/** Divinities that act through code of their own (by data name). `habit` names an activity change applied by evaluateDivinitySet. */
const SPECIAL = {
  'Quick Slash': { scopes: ['qualityOfLife'], status: 'modelled', upside: 'None for income: no stat changes.',
    downside: 'Skips the third hit of the Giant-fight combo, the strong one (2.25 x sword damage): combo damage 4.25 -> 2.0, at best about 6% less damage per second of tapping.',
    note: 'Only while fighting a Giant that survives the first hits. Nothing in Rage (Giants die in one hit), nothing offline, not bosses.' },
  'Dark Projectiles': { scopes: ['bow', 'chestHunt', 'ascendingHeights', 'grappleRun'], status: 'partial', habit: 'darkProjectiles', upside: 'x1.6 souls on bow kills and on every minigame soul reward (its own factor of the bow list).',
    downside: 'All arrow-speed bonuses are set to zero (up to 5.75 x fewer arrows). Off during boss fights.', note: 'How many bow kills you lose without arrow speed is a habit of yours.' },
  'Short Burst': { scopes: ['windDash', 'activeKills'], status: 'partial', habit: 'shortBurst', upside: 'Wind Dash cooldown x0.38: dash uptime 17% -> 30%, so more sword kills get the Wind Dash souls.', downside: 'Each dash is 35% shorter.',
    note: 'Valued by raising the Wind Dash share of your kills with the uptime.' },
  'Golden Accuracy': { scopes: ['coins'], status: 'partial', habit: 'goldenAccuracy', upside: 'Every picked-up coin is worth x2 (one more factor of the pick-up list; the in-game text says +100% of CpS).',
    downside: 'The Collectables Magnet is off everywhere, in Rage too: coins and gems must be touched.', note: 'The doubling and the missed coins act on the same pick-ups (running and Rage), so it pays exactly when you still collect more than the break-even share.' },
  'Silver Bank': { scopes: ['activeKills', 'coins'], status: 'partial', habit: 'silverBank', upside: 'Keeps your stored Silver Box charges for later.', downside: 'No Silver boxes while it is on (events at x1 instead of x2).', note: 'Switch it off when you want to spend the charges.' },
  'Nature Control': { scopes: ['activeKills', 'windDash'], status: 'not modelled', upside: 'Wind Dash no longer triggers the Boost.', downside: 'No free Boost from Wind Dash, so Boost Kill needs a manual Boost.', note: 'Control preference; the effect on Boost uptime is a habit the model cannot know.' },
  'Hard Mode': { scopes: ['bonusStage'], status: 'not modelled', upside: 'Bonus Stage reward seconds x1.4.', downside: '4 s less to finish each section.', note: 'Bonus Stage rewards are not in the income model.' },
  'Higher Altitudes': { scopes: ['ascendingHeights', 'drops'], status: 'partial', upside: 'Ascending Heights is twice as high, so its chest pays twice; +25 points of Armory chest chance from it.', downside: '1000 m more to climb; a failed climb pays nothing.',
    note: 'Valued assuming you still finish every climb.' },
  'Grapple Run Sprint': { scopes: ['grappleRun', 'drops'], status: 'modelled', upside: '+20 points of Armory chest chance from Grapple Run.', downside: 'Time limit 150 s -> 120 s.', note: 'No income effect: the token multiplier for a given finish time is unchanged.' },
  'Chest Extinction': { scopes: ['chestHunt'], status: 'partial', upside: 'No Chest Hunt keys spawn.', downside: 'No Chest Hunts at all: their coins and Slayer Points are lost.', note: 'Valued at your Chest Hunt pace and the number of chests you open per hunt.' },
  'Soul Climbing Boots Extinction': { scopes: ['ascendingHeights', 'grappleRun'], status: 'partial', upside: 'Grapple Run comes twice as often when both minigames are owned.', downside: 'No Ascending Heights.',
    note: MINIGAME_NOTE },
  'Soul Grapple Cape Extinction': { scopes: ['grappleRun', 'ascendingHeights'], status: 'partial', upside: 'Ascending Heights comes twice as often when both minigames are owned.', downside: 'No Grapple Run.',
    note: MINIGAME_NOTE },
  'Gemstone Extinction': { scopes: ['coins'], status: 'modelled', upside: 'Every collectable is a plain coin.', downside: 'No Rubies, Sapphires, Emeralds, Diamonds or Zynium (their higher values are lost).' },
  'Regret': { scopes: ['bonusStage', 'drops'], status: 'not modelled', upside: 'Plays the previous Bonus Stage version.', downside: 'Its lower rewards and Armory chance modifier (0 / 2 / 4 points for stage 1 / 2 / 3).' },
  'Silver Death': { scopes: ['bonusStage'], status: 'not modelled', upside: 'The Random Box at the end of a Bonus Stage is a Silver one.', downside: 'Saws in the Bonus Stage: each hit costs 3 s.' },
  'Long Range Weapons': { scopes: ['bonusStage', 'drops'], status: 'not modelled', upside: 'The Bonus Stage Armory chest rolls bows and other long-range items.', downside: 'No swords from that chest.' },
  'x2 Next Pick': { scopes: ['chestHunt'], status: 'not modelled', upside: 'One Chest Hunt chest doubles the next pick.', downside: 'None.', note: 'Positive for Chest Hunts; the board effect is not in the income model.' },
  'x2 x2': { scopes: ['chestHunt'], status: 'not modelled', upside: 'Two "x2 Next Pick" chests instead of one.', downside: 'A doubled Saver gives only +1 saver.', note: 'Needs x2 Next Pick.' },
  'Multiplier Increaser': { scopes: ['chestHunt'], status: 'not modelled', upside: 'One chest adds +4 to every hidden multiplier.', downside: 'None.', note: 'Positive for Chest Hunts; the board effect is not in the income model.' },
  'Lockpicking 100': { scopes: ['chestHunt', 'qualityOfLife'], status: 'not modelled', upside: 'Chest Hunt animations twice as fast.', downside: 'None.' },
  'Golden Spirit Platform': { scopes: ['ascendingHeights', 'qualityOfLife'], status: 'not modelled', upside: '20% of the boost platforms in Ascending Heights are golden.', downside: 'None.' },
  'Special Promise': { scopes: ['bonusStage'], status: 'not modelled', upside: 'After 8 h away the first Random Box is a Special one.', downside: 'None in code.' },
  'Wind Force': { scopes: ['coins', 'qualityOfLife'], status: 'not modelled', upside: 'Magnet pull x8 during Wind Dash.', downside: 'None in code.', note: 'Useless together with Golden Accuracy (magnet off).' },
  'Controlled Frenzy': { scopes: ['coins', 'qualityOfLife'], status: 'not modelled', upside: 'Frenzy coins spawn in a narrower band.', downside: 'None.' },
  'Aerial Barrage': { scopes: ['bow', 'qualityOfLife'], status: 'not modelled', upside: 'Auto-fires arrows while airborne and holding.', downside: 'None.' },
  'Angular Shot': { scopes: ['bow', 'qualityOfLife'], status: 'not modelled', upside: 'Arrows fly towards the click or tap position.', downside: 'None.' },
  'Grounded Shot': { scopes: ['bow', 'qualityOfLife'], status: 'not modelled', upside: 'No downward deviation for arrows fired at ground level.', downside: 'None.' },
  'Death Aura': { scopes: ['bow', 'qualityOfLife'], status: 'not modelled', upside: 'Larger arrow hit box.', downside: 'None.' },
  'Mental Calculator': { scopes: ['qualityOfLife'], status: 'not modelled', upside: 'Shows craftable counts.', downside: 'None.' },
  'Egg Master': { scopes: ['qualityOfLife'], status: 'not modelled', upside: 'Eggs open without the cutscene.', downside: 'None.' },
  'Vital Scan': { scopes: ['bosses', 'qualityOfLife'], status: 'not modelled', upside: 'Shows boss HP.', downside: 'None.' },
  'Ultra Prestige': { scopes: ['minions'], status: 'not modelled', upside: 'Divinity Points from the automatic Minion prestige are doubled on an Ultra Ascension.', downside: 'None.', note: 'Earns Divinity Points, not income.' },
};
const BOSS_KEY = 'benefit_unlock_boss_fight_special_random_box', LOCK_KEY = 'benefit_elemental_lock';

const EFFECTS = new WeakMap();
/**
 * What every Divinity does, in model terms.
 * @returns {DivinityEffect[]} one entry per Divinity:
 *   { id, name, dataName, cost, dark, group ('boss' | 'elementalLock' | null: at most one of a group can be active),
 *     key (effect type or null), value, terms (model terms it feeds), scopes, status: 'modelled' | 'partial' | 'not modelled',
 *     reason, upside, downside, habit (activity change it implies, or null), incomeRelevant (false = never recommended for income) }
 */
export function divinityEffects(game) {
  if (EFFECTS.has(game)) return EFFECTS.get(game);
  const list = game.all('Divinity').map(d => {
    const key = d.newBenefit?.benefit ? effectKey(game.get(d.newBenefit.benefit)) : null, value = d.newBenefit?.value ?? null;
    const sp = SPECIAL[d.m_Name] ?? null, info = key ? KEY_INFO[key] ?? null : null, rule = key ? EFFECT_RULES[key] : null;
    const terms = key ? (rule?.modelled ? [rule.term] : (STAT_RULES[key] ?? []).map(x => x.term)).flatMap(t => t.split('+')) : [];
    const status = sp?.status ?? info?.status ?? (key && terms.length ? 'modelled' : 'not modelled');
    const dark = !!d.isDark, group = key === BOSS_KEY && dark ? 'boss' : key === LOCK_KEY ? 'elementalLock' : null;
    const text = key ? (game.loc(game.get(d.newBenefit.benefit)?.description) ?? '').replace('{0}', value ?? '').replace('{1}', d.newBenefit?.value2 ?? '') : '';
    return {
      id: d.id, name: game.label(d), dataName: d.m_Name, cost: Number(d.cost) || 0, dark, group, key, value, value2: d.newBenefit?.value2 ?? null,
      element: d.newBenefit?.enemyType?.name ?? null, terms, scopes: sp?.scopes ?? info?.scopes ?? ['qualityOfLife'], status,
      reason: sp?.note ?? info?.note ?? (status === 'modelled' ? 'One more entry of its effect in the income model.' : 'No term in the income model for this effect.'),
      upside: sp?.upside ?? text, downside: sp?.downside ?? (dark ? 'None in code.' : null), habit: sp?.habit ?? null,
      incomeRelevant: status !== 'not modelled' && !['Quick Slash', 'Grapple Run Sprint'].includes(d.m_Name),
    };
  });
  EFFECTS.set(game, list);
  return list;
}

// ───────────────────────────── valuation ─────────────────────────────

/** Hours of active play and of the closed game per day. Active time: lifetime in-game kills at today's kill rate (rough). */
export function playProfile(game, save, activity, overrides = {}) {
  const model = buildIncomeModel(game, save), s = expectedSoulsPerSecond(model, activity);
  const days = Math.max(1, model.state.daysPlayed), rate = s.killsPerSecond + s.giantsPerSecond;
  const fromSave = rate > 0 && model.state.counters.enemiesSlayed > 0 ? Math.min(24, model.state.counters.enemiesSlayed / rate / 3600 / days) : null;
  const active = overrides.activeHoursPerDay ?? Math.max(0.25, fromSave ?? 1);
  const offline = overrides.offlineHoursPerDay ?? Math.max(0, 24 - active);
  return { activeHoursPerDay: active, offlineHoursPerDay: offline,
    origin: { activeHoursPerDay: overrides.activeHoursPerDay != null ? 'manual' : fromSave != null ? 'save' : 'default', offlineHoursPerDay: overrides.offlineHoursPerDay != null ? 'manual' : 'default' },
    notes: ['Active hours per day: lifetime in-game kills at today\'s kill rate over the days played; early play was slower, so the real figure is higher. Set it yourself for a better mix.',
      'The closed game earns for the whole time it is closed (no cap in the game code).'] };
}

/** The activity under a Divinity set, when it differs from the set in the save (which the save-derived habits reflect). */
function habitsFor(activity, effects, wasActive, nowActive, model, assume) {
  const a = { ...activity, killShare: { ...(activity.killShare ?? { sword: 1, bow: 0, windDash: 0 }) } }, notes = [];
  const flip = habit => { const e = effects.find(x => x.habit === habit); if (!e) return 0; return (nowActive.has(e.id) ? 1 : 0) - (wasActive.has(e.id) ? 1 : 0); };
  let f = flip('shortBurst');
  if (f) {
    const k = a.killShare, target = Math.min(k.sword + k.windDash, k.windDash * (f > 0 ? assume.shortBurstDashGain : 1 / assume.shortBurstDashGain));
    a.killShare = { sword: k.sword + k.windDash - target, bow: k.bow, windDash: target };
    notes.push(`Short Burst ${f > 0 ? 'on' : 'off'}: the Wind Dash share of your kills ${f > 0 ? 'rises' : 'falls'} with the dash uptime (x${assume.shortBurstDashGain.toFixed(2)}).`);
  }
  f = flip('darkProjectiles');
  if (f) {
    const speed = model.derived.stats.arrowSpeedSources ?? 0, worst = 1 / (1 + speed / 100), keep = assume.darkProjectilesBowKeep ?? worst;
    const k = a.killShare, factor = f > 0 ? keep : 1 / keep, bow = k.bow * factor, total = k.sword + k.windDash + bow, before = k.sword + k.windDash + k.bow || 1;
    a.killShare = { sword: k.sword / total, bow: bow / total, windDash: k.windDash / total };
    a.killFraction = Math.min(1, (a.killFraction ?? 1) * total / before);
    notes.push(`Dark Projectiles ${f > 0 ? 'on' : 'off'}: bow kills x${factor.toFixed(2)} (arrow speed +${speed}% ${f > 0 ? 'lost' : 'back'}; ${assume.darkProjectilesBowKeep == null ? 'worst case: kills follow the fire rate' : 'your assumption'}).`);
  }
  f = flip('goldenAccuracy');
  if (f) {
    const keep = assume.goldenAccuracyPickupKeep;
    // CollectableMagnet.OnTriggerEnter2D returns early with no exception for Rage [code D]: both pick-up shares scale
    a.coinPickupFraction = Math.min(1, (a.coinPickupFraction ?? 1) * (f > 0 ? keep : 1 / keep));
    a.ragePickupFraction = Math.min(1, (a.ragePickupFraction ?? 1) * (f > 0 ? keep : 1 / keep));
    notes.push(`Golden Accuracy ${f > 0 ? 'on' : 'off'}: pick-ups x${(f > 0 ? keep : 1 / keep).toFixed(2)} without the magnet (assumption).`);
  }
  f = flip('silverBank');
  if (f > 0) { a.silverBoxShare = 0; notes.push('Silver Bank on: no Silver boxes.'); }
  return { activity: a, notes };
}

/** Void Divinities of a set (see VOID_RULES), from a context. */
function voidOf(ctx, now) {
  const names = new Set([...now].map(id => ctx.byId.get(id)?.dataName)), has = n => names.has(n), skill = n => { const s = ctx.game.all('AscensionSkill').find(x => x.m_Name === n); return !!(s && ctx.base.state.owned[s.id]); };
  const out = [];
  for (const [list, test, reason] of VOID_RULES) if (test(has, skill)) for (const n of list) if (has(n)) { const e = ctx.effects.find(x => x.dataName === n); out.push({ id: e.id, name: e.name, cost: e.cost, dark: e.dark, reason }); }
  return out;
}

const SCORERS = {
  souls: t => t.soulsPerDay, coins: t => t.coinsPerDay, offline: t => t.offlineSoulsPerSecond, active: t => t.activeSoulsPerSecond,
};
/** Log-score of a result under a goal: 'souls' | 'coins' | 'offline' | 'active' | 'balanced' | { souls, coins, offline, active } weights. */
export function goalScore(totals, goal = 'souls') {
  const w = goal === 'balanced' ? { souls: 1, coins: 0.25 } : typeof goal === 'string' ? { [goal]: 1 } : goal;
  let score = 0;
  for (const [k, weight] of Object.entries(w)) { const v = SCORERS[k]?.(totals); if (v == null) throw new Error(`unknown goal "${k}"`); score += weight * Math.log(Math.max(v, 1e-300)); }
  return score;
}

/** Counter of full model evaluations (one per distinct Divinity set), for performance checks. */
export const EVALUATIONS = { sets: 0 };
const CONTEXT = new WeakMap();
/** Whether Divinities count at all, and whether Dark ones can be bought (Divinities.CheckUnlocked / Divinity.IsAvailable, code [D]). */
function systemState(game, base) {
  const skill = n => { const s = game.all('AscensionSkill').find(x => x.m_Name === n); return !!(s && base.state.owned[s.id]); };
  const book = game.all('PermanentCraftableItem').find(x => x.m_Name === 'Book of Death Pact');
  const enabled = skill('Divinities') || skill('Blessing of Cronus');
  return { enabled, darkEnabled: !!(book && base.state.owned[book.id]), bossTome: skill('Sacred Tome of Death Pact'),
    reason: enabled ? null : 'Neither the Ascension Upgrade "Divinities" nor "Blessing of Cronus" is active: Divinities do not count and cannot be bought.' };
}
/** Shared inputs of one (game, save, options): base model, state of the save, activity, profile, effects. */
function context(game, save, opts = {}) {
  const key = JSON.stringify([opts.activity ?? null, opts.profile ?? null, opts.assume ?? null, opts.assumptions ?? null]);
  let bySave = CONTEXT.get(save);
  if (!bySave) CONTEXT.set(save, bySave = new Map());
  if (bySave.has(key)) return bySave.get(key);
  const base = buildIncomeModel(game, save, { assumptions: opts.assumptions }), state = divinityState(game, save), effects = divinityEffects(game);
  const resolved = resolveActivity(game, save, opts.activity, { model: base });
  const ctx = { game, save, base, state, effects, byId: new Map(effects.map(e => [e.id, e])), items: new Map(state.items.map(i => [i.id, i])), activity: resolved.activity, activityNotes: resolved.notes,
    system: systemState(game, base), current: new Set(state.items.filter(i => i.active).map(i => i.id)), profile: playProfile(game, save, resolved.activity, opts.profile), assume: { ...ASSUME, ...(opts.assume ?? {}) }, cache: new Map() };
  bySave.set(key, ctx);
  return ctx;
}

/**
 * Income with exactly the given Divinities active.
 * @param {object} game  @param {object} save  @param {Iterable<string>} activeIds Divinity ids
 * @param {{activity?: object, goal?: string|object, profile?: {activeHoursPerDay?: number, offlineHoursPerDay?: number}, assume?: object}} [opts]
 * @returns {{active: string[], cost: number, buckets: Record<string, number>, totals: object, score: number, goal: any, profile: object,
 *            sideEffects: {id, name, scopes, upside, downside, reason}[], habitNotes: string[], violations: string[]}}
 *   buckets (per second while in that mode): activeKills, rage, chestHunt, ascendingHeights, grappleRun (souls), coins,
 *   offlineSouls, offlineCoins. totals: activeSoulsPerSecond, offlineSoulsPerSecond, activeCoinsPerSecond,
 *   offlineCoinsPerSecond, soulsPerDay, coinsPerDay (under the profile).
 *   sideEffects: the active Divinities the model has no number for. violations: broken exclusivity rules.
 */
export function evaluateDivinitySet(game, save, activeIds, opts = {}) {
  const ctx = context(game, save, opts), ids = [...new Set(activeIds)].filter(id => ctx.byId.has(id)).sort(), key = ids.join(',');
  let r = ctx.cache.get(key);
  if (!r) {
    const now = new Set(ids), { model, activity: a, habitNotes } = setModel(ctx, ids), habits = { notes: habitNotes };
    const s = expectedSoulsPerSecond(model, a), c = expectedCoinsPerSecond(model, a), g = expectedMinigameIncome(model, a), offS = expectedOfflineSoulsPerSecond(model), offC = expectedOfflineCoinsPerSecond(model);
    const buckets = { activeKills: s.parts.small + s.parts.giants, rage: s.parts.rage, chestHunt: g.parts.chestHunt.soulsPerSecond, ascendingHeights: g.parts.ascendingHeights.soulsPerSecond, grappleRun: g.parts.grappleRun.soulsPerSecond,
      coins: c.scalablePerSecond + g.parts.ascendingHeights.coinsPerSecond + g.parts.grappleRun.coinsPerSecond, offlineSouls: offS.perSecond, offlineCoins: offC.perSecond };
    const P = ctx.profile, activeSouls = buckets.activeKills + buckets.rage + buckets.chestHunt + buckets.ascendingHeights + buckets.grappleRun;
    const totals = { activeSoulsPerSecond: activeSouls, offlineSoulsPerSecond: buckets.offlineSouls, activeCoinsPerSecond: buckets.coins, offlineCoinsPerSecond: buckets.offlineCoins,
      soulsPerDay: 3600 * (P.activeHoursPerDay * activeSouls + P.offlineHoursPerDay * buckets.offlineSouls), coinsPerDay: 3600 * (P.activeHoursPerDay * buckets.coins + P.offlineHoursPerDay * buckets.offlineCoins) };
    const groups = {};
    for (const id of ids) { const e = ctx.byId.get(id); if (e.group) (groups[e.group] ??= []).push(e.name); }
    r = { active: ids, cost: ids.reduce((t, id) => t + ctx.byId.get(id).cost, 0), buckets, totals, profile: P,
      sideEffects: ids.map(id => ctx.byId.get(id)).filter(e => e.status === 'not modelled' || !e.incomeRelevant).map(e => ({ id: e.id, name: e.name, scopes: e.scopes, upside: e.upside, downside: e.downside, reason: e.reason })),
      void: voidOf(ctx, now), habitNotes: habits.notes, violations: Object.entries(groups).filter(([, l]) => l.length > 1).map(([g2, l]) => `more than one ${g2 === 'boss' ? 'boss Dark Divinity' : 'Elemental Lock'}: ${l.join(', ')}`) };
    ctx.cache.set(key, r); EVALUATIONS.sets++;
  }
  const goal = opts.goal ?? 'souls';
  return { ...r, goal, score: goalScore(r.totals, goal) };
}

/** The income model with exactly the given Divinities owned, and the activity it is valued under (habits changed by the set). */
function setModel(ctx, ids) {
  const now = new Set(ids), owned = { ...ctx.base.state.owned };
  for (const e of ctx.effects) { if (now.has(e.id)) owned[e.id] = true; else delete owned[e.id]; }
  const model = computeModel(ctx.game, { ...ctx.base.state, owned }, ctx.base.assumptions, ctx.base.constants);
  const habits = habitsFor(ctx.activity, ctx.effects, ctx.current, now, ctx.base, ctx.assume);
  return { model, activity: habits.activity, habitNotes: habits.notes };
}

/**
 * What evaluateDivinitySet evaluates, for a caller that needs another figure of the same state (engine/whatIf.js: the
 * part of the coin income that scales with purchases): the income model with exactly these Divinities active and the
 * activity profile under that set. Same options as evaluateDivinitySet. Not cached: one model evaluation per call.
 * @returns {{model: object, activity: object, habitNotes: string[]}}
 */
export function divinitySetModel(game, save, activeIds, opts = {}) {
  const ctx = context(game, save, opts);
  return setModel(ctx, [...new Set(activeIds)].filter(id => ctx.byId.has(id)).sort());
}

/** Relative change of every bucket and total between two evaluations (0.05 = +5%; null when the bucket is zero in both). */
export function compareSets(before, after) {
  const rel = (x, y) => (x > 0 ? y / x - 1 : y > 0 ? Infinity : null);
  const buckets = {}, totals = {};
  for (const k of BUCKETS) buckets[k] = rel(before.buckets[k], after.buckets[k]);
  for (const k of Object.keys(before.totals)) totals[k] = rel(before.totals[k], after.totals[k]);
  return { buckets, totals };
}

// ───────────────────────────── search ─────────────────────────────

/**
 * The best subset of items within a budget: knapsack with "at most one of a group" and an arbitrary set score.
 * Exact (all feasible subsets) up to `exactLimit` items. Above it: dynamic programming over cost on each item's own
 * score gain (exact when gains add up, which holds for independent multiplicative factors scored in logs), then
 * improvement by single adds, removals and swaps on the real score.
 * @param {{items: {id: string, cost: number, group?: string|null}[], budget: number, score: (ids: string[]) => number, exactLimit?: number}} p
 * @returns {{set: string[], score: number, cost: number, method: 'exact' | 'dp+local'}}
 */
export function searchBestSet({ items, budget, score, exactLimit = 16 }) {
  const usable = items.filter(i => i.cost <= budget), costOf = new Map(usable.map(i => [i.id, i.cost])), groupOf = new Map(usable.map(i => [i.id, i.group ?? null]));
  const total = ids => ids.reduce((t, id) => t + costOf.get(id), 0);
  const empty = score([]);
  if (usable.length <= exactLimit) {
    let best = { set: [], score: empty, cost: 0 };
    const pick = [], used = new Set();
    const walk = (i, cost) => {
      if (i === usable.length) { const sc = pick.length ? score([...pick]) : empty; if (sc > best.score + 1e-12 || (Math.abs(sc - best.score) <= 1e-12 && cost < best.cost)) best = { set: [...pick], score: sc, cost }; return; }
      const it = usable[i];
      if (cost + it.cost <= budget && !(it.group && used.has(it.group))) { pick.push(it.id); if (it.group) used.add(it.group); walk(i + 1, cost + it.cost); pick.pop(); if (it.group) used.delete(it.group); }
      walk(i + 1, cost);
    };
    walk(0, 0);
    return { ...best, method: 'exact' };
  }
  // dynamic programming over cost; a group is one stage that takes at most one of its members
  const gain = new Map(usable.map(i => [i.id, score([i.id]) - empty]));
  const stages = [], byGroup = new Map();
  for (const i of usable) { if (!(gain.get(i.id) > 1e-12)) continue; if (i.group) { if (!byGroup.has(i.group)) { byGroup.set(i.group, []); stages.push(byGroup.get(i.group)); } byGroup.get(i.group).push(i); } else stages.push([i]); }
  const B = Math.floor(budget), value = new Float64Array(B + 1), choice = stages.map(() => new Int16Array(B + 1).fill(-1));
  stages.forEach((stage, si) => {
    const prev = Float64Array.from(value);
    for (let b = 0; b <= B; b++) stage.forEach((it, k) => { const c = Math.ceil(it.cost); if (c <= b && prev[b - c] + gain.get(it.id) > value[b] + 1e-15) { value[b] = prev[b - c] + gain.get(it.id); choice[si][b] = k; } });
  });
  let set = [];
  for (let si = stages.length - 1, b = B; si >= 0; si--) { const k = choice[si][b]; if (k >= 0) { set.push(stages[si][k].id); b -= Math.ceil(stages[si][k].cost); } }
  // improvement on the real score: drop one, add one, swap one for one (only items with a gain of their own are
  // brought in), best move per pass. Two starts: the dynamic programme and a greedy build by real gain per cost.
  const fits = ids => total(ids) <= budget && (() => { const seen = new Set(); for (const id of ids) { const g = groupOf.get(id); if (g) { if (seen.has(g)) return false; seen.add(g); } } return true; })();
  const worthAdding = usable.filter(i => gain.get(i.id) > 1e-12).map(i => i.id);
  const improve = start => {
    let cur = start, curScore = score(cur), improved = true;
    for (let pass = 0; improved && pass < 12; pass++) {
      improved = false;
      const outside = worthAdding.filter(id => !cur.includes(id)), swapIn = outside.slice().sort((x, y) => gain.get(y) - gain.get(x)).slice(0, 4);
      const moves = [...cur.map(id => cur.filter(x => x !== id)), ...outside.map(id => [...cur, id]), ...cur.flatMap(out => swapIn.map(inn => [...cur.filter(x => x !== out), inn]))];
      let bestMove = null, bestScore = curScore + 1e-12;
      for (const m of moves) { if (!fits(m)) continue; const sc = score(m); if (sc > bestScore) { bestMove = m; bestScore = sc; } }
      if (bestMove) { cur = bestMove; curScore = bestScore; improved = true; }
    }
    return { set: cur, score: curScore };
  };
  // second start: by own gain per cost, added while they fit (no evaluations)
  let greedy = [];
  for (const id of worthAdding.slice().sort((x, y) => gain.get(y) / Math.max(1, costOf.get(y)) - gain.get(x) / Math.max(1, costOf.get(x)))) if (fits([...greedy, id])) greedy = [...greedy, id];
  const fromDp = improve(set), fromGreedy = improve(greedy), winner = fromGreedy.score > fromDp.score + 1e-12 ? fromGreedy : fromDp;
  set = winner.set;
  const current = winner.score;
  return { set, score: current, cost: total(set), method: 'dp+local' };
}

/**
 * The best Divinity set within the pool.
 * @param {object} game  @param {object} save
 * @param {{goal?: 'souls'|'coins'|'offline'|'active'|'balanced'|object, activity?: object, profile?: object, assume?: object, allowReset?: boolean,
 *          keep?: string[], exclude?: string[], budget?: number, reserve?: number, includeLocked?: boolean, exactLimit?: number}} [opts]
 *   Without Reset: active normal Divinities stay; inactive normal ones can be added; Dark ones are toggled freely.
 *   With Reset (allowReset): 20 Divinity Points are lost and every Divinity is picked again.
 *   Active Divinities without an income number (quality of life, Bonus Stage, drops, minions ...) are carried along in
 *   both modes: they are the player's choice. When the points do not suffice they are listed in `couldFree`.
 *   keep / exclude: ids (or data names) forced on / off. reserve: points to leave unallocated. budget: pool override.
 *   freeDark: Dark Divinities without an income number may be switched off when that pays for a better set (`freed`).
 *   An active Divinity that does nothing for the goal (below minGain, default 0.1%) keeps its state; one that lowers
 *   the goal on its own is switched off (Dark) or, with a Reset, not picked again. Up to exactLimit (10) candidates
 *   every feasible combination is evaluated with the full model; above that dynamic programming plus local swaps.
 * @returns {{goal, mode: 'toggle'|'reset', feasible: boolean, set: string[], names: string[], pool: number, reserve: number, pointsUsed: number, pointsLeft: number,
 *            resetCost: number, switchOn: object[], switchOff: object[], current: object, best: object, gain: {score: number, buckets: object, totals: object},
 *            carried: object[], couldFree: object[], freed: object[], nextBest: object[], method: string, notes: string[]}}
 */
export function optimizeDivinities(game, save, opts = {}) {
  const ctx = context(game, save, opts), goal = opts.goal ?? 'souls', reset = !!opts.allowReset;
  if (reset && !opts.forceFullReset) {
    // A Reset only adds one choice: dropping active normal Divinities. When none of them lowers the goal there is
    // nothing to drop, and the answer is the toggle answer on the pool that is left after paying for the Reset.
    const cost = ctx.state.points.resetDivinitiesCost ?? 20, minG = opts.minGain ?? MIN_GAIN;
    const harmful = ctx.effects.filter(e => !e.dark && e.incomeRelevant && ctx.current.has(e.id) && !(opts.keep ?? []).some(k => k === e.id || k === e.dataName || k === e.name)
      && ((opts.exclude ?? []).some(k => k === e.id || k === e.dataName || k === e.name) || Math.log1p(Math.max(-0.999999, divinityValue(game, save, e.id, { ...opts, goal }).gain)) < -minG));
    if (!harmful.length) {
      const r = optimizeDivinities(game, save, { ...opts, allowReset: false, budget: (opts.budget ?? ctx.state.points.total) - cost });
      return { ...r, mode: 'reset', resetCost: cost, notes: [`Reset Divinities costs ${cost} Divinity Points for good. None of your active normal Divinities lowers this goal, so a Reset would bring back the same normal ones.`, ...r.notes] };
    }
  }
  const idOf = x => (ctx.byId.has(x) ? x : ctx.effects.find(e => e.dataName === x || e.name === x)?.id ?? null);
  const keep = new Set((opts.keep ?? []).map(idOf).filter(Boolean)), exclude = new Set((opts.exclude ?? []).map(idOf).filter(Boolean));
  const P = ctx.state.points, resetCost = reset ? P.resetDivinitiesCost ?? 20 : 0, pool = (opts.budget ?? P.total) - resetCost, reserve = Math.max(0, opts.reserve ?? 0);
  const available = id => (opts.includeLocked && ctx.system.enabled) || availability(ctx, ctx.byId.get(id)).available;
  const brief = e => ({ id: e.id, name: e.name, cost: e.cost, dark: e.dark });
  // fixed on: forced, normal ones that cannot be switched off, and active ones without an income number
  const fixed = new Set(), free = [];
  for (const e of ctx.effects) {
    const on = ctx.current.has(e.id);
    if (exclude.has(e.id) && (e.dark || reset || !on)) continue;
    if (keep.has(e.id) && available(e.id)) { fixed.add(e.id); continue; }
    if (on && !e.dark && !reset) { fixed.add(e.id); continue; }
    if (!e.incomeRelevant) { if (on) fixed.add(e.id); continue; }          // carried when active, never added
    if (available(e.id)) free.push(e);
  }
  const carried = [...fixed].map(id => ctx.byId.get(id)).filter(e => !e.incomeRelevant && !keep.has(e.id));
  const notes = [];
  let fixedCost = [...fixed].reduce((t, id) => t + ctx.byId.get(id).cost, 0);
  // not enough points for what must stay: free carried Dark ones, most expensive first
  const dropped = [];
  for (const e of carried.filter(x => x.dark).sort((a, b) => b.cost - a.cost)) { if (fixedCost <= pool - reserve) break; fixed.delete(e.id); fixedCost -= e.cost; dropped.push(e); }
  const feasible = fixedCost <= pool - reserve;
  if (dropped.length) notes.push(`To keep ${reserve} points in reserve these Dark Divinities without an income effect are switched off: ${dropped.map(e => e.name).join(', ')}.`);
  const evalSet = ids => evaluateDivinitySet(game, save, [...fixed, ...ids], { ...opts, goal });
  const scoreOf = ids => { const r = evalSet(ids); return r.violations.length ? -Infinity : r.score; };
  // items that cannot change the goal are left out of the search (and never recommended)
  const base = scoreOf([]);
  const gains = free.map(e => ({ id: e.id, cost: e.cost, group: e.group, gain: scoreOf([e.id]) - base }));
  // an active Divinity that does nothing for this goal keeps its state (it may serve another goal)
  const minGain = opts.minGain ?? MIN_GAIN;
  const neutral = gains.filter(c => Math.abs(c.gain) <= minGain && ctx.current.has(c.id) && fixedCost + c.cost <= pool - reserve);
  for (const c of neutral) { fixed.add(c.id); fixedCost += c.cost; }
  const candidates = gains.filter(c => Math.abs(c.gain) > minGain);
  // a group member already fixed blocks the rest of its group
  const fixedGroups = new Set([...fixed].map(id => ctx.byId.get(id).group).filter(Boolean));
  // only Divinities that raise the goal on their own are searched (one that lowers it is left off)
  const usable = candidates.filter(c => c.gain > minGain && !(c.group && fixedGroups.has(c.group)));
  const budget = Math.max(0, pool - reserve - fixedCost);
  // freeDark: Dark Divinities without an income number may be switched off to pay for better ones
  const freeable = opts.freeDark ? [...fixed].map(id => ctx.byId.get(id)).filter(e => e.dark && !e.incomeRelevant && !keep.has(e.id)) : [];
  const found = feasible ? searchBestSet({ items: usable, budget: budget + freeable.reduce((t, e) => t + e.cost, 0), score: scoreOf, exactLimit: opts.exactLimit ?? 10 }) : { set: [], score: base, cost: 0, method: 'none' };
  const freed = [];
  if (found.cost > budget) {
    // the cheapest group of freeable ones that covers the missing points (few items: all subsets)
    const need = found.cost - budget, n = Math.min(freeable.length, 16), pick = freeable.slice().sort((a, b) => a.cost - b.cost).slice(0, n);
    let bestMask = (1 << n) - 1, bestCost = pick.reduce((t, e) => t + e.cost, 0);
    for (let m = 1; m < 1 << n; m++) { let c = 0; for (let i = 0; i < n; i++) if (m >> i & 1) c += pick[i].cost; if (c >= need && c < bestCost) { bestCost = c; bestMask = m; } }
    for (let i = 0; i < n; i++) if (bestMask >> i & 1) { freed.push(pick[i]); fixed.delete(pick[i].id); }
    notes.push(`Points for this set come from switching off Dark Divinities that have no income number: ${freed.map(e => `${e.name} (${e.cost})`).join(', ')}. Any others worth ${need} points or more would do.`);
  }
  // a chosen Divinity that adds nothing under the rest of the set is left out (its effect is void there)
  for (let again = true; again && found.set.length;) {
    again = false;
    const whole = scoreOf(found.set);
    for (const id of found.set) { const rest = found.set.filter(x => x !== id); if (scoreOf(rest) >= whole - 1e-12) { found.set = rest; found.cost -= ctx.byId.get(id).cost; again = true; break; } }
  }
  // void under the final set: switched off when that is possible (Dark, or anything with a Reset), otherwise only noted
  const voidNow = voidOf(ctx, new Set([...fixed, ...found.set])), voidDropped = [];
  for (const v of voidNow) {
    if (keep.has(v.id) || !(v.dark || reset)) { notes.push(`${v.name} does nothing in this set (${v.reason}) but can only leave through a Reset.`); continue; }
    if (fixed.delete(v.id)) voidDropped.push(v); else if (found.set.includes(v.id)) { found.set = found.set.filter(x => x !== v.id); voidDropped.push(v); }
  }
  if (voidDropped.length) notes.push(`Left out because they do nothing in this set: ${voidDropped.map(v => `${v.name} (${v.reason})`).join('; ')}`);
  const set = [...fixed, ...found.set].sort(), best = evaluateDivinitySet(game, save, set, { ...opts, goal }), current = evaluateDivinitySet(game, save, ctx.current, { ...opts, goal });
  const chosen = new Set(set), pointsUsed = best.cost;
  const cmp = compareSets(current, best);
  // what the leftover points cannot buy: the best unchosen positive items and the points missing for each
  const left = pool - pointsUsed;
  const nextBest = usable.filter(c => !chosen.has(c.id) && c.gain > minGain).map(c => ({ ...brief(ctx.byId.get(c.id)), gain: Math.expm1(c.gain), gainPerPoint: Math.expm1(c.gain) / c.cost, pointsMissing: Math.max(0, c.cost - (left - reserve)) }))
    .sort((a, b) => b.gainPerPoint - a.gainPerPoint).slice(0, 5);
  if (reset) notes.push(`Reset Divinities costs ${resetCost} Divinity Points for good; the gain below is after that cost.`);
  return {
    goal, mode: reset ? 'reset' : 'toggle', feasible, set, names: set.map(id => ctx.byId.get(id).name), pool, reserve, pointsUsed, pointsLeft: left, resetCost,
    switchOn: set.filter(id => !ctx.current.has(id)).map(id => brief(ctx.byId.get(id))), switchOff: [...ctx.current].filter(id => !chosen.has(id)).map(id => brief(ctx.byId.get(id))),
    current, best, gain: { score: Math.expm1(best.score - current.score), buckets: cmp.buckets, totals: cmp.totals },
    carried: carried.filter(e => chosen.has(e.id)).map(brief), couldFree: carried.filter(e => e.dark && chosen.has(e.id)).map(brief), freed: freed.map(brief), voidDropped: voidDropped.map(v => ({ id: v.id, name: v.name, cost: v.cost, dark: v.dark, reason: v.reason })), nextBest, method: found.method,
    notes: [...notes, ...best.habitNotes],
  };
}

// ───────────────────────────── advice ─────────────────────────────

/** Labels and units of the inputs a verdict rests on (ids are fields of opts.assume or of the activity profile). */
export const INPUT_LABELS = Object.freeze({
  darkProjectilesBowKeep: { label: 'Bow kills kept without arrow speed', unit: 'share', source: 'assume' },
  goldenAccuracyPickupKeep: { label: 'Coins still collected without the magnet', unit: 'share', source: 'assume' },
  shortBurstDashGain: { label: 'Wind Dash uptime with Short Burst', unit: 'x', source: 'assume' },
  grappleRunFinishSeconds: { label: 'Grapple Run finish time', unit: 'seconds', source: 'activity' },
  grappleRunTokenShare: { label: 'Share of the Grapple Run tokens collected', unit: 'share', source: 'activity' },
  chestsOpenedPerHunt: { label: 'Chests opened per Chest Hunt', unit: 'chests', source: 'activity' },
  chestHuntsPerHour: { label: 'Chest Hunts per hour', unit: 'per hour', source: 'activity' },
  minigameUse: { label: 'Share of minigame items taken', unit: 'share', source: 'activity' },
});
const INPUTS_OF = { 'Dark Projectiles': ['darkProjectilesBowKeep'], 'Golden Accuracy': ['goldenAccuracyPickupKeep'], 'Short Burst': ['shortBurstDashGain'], 'Chest Extinction': ['chestHuntsPerHour', 'chestsOpenedPerHunt'],
  'Soul Climbing Boots Extinction': ['grappleRunFinishSeconds', 'grappleRunTokenShare', 'minigameUse'], 'Soul Grapple Cape Extinction': ['grappleRunFinishSeconds', 'grappleRunTokenShare', 'minigameUse'], 'Higher Altitudes': ['minigameUse'] };

/** The inputs behind a Divinity's number, with the values in use and, where one exists, the break-even threshold. */
function reasonParts(ctx, e) {
  const shown = (v, unit) => (v == null ? 'n/a' : unit === 'share' ? `${+(v * 100).toFixed(1)}%` : unit === 'x' ? `x${+v.toFixed(2)}` : `${+(+v).toFixed(1)}${unit === 'seconds' ? ' s' : ''}`);
  return (INPUTS_OF[e.dataName] ?? []).map(id => {
    const info = INPUT_LABELS[id];
    let value = info.source === 'assume' ? ctx.assume[id] : ctx.activity[id], note = null, threshold = null;
    if (id === 'darkProjectilesBowKeep' && value == null) { value = 1 / (1 + (ctx.base.derived.stats.arrowSpeedSources ?? 0) / 100); note = 'worst case: bow kills fall with the fire rate'; }
    if (id === 'goldenAccuracyPickupKeep') threshold = { value: 1 / (1 + (Number(e.value) || 0) / 100), unit: 'share', meaning: 'break-even: above this share the doubled coins outweigh the ones you miss' };
    if (id === 'grappleRunFinishSeconds') {
      const g = minigamePerRun(ctx), used = g.grappleRun.multiplier;
      note = `multiplier x${used}`;
      if (g.breakEvenMultiplier != null) threshold = { value: g.breakEvenMultiplier, unit: 'x', input: 'Grapple Run multiplier', meaning: 'above this multiplier a Grapple Run pays more souls than an Ascending Heights climb' };
    }
    if (id === 'chestHuntsPerHour' && value == null) value = ctx.base.derived.chestHunt.unlocked ? (ctx.activity.chestHuntUse ?? 0) * 3600 / ctx.base.derived.chestHunt.keyInterval : 0;
    return { input: id, label: info.label, value, unit: info.unit, text: `${info.label}: ${shown(value, info.unit)}${note ? ` (${note})` : ''}`, threshold: threshold ? { ...threshold, text: `${threshold.meaning} (${shown(threshold.value, threshold.unit)})` } : null };
  });
}
/** Souls per run of the two timer minigames at the player's inputs, each priced with its own loadout. */
function minigamePerRun(ctx) {
  if (!ctx.perRun) {
    const g = expectedMinigameIncome(ctx.base, ctx.activity, { priceAll: true }).parts, perMultiplier = g.grappleRun.multiplier > 0 ? g.grappleRun.soulsPerRun / g.grappleRun.multiplier : 0;
    ctx.perRun = { ascendingHeights: g.ascendingHeights, grappleRun: g.grappleRun, breakEvenMultiplier: perMultiplier > 0 && g.ascendingHeights.soulsPerRun > 0 ? g.ascendingHeights.soulsPerRun / perMultiplier : null };
  }
  return ctx.perRun;
}

/** Whether a Divinity can be activated at all, with the reason when it cannot. */
function availability(ctx, e) {
  if (ctx.current.has(e.id)) return { available: true, reason: null };
  if (!ctx.system.enabled) return { available: false, reason: 'Divinities are switched off: neither the Ascension Upgrade "Divinities" nor "Blessing of Cronus" is active.' };
  if (e.dark && !ctx.system.darkEnabled) return { available: false, reason: 'Dark Divinities need the crafted item Book of Death Pact.' };
  const item = ctx.items.get(e.id);
  if (item?.requiredNode && !item.requiredNode.owned) return { available: false, reason: `Needs the Ascension Upgrade "${item.requiredNode.name}".` };
  if (item?.requiredBoss && (!item.requiredBoss.defeated || !ctx.system.bossTome)) return { available: false, reason: `Needs the Ascension Upgrade "Sacred Tome of Death Pact" and the boss "${item.requiredBoss.name}" defeated once.` };
  if (item && item.requirementMet === false) return { available: false, reason: 'A requirement is not met.' };
  return { available: true, reason: null };
}

/** Divinities whose effect is void under a set: [name, test(has, skill), reason]. `has` = in the set (data name), `skill` = Ascension Upgrade owned. */
const VOID_RULES = [
  [['Higher Altitudes', 'Golden Spirit Platform'], (has, skill) => has('Soul Climbing Boots Extinction') || !skill('Soul Climbing Boots'), 'Ascending Heights does not appear (Soul Climbing Boots Extinction is on or the minigame is not owned).'],
  [['Grapple Run Sprint'], (has, skill) => has('Soul Grapple Cape Extinction') || !skill('Soul Grapple Cape'), 'Grapple Run does not appear (Soul Grapple Cape Extinction is on or the minigame is not owned).'],
  [['x2 x2'], has => !has('x2 Next Pick') || has('Chest Extinction'), 'It needs x2 Next Pick and Chest Hunts.'],
  [['x2 Next Pick', 'Multiplier Increaser', 'Chest Multiplier Bonus', 'Divine Chest Souls', 'Lockpicking 100'], has => has('Chest Extinction'), 'There are no Chest Hunts while Chest Extinction is on.'],
  [['Wind Force'], has => has('Golden Accuracy'), 'The magnet is off with Golden Accuracy.'],
];
/** The Divinities of a set that do nothing under the rest of that set. @returns {{id, name, cost, dark, reason}[]} */
export function voidDivinities(game, save, activeIds, opts = {}) {
  return voidOf(context(game, save, opts), new Set(activeIds));
}

/** The effect of switching one Divinity on (or off, when it is active) from the set in the save. Null when the model has no number. */
export function divinityToggle(game, save, id, opts = {}) {
  const ctx = context(game, save, opts), e = ctx.byId.get(id);
  if (!e) return null;
  const on = ctx.current.has(id), next = new Set(ctx.current);
  if (on) next.delete(id); else { next.add(id); if (e.group) for (const o of ctx.effects) if (o.group === e.group && o.id !== id) next.delete(o.id); }
  const before = evaluateDivinitySet(game, save, ctx.current, opts), after = evaluateDivinitySet(game, save, next, opts), cmp = compareSets(before, after);
  return { id, name: e.name, cost: e.cost, dark: e.dark, wasActive: on, status: e.status, incomeRelevant: e.incomeRelevant, buckets: cmp.buckets, totals: cmp.totals,
    gain: Math.expm1(after.score - before.score), habitNotes: after.habitNotes, replaces: [...ctx.current].filter(x => !next.has(x) && x !== id).map(x => ctx.byId.get(x).name) };
}

/**
 * What having one Divinity ON is worth with the rest of the current set, whether it is active or not: the relative
 * change from "off" to "on" of the goal, of every bucket and of the totals, and the gain per Divinity Point.
 * Null gains when the model has no number for it.
 * @returns {{id, name, cost, dark, active, available, availabilityReason, status, incomeRelevant, gain: number|null, gainPerPoint: number|null,
 *            buckets: object|null, totals: object|null, void: string|null}}
 */
export function divinityValue(game, save, id, opts = {}) {
  const ctx = context(game, save, opts), e = ctx.byId.get(id);
  if (!e) return null;
  const active = ctx.current.has(id), av = availability(ctx, e), isVoid = voidDivinities(game, save, new Set([...ctx.current, id]), opts).find(v => v.id === id)?.reason ?? null;
  const base = { id, name: e.name, cost: e.cost, dark: e.dark, active, available: av.available, availabilityReason: av.reason, status: e.status, incomeRelevant: e.incomeRelevant, void: isVoid };
  if (!e.incomeRelevant) return { ...base, gain: null, gainPerPoint: null, buckets: null, totals: null };
  const t = divinityToggle(game, save, id, opts), flip = active ? invert : x => x, gain = active ? (t.gain <= -1 ? Infinity : 1 / (1 + t.gain) - 1) : t.gain;
  return { ...base, gain, gainPerPoint: gain / e.cost, buckets: flip(t.buckets), totals: flip(t.totals) };
}

const GOAL_TOTAL = { souls: 'soulsPerDay', coins: 'coinsPerDay', offline: 'offlineSoulsPerSecond', active: 'activeSoulsPerSecond' };

/**
 * The plain answers for the player's save.
 * @param {object} game  @param {object} save
 * @param {{activity?: object, profile?: object, assume?: object, reserve?: number, goal?: string|object}} [opts] goal: the player's mix (default 'souls' under the profile)
 * @returns {{points: object, system: object, profile: object, dark: object[], values: object[], best: {active: object, offline: object, mix: object, mixKeepingAll: object, mixWithReset: object},
 *            reset: object, ranking: object[], notValued: object[], competingUses: object[], counts: {modelled: number, partial: number, notModelled: number}, notes: string[]}}
 *   dark[i] = { id, name, cost, active, available, availabilityReason, verdict: 'on' | 'off' | 'either' | 'your choice', forOtherGoal: {goal, gain} | null,
 *               reason, reasonParts: [{input, label, value, unit, text, threshold}], effect: {buckets, totals} | null, void, upside, downside }
 *     verdict follows the chosen goal only: when the goal does not move it is 'either', and forOtherGoal names the goal that does.
 *   values: every Divinity with an income number, active or not: what having it on is worth and the gain per Divinity Point (divinityValue).
 *   best.*: optimizeDivinities results; active / offline / mix / mixWithReset may switch off Dark Divinities without an income number to free
 *   points (`freed`); mixKeepingAll keeps every one of them. ranking: inactive, available Divinities with a positive gain, by gain per point.
 */
export function divinityAdvice(game, save, opts = {}) {
  const ctx = context(game, save, opts), goal = opts.goal ?? 'souls', P = ctx.state.points, EPS = 5e-4;
  const pct = x => (x == null ? 'n/a' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(Math.abs(x) < 0.01 ? 2 : 1)}%`);
  const o = { ...opts, goal }, goalKey = typeof goal === 'string' ? GOAL_TOTAL[goal] ?? 'soulsPerDay' : 'soulsPerDay';
  const values = ctx.effects.filter(e => e.incomeRelevant).map(e => divinityValue(game, save, e.id, o));
  const valueOf = new Map(values.map(v => [v.id, v]));
  const dark = ctx.effects.filter(e => e.dark).map(e => {
    const active = ctx.current.has(e.id), av = availability(ctx, e), parts = reasonParts(ctx, e);
    const base = { id: e.id, name: e.name, cost: e.cost, active, available: av.available, availabilityReason: av.reason, status: e.status, scopes: e.scopes, upside: e.upside, downside: e.downside, reasonParts: parts, forOtherGoal: null,
      void: voidDivinities(game, save, new Set([...ctx.current, e.id]), opts).find(v => v.id === e.id)?.reason ?? null };
    if (!e.incomeRelevant) return { ...base, verdict: 'your choice', effect: null, reason: `${e.status === 'not modelled' ? 'No income number' : 'No income effect'}: ${e.reason}` };
    const v = valueOf.get(e.id), T = v.totals, main = typeof goal === 'string' ? T[goalKey] ?? 0 : v.gain;
    // the verdict follows the chosen goal only; another goal that moves is reported apart
    const others = Object.entries(GOAL_TOTAL).filter(([g]) => g !== goal).map(([g, k]) => ({ goal: g, gain: T[k] ?? 0 })).filter(x => Math.abs(x.gain) > EPS).sort((a, b) => Math.abs(b.gain) - Math.abs(a.gain));
    const verdict = base.void ? 'either' : main > EPS ? 'on' : main < -EPS ? 'off' : 'either';
    const inputs = parts.length ? ` Inputs: ${parts.map(x => x.text + (x.threshold ? `; ${x.threshold.text}` : '')).join('. ')}.` : '';
    return { ...base, verdict, forOtherGoal: verdict === 'either' && others.length ? others[0] : null, effect: { buckets: v.buckets, totals: v.totals },
      reason: `${base.void ? `No effect with your current set: ${base.void} ` : ''}On: souls per day ${pct(T.soulsPerDay)} (active play ${pct(T.activeSoulsPerSecond)}, game closed ${pct(T.offlineSoulsPerSecond)}), coins per day ${pct(T.coinsPerDay)}. ${e.reason}${inputs}` };
  });
  const run = (g, extra = {}) => optimizeDivinities(game, save, { ...opts, goal: g, ...extra });
  const best = { active: run('active', { freeDark: true }), offline: run('offline', { freeDark: true }), mix: run(goal, { freeDark: true }), mixKeepingAll: run(goal), mixWithReset: run(goal, { allowReset: true, freeDark: true }) };
  const extra = best.mixWithReset.gain.score - best.mix.gain.score;
  const reset = { cost: P.resetDivinitiesCost ?? 20, gainWithout: best.mix.gain.score, gainWith: best.mixWithReset.gain.score, worthIt: extra > 0.005,
    reason: extra > 0.005 ? `A Reset lets you drop ${best.mixWithReset.switchOff.filter(x => !x.dark).map(x => x.name).join(', ') || 'normal Divinities'} and re-pick: ${pct(extra)} more than toggling alone, for ${P.resetDivinitiesCost ?? 20} Divinity Points lost for good.`
      : `No: switching Dark Divinities gets you the same set; a Reset would only lose ${P.resetDivinitiesCost ?? 20} Divinity Points.` };
  const ranking = values.filter(v => !v.active && v.available && !v.void && v.gain > 1e-9).map(v => ({ id: v.id, name: v.name, cost: v.cost, dark: v.dark, gain: v.gain, gainPerPoint: v.gainPerPoint, affordableNow: v.cost <= P.left, buckets: v.buckets, totals: v.totals }))
    .sort((a, b) => b.gainPerPoint - a.gainPerPoint);
  const count = s => ctx.effects.filter(e => e.status === s).length;
  return {
    points: { total: P.total, allocated: P.allocated, left: P.left, reserve: opts.reserve ?? 0 }, system: ctx.system, profile: ctx.profile, goal, dark, values, best, reset, ranking,
    notValued: ctx.effects.filter(e => e.status === 'not modelled').map(e => ({ id: e.id, name: e.name, cost: e.cost, dark: e.dark, active: ctx.current.has(e.id), scopes: e.scopes, upside: e.upside, downside: e.downside, reason: e.reason })),
    competingUses: [
      { use: 'Armory item upgrade', cost: `${P.armoryItemUpgrade?.base ?? 80} + ${P.armoryItemUpgrade?.perLevel ?? 20} x level Divinity Points per upgrade`, consumes: true },
      { use: 'Ultra Reset of the Stones of Time', cost: P.ultraReset?.cost ?? null, consumes: true, covered: P.ultraReset?.covered ?? null, note: '1 Divinity Point per Ultra Slayer Point in the stones; it must be unallocated, so Dark Divinities may have to be switched off first.' },
      { use: 'Reset Divinities', cost: P.resetDivinitiesCost ?? 20, consumes: true },
    ],
    counts: { modelled: count('modelled'), partial: count('partial'), notModelled: count('not modelled') },
    notes: ['Divinity Points are allocated, not spent: switching a Dark Divinity off gives its points back; a normal one stays until a Reset.',
      'Minigames and the closed game are valued with their own auto loadouts (when auto-equip is on); kills and Rage with the equipped set.',
      ...(ctx.system.enabled ? [] : ['Divinities are switched off right now: nothing counts until the Ascension Upgrade "Divinities" or "Blessing of Cronus" is active.']),
      ...ctx.profile.notes, ...ctx.activityNotes],
  };
}
const invert = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v == null ? null : v === Infinity ? -1 : v <= -1 ? Infinity : 1 / (1 + v) - 1]));

/**
 * @typedef {Object} DivinityEffect
 * @property {string} id  @property {string} name  @property {number} cost  @property {boolean} dark
 * @property {'boss'|'elementalLock'|null} group  @property {string|null} key  @property {string[]} terms  @property {string[]} scopes
 * @property {'modelled'|'partial'|'not modelled'} status  @property {string} reason  @property {string} upside  @property {string|null} downside
 */
