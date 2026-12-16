// Live TV on the TV apps (Android TV, Samsung, LG): the addresses a TV tries, that the pieces are in place in every copy of the app,
// and the Java side (checked here only for structure: there is no Android SDK to build it with)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');
// Where the apps are: STROM_ANDROID_DIR / STROM_LG_DIR if set, else next to this project, in the layout of the PC
// (stromcinema-win, stromcinema-android\strom-tv, stromcinema-lgapp\stromcinema-react) or of the sandbox (server, android/strom-tv, lg/stromcinema-react)
const PARENT = path.join(__dirname, '..', '..');
const firstDir = (...dirs) => dirs.find((d) => d && fs.existsSync(path.join(d, 'src'))) || null;
const APP = firstDir(process.env.STROM_ANDROID_DIR, path.join(PARENT, 'stromcinema-android', 'strom-tv'), path.join(PARENT, 'android', 'strom-tv'));
const LGAPP = firstDir(process.env.STROM_LG_DIR, path.join(PARENT, 'stromcinema-lgapp', 'stromcinema-react'), path.join(PARENT, 'lg', 'stromcinema-react'));
const SKIP = (!APP || !LGAPP) && `app folder not found: ${!APP ? 'Android (stromcinema-android\\strom-tv, or set STROM_ANDROID_DIR)' : ''}${!APP && !LGAPP ? ' and ' : ''}${!LGAPP ? 'LG (stromcinema-lgapp\\stromcinema-react, or set STROM_LG_DIR)' : ''}`;
const TV = APP ? path.join(APP, 'src') : '', LG = LGAPP ? path.join(LGAPP, 'src') : '';
const read = (p) => fs.readFileSync(p, 'utf8');

test('which addresses a TV tries for a channel', { skip: SKIP }, async () => {
  const m = await import(pathToFileURL(path.join(TV, 'liveStreams.js')).href);   // Windows wants a file:// address
  const base = { id: 'ch-0123456789abcdef', name: 'X' };
  const proxy = 'http://h:5000/api/livetv/proxy/ch-0123456789abcdef/index.m3u8';
  assert.deepStrictEqual(m.liveStreams('h:5000', { ...base, url: 'http://src/a.m3u8', format: 'hls' }), ['http://src/a.m3u8', proxy], 'a plain channel: its own address first, the relay last');
  assert.deepStrictEqual(m.liveStreams('h:5000', { ...base, url: 'https://src/a.m3u8', referrer: 'https://r/' }), [proxy], 'a referrer needs the relay');
  assert.deepStrictEqual(m.liveStreams('h:5000', { ...base, url: 'https://src/a.m3u8', userAgent: 'UA' }), [proxy], 'a user agent needs the relay');
  assert.deepStrictEqual(m.liveStreams('h:5000', { ...base }), [proxy], 'no address known (a viewer away from home): the relay');
  assert.deepStrictEqual(m.liveStreams('h:5000', { ...base, url: 'http://src/a.ts', format: 'other', referrer: 'x' }), ['http://h:5000/api/livetv/proxy/ch-0123456789abcdef/stream'], 'not HLS: the relay never ends in .m3u8');
  assert.ok(!m.liveStreams('h:5000', { ...base, url: 'javascript:alert(1)' })[0].startsWith('javascript'), 'only http(s) addresses');
  const p = m.livePayload('h:5000', [{ ...base, url: 'http://src/a.m3u8', fav: true }, { ...base, id: 'ch-fedcba9876543210', name: 'Y' }], 1);
  assert.strictEqual(p.base, 'h:5000'); assert.strictEqual(p.apiBase, 'http://h:5000'); assert.strictEqual(p.index, 1);
  assert.strictEqual(p.channels.length, 2); assert.strictEqual(p.channels[0].fav, true); assert.ok(p.channels[1].streams.length >= 1);
});

test('the same Live TV code in the Android and LG apps', { skip: SKIP }, () => {
  for (const f of ['liveStreams.js', 'LiveTv.jsx', 'api.js']) assert.strictEqual(read(`${TV}/${f}`), read(`${LG}/${f}`), f + ' differs between the two apps');
  for (const dir of [TV, LG]) {
    const lib = read(`${dir}/Library.jsx`);
    assert.match(lib, /fetchCategories\(host, \{ live: supportsLiveTv \}\)/);
    assert.match(lib, /livePayload\(host, list, index\)/);
    assert.match(lib, /return last;/, 'the cursor goes to the channel the viewer ended on');
    assert.match(read(`${dir}/input.js`), /case 405: case 184: return 'yellow'/);
  }
  assert.match(read(`${TV}/native.js`), /export const supportsLiveTv = true/);
  assert.match(read(`${TV}/native.tizen.js`), /export const supportsLiveTv = true/);
  assert.match(read(`${LG}/native.lg.js`), /export const supportsLiveTv = true/);
  assert.match(read(`${TV}/tizenPlayer.js`), /if \(opts\.live\) return playLiveTizen\(opts\.live\)/);
  assert.match(read(`${LG}/native.lg.js`), /if \(options && options\.live\) return playLiveLG\(options\.live\)/);
});

