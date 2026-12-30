// "Match the screen to the film": the right refresh rate for a film's frame rate, the Windows display switch through
// PowerShell, and mpv – switch before the film, back afterwards (also when mpv fails), smooth motion otherwise.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const rr = require('../server/refresh-rate.cjs');

test('the rate for each kind of film (Windows numbers: 23 = 23.976 Hz, 59 = 59.94 Hz)', () => {
  const all = [60, 59, 50, 30, 29, 25, 24, 23];
  assert.equal(rr.chooseRate(23.976, 60, all), 23, 'a Blu-ray film: 23.976 Hz');
  assert.equal(rr.chooseRate(23.98, 60, all), 23, 'ffmpeg prints 23.98');
  assert.equal(rr.chooseRate(24, 60, all), 24);
  assert.equal(rr.chooseRate(25, 60, all), 50, 'European TV: 50 Hz, not 25');
  assert.equal(rr.chooseRate(29.97, 60, all), 59, 'NTSC video: 59.94 Hz, not 29.97');
  assert.equal(rr.chooseRate(50, 60, all), 50);
  assert.equal(rr.chooseRate(59.94, 60, all), 59);
  assert.equal(rr.chooseRate(23.976, 60, [60, 24]), 24, 'no 23.976 Hz: 24 Hz is close enough');
  assert.equal(rr.chooseRate(23.976, 120, [120, 119, 60]), 119, 'a 120 Hz screen: 119.88 Hz is exact');
});

test('no switch when it is not needed or nothing fits', () => {
  assert.equal(rr.chooseRate(23.976, 23, [23, 24, 60]), null, 'already 23.976 Hz');
  assert.equal(rr.chooseRate(24, 120, [120, 60]), null, '120 Hz shows 24 fps evenly');
  assert.equal(rr.chooseRate(60, 60, [60, 50]), null);
  assert.equal(rr.chooseRate(23.976, 60, [60, 50]), null, 'only 60 and 50 Hz: nothing fits');
  assert.equal(rr.chooseRate(null, 60, [60, 24]), null, 'frame rate unknown');
  assert.equal(rr.chooseRate(1000, 60, [60, 24]), null, 'nonsense');
  assert.equal(rr.chooseRate(23.976, 24, [24, 23]), 23, 'close (24 Hz) becomes exact (23.976 Hz)');
});

