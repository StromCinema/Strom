// How each film reaches someone outside: Direct, Sound converted, Picture converted – for Strøm Web and for a friend.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { removeTempDir } = require('./temp-cleanup.cjs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { verdictOf } = require('../server/delivery.cjs');
const { buildCatalog } = require('../server/share-catalog.cjs');

const copyDirect = { video: 'copy', direct: true, why: 'Original picture' };
const copyHevc = { video: 'copy', direct: false, why: 'Original picture (HEVC)' };
const encode = { video: 'encode', direct: false, why: 'Converted to 1080p · 5 Mbit/s' };
const A = (codec) => [{ codec, default: true }];

test('Strøm Web: the same rules as playback', () => {
  assert.equal(verdictOf({ plan: copyDirect, audio: A('AAC'), client: 'web' }).kind, 'direct');
  const dts = verdictOf({ plan: copyDirect, audio: A('DTS'), client: 'web' });
  assert.deepEqual([dts.kind, dts.label, dts.why], ['sound', 'Sound converted', 'DTS → AAC, original picture']);
  assert.equal(verdictOf({ plan: copyHevc, audio: A('AAC'), client: 'web' }).kind, 'sound', 'HEVC copy still goes through a live stream');
  const enc = verdictOf({ plan: encode, audio: A('TrueHD'), client: 'web' });
  assert.deepEqual([enc.kind, enc.why], ['picture', 'Converted to 1080p · 5 Mbit/s · TrueHD → AAC']);
  assert.equal(verdictOf({ plan: copyDirect, audio: [], client: 'web' }).kind, 'direct', 'no sound at all');
  assert.equal(verdictOf({ plan: copyDirect, audio: [{ codec: 'DTS' }, { codec: 'AAC', default: true }], client: 'web' }).kind, 'direct', 'the default track counts');
});

test('a friend\'s TV: Dolby Digital and AAC pass, other sound becomes Dolby Digital', () => {
  assert.equal(verdictOf({ plan: copyHevc, audio: A('Dolby Digital'), client: 'friend' }).kind, 'direct');
  assert.equal(verdictOf({ plan: copyDirect, audio: A('AAC'), client: 'friend' }).kind, 'direct');
  assert.equal(verdictOf({ plan: copyDirect, audio: A('DTS-HD MA'), client: 'friend' }).why, 'DTS-HD MA → Dolby Digital, original picture');
  assert.equal(verdictOf({ plan: encode, audio: A('Dolby Digital'), client: 'friend' }).kind, 'picture');
});

test('the friend catalog carries the verdict for each film and episode', () => {
  const W = (c) => 'win-' + c.repeat(24);
  const { catalog } = buildCatalog({
    name: 'K', cats: [{ id: 'movies', name: 'Movies', type: 'movie' }, { id: 'tv', name: 'TV series', type: 'tv' }], allowed: ['movies', 'tv'],
    library: () => ({ movies: [{ id: W('a'), title: 'A' }, { id: W('b'), title: 'B' }] }),
    shows: () => ({ shows: [{ id: W('c'), title: 'S', seasons: [{ season: 1, episodes: [{ id: W('d'), season: 1, episode: 1 }] }] }] }),
    deliveryOf: (id) => (id === W('a') ? { kind: 'sound', label: 'Sound converted', why: 'x' } : id === W('d') ? { kind: 'direct', label: 'Direct', why: 'y' } : null),
  });
  assert.equal(catalog.sections[0].movies[0].delivery.kind, 'sound');
  assert.equal(catalog.sections[0].movies[1].delivery, undefined, 'not read yet: no badge');
  assert.equal(catalog.sections[1].shows[0].seasons[0].episodes[0].delivery.kind, 'direct');
});

