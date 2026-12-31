// The Strøm website: product page at /, Strøm Web at /app/, privacy policy at /privacy/ – on the Strøm Cloud address.
// The Windows app points at /app/, shows "Privacy policy" (Settings, the welcome box, Player only), and opens those
// links in the browser – and nothing else.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { removeTempDir } = require('./temp-cleanup.cjs');
const os = require('os');
const path = require('path');
const cloudMod = require('../server/cloud.cjs');

const hasDeps = ['express', 'axios', 'cors'].every((m) => { try { require.resolve(m); return true; } catch { return false; } });

test('the website addresses follow the Strøm Cloud address, and the default is used when Strøm Cloud is off', () => {
  const D = cloudMod.DEFAULT_CLOUD_URL;
  assert.deepEqual(cloudMod.siteUrls(''), { site: D, app: `${D}/app/`, privacy: `${D}/privacy/` });
  assert.deepEqual(cloudMod.siteUrls('https://strom.example/'), { site: 'https://strom.example', app: 'https://strom.example/app/', privacy: 'https://strom.example/privacy/' });
});

test('only addresses on the Strøm website count as ours', () => {
  const D = cloudMod.DEFAULT_CLOUD_URL;
  assert.equal(cloudMod.isSiteUrl(`${D}/privacy/`, ''), true);
  assert.equal(cloudMod.isSiteUrl(`${D}/app/`, undefined), true);
  assert.equal(cloudMod.isSiteUrl('https://strom.example/privacy/', 'https://strom.example'), true);
  assert.equal(cloudMod.isSiteUrl(`${D}.evil.example/privacy/`, ''), false, 'a look-alike host');
  assert.equal(cloudMod.isSiteUrl('https://evil.example/', ''), false);
  assert.equal(cloudMod.isSiteUrl('file:///C:/Windows/system32/calc.exe', ''), false);
  assert.equal(cloudMod.isSiteUrl(D, ''), false, 'the bare address without a path is not needed');
  assert.equal(cloudMod.isSiteUrl(`${D}/a b`, ''), false);
});

test('the server: the welcome box points at /app/, Settings knows /app/ and the privacy page', { skip: !hasDeps && 'run npm install first' }, async () => {
  for (const [cloudUrl, web] of [['', ''], ['http://127.0.0.1:8787', 'http://127.0.0.1:8787/app/']]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-site-'));
    // a Strøm Cloud on this PC only (it is not running): never the real one
    fs.writeFileSync(path.join(dir, 'strom-config.json'), JSON.stringify({ libraryPaths: [], cloudUrl, upnp: false, tv: { trickplay: 'off' } }));
    const srv = await require('../server/strom-server.cjs').start({ dataDir: dir, port: 0, mdns: false });
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      const w = await (await fetch(`${base}/api/welcome`)).json();
      assert.equal(w.webUrl, web);
      assert.equal(w.privacyUrl, cloudMod.siteUrls(cloudUrl).privacy);
      const s = await (await fetch(`${base}/api/setup`)).json();
      assert.equal(s.appUrl, web);
      assert.equal(s.privacyUrl, cloudMod.siteUrls(cloudUrl).privacy);
      const html = await (await fetch(`${base}/setup`)).text();
      assert.match(html, /<a id="privacyLink" class="privacy" href="#" target="_blank" rel="noopener">Privacy policy<\/a><a class="privacy" href="\/licenses" target="_blank" rel="noopener">Open-source licences<\/a><small id="appVersion"[^>]*>Strøm \d+\.\d+\.\d+<\/small><\/aside>/);
      const js = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
      assert.doesNotThrow(() => new Function(js));
      assert.match(js, /if\(s\.appUrl\)\{\$\('webHow'\)/, 'the Strøm Web link uses /app/');
      const wel = await (await fetch(`${base}/welcome`)).text();
      assert.match(wel, /id="privacyLink"[^>]*>Privacy policy</);
      assert.doesNotThrow(() => new Function(wel.slice(wel.lastIndexOf('<script>') + 8, wel.lastIndexOf('</script>'))));
    } finally { await srv.close(); await new Promise((r) => setTimeout(r, 50)); await removeTempDir(dir); }
  }
});

