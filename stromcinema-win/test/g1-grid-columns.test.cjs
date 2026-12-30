// Layout Grid: posters per row. The server's setup page sets the default (TV apps → Grid: posters per row); every TV and
// the Windows app can choose its own under the gear → View settings (stored on that device). Auto fits the screen:
// about 8 on a 16:9 screen, more on an ultrawide. The old "Grid on this PC" setting is gone.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `strom-${n}-`));

test('the server default: Auto or 6–20, a value that is not a choice keeps the old one', async () => {
  const dir = tmp('grid');
  fs.writeFileSync(path.join(dir, 'strom-config.json'), JSON.stringify({ libraryPaths: [], cloudUrl: '' }));
  const srv = await require('../server/strom-server.cjs').start({ dataDir: dir, port: 0, mdns: false });
  const base = `http://127.0.0.1:${srv.port}`;
  const post = (u, b) => fetch(base + u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  const tv = async () => { const j = await (await fetch(`${base}/api/tv/settings`)).json(); return (j.settings || j).gridColumns; };
  try {
    assert.equal(await tv(), 'auto', 'Auto from the start');
    await post('/api/tv/settings', { gridColumns: '20' });
    assert.equal(await tv(), 20, 'up to 20 for an ultrawide');
    await post('/api/tv/settings', { gridColumns: 7 });
    assert.equal(await tv(), 20, '7 is not one of the choices');
    await post('/api/tv/settings', { gridColumns: 22 });
    assert.equal(await tv(), 20, '22 is not one of the choices');
    await post('/api/tv/settings', { gridColumns: 'auto' });
    assert.equal(await tv(), 'auto');
    const lib = await (await fetch(`${base}/api/tv/library`)).json();
    assert.equal(lib.settings.gridColumns, 'auto', 'the apps get it with the library');

    const setup = await (await fetch(`${base}/api/setup`)).json();
    assert.equal('pcGridColumns' in setup, false, '"Grid on this PC" is gone');
    const html = await (await fetch(`${base}/setup`)).text();
    assert.match(html, /id="gridColumns"/);
    assert.match(html, /<option value="20">20<\/option>/);
    assert.match(html, /View settings/);
    assert.doesNotMatch(html, /pcGridColumns|Grid on this PC/);
  } finally { await srv.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});

test('the Windows app no longer has a grid setting of its own outside the shelf', () => {
  for (const f of ['preload.cjs', 'main.cjs', 'player-main.cjs']) assert.doesNotMatch(read(f), /grid-columns|gridColumns/, f);
  assert.doesNotMatch(read('server/player-shell.cjs'), /gridColumns/);
});

test('View settings on the device: Grid posters per row, and the shelf uses it before the server default', () => {
  const apps = [path.join(ROOT, '..', 'android', 'strom-tv'), path.join(ROOT, '..', 'stromcinema-android', 'strom-tv'),
    path.join(ROOT, '..', 'lg', 'stromcinema-react'), path.join(ROOT, '..', 'stromcinema-lgapp', 'stromcinema-react')]
    .filter((d) => fs.existsSync(path.join(d, 'src', 'Library.jsx')));
  for (const d of apps) {
    const ls = fs.readFileSync(path.join(d, 'src', 'LocalSettings.jsx'), 'utf8');
    assert.match(ls, /const FIELDS = \[[^\]]*'gridColumns'/, d + ': stored on the device');
    assert.match(ls, /key: 'gridColumns', label: 'Grid: posters per row'/, d);
    assert.match(ls, /\[6, 8, 10, 12, 14, 16, 18, 20\]\.map\(\(n\) => \[String\(n\), String\(n\)\]\)/, d);
    assert.match(ls, /x\[0\] === String\(v\)/, d + ': a number from the server shows as its label');
    const lib = fs.readFileSync(path.join(d, 'src', 'Library.jsx'), 'utf8');
    assert.match(lib, /const settings = \{ \.\.\.serverSettings, \.\.\.local \};/, d + ': the device choice wins');
    assert.match(lib, /const w = Number\(settings\.gridColumns\);/, d);
    assert.match(lib, /w >= 4 && w <= 20/, d);
    assert.match(lib, /0\.215 \* window\.innerHeight/, d + ': Auto fits the screen');
    assert.doesNotMatch(lib, /d\.gridColumns\(\)/, d);
  }
});

test('Auto: about 8 on 16:9, more on an ultrawide', () => {
  const auto = (w, h) => Math.max(4, Math.min(20, Math.round(w / (0.215 * h))));
  assert.equal(auto(1920, 1080), 8);
  assert.equal(auto(3840, 2160), 8);
  assert.equal(auto(1280, 720), 8);
  assert.equal(auto(3440, 1440), 11);
  assert.equal(auto(5120, 1440), 17);
});
