// Share Your Library step 3: a friend plays our films – converted by Remote quality, only their own sessions, never the file.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { removeTempDir } = require('./temp-cleanup.cjs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { friendAccess } = require('../server/share-catalog.cjs');
const tunnel = require('../server/p2p-tunnel.cjs');

const A = 'win-' + 'a'.repeat(24), X = 'win-' + 'b'.repeat(24);
const MINE = '11111111-1111-1111-1111-111111111111', THEIRS = '22222222-2222-2222-2222-222222222222', OTHER = '33333333-3333-3333-3333-333333333333';

test('what a friend may ask for', () => {
  const f = friendAccess({
    allowedCats: (id) => (id === 'SC-0000000A' || id === 'SC-0000000C' ? ['movies'] : []),
    titleIds: () => new Set([A]),
    sessionPeer: (sid) => ({ [THEIRS]: 'SC-0000000A', [OTHER]: 'SC-0000000C' })[sid] || '',
  });
  const ok = (p, m = 'GET') => f.filter('SC-0000000A', p, m);
  assert.equal(f.allowed('SC-0000000A'), true);
  assert.equal(f.allowed('SC-0000000B'), false);
  for (const [p, m] of [['/api/share/catalog'], ['/api/tv/live/info'], [`/api/tv/poster/${A}`], [`/api/tv/tracks/${A}`], [`/api/tv/mediainfo/${A}`], [`/api/tv/subtitle/${A}/0`],
    [`/api/tv/embedded-sub/${A}/2?from=60&dur=300`], [`/api/tv/live/${A}/start`, 'POST'],
    [`/api/tv/live/${THEIRS}/index.m3u8`], [`/api/tv/live/${THEIRS}/seg_000004.ts`], [`/api/tv/live/${THEIRS}/status`], [`/api/tv/live/${THEIRS}/seek`, 'POST'], [`/api/tv/live/${THEIRS}?reason=stop`, 'DELETE']]) {
    assert.equal(ok(p, m), true, `${m || 'GET'} ${p}`);
  }
  for (const [p, m] of [[`/api/stream/${A}`], [`/api/tv/poster/${X}`], [`/api/tv/tracks/${X}`], [`/api/tv/live/${X}/start`, 'POST'], [`/api/tv/live/${A}/start`, 'GET'],
    [`/api/tv/live/${MINE}/index.m3u8`], [`/api/tv/live/${OTHER}/index.m3u8`], [`/api/tv/live/${OTHER}`, 'DELETE'], [`/api/tv/live/${MINE}/seek`, 'POST'],
    ['/api/tv/library'], ['/api/tv/progress', 'POST'], ['/api/setup'], [`/api/tv/live/plan/${A}`]]) {
    assert.equal(ok(p, m), false, `${m || 'GET'} ${p}`);
  }
});

test('the viewer\'s server: a live session on the friend\'s server becomes an address of its own', () => {
  const s = tunnel.rewriteAddresses({ sessionId: THEIRS, url: `/api/tv/live/${THEIRS}/index.m3u8`, video: 'Converted to 720p · 3 Mbit/s' }, 'SC-0000000B');
  assert.equal(s.url, `/api/remote/SC-0000000B/api/tv/live/${THEIRS}/index.m3u8`);
  assert.equal(tunnel.isAllowed(`/api/tv/live/${A}/start`, 'POST'), true);
  assert.equal(tunnel.isAllowed(`/api/tv/live/${THEIRS}/seek`, 'POST'), true);
  assert.equal(tunnel.isAllowed(`/api/tv/live/${THEIRS}?reason=x`, 'DELETE'), true);
});

