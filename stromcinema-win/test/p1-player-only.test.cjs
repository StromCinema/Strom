// Player only: this PC has no server of its own. It finds a Strøm server on the home network (mDNS, else every
// address of the network), shows that server's shelf and plays with mpv here. player-shell.cjs is the small local
// part (127.0.0.1 only); player-main.cjs runs the windows and is driven here with a fake Electron.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const shellMod = require('../server/player-shell.cjs');

const hasExpress = (() => { try { require.resolve('express'); return true; } catch { return false; } })();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'strom-player-'));

/** a tiny "Strøm server" that answers /api/ping like the real one (or like something else) */
async function fakeServer(service = 'strom') {
  const hits = [];
  const s = http.createServer((q, r) => {
    hits.push(q.method + ' ' + q.url);
    if (q.url === '/api/ping') { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ service, port: 0 })); return; }
    r.writeHead(200, { 'content-type': 'text/html' }); r.end('<!doctype html><title>shelf</title>');
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { host: `127.0.0.1:${s.address().port}`, hits, close: () => new Promise((r) => s.close(r)) };
}

const pageScript = (html) => html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));

// ─── addresses and finding servers ─────────────────────────────────────────────────────────────────────────────────

test('addresses are read the way people type them', () => {
  const n = shellMod.normalizeHost;
  assert.equal(n('192.168.0.123'), '192.168.0.123:5000');
  assert.equal(n(' http://192.168.0.123:5050/setup '), '192.168.0.123:5050');
  assert.equal(n('Kontor-PC.local'), 'kontor-pc.local:5000');
  assert.equal(n(''), '');
  assert.equal(n('192.168.0.123:99999'), '');
  assert.equal(n('bad host!'), '');
  assert.equal(n('..'), '');
});

test('servers that announce themselves are listed once each, and only when a Strøm server answers', async () => {
  const asked = [];
  const list = await shellMod.findServers({
    browse: async () => [
      { host: '192.168.0.123:5000', name: 'Strøm-KONTOR' },
      { host: '192.168.0.123:5000', name: 'Strøm-KONTOR' },          // announced on two adapters
      { host: '192.168.0.60:5000', name: 'Strøm-GAMMAL' },           // turned off since
    ],
    lanAddress: () => '192.168.0.20',
    ping: async (h) => { asked.push(h); return h === '192.168.0.123:5000'; },
  });
  assert.deepEqual(list, [{ host: '192.168.0.123:5000', name: 'Strøm-KONTOR' }]);
  assert.ok(!asked.some((h) => /\.(1|2|3):/.test(h)), 'no scan of the network when a server announced itself');
});

test('when nobody announces itself, every address of the home network is tried (not this PC), sorted', async () => {
  const asked = new Set();
  const list = await shellMod.findServers({
    browse: async () => [], lanAddress: () => '192.168.0.20',
    ping: async (h) => { asked.add(h); return h === '192.168.0.123:5000' || h === '192.168.0.9:5000'; },
  });
  assert.deepEqual(list.map((s) => s.host), ['192.168.0.9:5000', '192.168.0.123:5000']);
  assert.equal(asked.size, 253, 'every other address of the /24 network');
  assert.ok(!asked.has('192.168.0.20:5000'), 'not this PC');
});

test('no home network (only 127.0.0.1) or a broken mDNS: an empty list, no error', async () => {
  assert.deepEqual(await shellMod.findServers({ browse: async () => [], lanAddress: () => '127.0.0.1', ping: async () => true }), []);
  assert.deepEqual(await shellMod.findServers({ browse: async () => { throw new Error('no mdns'); }, lanAddress: () => '', ping: async () => true }), []);
});

test('mDNS: "_strom._tcp" is asked for, the IPv4 address and port are used, and the browser is stopped', async () => {
  let asked = null, stopped = false, destroyed = false;
  class FakeBonjour {
    find(q, cb) {
      asked = q;
      setTimeout(() => {
        cb({ name: 'Strøm-KONTOR', port: 5000, addresses: ['fe80::1', '192.168.0.123'] });
        cb({ name: 'no-ip', port: 5000, addresses: [] });
        cb({ name: 'Strøm-NAS', port: 5001, addresses: [], referer: { address: '192.168.0.10' } });
      }, 5);
      return { stop: () => { stopped = true; } };
    }
    destroy() { destroyed = true; }
  }
  const list = await shellMod.bonjourBrowse(FakeBonjour, '192.168.0.20')(40);
  assert.deepEqual(asked, { type: 'strom' });
  assert.deepEqual(list, [{ host: '192.168.0.123:5000', name: 'Strøm-KONTOR' }, { host: '192.168.0.10:5001', name: 'Strøm-NAS' }]);
  assert.ok(stopped && destroyed);
});