test('the player files are valid JavaScript', { skip: SKIP }, () => {
  for (const f of [`${TV}/tizenLive.js`, `${LG}/lgLive.js`, `${TV}/liveStreams.js`]) execFileSync(process.execPath, ['--check', f]);
});

test('the TV players: keys, no modern syntax for old TV browsers', { skip: SKIP }, () => {
  for (const f of [`${TV}/tizenLive.js`, `${LG}/lgLive.js`]) {
    const s = read(f);
    assert.ok(!/\?\.|\?\?|replaceAll|\.at\(|\\p\{/.test(s.replace(/'[^'\n]*'/g, "''")), f + ' uses syntax that Chromium 63 (Samsung 2018) does not know');
    for (const code of ['10009', '413', '405', '427', '428', '38', '40']) assert.ok(s.includes(code), f + ' does not handle key ' + code);
    assert.match(s, /setInputBlock\(null\)/, 'the app gets its keys back when the player closes');
  }
  assert.match(read(`${LG}/lgLive.js`), /461/, 'LG Back key');
});

test('Android TV: LivePlayerActivity is registered and wired to the plugin', { skip: SKIP }, () => {
  const dir = path.join(APP, 'android', 'app', 'src', 'main');
  const java = read(`${dir}/java/com/strom/cinema/LivePlayerActivity.java`);
  assert.match(read(`${dir}/AndroidManifest.xml`), /android:name="\.LivePlayerActivity"/);
  const plugin = read(`${dir}/java/com/strom/cinema/StromPlayerPlugin.java`);
  assert.match(plugin, /call\.getData\(\)\.has\("live"\)/);
  assert.match(plugin, /LivePlayerActivity\.pendingChannels = /);
  assert.match(plugin, /startActivityForResult\(call, intent, "handleLiveResult"\)/);
  assert.match(plugin, /private void handleLiveResult\(/);
  for (const k of ['KEYCODE_PROG_YELLOW', 'KEYCODE_CHANNEL_UP', 'KEYCODE_CHANNEL_DOWN', 'KEYCODE_DPAD_UP', 'KEYCODE_DPAD_DOWN']) assert.ok(java.includes(k), k);
  assert.match(java, /\/api\/livetv\/seen\//); assert.match(java, /\/api\/livetv\/favorite\//);
  for (const f of ['LivePlayerActivity.java', 'StromPlayerPlugin.java']) {   // a cheap structural check: balanced braces and parentheses outside strings and comments
    const code = read(`${dir}/java/com/strom/cinema/${f}`).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])'/g, (m) => (m[0] === '"' || m[0] === "'" ? '""' : ''));   // one pass: strings, characters and comments cannot hide each other
    for (const [a, b] of [['{', '}'], ['(', ')'], ['[', ']']]) assert.strictEqual(code.split(a).length, code.split(b).length, `${f}: ${a}${b} not balanced`);
  }
});

test('Samsung film player: Down goes to the seek bar under the buttons, Up back to the buttons', { skip: SKIP }, () => {
  const src = read(`${TV}/tizenPlayer.js`);
  // the button row is made first, so it sits above the seek row
  assert.ok(src.indexOf("const chipRow = mk(") < src.indexOf("const seekRow = mk("), 'buttons above the seek bar');
  // controls hidden: Down = seek bar, Up = buttons
  assert.match(src, /else if \(k === 40\) \{ zone = 'seek'; showOsd\(\); \}/);
  assert.match(src, /else if \(k === 38\) \{ zone = 'ctrl'; showOsd\(\); \}/);
  // on the seek bar: Up = back to the buttons (a pending seek is done first)
  assert.match(src, /else if \(k === 38\) \{ commitSeek\(\); zone = 'ctrl'; refreshOsd\(\); \}/);
  // on the buttons: Down = the seek bar
  assert.match(src, /else if \(k === 40\) zone = 'seek';/);
  // and never the other way round
  assert.doesNotMatch(src, /k === 38\) \{ zone = 'seek'|k === 38\) zone = 'seek'|k === 40\) \{ commitSeek\(\); zone = 'ctrl'/);
});
