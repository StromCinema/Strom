// Music: tags, albums, covers, streaming and the data-saver copy.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { removeTempDir } = require('./temp-cleanup.cjs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createMusic, parseInfo, groupAlbums, trackFrom } = require('../server/music.cjs');
const categories = require('../server/categories.cjs');
const share = require('../server/share-catalog.cjs');

const SAMPLE = `Input #0, flac, from 'x.flac':
  Metadata:
    TITLE           : Teardrop
    ARTIST          : Massive Attack
    ALBUM           : Mezzanine
    track           : 3/11
    DISC            : 1/1
    DATE            : 1998-04-20
  Duration: 00:05:30.53, start: 0.000000, bitrate: 912 kb/s
  Stream #0:0: Audio: flac, 44100 Hz, stereo, s16
  Stream #0:1: Video: mjpeg (Baseline), yuvj420p(pc), 500x500 [SAR 1:1 DAR 1:1], 90k tbr, 90k tbn (attached pic)
    Metadata:
      comment         : Cover (front)`;

test('FFmpeg\'s description becomes tags, length and codec', () => {
  const i = parseInfo(SAMPLE);
  assert.equal(i.tags.title, 'Teardrop');
  assert.equal(i.tags.comment, undefined, 'stream metadata is not file metadata');
  assert.equal(Math.round(i.durationSec), 331);
  assert.deepEqual([i.codec, i.sampleRate, i.bits, i.hasPicture], ['flac', 44100, 16, true]);
  const t = trackFrom('/m/Mezzanine/03 Teardrop.flac', i);
  assert.deepEqual([t.title, t.artist, t.album, t.track, t.disc, t.year, t.lossless], ['Teardrop', 'Massive Attack', 'Mezzanine', 3, 1, '1998', true]);
});

test('files without tags: title and track number from the name, album from the folder', () => {
  const t = trackFrom('/m/Artist - Live in Oslo/07 - Encore.mp3', parseInfo('  Duration: 00:01:00.00, start: 0\n  Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp, 320 kb/s'));
  assert.deepEqual([t.title, t.track, t.album, t.lossless], ['Encore', 7, '', false]);
  const [a] = groupAlbums('c-music', [t]);
  assert.equal(a.title, 'Live in Oslo');
  assert.equal(a.artist, 'Unknown artist');
});

test('albums: grouped by album artist + album, sorted by disc and track, various artists', () => {
  const mk = (file, o) => ({ file, title: 'x', artist: '', albumArtist: '', album: '', track: 0, disc: 0, year: '', ...o });
  const albums = groupAlbums('c-music', [
    mk('/m/A/2.flac', { album: 'One', artist: 'Band', track: 2, year: '2001' }),
    mk('/m/A/1.flac', { album: 'One', artist: 'Band', track: 1, year: '2001' }),
    mk('/m/A/d2-1.flac', { album: 'One', artist: 'Band', track: 1, disc: 2 }),
    mk('/m/C/1.flac', { album: 'Hits', artist: 'X' }), mk('/m/C/2.flac', { album: 'Hits', artist: 'Y' }),
  ]);
  const one = albums.find((a) => a.title === 'One');
  assert.deepEqual(one.tracks.map((t) => path.basename(t.file)), ['1.flac', '2.flac', 'd2-1.flac']);
  assert.equal(one.year, '2001');
  assert.equal(albums.filter((a) => a.title === 'Hits').length, 2, 'different artists without album artist: two albums');
  const va = groupAlbums('c', [mk('/m/C/1.flac', { album: 'Hits', artist: 'X', albumArtist: 'Various Artists' }), mk('/m/C/2.flac', { album: 'Hits', artist: 'Y', albumArtist: 'Various Artists' })]);
  assert.equal(va.length, 1);
  assert.equal(va[0].artist, 'Various Artists');
});