const has = (cmd) => { try { execFileSync(cmd, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const skip = !(has('ffmpeg') && has('ffprobe')) && 'needs ffmpeg and ffprobe on PATH';

test('with FFmpeg: a friend\'s playback follows Remote quality, and only that friend can seek or stop it', { skip, timeout: 180_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-fplay-'));
  t.after(() => removeTempDir(dir));
  const media = path.join(dir, 'Movies');
  fs.mkdirSync(media);
  const film = path.join(media, 'Testfilm.2020.1080p.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '12', '-c:v', 'libx264', '-b:v', '12M', '-g', '25', '-c:a', 'ac3', '-ac', '6', film]);
  const routes = {};
  const app = new Proxy({}, { get: (_, m) => (p, ...h) => { routes[`${m} ${p}`] = h[h.length - 1]; } });
  const config = { libraryPaths: [media], trickplay: 'off', remoteQuality: 'hd' };   // 720p · 3 Mbit/s for friends
  const api = require('../server/tv-api.cjs')(app, { getConfig: () => config, saveConfig() {}, baseDir: dir, axios: { get: async () => { throw new Error('offline'); } },
    friendOf: (req) => req.friend || '' });
  const call = (route, req) => new Promise((resolve) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); }, set() { return this; }, end() { resolve({ code: this.code }); } };
    routes[route]({ query: {}, ip: '127.0.0.1', ...req }, res);
  });
  const id = api.library('').movies[0].id;
  try {
    const start = await call('post /api/tv/live/:id/start', { params: { id }, body: { audioTrack: 0 }, friend: 'SC-0000000A' });
    assert.equal(start.code, 202, JSON.stringify(start.body));
    assert.match(start.body.video, /^Converted to 720p/);
    assert.equal(start.body.audioMode, 'ac3', 'Dolby Digital, like for our own TVs');
    const sid = start.body.sessionId;
    assert.equal(api.sessionPeer(sid), 'SC-0000000A');
    let st;
    for (let i = 0; i < 600; i++) { st = (await call('get /api/tv/live/:sessionId/status', { params: { sessionId: sid } })).body; if (st.ready || st.state === 'error') break; await new Promise((r) => setTimeout(r, 100)); }
    assert.equal(st.ready, true, st.error);
    const seg = path.join(dir, 'live-transcode', sid, 'seg_000000.ts');
    const h = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=height', '-of', 'csv=p=0', seg]).toString().trim();
    assert.equal(h.split(/\s+/)[0], '720', JSON.stringify(h));

    // another friend, our own TV, or another film: refused
    assert.equal((await call('post /api/tv/live/:sessionId/seek', { params: { sessionId: sid }, body: { startAt: 5, mediaId: id }, friend: 'SC-0000000C' })).code, 403);
    assert.equal((await call('post /api/tv/live/:sessionId/seek', { params: { sessionId: sid }, body: { startAt: 5, mediaId: id } })).code, 403);
    const seek = await call('post /api/tv/live/:sessionId/seek', { params: { sessionId: sid }, body: { startAt: 5, mediaId: id }, friend: 'SC-0000000A' });
    assert.equal(seek.code, 202);
    assert.match(seek.body.video, /^Converted to 720p/, 'seeking keeps the friend\'s quality');
    assert.equal(api.sessionPeer(seek.body.sessionId), 'SC-0000000A');
    // the TV players restart further on with replaceSessionId: allowed for the friend's own session, not for ours
    const own0 = await call('post /api/tv/live/:id/start', { params: { id }, body: { audioTrack: 0, startAt: 2 } });
    const tryOurs = await call('post /api/tv/live/:id/start', { params: { id }, body: { audioTrack: 0, startAt: 8, replaceSessionId: own0.body.sessionId }, friend: 'SC-0000000A' });
    assert.ok(api.sessionPeer(tryOurs.body.sessionId) === 'SC-0000000A');
    assert.ok((await call('get /api/tv/live/:sessionId/status', { params: { sessionId: own0.body.sessionId } })).code === 200, 'our session was not stopped');
    const re = await call('post /api/tv/live/:id/start', { params: { id }, body: { audioTrack: 0, startAt: 9, replaceSessionId: tryOurs.body.sessionId }, friend: 'SC-0000000A' });
    assert.equal(api.sessionPeer(tryOurs.body.sessionId), '', 'the replaced friend session is forgotten');
    assert.equal(api.sessionPeer(re.body.sessionId), 'SC-0000000A');
    for (const sid of [own0.body.sessionId, re.body.sessionId]) await call('delete /api/tv/live/:sessionId', { params: { sessionId: sid } });
    // our own TV still gets the copied picture
    const own = await call('post /api/tv/live/:id/start', { params: { id }, body: { audioTrack: 0 } });
    assert.equal(own.code, 202);
    assert.ok(!own.body.video, 'own TV: picture copied');
    assert.equal(api.sessionPeer(own.body.sessionId), '');
    await call('delete /api/tv/live/:sessionId', { params: { sessionId: seek.body.sessionId } });
    assert.equal(api.sessionPeer(seek.body.sessionId), '');
    await call('delete /api/tv/live/:sessionId', { params: { sessionId: own.body.sessionId } });
  } finally { api.stopLibraryCheck(); for (const sid of api.liveSessionIds()) api.stopLive(sid, 'test cleanup'); }
});

