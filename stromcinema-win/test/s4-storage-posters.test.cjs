// Settings → Storage (a chosen folder for temporary files, what they take, "Clear temporary files") and
// Settings → Posters (your own poster for a film or series, which TMDB never replaces).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const storage = require('../server/storage.cjs');

const has = (cmd) => { try { execFileSync(cmd, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const skipFf = !(has('ffmpeg') && has('ffprobe')) && 'needs ffmpeg and ffprobe on PATH';
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `strom-${name}-`));
const rm = (d) => { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } catch { /* Windows may still hold it */ } };

test('a folder for temporary files: a whole path, created if missing, Strøm must be able to write there', () => {
  const base = tmp('st-check');
  try {
    assert.equal(storage.checkFolder('').ok, true, 'empty = the standard folder');
    assert.equal(storage.checkFolder('StromTemp').ok, false, 'not a whole path');
    const c = storage.checkFolder(path.join(base, 'new', 'folder'));
    assert.equal(c.ok, true);
    assert.ok(fs.existsSync(path.join(base, 'new', 'folder')));
    assert.deepEqual(fs.readdirSync(path.join(base, 'new', 'folder')), [], 'the test file is removed');
    assert.equal(storage.isNetworkPath('\\\\nas\\films'), true);
    assert.equal(storage.isNetworkPath('D:\\StromTemp'), false);
    assert.equal(storage.checkFolder('StromTemp', 'win32').ok, false, 'Windows: a drive letter or \\\\server\\share is needed');
    // a folder that cannot be used: the standard one, with the reason
    const file = path.join(base, 'a-file');
    fs.writeFileSync(file, 'x');
    const r = storage.resolveTempDir({ tempFolder: path.join(file, 'sub') }, base, { warn() {} });
    assert.equal(r.dir, base);
    assert.match(r.problem, /could not be used/);
    assert.equal(storage.resolveTempDir({}, base).dir, base);
  } finally { rm(base); }
});

test('what the parts take, and clearing: a film playing now is left alone, your data is never touched', async () => {
  const data = tmp('st-data'), t = tmp('st-temp');
  try {
    fs.mkdirSync(path.join(t, 'live-transcode', 'playing-now'), { recursive: true });
    fs.mkdirSync(path.join(t, 'live-transcode', 'old-session'), { recursive: true });
    fs.writeFileSync(path.join(t, 'live-transcode', 'playing-now', 'seg_000000.ts'), Buffer.alloc(3000));
    fs.writeFileSync(path.join(t, 'live-transcode', 'old-session', 'seg_000000.ts'), Buffer.alloc(5000));
    fs.mkdirSync(path.join(t, 'trickplay'), { recursive: true });
    fs.writeFileSync(path.join(t, 'trickplay', 'win-x.jpg'), Buffer.alloc(2000));
    fs.mkdirSync(path.join(data, 'data', 'custom-posters'), { recursive: true });
    fs.writeFileSync(path.join(data, 'data', 'custom-posters', 'win-a.jpg'), Buffer.alloc(700));
    fs.writeFileSync(path.join(data, 'strom-config.json'), '{}');
    const u = await storage.usage(t, data);
    assert.equal(u.tempBytes, 10000);
    assert.equal(u.parts.find((p) => p.key === 'trickplay').bytes, 2000);
    assert.equal(u.customPosters.bytes, 700);
    const r = await storage.clearTemp(t, { keep: new Set(['playing-now']) });
    assert.equal(r.freed, 7000);
    assert.equal(r.skipped, 1);
    assert.ok(fs.existsSync(path.join(t, 'live-transcode', 'playing-now', 'seg_000000.ts')));
    assert.ok(!fs.existsSync(path.join(t, 'live-transcode', 'old-session')));
    assert.ok(fs.existsSync(path.join(data, 'data', 'custom-posters', 'win-a.jpg')));
    assert.ok(fs.existsSync(path.join(data, 'strom-config.json')));
  } finally { rm(data); rm(t); }
});

