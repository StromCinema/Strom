// How this PC is used (first start): server and player / server only / player only, and older configs.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { modeOf, MODES, WELCOME_HTML } = require('../server/welcome.cjs');

test('modes: a new install has not chosen yet; older installs keep how they ran', () => {
  assert.equal(modeOf({ libraryPaths: [] }), '', 'first start: ask');
  assert.equal(modeOf({ libraryPaths: ['D:\\Films'] }), 'both', 'set up before modes existed: shelf on this PC');
  assert.equal(modeOf({ libraryPaths: ['D:\\Films'], serverOnly: true }), 'server', 'old "server only" setting');
  assert.equal(modeOf({ libraryPaths: [], mode: 'player' }), 'player');
  assert.equal(modeOf({ libraryPaths: [], mode: 'nonsense', serverOnly: false }), '');
  assert.deepEqual(MODES, ['both', 'server', 'player']);
});

test('modes: the welcome page has the three choices and the Strøm Web box', () => {
  for (const m of MODES) assert.match(WELCOME_HTML, new RegExp(`data-mode="${m}"`));
  assert.match(WELCOME_HTML, /Watch anywhere with Strøm Web/);
  assert.match(WELCOME_HTML, /\/api\/welcome\/web-seen/);
});

test('welcome defers consent until Continue, forwards only with explicit permission, and skips Cloud for player-only', async () => {
  const vm = require('node:vm');
  async function run() {
    const ids = {};
    const el = (id) => ids[id] ||= { hidden: true, checked: false, disabled: false, focus() {}, getAttribute() { return null; } };
    const modes = MODES.map(mode => ({ ...el(mode), dataset: { mode } }));
    const saved = [], done = [];
    await vm.runInNewContext(WELCOME_HTML.match(/<script>([\s\S]*?)<\/script>/)[1], {
      document: { getElementById: el, querySelectorAll: () => modes, querySelector: q => modes.find(b => q.includes(b.dataset.mode)) },
      window: { stromDesktop: { welcomeDone: mode => done.push(mode) } },
      location: { hash: '#mode' },
      fetch: async (url, opts) => {
        if (url === '/api/welcome') return { json: async () => ({ playerReady: true }) };
        saved.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({ ok: true }) };
      },
    });
    return { el, modes, saved, done };
  }
  const a = await run();
  a.modes[0].onclick();
  assert.equal(a.el('vCloud').hidden, false);
  assert.equal(a.el('automaticForwarding').disabled, true);
  assert.equal(a.saved.length, 0);
  await a.el('continueCloud').onclick();
  assert.deepEqual(a.saved, [{ mode: 'both', remoteAccess: false, automaticForwarding: false }]);
  assert.deepEqual(a.done, ['both']);
  const b = await run();
  b.modes.find(x=>x.dataset.mode==='server').onclick();
  b.el('remoteAccess').checked = true; b.el('remoteAccess').onchange();
  assert.equal(b.el('automaticForwarding').disabled, false);
  assert.equal(b.el('automaticForwarding').checked, false);
  b.el('automaticForwarding').checked = true; b.el('automaticForwarding').onchange();
  await b.el('continueCloud').onclick();
  assert.deepEqual(b.saved, [{ mode: 'server', remoteAccess: true, automaticForwarding: true }]);
  const c = await run();
  await c.modes.find(x=>x.dataset.mode==='player').onclick();
  assert.deepEqual(c.saved, [{ mode: 'player' }]);
  assert.equal(c.el('vCloud').hidden, true);
});