test('through the direct connection: start (POST with body) and stop (DELETE) reach the owner only when allowed', async () => {
  const http = require('http');
  const { createP2P } = require('../server/p2p.cjs');
  const { fakeNdc, fakeHub, waitSignals } = require('./p2p-fakes.cjs');
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => { seen.push({ m: req.method, url: req.url, body, peer: req.headers['x-strom-peer'] }); res.setHeader('Content-Type', 'application/json'); res.statusCode = 202; res.end(JSON.stringify({ sessionId: THEIRS, url: `/api/tv/live/${THEIRS}/index.m3u8` })); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const hub = fakeHub(), ndc = fakeNdc(), quiet = { log() {}, warn() {} };
  const mk = (id, port, extra) => createP2P({ getConfig: () => ({ cloudUrl: 'https://c' }), cloud: { status: () => ({ enabled: true, id }), authHeaders: () => ({ Authorization: 'Bearer s' }), reconfigure() {} }, getPort: () => port, log: quiet, ndc, WebSocketImpl: hub.FakeWebSocket, ...extra });
  const owner = mk('SC-0000000B', srv.address().port, { shareAccess: friendAccess({ allowedCats: () => ['movies'], titleIds: () => new Set([A]), sessionPeer: (sid) => (sid === THEIRS ? 'SC-0000000A' : '') }) });
  const friend = mk('SC-0000000A', 1);
  owner.start(); friend.start();
  const drain = async (r) => { const p = []; for await (const c of r.body) p.push(c); return Buffer.concat(p).toString(); };
  try {
    await waitSignals(owner, friend);
    const r = await friend.fetchRemote('SC-0000000B', `/api/tv/live/${A}/start`, undefined, { method: 'POST', body: { audioTrack: 1, startAt: 0 } });
    assert.equal(r.status, 202);
    assert.equal(JSON.parse(await drain(r)).sessionId, THEIRS);
    assert.deepEqual(seen[0], { m: 'POST', url: `/api/tv/live/${A}/start`, body: '{"audioTrack":1,"startAt":0}', peer: 'SC-0000000A' });
    const notShared = await friend.fetchRemote('SC-0000000B', `/api/tv/live/${X}/start`, undefined, { method: 'POST', body: { audioTrack: 0 } });
    assert.equal(notShared.status, 403); await drain(notShared);
    const stopMine = await friend.fetchRemote('SC-0000000B', `/api/tv/live/${MINE}`, undefined, { method: 'DELETE' });
    assert.equal(stopMine.status, 403, 'cannot stop the owner\'s own TV'); await drain(stopMine);
    const stop = await friend.fetchRemote('SC-0000000B', `/api/tv/live/${THEIRS}`, undefined, { method: 'DELETE' });
    assert.equal(stop.status, 202); await drain(stop);
    assert.deepEqual(seen.map((x) => x.m), ['POST', 'DELETE']);
  } finally { owner.stop(); friend.stop(); await new Promise((r) => srv.close(r)); }
});