const has = (cmd) => { try { execFileSync(cmd, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const skip = !has('ffmpeg') && 'needs ffmpeg on PATH';

test('with FFmpeg: a real library gets Direct, Sound converted and Picture converted, read once in the background', { skip, timeout: 120_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-dlv-'));
  const media = path.join(dir, 'Movies');
  fs.mkdirSync(media);
  const ff = (args) => execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=25', '-f', 'lavfi', '-i', 'sine', '-t', '3', ...args]);
  ff(['-c:v', 'libx264', '-b:v', '2M', '-c:a', 'aac', path.join(media, 'Easy.2020.mp4')]);                                          // H.264 + AAC
  ff(['-c:v', 'libx264', '-b:v', '2M', '-c:a', 'ac3', path.join(media, 'Boot.1981.mkv')]);                                           // H.264 + Dolby Digital
  ff(['-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-b:v', '2M', '-c:a', 'ac3', '-x265-params', 'log-level=error', path.join(media, 'Heavy.2023.mkv')]);   // HEVC 10-bit
  const routes = {};
  const app = new Proxy({}, { get: (_, m) => (p, ...h) => { routes[`${m} ${p}`] = h[h.length - 1]; } });
  const api = require('../server/tv-api.cjs')(app, { getConfig: () => ({ libraryPaths: [media], trickplay: 'off', remoteQuality: 'fhd' }), saveConfig() {}, baseDir: dir, axios: { get: async () => { throw new Error('offline'); } } });
  const ask = (hevc) => new Promise((resolve) => routes['get /api/tv/delivery']({ query: { hevc: hevc ? '1' : '0' } }, { json: resolve }));
  try {
    let r = await ask(false);
    assert.ok(r.reading > 0 || Object.keys(r.items).length < 3, 'formats are read in the background first');
    for (let i = 0; i < 100 && (r.reading > 0 || Object.keys(r.items).length < 3); i++) { await new Promise((ok) => setTimeout(ok, 150)); r = await ask(false); }
    const byTitle = {};
    for (const m of api.library('').movies) byTitle[m.title] = m.id;
    assert.equal(r.items[byTitle.Easy].kind, 'direct');
    assert.equal(r.items[byTitle.Boot].kind, 'sound');
    assert.match(r.items[byTitle.Boot].why, /^Dolby Digital → AAC/);
    assert.equal(r.items[byTitle.Heavy].kind, 'picture', 'a browser without HEVC');
    assert.equal((await ask(true)).items[byTitle.Heavy].kind, 'sound', 'a browser with HEVC: the picture is copied');
    // a friend's TV: Dolby Digital passes, so Boot needs nothing converted; Heavy (HEVC, within Remote quality) is copied too
    assert.equal(api.deliveryOf(byTitle.Boot, 'friend').kind, 'direct');
    assert.equal(api.deliveryOf(byTitle.Heavy, 'friend').kind, 'direct');
    assert.equal(api.deliveryOf(byTitle.Easy, 'friend').kind, 'direct');
    // with a small share of the upload, even the easy film needs a smaller picture
    assert.equal(api.deliveryOf(byTitle.Easy, 'web', 1e6).kind, 'picture');
    await new Promise((ok) => setTimeout(ok, 3200));
    assert.ok(fs.existsSync(path.join(dir, 'media-index.json')), 'kept for the next start');
    // the next start: the TV apps' library carries each film's sound format (for their own Direct / Sound badge)
    const app2 = new Proxy({}, { get: () => () => {} });
    const api2 = require('../server/tv-api.cjs')(app2, { getConfig: () => ({ libraryPaths: [media], trickplay: 'off' }), saveConfig() {}, baseDir: dir, axios: { get: async () => { throw new Error('offline'); } } });
    const codecs = Object.fromEntries(api2.library('').movies.map((m) => [m.title, m.audioCodec]));
    assert.deepEqual(codecs, { Easy: 'AAC', Boot: 'Dolby Digital', Heavy: 'Dolby Digital' });
  } finally { api.stopLibraryCheck(); await removeTempDir(dir); }
});
