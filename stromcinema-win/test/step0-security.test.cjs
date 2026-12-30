// Steg 0: home-network-only server, settings only on this PC, films by id (never by file path), stable folder ids.
// Run: npm test   (the server test at the bottom needs `npm install` first; it is skipped when express/axios/cors are missing)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { removeTempDir } = require('./temp-cleanup.cjs');
const os = require('os');
const path = require('path');
const access = require('../server/access.cjs');
const categories = require('../server/categories.cjs');

test('home network addresses are allowed, internet addresses are not', () => {
  for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '192.168.1.20', '::ffff:192.168.1.20', '10.0.0.5', '172.16.4.4', '172.31.255.1', '169.254.3.3', 'fd12:3456::1', 'fe80::1']) {
    assert.equal(access.isLanIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '::ffff:8.8.8.8', '172.32.0.1', '172.15.0.1', '100.64.0.1', '2001:db8::1', '', undefined]) {
    assert.equal(access.isLanIp(ip), false, String(ip));
  }
});

test('only this PC counts as local', () => {
  assert.equal(access.isLocalIp('127.0.0.1'), true);
  assert.equal(access.isLocalIp('::ffff:127.0.0.1'), true);
  assert.equal(access.isLocalIp('::1'), true);
  assert.equal(access.isLocalIp('192.168.1.20'), false);
});

test('host names: IPs, computer names and home names pass, internet names (DNS rebinding) do not', () => {
  for (const h of ['192.168.1.20:5000', 'localhost:5000', 'MYPC:5000', 'nas.local', 'pc.lan:5000', 'box.home.arpa', '[fe80::1]:5000', undefined]) assert.equal(access.isHomeHost(h), true, String(h));
  for (const h of ['evil.example.com', 'attacker.com:5000', '192.168.1.20.nip.io']) assert.equal(access.isHomeHost(h), false, h);
});

test('origins: TV apps and our own pages pass, other web pages do not', () => {
  const host = '192.168.1.20:5000';
  for (const o of [undefined, '', 'null', 'file://', 'capacitor://localhost', 'http://localhost', 'https://localhost', 'http://192.168.1.20:5000']) assert.equal(access.isAllowedOrigin(o, host), true, String(o));
  for (const o of ['https://evil.example.com', 'http://localhost:3000', 'http://192.168.1.20:8080', 'javascript:alert(1)', 'not a url']) assert.equal(access.isAllowedOrigin(o, host), false, o);
});

function run(mw, req) {
  let status = 200, nexted = false;
  const res = { status(s) { status = s; return this; }, json() { return this; } };
  mw({ method: 'GET', path: '/x', headers: {}, ...req }, res, () => { nexted = true; });
  return nexted ? 'next' : status;
}
const quiet = () => {};

test('homeNetworkOnly middleware', () => {
  const mw = access.homeNetworkOnly(quiet);
  assert.equal(run(mw, { socket: { remoteAddress: '192.168.1.30' }, headers: { host: '192.168.1.20:5000' } }), 'next');
  assert.equal(run(mw, { socket: { remoteAddress: '203.0.113.42' }, headers: { host: '192.168.1.20:5000' } }), 403);
  assert.equal(run(mw, { socket: { remoteAddress: '192.168.1.30' }, headers: { host: 'evil.example.com' } }), 403);
  assert.equal(run(mw, { method: 'POST', socket: { remoteAddress: '192.168.1.30' }, headers: { host: '192.168.1.20:5000', origin: 'https://evil.example.com' } }), 403);
});

test('thisPcOnly middleware: settings only from this PC', () => {
  const mw = access.thisPcOnly(quiet);
  assert.equal(run(mw, { socket: { remoteAddress: '127.0.0.1' } }), 'next');
  assert.equal(run(mw, { socket: { remoteAddress: '::ffff:127.0.0.1' } }), 'next');
  assert.equal(run(mw, { socket: { remoteAddress: '192.168.1.30' } }), 403);
});