test('ping: only a Strøm server counts, and a dead address answers false', async () => {
  const strom = await fakeServer('strom'), other = await fakeServer('something-else');
  try {
    assert.equal(await shellMod.pingServer(strom.host), true);
    assert.equal(await shellMod.pingServer(other.host), false);
    const dead = await fakeServer(); const h = dead.host; await dead.close();
    assert.equal(await shellMod.pingServer(h, 500), false);
  } finally { await strom.close(); await other.close(); }
});

// ─── the local part ────────────────────────────────────────────────────────────────────────────────────────────────

test('choosing a server: a bad address and a dead one are explained; a real one is saved and shown', { skip: !hasExpress && 'run npm install first' }, async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'strom-config.json'), JSON.stringify({ mode: 'player', tv: { intro: 'off' }, mpvPath: 'C:\\mpv\\mpv.exe' }));
  const real = await fakeServer();
  const connected = [];
  const shell = await shellMod.start({ dataDir: dir, port: 0, log: () => {}, findServers: async () => [{ host: real.host, name: 'Strøm-KONTOR' }], onConnect: (h) => connected.push(h) });
  const post = async (u, b) => (await fetch(shell.origin + u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) })).json();
  try {
    assert.deepEqual(await post('/api/player/search'), { servers: [{ host: real.host, name: 'Strøm-KONTOR' }] });

    let r = await post('/api/player/connect', { host: 'not an address' });
    assert.equal(r.ok, false); assert.match(r.error, /192\.168\.0\.123:5000/);
    const dead = await fakeServer(); const deadHost = dead.host; await dead.close();
    r = await post('/api/player/connect', { host: deadHost });
    assert.equal(r.ok, false); assert.match(r.error, /No Strøm server answers/);
    assert.equal(connected.length, 0);

    r = await post('/api/player/connect', { host: `http://${real.host}/`, name: 'Strøm-KONTOR' });
    assert.deepEqual(r, { ok: true, host: real.host });
    await new Promise((res) => setImmediate(res));
    assert.deepEqual(connected, [real.host]);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'strom-config.json'), 'utf8'));
    assert.equal(saved.playerServer, real.host);
    assert.equal(saved.playerServerName, 'Strøm-KONTOR');
    assert.deepEqual(saved.tv, { intro: 'off' }, 'the rest of the settings file is kept');
    assert.equal(shell.serverUrl(), `http://${real.host}`);

    const s = await (await fetch(shell.origin + '/api/player')).json();
    assert.equal(s.server, real.host); assert.equal(s.serverName, 'Strøm-KONTOR'); assert.equal(s.mpvPath, 'C:\\mpv\\mpv.exe');
  } finally { await shell.close(); await real.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});

test('this PC\'s settings: mpv and passthrough are saved; switching to a server mode saves it and restarts', { skip: !hasExpress && 'run npm install first' }, async () => {
  const dir = tmp();
  const modes = [], changes = [];
  const shell = await shellMod.start({ dataDir: dir, port: 0, log: () => {}, findServers: async () => [], onModeChange: (m) => modes.push(m), onChangeServer: () => changes.push(1) });
  const post = async (u, b) => fetch(shell.origin + u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) });
  try {
    await post('/api/player/settings', { mpvPath: '  D:\\mpv\\mpv.exe ', passthrough: true });
    let saved = JSON.parse(fs.readFileSync(path.join(dir, 'strom-config.json'), 'utf8'));
    assert.equal(saved.mpvPath, 'D:\\mpv\\mpv.exe'); assert.equal(saved.passthrough, true);
    assert.equal(shell.getConfig().passthrough, true, 'mpv reads the new value at once');

    assert.equal((await post('/api/player/mode', { mode: 'player' })).status, 400, 'already a player');
    assert.equal((await post('/api/player/mode', { mode: 'evil' })).status, 400);
    assert.equal((await post('/api/player/mode', { mode: 'server' })).status, 200);
    await new Promise((res) => setImmediate(res));
    saved = JSON.parse(fs.readFileSync(path.join(dir, 'strom-config.json'), 'utf8'));
    assert.equal(saved.mode, 'server'); assert.equal(saved.serverOnly, true);
    assert.deepEqual(modes, ['server']);

    await post('/api/player/change');
    await new Promise((res) => setImmediate(res));
    assert.equal(changes.length, 1);
  } finally { await shell.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});