test('a music category is a type of its own and is never offered to friends', () => {
  const cats = categories.getCategories({ categories: [{ id: 'c-music', name: 'Music', type: 'music' }, { id: 'c-kids', name: 'Kids', type: 'movie' }] });
  assert.deepEqual(cats.map((c) => c.type), ['movie', 'tv', 'music', 'movie']);
  const f = share.friendAccess({ allowedCats: () => ['movies'], titleIds: () => new Set(), sessionPeer: () => '' });
  for (const p of ['/api/music/libraries', '/api/music/albums', '/api/music/stream/mus-' + 'a'.repeat(24)]) assert.equal(f.filter('SC-0000000A', p), false, p);
  const src = fs.readFileSync(path.join(__dirname, '../server/strom-server.cjs'), 'utf8');
  assert.equal((src.match(/filter\(\(c\) => c\.type !== 'music' && c\.type !== 'livetv'\)/g) || []).length, 3, 'shares, the Sharing page and the friend catalog leave music and Live TV out');
});

const has = (cmd) => { try { execFileSync(cmd, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const skip = !has('ffmpeg') && 'needs ffmpeg on PATH';

test('with FFmpeg: a real library – tags, covers from the folder and from the file, streaming with ranges, data saver', { skip, timeout: 120_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-music-'));
  const lib = path.join(dir, 'Music');
  const ff = (args) => execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args]);
  // album 1: FLAC with tags and a cover inside the files
  const a1 = path.join(lib, 'Massive Attack', 'Mezzanine');
  fs.mkdirSync(a1, { recursive: true });
  ff(['-f', 'lavfi', '-i', 'color=c=red:s=300x300', '-frames:v', '1', path.join(dir, 'red.jpg')]);
  for (const [n, title] of [[1, 'Angel'], [2, 'Risingson']]) {
    ff(['-f', 'lavfi', '-i', `sine=frequency=${300 + n * 100}:duration=3`, '-i', path.join(dir, 'red.jpg'), '-map', '0:a', '-map', '1:v', '-c:a', 'flac', '-c:v', 'mjpeg', '-disposition:v', 'attached_pic',
      '-metadata', `title=${title}`, '-metadata', 'artist=Massive Attack', '-metadata', 'album=Mezzanine', '-metadata', `track=${n}`, '-metadata', 'date=1998', path.join(a1, `0${n} ${title}.flac`)]);
  }
  // album 2: MP3 without tags, a cover.jpg in the folder
  const a2 = path.join(lib, 'Somebody - Demos');
  fs.mkdirSync(a2, { recursive: true });
  ff(['-f', 'lavfi', '-i', 'sine=frequency=500:duration=2', '-c:a', 'libmp3lame', '-b:a', '128k', path.join(a2, '01 - First idea.mp3')]);
  ff(['-f', 'lavfi', '-i', 'color=c=blue:s=200x200', '-frames:v', '1', path.join(a2, 'cover.jpg')]);

  // a tiny Express stand-in on a real HTTP server: routes with :params, req.query, res.status/json/set
  const routes = [];
  const app = new Proxy({}, { get: (_, m) => (p, ...h) => { routes.push({ m: m.toUpperCase(), re: new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn: h[h.length - 1] }); } });
  const lookups = [];
  const music = createMusic({
    getConfig: () => ({}), baseDir: dir, findFfmpeg: async () => 'ffmpeg', log: { log() {}, warn() {} },
    axios: { get: async (url) => { lookups.push(url); throw new Error('offline in the test'); } },
    categories: () => [{ id: 'c-music', name: 'Music', type: 'music' }], foldersOf: () => [lib],
  });
  music.mount(app);
  const http = require('http');
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const r = routes.find((x) => x.m === req.method && x.re.test(u.pathname));
    if (!r) { res.statusCode = 404; return res.end(); }
    req.params = u.pathname.match(r.re).groups || {};
    req.query = Object.fromEntries(u.searchParams);
    res.status = (c) => { res.statusCode = c; return res; };
    res.set = (k, v) => { res.setHeader(k, v); return res; };
    res.json = (b) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(b)); };
    r.fn(req, res);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const get = async (p, headers = {}) => {
    const r = await fetch(base + p, { headers });
    const bytes = Buffer.from(await r.arrayBuffer());
    const type = r.headers.get('content-type') || '';
    return { code: r.status, type, headers: r.headers, bytes, body: /json/.test(type) ? JSON.parse(bytes.toString()) : null };
  };
  try {
    // the first look queues the files; FFmpeg reads them in the background
    let lib1 = await get('/api/music/albums');
    for (let i = 0; i < 100 && (lib1.body.reading > 0 || lib1.body.albums.length < 2); i++) { await new Promise((r) => setTimeout(r, 100)); lib1 = await get('/api/music/albums?refresh=1'); }
    assert.equal(lib1.body.reading, 0);
    const albums = lib1.body.albums;
    assert.deepEqual(albums.map((a) => [a.artist, a.title, a.year, a.trackCount, a.lossless]), [['Massive Attack', 'Mezzanine', '1998', 2, true], ['Unknown artist', 'Demos', '', 1, false]]);
    const mez = albums[0];
    const detail = await get(`/api/music/album/${mez.id}`);
    assert.deepEqual(detail.body.tracks.map((t) => [t.track, t.title, t.codec]), [[1, 'Angel', 'flac'], [2, 'Risingson', 'flac']]);
    assert.ok(detail.body.tracks.every((t) => t.durationSec === 3));

    // covers: from inside the FLAC files, and cover.jpg in the folder; nothing was looked up online
    const c1 = await get(`/api/music/cover/${mez.id}`);
    assert.equal(c1.code, 200);
    assert.equal(c1.type, 'image/jpeg');
    assert.ok(c1.bytes.length > 500);
    const c2 = await get(`/api/music/cover/${albums[1].id}`);
    assert.equal(c2.code, 200);
    assert.equal(c2.bytes.length, fs.statSync(path.join(a2, 'cover.jpg')).size);
    assert.equal(lookups.length, 0);

    // streaming: the whole FLAC, and a range
    const t1 = detail.body.tracks[0];
    const whole = await get(`/api/music/stream/${t1.id}`);
    assert.equal(whole.code, 200);
    assert.equal(whole.type, 'audio/flac');
    assert.equal(whole.bytes.length, fs.statSync(path.join(a1, '01 Angel.flac')).size);
    const part = await get(`/api/music/stream/${t1.id}`, { range: 'bytes=10-19' });
    assert.equal(part.code, 206);
    assert.equal(part.bytes.length, 10);
    assert.equal(part.headers.get('content-range'), `bytes 10-19/${whole.bytes.length}`);

    // data saver: an AAC copy, made once
    const aac = await get(`/api/music/stream/${t1.id}?fmt=aac`);
    assert.equal(aac.code, 200);
    assert.equal(aac.type, 'audio/mp4');
    assert.ok(aac.bytes.length > 1000);
    fs.writeFileSync(path.join(dir, 'check.m4a'), aac.bytes);
    assert.equal(parseInfo(require('child_process').spawnSync('ffmpeg', ['-hide_banner', '-i', path.join(dir, 'check.m4a')]).stderr.toString()).codec, 'aac');
    assert.equal(fs.readdirSync(path.join(dir, 'music-aac')).filter((f) => f.endsWith('.m4a')).length, 1);
    assert.equal((await get('/api/music/stream/mus-' + 'f'.repeat(24))).code, 404);

    // the index is kept: a new server reads nothing again
    await new Promise((r) => setTimeout(r, 2200));
    assert.ok(fs.existsSync(path.join(dir, 'music-index.json')));
    const again = createMusic({ getConfig: () => ({}), baseDir: dir, findFfmpeg: async () => 'ffmpeg', categories: () => [{ id: 'c-music', name: 'Music', type: 'music' }], foldersOf: () => [lib] });
    assert.equal(again.view('c-music').albums.length, 2);
    assert.equal(again._queue.length, 0);
  } finally { music.stop(); await new Promise((resolve) => srv.close(resolve)); await removeTempDir(dir); }
});
