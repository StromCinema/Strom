// How this PC is used (first start): server and player / server only / player only, and older configs.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { modeOf, MODES, WELCOME_HTML, startsInDemo } = require('../server/welcome.cjs');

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

test('welcome saves choices only after demo or setup, forwards only with explicit permission, and skips Cloud for player-only', async () => {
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
  assert.equal(a.el('vStart').hidden, false);
  assert.equal(a.saved.length, 0, 'no save or network setup before final choice');
  await a.el('tryDemo').onclick();
  assert.deepEqual(a.saved, [{ mode: 'both', remoteAccess: false, automaticForwarding: false, firstUse: 'demo' }]);
  assert.deepEqual(a.done, ['both']);
  const b = await run();
  b.modes.find(x=>x.dataset.mode==='server').onclick();
  b.el('remoteAccess').checked = true; b.el('remoteAccess').onchange();
  assert.equal(b.el('automaticForwarding').disabled, false);
  assert.equal(b.el('automaticForwarding').checked, false);
  b.el('automaticForwarding').checked = true; b.el('automaticForwarding').onchange();
  await b.el('continueCloud').onclick();
  b.el('backCloud').onclick();
  assert.equal(b.el('vCloud').hidden, false);
  assert.equal(b.el('remoteAccess').checked, true);
  assert.equal(b.el('automaticForwarding').checked, true);
  await b.el('continueCloud').onclick();
  await b.el('startSetup').onclick();
  assert.deepEqual(b.saved, [{ mode: 'server', remoteAccess: true, automaticForwarding: true, firstUse: 'setup' }]);
  assert.deepEqual(b.done, ['server']);
  const c = await run();
  await c.modes.find(x=>x.dataset.mode==='player').onclick();
  assert.deepEqual(c.saved, [{ mode: 'player' }]);
  assert.equal(c.el('vCloud').hidden, true);
  assert.equal(c.el('vStart').hidden, true);
});

test('demo startup preference applies only before own media folders are configured', () => {
  assert.equal(startsInDemo({mode: 'both', libraryPaths: []}), false);
  assert.equal(startsInDemo({mode: 'both', demoUntilConfigured: true, libraryPaths: []}), true);
  assert.equal(startsInDemo({mode: 'server', demoUntilConfigured: true, libraryPaths: []}), true);
  assert.equal(startsInDemo({mode: 'both', demoUntilConfigured: true, libraryPaths: ['D:/Films']}), false);
});

test('Windows opens the demo shelf with a setup action and never opens Settings over the demo on first start', () => {
  const fs = require('node:fs'), path = require('node:path');
  const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  const main = read('main.cjs');
  assert.match(main, /startsInDemo\(srv.getConfig\(\)\) \? '\/\?demo=1' : '\/'/);
  assert.match(main, /else if \(noFolders && !demo\) openSettings\(\)/);
  assert.match(main, /if \(firstStart && demo\) createMainWindow\(\)/);
  assert.match(main, /startMode\(mode, true\);[\s\S]*?w.close\(\)/);
  const srv = read('server/strom-server.cjs');
  assert.match(srv, /if \(config.libraryPaths.length\) delete config.demoUntilConfigured;/);
  assert.match(srv, /if \(firstStart && b.firstUse === 'demo' && !\(config.libraryPaths \|\| \[\]\).length\) config.demoUntilConfigured = true;/);
  const bundleName = read('web/index.html').match(/src="\/assets\/([^"]+\.js)"/)[1];
  const bundle = read('web/assets/' + bundleName);
  assert.ok(bundle.includes('desktopDemoStart=Ne&&new URLSearchParams(window.location.search).get(`demo`)===`1`'));
  assert.ok(bundle.includes('desktopDemoStart?`demo.strom-cinema`'));
  assert.ok(bundle.includes('children:`Set up my library`'));
  assert.ok(bundle.includes('window.history.replaceState(null,``,`/`)'));
});
