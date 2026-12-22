import { h, page, card, kv, grid, note, fmt } from './ui.js';

export default {
  id: 'about', title: 'Data & versions',
  render(ctx) {
    const meta = ctx.game.meta || {}, saveVersion = ctx.save.text('Last Played Version', '?');
    const counts = Object.entries(ctx.game.byClass).map(([k, v]) => [k, v.length]).sort((a, b) => b[1] - a[1]);
    const mismatch = meta.gameVersion && saveVersion !== '?' && meta.gameVersion !== saveVersion;
    return page('Data & versions', 'Where the numbers come from and whether they are current.',
      mismatch ? note(`The save comes from game ${saveVersion} but the data pack was built from ${meta.gameVersion}. Restart the app: the pack is rebuilt at startup when the installed game changes.`, 'warn') : null,
      grid('c2',
        card('Game data pack', kv([
          ['Game version', meta.gameVersion ?? '?'], ['Unity', meta.unityVersion ?? '?'], ['Steam build', meta.steamBuildId ?? '?'],
          ['Extracted', meta.extractedAt ? new Date(meta.extractedAt).toLocaleString('en-US') : '?'],
          ['Objects', fmt(ctx.game.byId.size)], ['Texts (en-US)', fmt(Object.keys(ctx.gamedata.loc || {}).length)],
        ])),
        card('Save', kv([
          ['Game version in save', saveVersion], ['Written', new Date(ctx.saveMtime * 1000).toLocaleString('en-US')],
          ['Entries', fmt(ctx.save.int.size + ctx.save.str.size + ctx.save.float.size)],
        ]), h('p', { class: 'muted' }, 'The app reads the save file the game keeps on this computer. If you played on another device, start the game here once so it syncs. Account identifiers are never loaded into the app, and nothing is sent over the network.'))),
      h('h2', null, 'Where the numbers come from'),
      card(null, h('ul', null,
        h('li', null, 'Item, enemy, stone, upgrade and cost values: read from the installed game files.'),
        h('li', null, 'Your progress: read from the save file.'),
        h('li', null, 'Formulas are not in the game files. The Rage / Offline / Chest Hunt models and the Stones of Time valuation are re-implementations of community spreadsheets (Armory-Rage Calculator by Wanwan, Stones of Time Megasheet by Nesth and cdjblue), checked number by number, with known bugs fixed.'))),
      h('h2', null, 'Game objects by class'),
      card(null, h('div', { class: 'grid auto' }, counts.map(([k, n]) => h('div', null, h('span', { class: 'num' }, fmt(n)), ' ', h('span', { class: 'muted' }, k))))));
  },
};