test('every folder gets a stable id, kept when the folder is saved again', () => {
  const cfg = { libraryPaths: ['C:\\Films', { path: 'D:\\Series', category: 'TV Shows' }] };
  assert.equal(categories.ensureFolderIds(cfg), true);
  const [a, b] = cfg.libraryPaths;
  assert.match(a.id, /^f-[0-9a-f]{16}$/);
  assert.notEqual(a.id, b.id);
  assert.equal(categories.ensureFolderIds(cfg), false, 'nothing to change the second time');
  const cats = categories.getCategories(cfg);
  const saved = categories.cleanFolders([{ path: 'c:\\films\\', cat: 'movies' }, { path: 'E:\\New', cat: 'movies' }], cats, cfg.libraryPaths);
  assert.equal(saved[0].id, a.id, 'same folder keeps its id');
  assert.ok(saved[1].id !== a.id && saved[1].id !== b.id, 'new folder gets a new id');
});

const hasDeps = ['express', 'axios', 'cors'].every((m) => { try { require.resolve(m); return true; } catch { return false; } });

test('server: films by id, no file paths, no TMDB key, settings only on this PC', { skip: !hasDeps && 'run npm install first' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-step0-'));
  const films = path.join(dir, 'films');
  fs.mkdirSync(films);
  const film = path.join(films, 'Test.Film.2020.1080p.mkv');
  fs.writeFileSync(film, Buffer.alloc(4096, 7));
  // cloudUrl '': the test never talks to the real Strøm cloud, and so opens no ports on the router (UPnP)
  fs.writeFileSync(path.join(dir, 'strom-config.json'), JSON.stringify({ libraryPaths: [{ path: films, cat: 'movies' }], tmdbApiKey: 'secret-key', cloudUrl: '', tv: { trickplay: 'off' } }));
  const srv = await require('../server/strom-server.cjs').start({ dataDir: dir, port: 0, mdns: false });
  const base = `http://127.0.0.1:${srv.port}`;
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'strom-config.json'), 'utf8'));
    assert.match(saved.libraryPaths[0].id, /^f-[0-9a-f]{16}$/, 'folder id written at start-up');

    const lib = await (await fetch(`${base}/api/tv/library`)).json();
    const text = JSON.stringify(lib);
    assert.ok(!text.includes(films), 'no folder path in the library answer');
    const item = (lib.movies || lib.items || []).find((m) => m.stream);
    assert.ok(item, 'the film is listed');
    assert.match(item.stream, /^\/api\/stream\/win-[0-9a-f]{24}$/);

    const r = await fetch(base + item.stream, { headers: { Range: 'bytes=0-99' } });
    assert.equal(r.status, 206);
    assert.equal((await r.arrayBuffer()).byteLength, 100);

    assert.equal((await fetch(`${base}/api/stream?path=${encodeURIComponent(film)}`)).status, 404, 'old path address is gone');
    assert.equal((await fetch(`${base}/api/stream/win-${'0'.repeat(24)}`)).status, 404);

    const setup = await (await fetch(`${base}/api/setup`)).json();
    assert.equal(setup.tmdbApiKey, undefined);
    assert.equal(setup.tmdbKeySaved, true);

    const post = (body, headers = {}) => fetch(`${base}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    assert.equal((await post({ tmdbApiKey: '' })).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'strom-config.json'), 'utf8')).tmdbApiKey, 'secret-key', 'empty field keeps the key');
    assert.equal((await post({ mpvPath: 'C:\\evil.exe' }, { Origin: 'https://evil.example.com' })).status, 403, 'web page cannot change settings');
    // fetch() drops a custom Host header, so this one goes through node:http
    const hostStatus = (host) => new Promise((resolve, reject) => {
      require('http').get({ host: '127.0.0.1', port: srv.port, path: '/api/ping', headers: { Host: host } }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject);
    });
    assert.equal(await hostStatus(`127.0.0.1:${srv.port}`), 200, 'normal host works');
    assert.equal(await hostStatus('evil.example.com'), 403, 'DNS rebinding host refused');
  } finally {
    await srv.close();
    await removeTempDir(dir);
  }
});
