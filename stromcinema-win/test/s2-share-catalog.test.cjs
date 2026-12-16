// Share Your Library step 2: a friend sees only the shared categories, only what is on the cover, over the direct connection.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { buildCatalog } = require('../server/share-catalog.cjs');
const { createP2P } = require('../server/p2p.cjs');
const { fakeNdc, fakeHub } = require('./p2p-fakes.cjs');

const A = 'win-' + 'a'.repeat(24), B = 'win-' + 'b'.repeat(24), E1 = 'win-' + 'e'.repeat(24), K = 'win-' + 'f'.repeat(24);
const MOVIE = { id: A, title: 'The Matrix', year: '1999', overview: 'x', cast: ['Keanu'], rating: 8.7, poster: `/api/tv/poster/${A}`, stream: `/api/stream/${A}`,
  fileName: 'The.Matrix.1999.REMUX.mkv', addedAt: 1700000000000, resumeMs: 120000, durationMs: 8000000, watched: false, type: 'bluray', badge: '4K' };
const SHOW = { id: B, title: 'Dexter', year: '2006', poster: `/api/tv/poster/${B}`, fileName: 'Dexter (2006)', addedAt: 1, episodeCount: 1, watchedCount: 1, continueId: E1,
  seasons: [{ season: 1, episodes: [{ id: E1, season: 1, episode: 1, title: 'Pilot', stream: `/api/stream/${E1}`, fileName: 'Dexter.S01E01.mkv', resumeMs: 5, durationMs: 9, watched: true }] }] };
const CATS = [{ id: 'movies', name: 'Movies', type: 'movie' }, { id: 'tv', name: 'TV series', type: 'tv' }, { id: 'c-kids', name: 'Kids', type: 'movie' }];
const lists = {
  library: (cat) => ({ movies: cat === 'movies' ? [MOVIE] : [{ ...MOVIE, id: K, title: 'Kids film' }] }),
  shows: () => ({ shows: [SHOW] }),
};

test('the catalog: only shared categories, nothing private', () => {
  const { catalog, ids } = buildCatalog({ name: 'Kalles bio', cats: CATS, allowed: ['movies', 'tv'], ...lists });
  assert.equal(catalog.name, 'Kalles bio');
  assert.deepEqual(catalog.sections.map((s) => [s.id, s.type]), [['movies', 'movie'], ['tv', 'tv']]);
  const text = JSON.stringify(catalog);
  for (const secret of ['fileName', 'REMUX', 'addedAt', 'resumeMs', 'durationMs', 'watched', 'continueId', 'stream', 'Dexter.S01E01']) assert.ok(!text.includes(secret), secret);
  assert.equal(catalog.sections[0].movies[0].title, 'The Matrix');
  assert.equal(catalog.sections[0].movies[0].poster, `/api/tv/poster/${A}`);
  assert.deepEqual(catalog.sections[1].shows[0].seasons, [{ season: 1, episodes: [{ id: E1, season: 1, episode: 1, title: 'Pilot' }] }]);
  assert.deepEqual([...ids].sort(), [A, B, E1].sort());
  assert.ok(!ids.has(K), 'the Kids category was not shared');
});

// ─── over the direct connection ────────────────────────────────────────────
const quiet = { log() {}, warn() {} };
const readAll = async (body) => { const parts = []; for await (const c of body) parts.push(c); return Buffer.concat(parts); };
const settle = () => new Promise((r) => setTimeout(r, 30));
function server(hub, ndc, id, cfg, port, extra = {}) {
  const cloud = { status: () => ({ enabled: true, id }), authHeaders: () => ({ Authorization: 'Bearer secret-' + id }), reconfigure() {} };
  return createP2P({ getConfig: () => cfg, cloud, getPort: () => port, log: quiet, ndc, WebSocketImpl: hub.FakeWebSocket, ...extra });
}
/** the owner's own HTTP server: answers what the tunnel passes on and remembers which friend the tunnel said was asking */
function ownerHttp() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, peer: req.headers['x-strom-peer'] || '' });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ url: req.url, peer: req.headers['x-strom-peer'] || '' }));
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ seen, port: srv.address().port, close: () => new Promise((r) => srv.close(r)) })));
}

test('a friend can fetch the catalog and pictures of shared titles, nothing else; removing them stops it at once', async () => {
  const hub = fakeHub(), ndc = fakeNdc(), own = await ownerHttp();
  let shared = true;
  const ids = new Set([A]);
  const shareAccess = {
    allowed: (id) => shared && id === 'SC-0000000A',
    filter: (id, p) => p === '/api/share/catalog' || (/^\/api\/tv\/poster\/(win-[0-9a-f]{24})$/.test(p) && ids.has(p.slice(15))),
  };
  const owner = server(hub, ndc, 'SC-0000000B', { cloudUrl: 'https://c' }, own.port, { shareAccess });
  const friend = server(hub, ndc, 'SC-0000000A', { cloudUrl: 'https://c' }, 1);
  const stranger = server(hub, ndc, 'SC-0000000C', { cloudUrl: 'https://c' }, 1);
  owner.start(); friend.start(); stranger.start();
  await settle();
  try {
    const cat = await friend.fetchRemote('SC-0000000B', '/api/share/catalog');
    assert.equal(cat.status, 200);
    assert.deepEqual(JSON.parse((await readAll(cat.body)).toString()), { url: '/api/share/catalog', peer: 'SC-0000000A' }, 'the tunnel says who asks');
    assert.equal((await friend.fetchRemote('SC-0000000B', `/api/tv/poster/${A}`)).status, 200);
    for (const p of [`/api/tv/poster/${B}`, '/api/tv/library', '/api/tv/categories', `/api/stream/${A}`, `/api/tv/tracks/${A}`]) {
      const r = await friend.fetchRemote('SC-0000000B', p);
      assert.equal(r.status, 403, p);
      await readAll(r.body);
    }
    assert.ok(own.seen.every((s) => s.peer === 'SC-0000000A'));
    assert.deepEqual(own.seen.map((s) => s.url), ['/api/share/catalog', `/api/tv/poster/${A}`], 'refused requests never reached the owner\'s server');
    await assert.rejects(stranger.fetchRemote('SC-0000000B', '/api/share/catalog'), /does not allow/);
    shared = false;
    const after = await friend.fetchRemote('SC-0000000B', '/api/share/catalog');
    assert.equal(after.status, 403, 'removed: refused on the open connection too');
  } finally { owner.stop(); friend.stop(); stranger.stop(); await own.close(); }
});

test('the catalog address on the owner\'s server only answers the tunnel, never the home network', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../server/strom-server.cjs'), 'utf8');
  const route = src.slice(src.indexOf("app.get('/api/share/catalog'"), src.indexOf("app.get('/api/tv/share/:id'"));
  assert.match(route, /const peer = friendOf\(req\)/);
  const fo = src.slice(src.indexOf('const friendOf = (req) =>'), src.indexOf('const p2p = p2pMod.createP2P'));
  assert.match(fo, /remoteAddress/);
  assert.ok(fo.includes('127\\.0\\.0\\.1'), 'only 127.0.0.1');
  assert.match(fo, /X-Strom-Peer/);
  assert.match(fo, /allowedCats\(id\)\.length/, 'and only a friend we share with');
  const tun = require('fs').readFileSync(require('path').join(__dirname, '../server/p2p-tunnel.cjs'), 'utf8');
  assert.match(tun, /const headers = \{ Host: `127\.0\.0\.1:\$\{port\}` \};\n\s+if \(peer\) headers\['X-Strom-Peer'\] = peer;/, 'the tunnel builds its own headers and adds the peer');
});
