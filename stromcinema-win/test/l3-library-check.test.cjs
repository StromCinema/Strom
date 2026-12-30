// Look for new films: the server reads the folder lists now and then (Off / 15 min / 1 h / 6 h), and "Check now".
// tv-api runs on a fake Express app with a fake clock and timer, so nothing waits for real minutes.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MIN = 60e3, HOUR = 60 * MIN;

function setup(cfg = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-libcheck-'));
  const movies = path.join(dir, 'Movies'), shows = path.join(dir, 'Shows');
  fs.mkdirSync(movies); fs.mkdirSync(path.join(shows, 'Testserien'), { recursive: true });
  fs.writeFileSync(path.join(movies, 'The.Matrix.1999.1080p.mkv'), '');
  fs.writeFileSync(path.join(shows, 'Testserien', 'Testserien.S01E01.mkv'), '');
  const app = new Proxy({}, { get: () => () => {} });
  let clock = 1_000_000, tick = null, cleared = false;
  const timers = { setInterval: (fn, ms) => { assert.equal(ms, MIN, 'the timer looks once a minute'); tick = fn; return { unref() {} }; }, clearInterval: () => { cleared = true; } };
  // tmdbSource 'own' without a key: no movie info is asked for anywhere
  const config = { libraryPaths: [{ path: movies, cat: 'movies' }, { path: shows, cat: 'tv' }], tmdbSource: 'own', tv: { trickplay: 'off' }, ...cfg };
  const api = require('../server/tv-api.cjs')(app, { getConfig: () => config, saveConfig: () => {}, baseDir: dir, timers, now: () => clock });
  const logs = [];
  const log = console.log;
  console.log = (...a) => { logs.push(a.join(' ')); };
  return {
    dir, movies, shows, config, api, logs,
    advance: (ms) => { clock += ms; tick(); },
    get cleared() { return cleared; },
    done: async () => { console.log = log; api.stopLibraryCheck(); await new Promise((r) => setTimeout(r, 50)); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); },
  };
}

test('every hour by default: the first check a minute after start only learns what is there', async () => {
  const t = setup();
  try {
    let s = t.api.libraryCheckStatus();
    assert.equal(s.every, '1h');
    assert.equal(s.lastAt, 0);
    t.advance(30e3);
    assert.equal(t.api.libraryCheckStatus().lastAt, 0, 'not before a minute has passed');
    t.advance(31e3);
    s = t.api.libraryCheckStatus();
    assert.ok(s.lastAt > 0, 'the first check has run');
    assert.equal(s.added, 0, 'what was already there is not called new');
    assert.equal(s.first, true);
    assert.equal(s.total, 2, 'one film and one episode');
    assert.equal(s.nextAt, s.lastAt + HOUR);
  } finally { await t.done(); }
});

test('a new film and a new episode are found at the next check, with their names', async () => {
  const t = setup();
  try {
    t.advance(61e3);
    fs.writeFileSync(path.join(t.movies, 'Inception.2010.2160p.mkv'), '');
    fs.writeFileSync(path.join(t.shows, 'Testserien', 'Testserien.S01E02.mkv'), '');
    t.advance(30 * MIN);
    assert.equal(t.api.libraryCheckStatus().added, 0, 'not due yet after half an hour');
    t.advance(31 * MIN);
    const s = t.api.libraryCheckStatus();
    assert.equal(s.added, 2);
    assert.ok(s.addedNames.some((n) => /Inception/.test(n) && /2010/.test(n)), s.addedNames.join(' | '));
    assert.ok(s.addedNames.some((n) => /Testserien · S1E2/.test(n)), s.addedNames.join(' | '));
    assert.ok(t.logs.some((l) => /Library: 2 new titles found/.test(l)), 'the log says what was found');
    // the shelf sees it at once, without waiting for its own 60-second cache
    const lib = t.api.library('movies');
    assert.ok(lib.movies.some((m) => /Inception/.test(m.title)));
  } finally { await t.done(); }
});

test('a film that is deleted is counted as gone', async () => {
  const t = setup();
  try {
    t.advance(61e3);
    fs.rmSync(path.join(t.movies, 'The.Matrix.1999.1080p.mkv'));
    t.advance(HOUR);
    const s = t.api.libraryCheckStatus();
    assert.equal(s.added, 0);
    assert.equal(s.removed, 1);
  } finally { await t.done(); }
});