test('Windows: one PowerShell command per action, testing the mode before changing it, for this session only', () => {
  const decode = (args) => Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
  const read = decode(rr.psArgs('read'));
  assert.match(read, /^\$Action = 'read'; \$Hz = 0;/);
  assert.match(read, /EnumDisplaySettings/);
  const set = decode(rr.psArgs('set', 23));
  assert.match(set, /^\$Action = 'set'; \$Hz = 23;/);
  // CDS_TEST (2) first, then 0: changed now, not saved – a restart of Windows brings the old rate back
  assert.ok(set.indexOf('[IntPtr]::Zero, 2, [IntPtr]::Zero)') < set.indexOf('[IntPtr]::Zero, 0, [IntPtr]::Zero)'));
  assert.ok(!/CDS_UPDATEREGISTRY|, 1, \[IntPtr\]/.test(set), 'never saved in the registry');
  assert.deepEqual(rr.psArgs('read').slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
  assert.match(decode(rr.psArgs('set', 'x; Remove-Item C:\\')), /^\$Action = 'set'; \$Hz = 0;/, 'nothing but a whole number gets in');
});

test('Windows: answers are read safely; a failure means "no switch", never an error', async () => {
  const calls = [];
  const fake = (answer) => (file, args, opts, cb) => { calls.push({ file, args }); setImmediate(() => cb(answer instanceof Error ? answer : null, answer instanceof Error ? '' : answer)); };
  let d = rr.windowsDisplay({ execFileImpl: fake('{"width":3840,"height":2160,"bpp":32,"hz":60,"rates":[60,59,24,23]}\r\n') });
  assert.deepEqual(await d.read(), { width: 3840, height: 2160, bpp: 32, hz: 60, rates: [60, 59, 24, 23] });
  assert.equal(calls[0].file, 'powershell.exe');
  d = rr.windowsDisplay({ execFileImpl: fake('{"ok":true,"code":0}') });
  assert.equal(await d.set(23), true);
  d = rr.windowsDisplay({ execFileImpl: fake('{"ok":false,"code":-2}') });
  assert.equal(await d.set(23), false, 'the screen does not have that mode');
  d = rr.windowsDisplay({ execFileImpl: fake(new Error('powershell missing')) });
  assert.equal(await d.read(), null);
  assert.equal(await d.set(23), false);
  d = rr.windowsDisplay({ execFileImpl: fake('garbage') });
  assert.equal(await d.read(), null);
  assert.equal(await d.set(23.5), false, 'only whole numbers');
});

// ─── mpv ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const FAKE = path.join(__dirname, 'fixtures', 'fake-mpv.cjs');
const viaNode = (file, args, o) => spawn(process.execPath, [file, ...args], o);

function setup(refreshMatch, screen = { width: 3840, height: 2160, bpp: 32, hz: 60, rates: [60, 59, 50, 24, 23] }, { fps = 23.976, mpvPath = FAKE, setOk = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-hz-'));
  process.env.FAKE_MPV_LOG = path.join(dir, 'log.jsonl'); process.env.FAKE_MPV_MODE = 'film';
  const events = [];
  const display = { read: async () => { events.push('read'); return screen; }, set: async (hz) => { events.push(`set ${hz}`); return setOk; } };
  const { createPlayer } = require('../mpv.cjs');
  const player = createPlayer({
    getConfig: () => ({ mpvPath, refreshMatch }), dataDir: dir, searchDirs: [dir], fileForUrl: () => null, findFfmpeg: () => null,
    spawnImpl: (f, a, o) => { events.push('mpv'); return viaNode(f, a, o); }, display, probeFps: async () => fps, settleMs: 0, log: () => {},
  });
  const args = () => (fs.existsSync(process.env.FAKE_MPV_LOG) ? fs.readFileSync(process.env.FAKE_MPV_LOG, 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter((l) => l.args).map((l) => l.args) : []);
  return { dir, player, events, args, done: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }) };
}
const film = { url: 'http://127.0.0.1:5000/api/stream/abc', title: 'The Silent Room' };
const SMOOTH = '--video-sync=display-resample';

test('Switch refresh rate: 23.976 Hz before mpv opens, 60 Hz again when it closes', async () => {
  const t = setup('switch');
  try {
    await t.player.play(film);
    assert.deepEqual(t.events, ['read', 'set 23', 'mpv', 'set 60']);
    assert.ok(!t.args()[0].includes(SMOOTH), 'switched: no smoothing needed');
  } finally { t.done(); }
});

test('Switch refresh rate: already right – no black screen; nothing fits – smooth motion instead', async () => {
  let t = setup('switch', { width: 3840, height: 2160, bpp: 32, hz: 23, rates: [60, 23] });
  try {
    await t.player.play(film);
    assert.deepEqual(t.events, ['read', 'mpv']);
    assert.ok(!t.args()[0].includes(SMOOTH));
  } finally { t.done(); }
  t = setup('switch', { width: 1920, height: 1080, bpp: 32, hz: 60, rates: [60, 50] });
  try {
    await t.player.play(film);
    assert.deepEqual(t.events, ['read', 'mpv']);
    assert.ok(t.args()[0].includes(SMOOTH), 'no rate fits: smoothed');
  } finally { t.done(); }
  t = setup('switch', undefined, { setOk: false });
  try {
    await t.player.play(film);
    assert.deepEqual(t.events, ['read', 'set 23', 'mpv'], 'a failed switch is not put back');
    assert.ok(t.args()[0].includes(SMOOTH), 'the switch failed: smoothed');
  } finally { t.done(); }
});

test('the screen is put back even when mpv cannot start', async () => {
  const t = setup('switch', undefined, { mpvPath: path.join(os.tmpdir(), 'no-such-mpv-here', 'mpv.exe') });
  try {
    const { createPlayer } = require('../mpv.cjs');
    const events = [];
    const p = createPlayer({ getConfig: () => ({ refreshMatch: 'switch' }), dataDir: t.dir, searchDirs: [t.dir], fileForUrl: () => null, findFfmpeg: () => null,
      spawnImpl: () => { const e = new Error('spawn mpv.exe ENOENT'); e.code = 'ENOENT'; throw e; },
      display: { read: async () => ({ hz: 60, rates: [60, 23] }), set: async (hz) => { events.push(hz); return true; } }, probeFps: async () => 23.976, settleMs: 0, log: () => {} });
    await assert.rejects(p.play(film));
    assert.deepEqual(events, [23, 60]);
  } finally { t.done(); }
});

test('Smooth motion and Off: no switching at all', async () => {
  let t = setup('smooth');
  try {
    await t.player.play(film);
    assert.deepEqual(t.events, ['mpv']);
    assert.ok(t.args()[0].includes(SMOOTH) && t.args()[0].includes('--interpolation'));
  } finally { t.done(); }
  t = setup('off');
  try {
    await t.player.play(film);
    assert.deepEqual(t.events, ['mpv']);
    assert.ok(!t.args()[0].includes(SMOOTH));
  } finally { t.done(); }
  t = setup(undefined);
  try {
    await t.player.play(film);
    assert.deepEqual(t.events, ['mpv'], 'not set: off');
  } finally { t.done(); }
});

test('Live TV: never a switch (every channel change would go black), but Smooth motion applies', async () => {
  const ch = { id: 'ch-' + '1'.repeat(16), name: 'One', url: 'https://tv1.example/live.m3u8', referrer: '', userAgent: '', fav: false };
  let t = setup('switch');
  process.env.FAKE_MPV_MODE = 'film';
  try {
    await t.player.play({ live: { base: '', channels: [ch], index: 0 } });
    assert.deepEqual(t.events, ['mpv']);
    assert.ok(!t.args()[0].includes(SMOOTH));
  } finally { t.done(); }
  t = setup('smooth');
  process.env.FAKE_MPV_MODE = 'film';
  try {
    await t.player.play({ live: { base: '', channels: [ch], index: 0 } });
    assert.ok(t.args()[0].includes(SMOOTH));
  } finally { t.done(); }
});

// ─── settings ──────────────────────────────────────────────────────────────────────────────────────────────────────

const hasDeps = ['express', 'axios', 'cors'].every((m) => { try { require.resolve(m); return true; } catch { return false; } });

test('Settings: "Match the screen to the film" for this PC and "Match the TV to the film" for Android TV are saved', { skip: !hasDeps && 'run npm install first' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-hz-srv-'));
  fs.writeFileSync(path.join(dir, 'strom-config.json'), JSON.stringify({ libraryPaths: [], cloudUrl: '', upnp: false, tv: { trickplay: 'off' } }));
  const srv = await require('../server/strom-server.cjs').start({ dataDir: dir, port: 0, mdns: false });
  const base = `http://127.0.0.1:${srv.port}`;
  const J = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
  const saved = () => JSON.parse(fs.readFileSync(path.join(dir, 'strom-config.json'), 'utf8'));
  try {
    assert.equal((await (await fetch(`${base}/api/setup`)).json()).refreshMatch, 'off');
    await fetch(`${base}/api/setup`, { ...J, body: JSON.stringify({ refreshMatch: 'switch' }) });
    assert.equal(saved().refreshMatch, 'switch');
    await fetch(`${base}/api/setup`, { ...J, body: JSON.stringify({ refreshMatch: 'turbo' }) });
    assert.equal(saved().refreshMatch, 'switch', 'unknown values are ignored');
    assert.equal((await (await fetch(`${base}/api/setup`)).json()).refreshMatch, 'switch');

    const tv0 = await (await fetch(`${base}/api/tv/settings`)).json();
    assert.equal(tv0.refreshRate, 'off');
    const html = await (await fetch(`${base}/setup`)).text();
    assert.match(html, /<select id="refreshMatch"><option value="off">Off<\/option><option value="smooth">Smooth motion \(no switching\)<\/option><option value="switch">Switch refresh rate<\/option><\/select>/);
    assert.match(html, /<select id="refreshRate"><option value="off">Off<\/option><option value="switch">Switch refresh rate<\/option><\/select>/);
    assert.match(html, /Real Cinema/);
    assert.match(html, /Picture Clarity/);
    const js = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
    assert.doesNotThrow(() => new Function(js));
    assert.match(js, /refreshMatch:\$\('refreshMatch'\)\.value/);
    assert.match(js, /refreshRate:\$\('refreshRate'\)\.value/);
  } finally { await srv.close(); await new Promise((r) => setTimeout(r, 50)); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});

test('the TV setting: only off / switch are kept', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'tv-api.cjs'), 'utf8');
  assert.match(src, /refreshRate: 'off',/);
  assert.match(src, /if \(raw\.refreshRate === 'off' \|\| raw\.refreshRate === 'switch'\) s\.refreshRate = raw\.refreshRate;/);
});