test('the local part answers only this PC and only its own pages (not the server\'s shelf, not web pages)', { skip: !hasExpress && 'run npm install first' }, async () => {
  const dir = tmp();
  const shell = await shellMod.start({ dataDir: dir, port: 0, log: () => {}, findServers: async () => [] });
  try {
    assert.equal((await fetch(shell.origin + '/api/player')).status, 200);
    assert.equal((await fetch(shell.origin + '/api/player', { headers: { Origin: 'http://192.168.0.123:5000' } })).status, 403, 'the shelf from the server');
    assert.equal((await fetch(shell.origin + '/api/player', { headers: { Origin: 'https://evil.example.com' } })).status, 403);
    const rebound = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port: shell.port, path: '/api/player', headers: { Host: `evil.example.com:${shell.port}` } }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', () => resolve(0));
    });
    assert.equal(rebound, 403, 'a strange Host name (DNS rebinding)');
    // not on the home network at all: it listens on 127.0.0.1 only
    const lan = require('../server/lan.cjs').bestLanAddress();
    if (lan !== '127.0.0.1') {
      const reached = await new Promise((resolve) => {
        const q = http.get({ host: lan, port: shell.port, path: '/api/player', timeout: 1500 }, (r) => { r.resume(); resolve(true); });
        q.on('timeout', () => { q.destroy(); resolve(false); }); q.on('error', () => resolve(false));
      });
      assert.equal(reached, false);
    }
  } finally { await shell.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});