test('Off: nothing is read by itself, but Check now still works', async () => {
  const t = setup({ libraryCheck: 'off' });
  try {
    t.advance(10 * HOUR);
    let s = t.api.libraryCheckStatus();
    assert.equal(s.every, 'off');
    assert.equal(s.lastAt, 0);
    assert.equal(s.nextAt, 0);
    t.api.checkLibrary();                                       // learns what is there
    fs.writeFileSync(path.join(t.movies, 'Heat.1995.mkv'), '');
    t.api.checkLibrary();                                       // Check now
    s = t.api.libraryCheckStatus();
    assert.equal(s.added, 1);
    assert.match(s.addedNames[0], /Heat/);
  } finally { await t.done(); }
});

test('every 15 minutes and every 6 hours; a changed setting works without a restart; junk means every hour', async () => {
  const t = setup({ libraryCheck: '15m' });
  try {
    t.advance(61e3);
    const first = t.api.libraryCheckStatus().lastAt;
    t.advance(15 * MIN);
    assert.ok(t.api.libraryCheckStatus().lastAt > first, 'checked again after 15 minutes');
    t.config.libraryCheck = '6h';
    const before = t.api.libraryCheckStatus().lastAt;
    t.advance(5 * HOUR);
    assert.equal(t.api.libraryCheckStatus().lastAt, before, 'not within 6 hours');
    t.advance(HOUR);
    assert.ok(t.api.libraryCheckStatus().lastAt > before, 'checked after 6 hours');
    t.config.libraryCheck = 'every second';
    assert.equal(t.api.libraryCheckStatus().every, '1h');
  } finally { await t.done(); }
});

test('the timer is stopped with the server', async () => {
  const t = setup();
  t.api.stopLibraryCheck();
  assert.ok(t.cleared);
  await t.done();
});

const hasDeps = ['express', 'axios', 'cors'].every((m) => { try { require.resolve(m); return true; } catch { return false; } });

test('settings page: the choice is saved, Check now answers, and only this PC may use them', { skip: !hasDeps && 'run npm install first' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-libcheck-srv-'));
  const films = path.join(dir, 'films');
  fs.mkdirSync(films);
  fs.writeFileSync(path.join(films, 'The.Matrix.1999.mkv'), '');
  // cloudUrl '': the test never talks to the real Strøm cloud or the router
  fs.writeFileSync(path.join(dir, 'strom-config.json'), JSON.stringify({ libraryPaths: [{ path: films, cat: 'movies' }], cloudUrl: '', tmdbSource: 'own', tv: { trickplay: 'off' } }));
  const srv = await require('../server/strom-server.cjs').start({ dataDir: dir, port: 0, mdns: false });
  const base = `http://127.0.0.1:${srv.port}`;
  const J = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
  try {
    let s = await (await fetch(`${base}/api/setup`)).json();
    assert.equal(s.libraryCheck.every, '1h');

    await fetch(`${base}/api/setup`, { ...J, body: JSON.stringify({ libraryCheck: '6h' }) });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'strom-config.json'), 'utf8')).libraryCheck, '6h');
    await fetch(`${base}/api/setup`, { ...J, body: JSON.stringify({ libraryCheck: '1s' }) });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'strom-config.json'), 'utf8')).libraryCheck, '6h', 'an unknown value is ignored');

    let c = await (await fetch(`${base}/api/library/check`, { method: 'POST' })).json();
    assert.ok(c.lastAt > 0);
    fs.writeFileSync(path.join(films, 'Heat.1995.mkv'), '');
    c = await (await fetch(`${base}/api/library/check`, { method: 'POST' })).json();
    assert.equal(c.added, 1);
    assert.match(c.addedNames[0], /Heat/);

    // a TV or phone on the home network may not start it (the settings are for this PC only)
    const r = await fetch(`${base}/api/library/check`, { method: 'POST', headers: { 'X-Forwarded-For': '192.168.0.50', Origin: 'https://evil.example.com' } });
    assert.notEqual(r.status, 200);

    // the settings page has the choice and the button, and its script is valid
    const html = await (await fetch(`${base}/setup`)).text();
    assert.match(html, /<select id="libraryCheck"[^>]*><option value="off">Off<\/option><option value="15m">Every 15 minutes<\/option><option value="1h">Every hour<\/option><option value="6h">Every 6 hours<\/option><\/select>/);
    assert.match(html, /id="libraryCheckNow"[^>]*>Check now</);
    const js = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
    assert.doesNotThrow(() => new Function(js));
    assert.match(js, /libraryCheck:\$\('libraryCheck'\)\.value/, 'Save sends the choice');
  } finally { await srv.close(); await new Promise((r) => setTimeout(r, 50)); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});