test('the direct connection and friends may fetch a poster with its version (?c=)', () => {
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'server', f), 'utf8');
  for (const f of ['p2p-tunnel.cjs', 'share-catalog.cjs']) assert.ok(src(f).includes('poster/${ID}(\\\\?c=\\\\d{1,16})?$'), f);
  const re = new RegExp('^/api/tv/poster/win-[0-9a-f]{24}(\\?c=\\d{1,16})?$');
  assert.ok(re.test('/api/tv/poster/win-0123456789abcdef01234567?c=1734567890123'));
  assert.ok(!re.test('/api/tv/poster/win-0123456789abcdef01234567?c=../x'));
});

test('the server: temporary files in the chosen folder; own posters replace TMDB until removed; the settings page has both pages', { skip: skipFf, timeout: 120_000 }, async () => {
  const dir = tmp('st-srv'), media = path.join(dir, 'Movies'), chosen = path.join(dir, 'Temp Here');
  fs.mkdirSync(media);
  // This storage/poster test does not require Dolby Vision or third-party media.
  const alphaFile = path.join(media, 'Alpha.2020.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '2', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-threads', '1', '-c:a', 'ac3', alphaFile]);
  fs.copyFileSync(alphaFile, path.join(media, 'Beta.2021.mkv'));
  fs.writeFileSync(path.join(dir, 'strom-config.json'), JSON.stringify({ libraryPaths: [{ path: media, category: 'Movies' }], tmdbApiKey: '', cloudUrl: '', tempFolder: chosen, trickplay: 'off' }));
  const srv = await require('../server/strom-server.cjs').start({ dataDir: dir, port: 0, mdns: false });
  const base = `http://127.0.0.1:${srv.port}`;
  const J = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
  try {
    // Storage
    let st = await (await fetch(`${base}/api/storage`)).json();
    assert.equal(path.resolve(st.tempInUse), path.resolve(chosen));
    assert.equal(path.resolve(st.dataDir), path.resolve(dir));
    assert.equal(st.restartNeeded, false);
    assert.equal(st.parts.length, 4);
    const lib = await (await fetch(`${base}/api/tv/library`)).json();
    const alpha = lib.movies.find((m) => /Alpha/.test(m.title + m.fileName));
    const beta = lib.movies.find((m) => /Beta/.test(m.title + m.fileName));
    const live = await (await fetch(`${base}/api/tv/live/${alpha.id}/start`, { ...J, body: JSON.stringify({ audioTrack: 0 }) })).json();
    assert.ok(live.sessionId, JSON.stringify(live));
    assert.ok(fs.existsSync(path.join(chosen, 'live-transcode', live.sessionId)), 'film pieces in the chosen folder');
    fs.mkdirSync(path.join(chosen, 'subs-cache'), { recursive: true });
    fs.writeFileSync(path.join(chosen, 'subs-cache', 'old.vtt'), Buffer.alloc(4096));
    const cleared = await (await fetch(`${base}/api/storage/clear`, { method: 'POST' })).json();
    assert.ok(cleared.freed >= 4096);
    assert.ok(fs.existsSync(path.join(chosen, 'live-transcode', live.sessionId)), 'the film playing now is left');
    assert.ok(!fs.existsSync(path.join(chosen, 'subs-cache', 'old.vtt')));
    await fetch(`${base}/api/tv/live/${live.sessionId}`, { method: 'DELETE' });
    let r = await fetch(`${base}/api/storage`, { ...J, body: JSON.stringify({ tempFolder: 'relative\\path' }) });
    assert.equal(r.status, 400);
    const next = path.join(dir, 'Next');
    st = await (await fetch(`${base}/api/storage`, { ...J, body: JSON.stringify({ tempFolder: next }) })).json();
    assert.equal(st.restartNeeded, true, 'a new folder is used after a restart');
    let cfg = JSON.parse(fs.readFileSync(path.join(dir, 'strom-config.json'), 'utf8'));
    assert.equal(cfg.tempFolder, next);
    assert.equal(path.resolve(cfg.tempFolderOld), path.resolve(chosen), 'the old folder is cleared at the next start');
    st = await (await fetch(`${base}/api/storage`, { ...J, body: JSON.stringify({ tempFolder: chosen }) })).json();
    assert.equal(st.restartNeeded, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'strom-config.json'), 'utf8')).tempFolderOld, undefined, 'back to the folder in use: nothing to clear');
    // only this PC
    r = await fetch(`${base}/api/storage/clear`, { method: 'POST', headers: { Origin: 'https://evil.example.com' } });
    assert.notEqual(r.status, 200);

    // Posters
    let p = await (await fetch(`${base}/api/posters`)).json();
    assert.equal(p.titles.length, 2);
    assert.ok(p.titles.every((t) => t.kind === 'movie' && !t.custom && t.poster === ''), 'no TMDB here: no posters yet');
    const png = path.join(dir, 'mine.png');
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=1400x2100', '-frames:v', '1', png]);
    r = await fetch(`${base}/api/posters/${alpha.id}`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: fs.readFileSync(png) });
    const up = await r.json();
    assert.equal(r.status, 200, JSON.stringify(up));
    assert.match(up.poster, new RegExp(`^/api/tv/poster/${alpha.id}\\?c=\\d+$`));
    const img = await fetch(base + up.poster);
    assert.equal(img.status, 200);
    assert.match(img.headers.get('content-type'), /jpeg/);
    const saved = path.join(dir, 'data', 'custom-posters', `${alpha.id}.jpg`);
    assert.ok(fs.existsSync(saved));
    const w = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', saved]).toString().trim();
    assert.equal(w, '1000,1500', 'made smaller, same shape');
    const lib2 = await (await fetch(`${base}/api/tv/library`)).json();
    assert.equal(lib2.movies.find((m) => m.id === alpha.id).poster, up.poster, 'the TV apps get your poster');
    assert.equal(lib2.movies.find((m) => m.id === beta.id).poster, '');
    p = await (await fetch(`${base}/api/posters`)).json();
    assert.equal(p.titles.find((t) => t.id === alpha.id).custom, true);
    // TMDB cannot take it back: even with a TMDB poster saved for the film, your own is served
    const meta = path.join(dir, 'data', 'tv-metadata.json');
    fs.mkdirSync(path.join(dir, 'data', 'tv-posters'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data', 'tv-posters', `${alpha.id}.jpg`), 'tmdb');
    const again = await fetch(`${base}/api/tv/poster/${alpha.id}`);
    assert.notEqual((await again.arrayBuffer()).byteLength, 4, 'not the TMDB file');
    // not a picture, an unknown title, another PC
    r = await fetch(`${base}/api/posters/${beta.id}`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: 'hello there, not a picture' });
    assert.equal(r.status, 400);
    r = await fetch(`${base}/api/posters/win-000000000000000000000000`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: fs.readFileSync(png) });
    assert.equal(r.status, 404);
    r = await fetch(`${base}/api/posters/${beta.id}`, { method: 'POST', headers: { 'Content-Type': 'image/png', Origin: 'https://evil.example.com' }, body: fs.readFileSync(png) });
    assert.notEqual(r.status, 200);
    // back to TMDB
    const del = await (await fetch(`${base}/api/posters/${alpha.id}`, { method: 'DELETE' })).json();
    assert.equal(del.ok, true);
    assert.ok(!fs.existsSync(saved));
    assert.equal((await (await fetch(`${base}/api/tv/library`)).json()).movies.find((m) => m.id === alpha.id).poster, '');
    void meta;

    // the settings page: both pages, and its scripts are valid JavaScript
    const html = await (await fetch(`${base}/setup`)).text();
    assert.match(html, /data-page="posters"/);
    assert.match(html, /data-page="storage"/);
    assert.match(html, /Clear temporary files/);
    assert.match(html, /D:\\StromTemp/);
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) assert.doesNotThrow(() => new vm.Script(m[1]), 'a script on the settings page');
  } finally { await srv.close(); rm(dir); }
});