test('the two pages: what they show, and their scripts are valid', () => {
  assert.match(shellMod.FIND_HTML, /Find your Strøm server/);
  assert.match(shellMod.FIND_HTML, /id="addr" placeholder="192\.168\.0\.123:5000"/);
  assert.match(shellMod.FIND_HTML, />Search again</);
  assert.doesNotThrow(() => new Function(pageScript(shellMod.FIND_HTML)));
  // one server found at start: connect at once; several: let the viewer choose
  assert.match(pageScript(shellMod.FIND_HTML), /if\(list\.length===1&&auto\)\{connect/);
  assert.match(shellMod.SETUP_HTML, /Settings for this PC/);
  assert.match(shellMod.SETUP_HTML, /id="mpvPath"/);
  assert.match(shellMod.SETUP_HTML, /id="passthrough"/);
  assert.match(shellMod.SETUP_HTML, />Change server</);
  assert.match(shellMod.SETUP_HTML, /<option value="both">Server and player/);
  assert.doesNotThrow(() => new Function(pageScript(shellMod.SETUP_HTML)));
});

// ─── the windows (fake Electron) ───────────────────────────────────────────────────────────────────────────────────

function fakeElectron() {
  const windows = [], ipcOn = {}, ipcHandle = {}, appEvents = {}, calls = [];
  class BrowserWindow {
    constructor(o) {
      this.opts = o; this.urls = []; this.events = {}; this.wcEvents = {}; this.closed = false;
      this.webContents = { setWindowOpenHandler: (f) => { this.openHandler = f; }, on: (ev, f) => { this.wcEvents[ev] = f; } };
      windows.push(this);
    }
    once(ev, f) { this.events[ev] = f; } on(ev, f) { this.events[ev] = f; }
    loadURL(u) { this.urls.push(u); return Promise.resolve(); }
    show() {} focus() {} restore() {} isMinimized() { return false; } setFullScreen() {} isFullScreen() { return true; }
    close() { this.closed = true; if (this.events.closed) this.events.closed(); }
    get url() { return this.urls[this.urls.length - 1]; }
  }
  return {
    windows, ipcOn, ipcHandle, appEvents, calls,
    electron: {
      BrowserWindow,
      app: { on: (ev, f) => { appEvents[ev] = f; }, relaunch: () => calls.push('relaunch'), exit: (c) => calls.push('exit ' + c), quit: () => calls.push('quit') },
      ipcMain: { on: (ch, f) => { ipcOn[ch] = f; }, handle: (ch, f) => { ipcHandle[ch] = f; } },
      dialog: { showErrorBox: (t) => calls.push('error ' + t) },
      shell: { openExternal: (u) => calls.push('open ' + u) },
    },
  };
}

async function runPlayer(config, extra = {}) {
  const dir = tmp();
  if (config) fs.writeFileSync(path.join(dir, 'strom-config.json'), JSON.stringify(config));
  const fe = fakeElectron();
  let playerOpts = null;
  const played = [];
  const created = await require('../player-main.cjs').run({
    electron: fe.electron, dataDir: dir, port: 0, windowed: true,
    createPlayer: (o) => { playerOpts = o; return { play: async (p) => { played.push(p); return { positionMs: 1000 }; } }; },
    findFfmpeg: () => null, browse: async () => [], lanAddress: () => '127.0.0.1',
    shellOpts: { log: () => {} }, ...extra,
  });
  return { dir, fe, created, playerOpts: () => playerOpts, played, done: async () => { await created.shell.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } };
}

test('first start as a player: the window shows "Find your Strøm server"; picking one shows that server\'s shelf', { skip: !hasExpress && 'run npm install first' }, async () => {
  const real = await fakeServer();
  const p = await runPlayer({ mode: 'player' });
  try {
    const win = p.fe.windows[0];
    assert.equal(win.url, p.created.shell.origin + '/find');
    assert.equal(win.opts.webPreferences.sandbox, true); assert.equal(win.opts.webPreferences.contextIsolation, true);
    const r = await (await fetch(p.created.shell.origin + '/api/player/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host: real.host, name: 'Strøm-KONTOR' }) })).json();
    assert.equal(r.ok, true);
    await new Promise((res) => setImmediate(res));
    assert.equal(win.url, `http://${real.host}/`, 'the shelf comes from the server itself');
    const e = {}; p.fe.ipcOn['strom-info'](e);
    assert.deepEqual(e.returnValue, { host: real.host, player: true }, 'the shelf talks to the chosen server');
  } finally { await p.done(); await real.close(); }
});

test('later starts: the saved server opens at once; a server that is off shows why, with the list', { skip: !hasExpress && 'run npm install first' }, async () => {
  const real = await fakeServer();
  let p = await runPlayer({ mode: 'player', playerServer: real.host });
  try {
    assert.equal(p.fe.windows[0].url, `http://${real.host}/`);
    assert.ok(real.hits.includes('GET /api/ping'), 'asked before it was used');
  } finally { await p.done(); }
  const host = real.host; await real.close();
  p = await runPlayer({ mode: 'player', playerServer: host });
  try {
    assert.equal(p.fe.windows[0].url, p.created.shell.origin + '/find');
    const s = await (await fetch(p.created.shell.origin + '/api/player')).json();
    assert.match(s.problem, new RegExp(`Could not reach the server at ${host.replace(/\./g, '\\.')}`));
  } finally { await p.done(); }
});

test('the window may only go to our own pages and the chosen server; nothing opens new windows', { skip: !hasExpress && 'run npm install first' }, async () => {
  const real = await fakeServer();
  const p = await runPlayer({ mode: 'player', playerServer: real.host });
  try {
    const win = p.fe.windows[0];
    const nav = (u) => { let stopped = false; win.wcEvents['will-navigate']({ preventDefault: () => { stopped = true; } }, u); return !stopped; };
    assert.equal(nav(`http://${real.host}/`), true);
    assert.equal(nav(p.created.shell.origin + '/find'), true);
    assert.equal(nav('https://evil.example.com/'), false);
    assert.equal(nav(`http://${real.host}.evil.example.com/`), false);
    assert.deepEqual(win.openHandler({ url: 'https://evil.example/' }), { action: 'deny' });
    assert.deepEqual(win.openHandler(), { action: 'deny' });
  } finally { await p.done(); await real.close(); }
});

test('films are streamed from the server with mpv (never "from disk"), with this PC\'s mpv and passthrough settings', { skip: !hasExpress && 'run npm install first' }, async () => {
  const real = await fakeServer();
  const p = await runPlayer({ mode: 'player', playerServer: real.host, mpvPath: 'C:\\mpv\\mpv.exe', passthrough: true });
  try {
    const o = p.playerOpts();
    assert.equal(o.fileForUrl(`http://${real.host}/api/stream/abc`), null);
    assert.equal(o.fileForUrl('http://127.0.0.1:5000/api/stream/abc'), null);
    assert.equal(o.serverHost(), real.host, 'Live TV reports to the chosen server');
    assert.equal(o.getConfig().mpvPath, 'C:\\mpv\\mpv.exe'); assert.equal(o.getConfig().passthrough, true);
    const r = await p.fe.ipcHandle['strom-play']({}, { url: `http://${real.host}/api/stream/abc`, title: 'Heat' });
    assert.deepEqual(r, { positionMs: 1000 });
    assert.equal(p.played[0].title, 'Heat');
  } finally { await p.done(); await real.close(); }
});

test('Settings opens this PC\'s own page; "Change server" goes back to the list; a new mode restarts Strøm', { skip: !hasExpress && 'run npm install first' }, async () => {
  const real = await fakeServer();
  const p = await runPlayer({ mode: 'player', playerServer: real.host });
  const post = (u, b) => fetch(p.created.shell.origin + u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) });
  try {
    p.fe.ipcOn['strom-settings']();
    const settings = p.fe.windows[1];
    assert.equal(settings.url, p.created.shell.origin + '/player-setup');
    await post('/api/player/change');
    await new Promise((res) => setImmediate(res));
    assert.ok(settings.closed, 'the settings window closes');
    assert.equal(p.fe.windows[0].url, p.created.shell.origin + '/find');
    await post('/api/player/mode', { mode: 'both' });
    await new Promise((res) => setImmediate(res));
    assert.deepEqual(p.fe.calls.slice(-2), ['relaunch', 'exit 0']);
    assert.equal(await p.fe.ipcHandle['strom-pick-folder'](), '', 'no folders on a player');
  } finally { await p.done(); await real.close(); }
});

// ─── main.cjs, the welcome page and mpv ────────────────────────────────────────────────────────────────────────────

test('main.cjs: Player only starts no server at all; choosing it on the welcome page restarts Strøm', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');
  const branch = src.indexOf("if (savedMode(dataDir) === 'player')");
  const server = src.indexOf("require('./server/strom-server.cjs').start(");
  assert.ok(branch > 0 && branch < server, 'the mode is read before the server could start');
  assert.match(src.slice(branch, server), /require\('\.\/player-main\.cjs'\)\.run\(/);
  assert.match(src.slice(branch, server), /return;\n  \}/);
  assert.match(src, /if \(mode === 'player'\) \{ app\.relaunch\(\); app\.exit\(0\); return; \}/);
});