test('Player only has the same choice on its own settings page', { skip: !hasDeps && 'run npm install first' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-hz-pl-'));
  const shell = await require('../server/player-shell.cjs').start({ dataDir: dir, port: 0, log: () => {}, findServers: async () => [] });
  try {
    assert.equal((await (await fetch(shell.origin + '/api/player')).json()).refreshMatch, 'off');
    await fetch(shell.origin + '/api/player/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshMatch: 'smooth' }) });
    assert.equal(shell.getConfig().refreshMatch, 'smooth', 'mpv reads it at once');
    const html = await (await fetch(shell.origin + '/player-setup')).text();
    assert.match(html, /<select id="refreshMatch">/);
    assert.doesNotThrow(() => new Function(html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'))));
  } finally { await shell.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});

// ─── Android TV ────────────────────────────────────────────────────────────────────────────────────────────────────

test('Android TV: the shelf passes the setting on, the player asks for the mode once the film is ready', () => {
  const TV = (() => {
    const P = path.join(__dirname, '..', '..');
    return [path.join(P, 'stromcinema-android', 'strom-tv'), path.join(P, 'android', 'strom-tv')].find((d) => fs.existsSync(path.join(d, 'src')));
  })();
  if (!TV) return;
  const lib = fs.readFileSync(path.join(TV, 'src', 'Library.jsx'), 'utf8');
  assert.match(lib, /refreshRate: settings\.refreshRate === 'switch' \? 'switch' : 'off',   \/\/ Android TV/);
  const J = path.join(TV, 'android', 'app', 'src', 'main', 'java', 'com', 'strom', 'cinema');
  const plugin = fs.readFileSync(path.join(J, 'StromPlayerPlugin.java'), 'utf8');
  assert.match(plugin, /intent\.putExtra\("refreshRate",\s+call\.getString\("refreshRate", "off"\)\)/);
  const act = fs.readFileSync(path.join(J, 'PlayerActivity.java'), 'utf8');
  assert.match(act, /STATE_READY\) \{\n\s+matchRefreshRate\(\);/);
  assert.match(act, /lp\.preferredDisplayModeId = best;/);
  assert.match(act, /RefreshMatch\.choose\(fps, cur\.getModeId\(\)/);
  const rm = fs.readFileSync(path.join(J, 'RefreshMatch.java'), 'utf8');
  assert.match(rm, /static int choose\(float fps, int curId, int curW, int curH, float curRate/);
  assert.ok(!/import android\./.test(rm), 'plain Java, so it can be tested without a TV');
});
