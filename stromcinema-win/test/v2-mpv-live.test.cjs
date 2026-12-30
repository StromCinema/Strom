// Live TV in mpv: arguments, changing channel through mpv's IPC pipe, what is reported to the server, and the restart fallback.
// A fake mpv (test/fixtures/fake-mpv.cjs) takes the place of mpv.exe.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { createPlayer } = require('../mpv.cjs');
const { spawn } = require('child_process');
// the fake mpv is a .cjs file: start it through node (Windows cannot start a .cjs file as a program)
const viaNode = (file, args, o) => spawn(process.execPath, [file, ...args], o);

const FAKE = path.join(__dirname, 'fixtures', 'fake-mpv.cjs');
const SERVER_DIR = path.join(__dirname, '..');
const ch = (n, extra = {}) => ({ id: 'ch-' + String(n).repeat(16), name: 'Channel ' + n, url: `https://tv${n}.example/live/index.m3u8`, referrer: '', userAgent: '', fav: false, ...extra });

async function run(mode, channels, index, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-mpvlive-'));
  const logFile = path.join(dir, 'log.jsonl');
  process.env.FAKE_MPV_LOG = logFile; process.env.FAKE_MPV_MODE = mode;
  const seen = [];
  const web = http.createServer((q, r) => { seen.push(q.method + ' ' + q.url); r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ fav: true })); });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  const player = createPlayer({ getConfig: () => ({ mpvPath: FAKE }), dataDir: dir, searchDirs: opts.noScripts ? [dir] : [SERVER_DIR], fileForUrl: () => null, findFfmpeg: () => null, spawnImpl: viaNode });
  try {
    const result = await player.play({ live: { base: `127.0.0.1:${web.address().port}`, channels, index } });
    await new Promise((r) => setTimeout(r, 150));
    const log = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { result, log, seen };
  } finally { web.close(); }
}
const starts = (log) => log.filter((l) => l.start);
const cmds = (log) => log.filter((l) => l.cmd).map((l) => l.cmd);

test('a channel starts with its own address, referrer and user-agent, and the Live TV script instead of the film controls', async () => {
  const { log } = await run('quit', [ch(1, { referrer: 'https://ref.example/', userAgent: 'Custom UA' }), ch(2)], 0);
  const a = starts(log)[0].args;
  assert.ok(a.includes('--user-agent=Custom UA'));
  assert.ok(a.includes('--referrer=https://ref.example/'));
  assert.ok(a.includes('--keep-open=yes') && a.includes('--idle=yes'), 'a channel that fails must not close the window');
  assert.ok(a.includes('--osc=no'));
  assert.ok(a.some((x) => /^--script=.*strom-live\.js$/.test(x)));
  assert.ok(!a.some((x) => /strom-osc/.test(x)));
  assert.equal(a[a.length - 1], 'https://tv1.example/live/index.m3u8');
  assert.equal(a[a.length - 2], '--');
  assert.ok(a.includes('--force-media-title=Channel 1'));
});

test('without a referrer mpv gets a browser user-agent and an empty referrer; the start index is honoured', async () => {
  const { log } = await run('quit', [ch(1), ch(2), ch(3)], 2);
  const a = starts(log)[0].args;
  assert.ok(a.some((x) => /^--user-agent=Mozilla\/5\.0/.test(x)));
  assert.ok(a.includes('--referrer='));
  assert.equal(a[a.length - 1], 'https://tv3.example/live/index.m3u8');
});

test('up / down: the next channel is opened in the same mpv, and the server is told what played and what did not', async () => {
  const { log, seen, result } = await run('switch', [ch(1), ch(2, { referrer: 'https://r2.example/', userAgent: 'UA2' })], 0);
  assert.equal(starts(log).length, 1, 'one mpv for the whole viewing');
  const c = cmds(log);
  const i = c.findIndex((x) => x[0] === 'loadfile');
  assert.deepEqual(c[i], ['loadfile', 'https://tv2.example/live/index.m3u8', 'replace']);
  assert.deepEqual(c.filter((x) => x[0] === 'set_property').slice(0, 3), [['set_property', 'user-agent', 'UA2'], ['set_property', 'referrer', 'https://r2.example/'], ['set_property', 'force-media-title', 'Channel 2']]);
  const second = c.filter((x) => x[0] === 'loadfile');
  assert.equal(second[1][1], 'https://tv1.example/live/index.m3u8', 'wraps round to the first channel');
  // the favourite is for the channel that was on
  assert.ok(seen.includes(`POST /api/livetv/favorite/${ch(2).id}`));
  assert.ok(seen.includes(`POST /api/livetv/seen/${ch(2).id}/ok`));
  assert.ok(seen.includes(`POST /api/livetv/seen/${ch(1).id}/fail`), 'the error comes from the channel that was on when it happened');
  // the script is told the state (name, number, favourite, status)
  const tells = c.filter((x) => x[0] === 'script-message-to').map((x) => JSON.parse(x[3]));
  assert.ok(tells.some((t) => t.name === 'Channel 2' && t.index === 1 && t.total === 2 && t.status === 'connecting'));
  assert.ok(tells.some((t) => t.name === 'Channel 2' && t.fav === true));
  assert.ok(tells.some((t) => t.status === 'error'));
  assert.deepEqual(result, { index: 0, channelId: ch(1).id });
});