test('main.cjs: a link to the Strøm website opens in the browser; nothing opens a new window', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');
  const sec = src.slice(src.indexOf('function secure(w) {'), src.indexOf('function createMainWindow'));
  assert.match(sec, /isSiteUrl\(url, srv\.getConfig\(\)\.cloudUrl\)\) shell\.openExternal\(url\)/);
  assert.match(sec, /return \{ action: 'deny' \};/);
});

test('Player only: its settings page links to the privacy policy, and only Strøm website links open in the browser', { skip: !hasDeps && 'run npm install first' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-site-player-'));
  fs.writeFileSync(path.join(dir, 'strom-config.json'), JSON.stringify({ mode: 'player' }));
  const opened = [], windows = [];
  class BrowserWindow {
    constructor(o) { this.opts = o; this.webContents = { setWindowOpenHandler: (f) => { this.open = f; }, on() {} }; windows.push(this); }
    once() {} on() {} loadURL() { return Promise.resolve(); } show() {} focus() {} close() {}
  }
  const electron = { BrowserWindow, app: { on() {}, relaunch() {}, exit() {}, quit() {} }, ipcMain: { on() {}, handle() {} }, dialog: { showErrorBox() {} }, shell: { openExternal: (u) => opened.push(u) } };
  const p = await require('../player-main.cjs').run({ electron, dataDir: dir, port: 0, windowed: true, createPlayer: () => ({ play: async () => ({}) }), findFfmpeg: () => null, browse: async () => [], lanAddress: () => '127.0.0.1', shellOpts: { log: () => {} } });
  try {
    const s = await (await fetch(p.shell.origin + '/api/player')).json();
    assert.equal(s.privacyUrl, cloudMod.siteUrls('').privacy);
    const html = await (await fetch(p.shell.origin + '/player-setup')).text();
    assert.match(html, /id="privacyLink"[^>]*>Privacy policy</);
    assert.deepEqual(windows[0].open({ url: s.privacyUrl }), { action: 'deny' });
    assert.deepEqual(windows[0].open({ url: 'https://evil.example/' }), { action: 'deny' });
    assert.deepEqual(opened, [s.privacyUrl]);
  } finally { await p.shell.close(); await removeTempDir(dir); }
});

test('both Cloud panels link to the public security documentation; only that exact external link is allowed', () => {
  const url = 'https://github.com/StromCinema/Strom#str%C3%B8m-cloud--security--privacy';
  const welcome = require('../server/welcome.cjs').WELCOME_HTML;
  const server = fs.readFileSync(path.join(__dirname, '../server/strom-server.cjs'), 'utf8');
  for (const html of [welcome, server]) {
    assert.ok(html.includes('href="' + url + '" target="_blank" rel="noopener noreferrer"'));
  }
  const main = fs.readFileSync(path.join(__dirname, '../main.cjs'), 'utf8');
  const sec = main.slice(main.indexOf('function secure(w) {'), main.indexOf('function createMainWindow'));
  const opened = [];
  let handler;
  require('node:vm').runInNewContext(sec + '\nsecure(w);', {
    w: { webContents: { setWindowOpenHandler: fn => { handler = fn; } } },
    srv: { getConfig: () => ({ cloudUrl: '' }) },
    shell: { openExternal: u => opened.push(u) },
    require: () => cloudMod,
    guardNavigation: () => {},
  });
  assert.equal(handler({ url }).action, 'deny');
  handler({ url: 'https://github.com/StromCinema/other' });
  handler({ url: 'https://github.com.evil.example/StromCinema/Strom' });
  handler({ url: 'file:///C:/Windows/system32/calc.exe' });
  assert.deepEqual(opened, [url]);
});
