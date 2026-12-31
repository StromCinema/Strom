// Movie info: own TMDB key or the shared key on the Strøm cloud (auto / cloud / own).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { removeTempDir } = require('./temp-cleanup.cjs');
const os = require('os');
const path = require('path');
const { DEFAULT_CLOUD_URL, cleanCloudUrl } = require('../server/cloud.cjs');

const CLOUD = 'https://strom-cloud.test.workers.dev';
const HEADERS = { 'X-Strom-Installation': 'SC-0000ABCD', Authorization: 'Bearer s3cret' };

/** tv-api on a fake Express app and a fake axios; returns the TMDB calls made while matching one film */
async function run(cfg, { registered = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-tmdb-'));
  const media = path.join(dir, 'Movies');
  fs.mkdirSync(media);
  fs.writeFileSync(path.join(media, 'The.Matrix.1999.1080p.mkv'), '');
  const routes = {};
  const app = new Proxy({}, { get: (_, m) => (p, ...h) => { routes[`${m} ${p}`] = h[h.length - 1]; } });
  const calls = [];
  const axios = { get: async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes('/search/')) return { data: { results: [{ id: 603, title: 'The Matrix', release_date: '1999-03-31', poster_path: null }] } };
    return { data: { id: 603, title: 'The Matrix', overview: 'x', credits: { cast: [] }, videos: { results: [] } } };
  } };
  const config = { libraryPaths: [media], trickplay: 'off', ...cfg };
  const api = require('../server/tv-api.cjs')(app, {
    getConfig: () => config, saveConfig: () => {}, baseDir: dir, axios,
    tmdbCloud: () => (registered ? { url: CLOUD, headers: HEADERS } : null),
  });
  let body;
  routes['get /api/tv/library']({ query: {} }, { json: (b) => { body = b; }, status() { return this; }, set() { return this; } });
  for (let i = 0; i < 50 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 50));
  api.stopLibraryCheck();
  await removeTempDir(dir);
  return { calls, using: api.tmdbInfo(), library: body };
}

test('new installations only use the default cloud address after explicit approval', () => {
  const { initialConfig, applyRemoteChoice } = require('../server/cloud.cjs');
  assert.equal(DEFAULT_CLOUD_URL, 'https://strom-cloud.stromweb.workers.dev');
  assert.equal(cleanCloudUrl(DEFAULT_CLOUD_URL), DEFAULT_CLOUD_URL);
  const cfg = initialConfig();
  assert.equal(cfg.cloudUrl, '');
  assert.equal(cfg.upnp, false);
  applyRemoteChoice(cfg, true, false);
  assert.equal(cfg.cloudUrl, DEFAULT_CLOUD_URL);
  assert.equal(cfg.upnp, false);
});

test('auto without a key of your own: movie info through the Strøm cloud, with the installation login, no TMDB key', async () => {
  const r = await run({});
  assert.equal(r.using, 'cloud');
  assert.ok(r.calls.length >= 2);
  for (const c of r.calls) {
    assert.ok(c.url.startsWith(`${CLOUD}/tmdb/`), c.url);
    assert.deepEqual({ id: c.opts.headers['X-Strom-Installation'], auth: c.opts.headers.Authorization }, { id: HEADERS['X-Strom-Installation'], auth: HEADERS.Authorization });
    assert.ok(!('api_key' in (c.opts.params || {})));
  }
  assert.equal(r.calls[0].url, `${CLOUD}/tmdb/search/movie`);
  assert.equal(r.calls[0].opts.params.query, 'The Matrix');
  assert.equal(r.library.tmdb, true);
});

test('auto with your own key, or "own": straight to TMDB, never to the cloud', async () => {
  for (const cfg of [{ tmdbApiKey: 'eyJmine' }, { tmdbSource: 'own', tmdbApiKey: 'abc123' }]) {
    const r = await run(cfg);
    assert.equal(r.using, 'own');
    assert.ok(r.calls.length >= 2);
    for (const c of r.calls) assert.ok(c.url.startsWith('https://api.themoviedb.org/3/'), c.url);
    if (cfg.tmdbApiKey === 'abc123') assert.equal(r.calls[0].opts.params.api_key, 'abc123');
    else assert.equal(r.calls[0].opts.headers.Authorization, 'Bearer eyJmine');
  }
});

test('"cloud" uses the shared key even when you have one; "own" without a key asks nobody', async () => {
  const c = await run({ tmdbSource: 'cloud', tmdbApiKey: 'eyJmine' });
  assert.equal(c.using, 'cloud');
  assert.ok(c.calls.every((x) => x.url.startsWith(`${CLOUD}/tmdb/`)));
  const o = await run({ tmdbSource: 'own' });
  assert.equal(o.using, 'none');
  assert.equal(o.calls.length, 0);
  assert.equal(o.library.tmdb, false);
});

test('not registered with the cloud yet and no key: nothing is asked, and it says so', async () => {
  const r = await run({}, { registered: false });
  assert.equal(r.using, 'none');
  assert.equal(r.calls.length, 0);
});
