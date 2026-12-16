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
