// Dolby Vision (work in progress): LG TVs get profile 5 / 8 films as Dolby Vision (picture copied into fMP4 pieces marked
// as Dolby Vision), Samsung gets profile 5 converted to normal colours, and a Dolby Vision session is paused 3 minutes
// ahead of the TV. fixtures/dv-p8.mkv and dv-p5.mkv are 2-second 320×180 films with real Dolby Vision data (made with
// x265 + dovi_tool + mkvmerge).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const quality = require('../server/stream-quality.cjs');
const mediaInfo = require('../server/mediainfo.cjs');
const { createPauser, psArgs } = require('../server/pause-process.cjs');

const fixtureDir = process.env.STROM_DV_FIXTURES_DIR || path.join(__dirname, 'fixtures');
const P8 = path.join(fixtureDir, 'dv-p8.mkv');
const P5 = path.join(fixtureDir, 'dv-p5.mkv');
const P7 = path.join(fixtureDir, 'dv-p7.mkv');
const missingFixtures = (...files) => {
  const missing = files.filter((f) => !fs.existsSync(f)).map((f) => path.basename(f));
  return missing.length ? 'optional private Dolby Vision fixtures missing: ' + missing.join(', ') : false;
};
const has = (cmd) => { try { execFileSync(cmd, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const skip = !(has('ffmpeg') && has('ffprobe')) && 'needs ffmpeg and ffprobe on PATH';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PROBE_TEXT = `Input #0, matroska,webm, from 'film.mkv':
  Duration: 02:01:10.00, start: 0.000000, bitrate: 61234 kb/s
  Stream #0:0: Video: hevc (Main 10), yuv420p10le(tv, bt2020nc/bt2020/smpte2084), 3840x2160 [SAR 1:1 DAR 16:9], 23.98 fps, 23.98 tbr, 1k tbn (default)
      DOVI configuration record: version: 1.0, profile: 8, level: 6, rpu flag: 1, el flag: 0, bl flag: 1, compatibility id: 1
  Stream #0:1(eng): Audio: truehd, 48000 Hz, 7.1, s32 (24 bit) (default)`;

test('the film\'s Dolby Vision profile, level and frame rate are read', () => {
  const p = quality.parseProbe(PROBE_TEXT);
  assert.equal(p.codec, 'hevc');
  assert.equal(p.dovi, 8);
  assert.equal(p.doviLevel, 6);
  assert.equal(p.fps, 23.98);
  assert.equal(p.hdr, 'pq');
  const info = mediaInfo.parse(PROBE_TEXT);
  assert.equal(info.video.dvProfile, 8);
  assert.equal(info.video.hdr[0], 'Dolby Vision (profile 8)', 'English text in the app');
});

test('which films go to LG as Dolby Vision: HEVC profile 5 and 8, not 7 (4K Blu-ray) and not AV1', () => {
  const base = { codec: 'hevc', width: 3840, height: 2160, bitrate: 60e6 };
  assert.equal(quality.dvCopyable({ ...base, dovi: 8 }), true);
  assert.equal(quality.dvCopyable({ ...base, dovi: 5 }), true);
  assert.equal(quality.dvCopyable({ ...base, dovi: 7 }), false, 'profile 7 comes in a later step');
  assert.equal(quality.dvCopyable({ ...base, dovi: 0 }), false);
  assert.equal(quality.dvCopyable({ ...base, codec: 'av1', dovi: 10 }), false);
  assert.equal(quality.dvCodecString({ dovi: 8, doviLevel: 6 }), 'dvh1.08.06');
  assert.equal(quality.dvCodecString({ dovi: 5, doviLevel: 0 }), 'dvh1.05.06', 'level 6 when unknown');
  const v = quality.dvCopyVideo({ ...base, dovi: 8, doviLevel: 6, fps: 23.976 });
  assert.deepEqual(v.args, ['-c:v', 'copy', '-tag:v', 'dvh1', '-strict', 'unofficial']);
  assert.equal(v.segment, 'fmp4');
  assert.equal(v.dv.profile, 8);
  assert.match(v.why, /Dolby Vision profile 8/);
});

test('profile 5 converted: libplacebo (graphics card) reads the Dolby Vision colours; without it the old HDR mapping', () => {
  const probe = { codec: 'hevc', dovi: 5, hdr: 'pq', width: 3840, height: 2160, bitrate: 20e6 };
  const plan = quality.decide(probe, { bps: 0, height: 0 }, { hevc: true });
  assert.equal(plan.video, 'encode', 'profile 5 is never copied to a screen without Dolby Vision');
  assert.equal(plan.dv5, true);
  const enc = { name: 'h264_nvenc' };
  const withPlacebo = quality.videoArgs({ ...plan, placebo: true }, enc, true);
  const vf = withPlacebo[withPlacebo.indexOf('-vf') + 1];
  assert.match(vf, /^libplacebo=w=3840:h=-2:apply_dolbyvision=1:.*colorspace=bt709/);
  assert.doesNotMatch(vf, /zscale/);
  assert.deepEqual(quality.inputArgs({ ...plan, placebo: true }), ['-init_hw_device', 'vulkan']);
  const without = quality.videoArgs({ ...plan, placebo: false }, enc, true);
  assert.match(without[without.indexOf('-vf') + 1], /zscale/);
  assert.deepEqual(quality.inputArgs({ ...plan, placebo: false }), []);
  // a film that is not profile 5 is unchanged
  assert.deepEqual(quality.inputArgs(quality.decide({ ...probe, dovi: 8 }, { bps: 3e6, height: 720 }, {})), []);
});

test('pausing FFmpeg: SIGSTOP / SIGCONT on Linux and macOS, NtSuspendProcess through PowerShell on Windows', async () => {
  const sent = [];
  const posix = createPauser({ platform: 'linux', killImpl: (pid, sig) => sent.push([pid, sig]) });
  assert.equal(await posix.pause(1234), true);
  assert.equal(await posix.resume(1234), true);
  assert.deepEqual(sent, [[1234, 'SIGSTOP'], [1234, 'SIGCONT']]);
  assert.equal(await posix.pause(undefined), false, 'no process: nothing is done');

  const calls = [];
  const win = createPauser({ platform: 'win32', execFileImpl: (cmd, args, opts, cb) => { calls.push([cmd, args]); cb(null, 'ok\r\n'); } });
  assert.equal(await win.pause(4321), true);
  assert.equal(calls[0][0], 'powershell.exe');
  const script = Buffer.from(calls[0][1][calls[0][1].indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
  assert.match(script, /\$Action = 'pause'; \$ProcId = 4321;/);
  assert.match(script, /NtSuspendProcess/);
  assert.match(Buffer.from(psArgs('resume', 9).pop(), 'base64').toString('utf16le'), /\$Action = 'resume'; \$ProcId = 9;/);
  const failing = createPauser({ platform: 'win32', execFileImpl: (cmd, args, opts, cb) => cb(new Error('no powershell')) });
  assert.equal(await failing.resume(1), false, 'a failure never throws');
});

test('with FFmpeg: an LG Dolby Vision session has pieces marked as Dolby Vision and a master playlist that names it', { skip: missingFixtures(P8, P5) || skip, timeout: 120_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-dv-'));
  const live = require('../server/live-transcode.cjs')({ baseDir: dir, getConfig: () => ({}), log: () => {} });
  try {
    for (const [file, profile, box] of [[P8, 8, 'dvvC'], [P5, 5, 'dvcC']]) {
      const text = (() => { try { execFileSync('ffmpeg', ['-hide_banner', '-i', file], { stdio: 'pipe' }); return ''; } catch (e) { return String(e.stderr); } })();
      const p = quality.parseProbe(text);
      assert.equal(p.dovi, profile, 'fixture: ' + JSON.stringify(p));
      const st = await live.start({ file, audioTrack: 0, audioCodec: 'FLAC', channels: 6, video: quality.dvCopyVideo(p), dvMode: 'lg' });
      assert.equal(st.dv, profile);
      assert.match(st.url, /\/master\.m3u8$/);
      let s;
      for (let i = 0; i < 300; i++) { s = live.get(st.sessionId); if (s.state === 'ended' || s.state === 'error') break; await sleep(100); }
      assert.equal(s.state, 'ended', s.error);
      const master = live.masterText(st.sessionId);
      assert.match(master, new RegExp(`CODECS="dvh1\\.0${profile}\\.\\d\\d,ac-3"`));
      assert.match(master, /RESOLUTION=320x180/);
      assert.match(master, /VIDEO-RANGE=PQ/);
      assert.match(master, /\nindex\.m3u8\n$/);
      assert.equal(live.dvModeOf(st.sessionId), 'lg', 'a seek asks for Dolby Vision again');
      const sdir = path.join(dir, 'live-transcode', st.sessionId);
      const init = fs.readFileSync(path.join(sdir, 'init.mp4'));
      assert.ok(init.includes(Buffer.from('dvh1')), 'picture marked dvh1');
      assert.ok(init.includes(Buffer.from(box)), `Dolby Vision configuration box ${box}`);
      const side = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_tag_string:stream_side_data=dv_profile', '-of', 'compact', path.join(sdir, 'index.m3u8')]).toString();
      assert.match(side, new RegExp(`dv_profile=${profile}`));
      const frames = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+#3', '-show_frames', '-show_entries', 'frame_side_data=side_data_type', '-of', 'compact', path.join(sdir, 'index.m3u8')]).toString();
      assert.match(frames, /Dolby Vision RPU/, 'the Dolby Vision data of every picture is still there');
      const audio = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', path.join(sdir, 'index.m3u8')]).toString().trim();
      assert.match(audio, /^ac3/, 'sound as Dolby Digital, as always for the TVs');
      live.stop(st.sessionId);
    }
    assert.equal(live.masterText('00000000-0000-0000-0000-000000000000'), null);
  } finally { live.close(); await sleep(1700); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});

test('with FFmpeg: a Dolby Vision session pauses FFmpeg 3 minutes ahead of the TV and resumes at 2 minutes', { skip: missingFixtures(P8) || skip || (process.platform !== 'linux' && 'uses SIGSTOP and /proc (Linux)'), timeout: 120_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-dvpace-'));
  const long = path.join(dir, 'long.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-stream_loop', '150', '-i', P8, '-map', '0', '-c', 'copy', long]);   // 5 minutes
  const calls = [];
  const real = createPauser();
  const pauser = { pause: (pid) => { calls.push('pause'); return real.pause(pid); }, resume: (pid) => { calls.push('resume'); return real.resume(pid); } };
  const live = require('../server/live-transcode.cjs')({ baseDir: dir, getConfig: () => ({}), log: () => {}, pauser, paceMs: 200 });
  const stateOf = (pid) => { try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0]; } catch { return '?'; } };
  try {
    assert.equal(live.DV_AHEAD, 45, '3 minutes of 4-second pieces');
    assert.equal(live.DV_RESUME, 30);
    const p = quality.parseProbe((() => { try { execFileSync('ffmpeg', ['-hide_banner', '-i', long], { stdio: 'pipe' }); return ''; } catch (e) { return String(e.stderr); } })());
    const st = await live.start({ file: long, audioTrack: 0, audioCodec: 'FLAC', video: quality.dvCopyVideo(p), dvMode: 'lg' });
    const sdir = path.join(dir, 'live-transcode', st.sessionId);
    // FFmpeg reads the first 45 s at full speed: pretend it is already far ahead of the TV
    for (let i = 0; i < 400 && !fs.existsSync(path.join(sdir, 'seg_000000.m4s')); i++) await sleep(100);
    fs.writeFileSync(path.join(sdir, 'seg_000060.m4s'), 'x');
    for (let i = 0; i < 200 && !calls.includes('pause'); i++) await sleep(100);
    assert.deepEqual(calls, ['pause']);
    const pid = (() => { for (const line of fs.readdirSync('/proc')) { if (!/^\d+$/.test(line)) continue; try { if (fs.readFileSync(`/proc/${line}/cmdline`, 'utf8').includes(st.sessionId)) return Number(line); } catch {} } return 0; })();
    assert.ok(pid > 0, 'ffmpeg found');
    assert.equal(stateOf(pid), 'T', 'FFmpeg is stopped');
    assert.equal(live.get(st.sessionId).paused, true);
    // the TV fetches piece 40: 20 pieces (80 s) ahead -> resumed at once
    live.fileFor(st.sessionId, 'seg_000040.m4s');
    for (let i = 0; i < 200 && !calls.includes('resume'); i++) await sleep(50);
    assert.deepEqual(calls, ['pause', 'resume']);
    for (let i = 0; i < 40 && stateOf(pid) === 'T'; i++) await sleep(50);
    assert.notEqual(stateOf(pid), 'T', 'FFmpeg runs again');
    // stopping a paused session still ends FFmpeg
    fs.writeFileSync(path.join(sdir, 'seg_000200.m4s'), 'x');
    for (let i = 0; i < 200 && calls.length < 3; i++) await sleep(100);
    for (let i = 0; i < 40 && stateOf(pid) !== 'T'; i++) await sleep(50);
    assert.equal(stateOf(pid), 'T');
    live.stop(st.sessionId);
    for (let i = 0; i < 200 && stateOf(pid) !== '?' && stateOf(pid) !== 'Z'; i++) await sleep(100);
    assert.ok(['?', 'Z'].includes(stateOf(pid)), 'FFmpeg has ended');
  } finally { live.close(); await sleep(1700); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});

test('with FFmpeg: the TV API sends Dolby Vision only when the LG app asks and the setting is on; Samsung gets profile 5 in normal colours', { skip: missingFixtures(P8, P5, P7) || skip, timeout: 240_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-dvapi-'));
  const media = path.join(dir, 'Movies');
  fs.mkdirSync(media);
  fs.copyFileSync(P8, path.join(media, 'Vision.Eight.2021.2160p.DV.mkv'));
  fs.copyFileSync(P5, path.join(media, 'Vision.Five.2022.2160p.DV.mkv'));
  fs.copyFileSync(P7, path.join(media, 'Vision.Seven.2023.2160p.UHD.BluRay.DV.mkv'));
  const routes = {};
  const app = new Proxy({}, { get: (_, m) => (p, ...h) => { routes[`${m} ${p}`] = h[h.length - 1]; } });
  const config = { libraryPaths: [media], trickplay: 'off', tv: {}, doviToolPath: process.env.STROM_DOVI_TOOL || undefined };
  const api = require('../server/tv-api.cjs')(app, { getConfig: () => config, saveConfig() {}, baseDir: dir, axios: { get: async () => { throw new Error('offline'); } } });
  const call = (route, req) => new Promise((resolve) => {
    const res = { code: 200, headers: {}, status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); }, set() { return this; },
      end() { resolve({ code: this.code }); }, send(b) { resolve({ code: this.code, body: b }); }, type() { return this; }, sendFile(f) { resolve({ code: this.code, file: f }); } };
    routes[route]({ query: {}, ip: '127.0.0.1', ...req }, res);
  });
  const movies = api.library('').movies;
  const idOf = (re) => movies.find((m) => re.test(m.file || m.title || JSON.stringify(m))).id;
  const eight = idOf(/Eight/i), five = idOf(/Five/i), seven = idOf(/Seven/i);
  const haveDovi = (() => { try { execFileSync(process.env.STROM_DOVI_TOOL || 'dovi_tool', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
  const ready = async (sid) => { let st; for (let i = 0; i < 300; i++) { st = (await call('get /api/tv/live/:sessionId/status', { params: { sessionId: sid } })).body; if (st.ready || st.state === 'error') break; await sleep(100); } return st; };
  try {
    assert.equal((await call('get /api/tv/settings', {})).body.dolbyVision, 'on', 'on from the start (work in progress)');
    // LG asks: Dolby Vision stream with a master playlist
    const lg = await call('post /api/tv/live/:id/start', { params: { id: eight }, body: { audioTrack: 0, dv: 'lg' } });
    assert.equal(lg.code, 202, JSON.stringify(lg.body));
    assert.equal(lg.body.dv, 8);
    assert.match(lg.body.video, /Dolby Vision profile 8/);
    assert.equal((await ready(lg.body.sessionId)).ready, true);
    const master = await call('get /api/tv/live/:sessionId/:asset', { params: { sessionId: lg.body.sessionId, asset: 'master.m3u8' } });
    assert.match(String(master.body), /dvh1\.08/);
    // a seek keeps Dolby Vision
    const seek = await call('post /api/tv/live/:sessionId/seek', { params: { sessionId: lg.body.sessionId }, body: { startAt: 1, mediaId: eight } });
    assert.equal(seek.code, 202, JSON.stringify(seek.body));
    assert.equal(seek.body.dv, 8);
    await call('delete /api/tv/live/:sessionId', { params: { sessionId: seek.body.sessionId } });
    // profile 7: made into 8.1 when dovi_tool is there, otherwise the normal stream (HDR10, as before)
    const p7 = await call('post /api/tv/live/:id/start', { params: { id: seven }, body: { audioTrack: 0, dv: 'lg' } });
    assert.equal(p7.code, 202, JSON.stringify(p7.body));
    if (haveDovi) { assert.equal(p7.body.dv, 8); assert.match(p7.body.video, /profile 7 as 8\.1/); }
    else { assert.equal(p7.body.dv, undefined); assert.match(p7.body.url, /index\.m3u8$/); }
    await call('delete /api/tv/live/:sessionId', { params: { sessionId: p7.body.sessionId } });
    // without the wish (Samsung, Android, old LG app): the normal stream, as before
    const plain = await call('post /api/tv/live/:id/start', { params: { id: eight }, body: { audioTrack: 0 } });
    assert.equal(plain.body.dv, undefined);
    assert.match(plain.body.url, /index\.m3u8$/);
    await call('delete /api/tv/live/:sessionId', { params: { sessionId: plain.body.sessionId } });
    // setting off: the LG wish is ignored
    config.tv.dolbyVision = 'off';
    const off = await call('post /api/tv/live/:id/start', { params: { id: eight }, body: { audioTrack: 0, dv: 'lg' } });
    assert.equal(off.body.dv, undefined);
    await call('delete /api/tv/live/:sessionId', { params: { sessionId: off.body.sessionId } });
    config.tv.dolbyVision = 'on';
    // Samsung, profile 5: converted to normal colours (H.264, SDR)
    const sam = await call('post /api/tv/live/:id/start', { params: { id: five }, body: { audioTrack: 0, dv: 'sdr' } });
    assert.equal(sam.code, 202, JSON.stringify(sam.body));
    assert.match(sam.body.video, /^Dolby Vision profile 5 to normal colours/);
    const sst = await ready(sam.body.sessionId);
    assert.equal(sst.ready, true, sst.error);
    const seg = path.join(dir, 'live-transcode', sam.body.sessionId, 'seg_000000.ts');
    const v = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,color_transfer', '-of', 'csv=p=0', seg]).toString().trim();
    assert.match(v, /^h264/, v);
    await call('delete /api/tv/live/:sessionId', { params: { sessionId: sam.body.sessionId } });
    // 'sdr' for a profile 8 film changes nothing (its HDR10 picture plays on Samsung as it is)
    const sam8 = await call('post /api/tv/live/:id/start', { params: { id: eight }, body: { audioTrack: 0, dv: 'sdr' } });
    assert.equal(sam8.body.video, undefined);
    await call('delete /api/tv/live/:sessionId', { params: { sessionId: sam8.body.sessionId } });
  } finally { await sleep(1700); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});
