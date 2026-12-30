// Dolby Vision on LG (work in progress): when the LG app asks the server for a Dolby Vision stream, and what it remembers
// when the TV could not play one (dvLg.js in the LG app).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
// Where the LG app is: STROM_LG_DIR if set, else next to this project (PC layout stromcinema-lgapp\stromcinema-react, sandbox lg/stromcinema-react)
const PARENT = path.join(__dirname, '..', '..');
const firstDir = (...dirs) => dirs.find((d) => d && fs.existsSync(path.join(d, 'src'))) || null;
const LGAPP = firstDir(process.env.STROM_LG_DIR, path.join(PARENT, 'stromcinema-lgapp', 'stromcinema-react'), path.join(PARENT, 'lg', 'stromcinema-react'));
const SKIP_LG = !LGAPP && 'LG app folder not found (stromcinema-lgapp\\stromcinema-react, or set STROM_LG_DIR)';
const load = () => import(pathToFileURL(path.join(LGAPP, 'src', 'dvLg.js')).href);
const mem = () => { const m = {}; return { getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); } }; };
const info = (p, codec = 'hevc') => ({ video: { codec, dvProfile: p } });
test('asks for Dolby Vision only for HEVC profile 5 / 7 / 8, setting on, own films', { skip: SKIP_LG }, async () => {
  const { wantsDolbyVision } = await load();
  const store = mem();
  assert.equal(wantsDolbyVision({ setting: 'on', info: info(8), movieId: 'a', store }), true);
  assert.equal(wantsDolbyVision({ setting: undefined, info: info(5), movieId: 'a', store }), true, 'on by default');
  assert.equal(wantsDolbyVision({ setting: 'off', info: info(8), movieId: 'a', store }), false);
  assert.equal(wantsDolbyVision({ setting: 'on', info: info(7), movieId: 'a', store }), true, 'profile 7 is made into 8.1 by the server');
  assert.equal(wantsDolbyVision({ setting: 'on', info: info(4), movieId: 'a', store }), false);
  assert.equal(wantsDolbyVision({ setting: 'on', info: info(10, 'av1'), movieId: 'a', store }), false);
  assert.equal(wantsDolbyVision({ setting: 'on', info: null, movieId: 'a', store }), false);
  assert.equal(wantsDolbyVision({ setting: 'on', info: info(8), movieId: 'a', forceLive: true, store }), false, 'a friend\'s film');
});
test('a failed film is not tried again; two failed films block this TV for 30 days', { skip: SKIP_LG }, async () => {
  const { rememberDvFailure, dvBlocked } = await load();
  const store = mem(), now = 1e12;
  rememberDvFailure('a', store, now);
  assert.equal(dvBlocked('a', store, now), true);
  assert.equal(dvBlocked('b', store, now), false);
  rememberDvFailure('a', store, now);
  assert.equal(dvBlocked('b', store, now), false, 'the same film twice is still one film');
  rememberDvFailure('b', store, now);
  assert.equal(dvBlocked('c', store, now), true);
  assert.equal(dvBlocked('c', store, now + 31 * 86400000), false, 'tried again after 30 days');
  assert.equal(dvBlocked('a', store, now + 31 * 86400000), true, 'a film that failed stays HDR10');
  const broken = { getItem: () => '{bad json', setItem: () => { throw new Error('full'); } };
  assert.equal(dvBlocked('x', broken, now), false);
  rememberDvFailure('x', broken, now);
});
