// Strøm's controls for mpv: the script runs against a fake mpv (keys, panels, subtitle style, thumbnails), and the
// thumbnail helper turns a server sprite sheet into raw BGRA that mpv's overlay-add can show tile by tile.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const trickplay = require('../mpv-trickplay.cjs');

const SCRIPT = path.join(__dirname, '..', 'mpv-scripts', 'strom-osc.js');
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

function fakeMpv(extra = {}) {
  const props = Object.assign({
    'time-pos': 100, duration: 1000, pause: false, 'media-title': 'Test film', filename: 'test.mkv',
    'track-list': [
      { id: 1, type: 'audio', lang: 'eng', codec: 'truehd', 'demux-channel-count': 8, selected: true },
      { id: 2, type: 'audio', lang: 'swe', codec: 'ac3', 'demux-channel-count': 6 },
      { id: 1, type: 'sub', lang: 'swe', codec: 'subrip' },
    ],
    'osd-dimensions': { w: 1920, h: 1080 }, 'video-params': { w: 1920, h: 1080 },
  }, extra);
  const st = { keys: {}, obs: {}, ev: {}, msg: {}, set: {}, cmds: [], ovs: [], files: {} };
  const mp = {
    options: { read_options(o) { o.stylefile = '/x/style.json'; } },
    msg: { info() {}, warn() {} },
    utils: { read_file(f) { if (!(f in st.files)) throw new Error('none'); return st.files[f]; }, write_file(f, s) { st.files[f.replace('file://', '')] = s; } },
    create_osd_overlay() { const o = { data: '', update() {}, remove() {} }; st.ovs.push(o); return o; },
    get_property_native: (k) => props[k],
    set_property_native: (k, v) => { st.set[k] = v; props[k] = v; },
    set_property: (k, v) => { st.set[k] = v; props[k] = v; },
    observe_property: (k, t, fn) => { st.obs[k] = fn; },
    add_forced_key_binding: (k, n, fn) => { st.keys[k] = fn; },
    commandv: (...a) => {
      st.cmds.push(a);
      if (a[0] === 'cycle') props.pause = !props.pause;
      if (a[0] === 'seek' && a[2] === 'absolute') props['time-pos'] = Number(a[1]);
      if (a[0] === 'overlay-add') st.thumb = a;
    },
    get_osd_size: () => ({ width: props['osd-dimensions'].w, height: props['osd-dimensions'].h }),
    register_event: (n, fn) => { st.ev[n] = fn; },
    register_script_message: (n, fn) => { st.msg[n] = fn; },
  };
  const timers = [];
  const fakeSet = (fn) => { timers.push(fn); return timers.length; };
  new Function('mp', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', fs.readFileSync(SCRIPT, 'utf8'))(mp, fakeSet, fakeSet, () => {}, () => {});
  const key = (k) => st.keys[k]({ event: 'down' });
  return { st, props, key, runTimers: () => { const t = timers.splice(0); t.forEach((f) => f()); } };
}

test('mpv controls: replaces mpv\'s own OSC and draws the title and buttons', () => {
  const m = fakeMpv();
  assert.deepEqual(m.st.cmds[0], ['script-message', 'osc-visibility', 'never', 'no_osd']);
  m.st.ev['file-loaded']();
  const ass = m.st.ovs[0].data;
  assert.match(ass, /Test film/);
  assert.match(ass, /Audio ENG/);
  assert.match(ass, /Subtitles Off/);
  assert.equal(m.st.set['sub-margin-y'], Math.round(27 / 100 * 720), 'subtitles sit above the controls while they are up');
});

test('mpv controls: audio panel picks a track, Esc closes, Esc again leaves the film', () => {
  const m = fakeMpv();
  m.st.ev['file-loaded']();
  m.key('RIGHT'); m.key('RIGHT');           // Play -> Audio
  m.key('ENTER');
  assert.match(m.st.ovs[0].data, /Swedish · Dolby Digital · 5\.1/);
  m.key('DOWN'); m.key('ENTER');
  assert.equal(m.st.set.aid, '2');
  m.key('ESC');
  assert.deepEqual(m.st.cmds[m.st.cmds.length - 1], ['quit']);
});

test('mpv controls: subtitle style is applied, saved and uses the same choices as the TV apps', () => {
  const m = fakeMpv();
  m.st.ev['file-loaded']();
  for (let i = 0; i < 4; i++) m.key('RIGHT');   // -> Aa
  m.key('ENTER');
  m.key('RIGHT');                               // colour -> Yellow
  m.key('DOWN'); m.key('RIGHT');                // size 20 -> 22
  m.key('DOWN'); m.key('DOWN'); m.key('LEFT');  // position 9 -> 8
  assert.equal(m.st.set['sub-color'], '#ffeb3b');
  assert.equal(m.st.set['sub-font-size'], Math.round(22 * 2 * 720 / 1080 * 10) / 10);
  assert.equal(m.st.set['sub-margin-y'], Math.round(8 / 100 * 720), 'while choosing, the text shows at the real height');
  assert.deepEqual(JSON.parse(m.st.files['/x/style.json']), { color: 1, size: 22, font: 1, pos: 8 });
});

test('mpv controls: keyboard seeking moves a target and jumps there after a pause; thumbnails come from the raw sheet', () => {
  const m = fakeMpv();
  m.st.ev['file-loaded']();
  m.st.msg['strom-trick'](JSON.stringify({ interval: 5, count: 200, cols: 10, rows: 10, tw: 270, th: 152, sheets: [{ file: '/t/0.bgra', w: 2700, h: 1520 }, { file: '/t/1.bgra', w: 2700, h: 1520 }] }));
  m.key('DOWN');                 // to the seek bar
  m.key('RIGHT'); m.key('RIGHT'); m.key('RIGHT');
  const add = m.st.thumb;
  assert.ok(add, 'a thumbnail is shown');
  // 130 s -> tile 26 -> sheet 0, row 2, column 6
  assert.equal(add[4], '/t/0.bgra');
  assert.equal(Number(add[5]), 2 * 152 * 2700 * 4 + 6 * 270 * 4);
  assert.equal(add[9], String(2700 * 4));
  assert.equal(m.props['time-pos'], 100, 'not yet');
  m.runTimers();
  assert.equal(m.props['time-pos'], 130);
});

test('mpv thumbnails: a sheet becomes raw BGRA at the screen\'s size; off on the server = nothing', { skip: !hasFfmpeg && 'needs ffmpeg' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trick-test-'));
  const jpg = path.join(tmp, 's.jpg');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=1:d=100', '-vf', 'tile=10x10', '-frames:v', '1', jpg]);
  const info = { interval: 5, tileW: 320, tileH: 180, cols: 10, rows: 10, count: 100, sheets: 1, ready: 1, done: true };
  const fetchImpl = async (u) => (u.endsWith('.jpg') ? { ok: true, status: 200, arrayBuffer: async () => fs.readFileSync(jpg) } : { ok: true, status: 200, json: async () => info });
  let got = null;
  const t = trickplay.start({ url: 'http://x/api/tv/trickplay/win-1', screenH: 2160, findFfmpeg: async () => 'ffmpeg', send: (i) => { got = i; }, fetchImpl, tmpRoot: tmp });
  for (let i = 0; i < 100 && !got; i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(got, 'sent to the script');
  assert.equal(got.tw, 540, 'twice as big on a 4K screen');
  assert.equal(got.th, 304);
  assert.equal(fs.statSync(got.sheets[0].file).size, got.sheets[0].w * got.sheets[0].h * 4);
  t.stop();

  let sent = false;
  const off = trickplay.start({ url: 'http://x/api/tv/trickplay/win-1', screenH: 1080, findFfmpeg: async () => 'ffmpeg', send: () => { sent = true; }, fetchImpl: async () => ({ ok: false, status: 404 }), tmpRoot: tmp });
  await new Promise((r) => setTimeout(r, 100));
  off.stop();
  assert.equal(sent, false);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});