test('the welcome page offers Player only (no COMING SOON), and the server accepts the choice', () => {
  const w = require('../server/welcome.cjs');
  assert.equal(w.PLAYER_READY, true);
  assert.equal(w.modeOf({ mode: 'player' }), 'player');
});

test('Live TV in mpv: channels that played are told to the chosen server too (and to nobody else)', async () => {
  const { createPlayer } = require('../mpv.cjs');
  const { spawn } = require('child_process');
  const dir = tmp();
  process.env.FAKE_MPV_LOG = path.join(dir, 'log.jsonl'); process.env.FAKE_MPV_MODE = 'switch';
  const asked = [];
  const realFetch = global.fetch;
  global.fetch = async (u) => { asked.push(String(u)); return { ok: true, json: async () => ({ fav: true }) }; };
  const ch = (n) => ({ id: 'ch-' + String(n).repeat(16), name: 'Channel ' + n, url: `https://tv${n}.example/live/index.m3u8`, referrer: '', userAgent: '', fav: false });
  const viaNode = (file, args, o) => spawn(process.execPath, [file, ...args], o);
  const mk = (serverHost) => createPlayer({ getConfig: () => ({ mpvPath: path.join(__dirname, 'fixtures', 'fake-mpv.cjs') }), dataDir: dir, searchDirs: [path.join(__dirname, '..')], fileForUrl: () => null, findFfmpeg: () => null, spawnImpl: viaNode, serverHost });
  try {
    await mk(() => '192.168.0.123:5000').play({ live: { base: '192.168.0.123:5000', channels: [ch(1), ch(2)], index: 0 } });
    assert.ok(asked.some((u) => u.startsWith('http://192.168.0.123:5000/api/livetv/seen/')), asked.join(' | '));
    asked.length = 0;
    await mk(() => '192.168.0.123:5000').play({ live: { base: '10.0.0.66:5000', channels: [ch(1), ch(2)], index: 0 } });
    assert.ok(!asked.some((u) => u.includes('/api/livetv/seen/')), 'another address is not told anything');
  } finally { global.fetch = realFetch; fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});