test('an mpv that will not change its options is started again for the new channel', async () => {
  const { log, result } = await run('refuse', [ch(1), ch(2, { userAgent: 'UA2' })], 0);
  const s = starts(log);
  assert.equal(s.length, 2);
  assert.equal(s[1].args[s[1].args.length - 1], 'https://tv2.example/live/index.m3u8');
  assert.ok(s[1].args.includes('--user-agent=UA2'));
  assert.equal(result.index, 1);
  assert.ok(cmds(log).some((x) => x[0] === 'quit'));
});

test('only channels with a web address and an id of ours are played; nothing to play is an error', async () => {
  await assert.rejects(run('quit', [{ id: 'x', name: 'Bad', url: 'file:///C:/secret.mp4' }, { id: ch(1).id, name: 'F', url: 'file:///etc/passwd' }], 0), /No channel/);
  const { log } = await run('quit', [{ id: 'nope', name: 'Bad', url: 'https://x.example/a.m3u8' }, ch(1)], 0);
  assert.equal(starts(log)[0].args.at(-1), 'https://tv1.example/live/index.m3u8');
});

test('without the script file mpv still plays (its own controls stay)', async () => {
  const { log } = await run('quit', [ch(1)], 0, { noScripts: true });
  const a = starts(log)[0].args;
  assert.ok(!a.includes('--osc=no') && !a.some((x) => x.startsWith('--script=')));
});

test('a film is still played the old way (no Live TV code involved)', () => {
  const src = fs.readFileSync(path.join(__dirname, '../mpv.cjs'), 'utf8');
  // films go through playFilmMatched ("Match the screen to the film") and then the same playFilm as before
  assert.match(src, /function play\(opts\) \{ return opts && opts\.live \? playLive\(opts\.live\) : playFilmMatched\(opts \|\| \{\}\); \}/);
  assert.match(src, /try \{ return await playFilm\(opts, extra\); \}/);
});

// ─── the script, run against a fake mpv under MuJS's rules (ES5 only) ───
function loadScript() {
  const st = { keys: {}, msgs: {}, sent: [], ov: [], props: { pause: false } };
  const mp = {
    options: { read_options() {} }, msg: { error(m) { st.err = m; }, info() {} },
    create_osd_overlay() { const o = { data: '', res_x: 0, res_y: 0, update() { st.ov.push(o.data); } }; return o; },
    get_osd_size: () => ({ width: 1920, height: 1080 }), get_property_native: (k) => st.props[k],
    add_forced_key_binding(key, name, fn) { st.keys[key] = fn; },
    register_script_message(n, fn) { st.msgs[n] = fn; }, observe_property() {}, register_event() {},
    commandv() { st.sent.push([].slice.call(arguments)); },
  };
  const src = fs.readFileSync(path.join(__dirname, '../mpv-scripts/strom-live.js'), 'utf8');
  // in a world of its own, where what MuJS lacks is taken away (the test runner keeps its own)
  const ctx = vm.createContext({ mp, setInterval() {} });
  vm.runInContext('delete String.prototype.substr; delete String.prototype.padStart; delete String.prototype.includes; delete Array.prototype.includes; delete Array.prototype.find;', ctx);
  vm.runInContext(src, ctx);
  return st;
}
test('the Live TV script: keys ask for the previous / next channel (not faster than a person can look), F is favourite, it draws the name and LIVE', () => {
  const st = loadScript();
  assert.deepEqual(st.sent[0], ['script-message', 'strom-live-ready']);
  assert.ok(!st.err, st.err);
  st.msgs['strom-live'](JSON.stringify({ name: 'SVT 1', index: 2, total: 40, fav: true, status: 'live' }));
  const last = st.ov[st.ov.length - 1];
  assert.match(last, /3\.  SVT 1/); assert.match(last, /LIVE/); assert.match(last, /Up \/ Down: channel/);
  const before = st.sent.length;
  st.keys.DOWN({ event: 'down' });
  assert.deepEqual(st.sent[before], ['script-message', 'strom-channel', '1']);
  st.keys.DOWN({ event: 'down' });                       // straight away again: ignored
  assert.equal(st.sent.length, before + 1);
  st.keys.UP({ event: 'up' });                           // key release: ignored
  assert.equal(st.sent.length, before + 1);
  for (const k of ['UP', 'PGUP', 'CHANNEL_DOWN', 'PGDWN', 'CHANNEL_UP', 'f', 'F']) assert.equal(typeof st.keys[k], 'function', k);
  st.keys.f({ event: 'down' });
  assert.deepEqual(st.sent[st.sent.length - 1], ['script-message', 'strom-favorite']);
  st.msgs['strom-live'](JSON.stringify({ name: 'Gone', index: 0, total: 40, fav: false, status: 'error' }));
  assert.match(st.ov[st.ov.length - 1], /not working/);
  st.msgs['strom-live']('not json');                       // never stops the script
  assert.ok(!st.err);
});
test('the Live TV script uses nothing that mpv\'s JavaScript lacks', () => {
  const src = fs.readFileSync(path.join(__dirname, '../mpv-scripts/strom-live.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  assert.ok(!/=>|`|\bconst\b|\blet\b|\.substr\(|padStart|\.includes\(|\.find\(|\?\.|\?\?|\.\.\./.test(src));
});
