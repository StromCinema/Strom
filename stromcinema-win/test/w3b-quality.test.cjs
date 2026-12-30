// Strøm Web W3b: quality outside the home – copy the picture when the browser can show it within the limit, else convert.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { removeTempDir } = require('./temp-cleanup.cjs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const q = require('../server/stream-quality.cjs');

const HDR = `Input #0, matroska,webm, from 'x.mkv':
  Duration: 02:35:10.00, start: 0.000000, bitrate: 58210 kb/s
  Stream #0:0(eng): Video: hevc (Main 10), yuv420p10le(tv, bt2020nc/bt2020/smpte2084), 3840x2160 [SAR 1:1 DAR 16:9], 23.98 fps, 23.98 tbr, 1k tbn (default)
      DOVI configuration record: version: 1.0, profile: 8, level: 6, rpu flag: 1, el flag: 0, bl flag: 1, compatibility id: 1
  Stream #0:1(eng): Audio: truehd, 48000 Hz, 7.1, s32 (24 bit)`;
const H264 = `  Duration: 01:50:00.00, start: 0.000000, bitrate: 9800 kb/s
  Stream #0:0: Video: h264 (High), yuv420p(tv, bt709, progressive), 1920x1080 [SAR 1:1 DAR 16:9], 23.98 fps`;

test('reading a film: codec, 10 bit, HDR, Dolby Vision, size, bitrate', () => {
  assert.deepEqual(q.parseProbe(HDR), { codec: 'hevc', bitDepth: 10, hdr: 'pq', width: 3840, height: 2160, bitrate: 58210000, dovi: 8, doviLevel: 6, fps: 23.98 });
  assert.deepEqual(q.parseProbe(H264), { codec: 'h264', bitDepth: 8, hdr: '', width: 1920, height: 1080, bitrate: 9800000, dovi: 0, fps: 23.98 });
});

test('quality setting: presets, custom, recommended default', () => {
  assert.deepEqual(q.qualityOf({}), { preset: 'fhd', bps: 5e6, height: 1080 });
  assert.deepEqual(q.qualityOf({ remoteQuality: 'hd' }), { preset: 'hd', bps: 3e6, height: 720 });
  assert.deepEqual(q.qualityOf({ remoteQuality: 'original' }), { preset: 'original', bps: 0, height: 0 });
  assert.deepEqual(q.qualityOf({ remoteQuality: 'custom', remoteCustomMbps: 2 }), { preset: 'custom', bps: 2e6, height: 720 });
  assert.equal(q.qualityOf({ remoteQuality: 'custom', remoteCustomMbps: 20 }).height, 2160);
  assert.equal(q.qualityOf({ remoteQuality: 'nonsense' }).preset, 'fhd');
});

test('decisions', () => {
  const h264 = q.parseProbe(H264), hdr = q.parseProbe(HDR);
  const orig = q.qualityOf({ remoteQuality: 'original' }), fhd = q.qualityOf({ remoteQuality: 'fhd' }), high = q.qualityOf({ remoteQuality: 'fhdHigh' });
  assert.equal(q.decide(h264, orig).video, 'copy', 'H.264 with no limit: sent as it is');
  assert.equal(q.decide(h264, orig).direct, true);
  const d = q.decide(h264, fhd);
  assert.equal(d.video, 'encode', '9.8 Mbit/s is over the 5 Mbit/s limit');
  assert.deepEqual([d.height, d.bps], [1080, 5e6]);
  assert.equal(q.decide({ ...h264, bitrate: 7e6 }, high).video, 'copy', 'under 8 Mbit/s: copied');
  const u = q.decide(hdr, fhd);
  assert.deepEqual([u.video, u.height, u.bps, u.hdr], ['encode', 1080, 5e6, 'pq']);
  assert.match(u.why, /HDR to normal colours/);
  assert.equal(q.decide(hdr, orig, { hevc: false }).video, 'encode', 'browser without HEVC: converted even on Original');
  assert.equal(q.decide(hdr, orig, { hevc: false }).height, 2160);
  assert.deepEqual([q.decide(hdr, orig, { hevc: true }).video, q.decide(hdr, orig, { hevc: true }).segment], ['copy', 'fmp4'], 'HEVC browser + Original: untouched');
  assert.equal(q.decide({ ...hdr, dovi: 5 }, orig, { hevc: true }).video, 'encode', 'Dolby Vision profile 5 is always converted');
  assert.equal(q.decide({ ...h264, bitrate: 2e6 }, { preset: 'x', bps: 0, height: 720 }).bps, 1.8e6, 'never more bitrate than the film has');
  // Hoppers: 1920×1040 x265 10 bit at 2.7 Mbit/s, browser without HEVC, Original -> 1080p, about twice the bitrate
  const hoppers = { codec: 'hevc', bitDepth: 10, hdr: '', width: 1920, height: 1040, bitrate: 2.72e6, dovi: 0 };
  const hp = q.decide(hoppers, orig, { hevc: false });
  assert.deepEqual([hp.video, hp.height, hp.width, hp.scale, hp.bps], ['encode', 1080, 1920, false, 5.44e6]);
  assert.match(hp.why, /^Converted to 1080p · 5\.4 Mbit\/s/);
  assert.equal(q.decide(hoppers, fhd, { hevc: false }).bps, 5e6, 'the limit still wins');
  const wide = q.decide({ ...h264, height: 800, bitrate: 9e6 }, q.qualityOf({ remoteQuality: 'hd' }));
  assert.deepEqual([wide.width, wide.height, wide.scale], [1280, 720, true], 'a 1920×800 film at 720p becomes 1280 wide');
  assert.deepEqual(q.videoArgs(hp, { name: 'libx264' }, true).slice(0, 2), ['-vf', 'format=yuv420p'], 'no scaling when the size stays');
});

test('picture arguments: scale, HDR mapping, encoder settings, a key frame every 4 s', () => {
  const plan = { video: 'encode', width: 1280, scale: true, height: 720, bps: 3e6, hdr: 'pq' };
  const a = q.videoArgs(plan, { name: 'h264_nvenc' }, true);
  const vf = a[a.indexOf('-vf') + 1];
  assert.match(vf, /^scale=1280:-2/);
  assert.match(vf, /tonemap=tonemap=hable/);
  assert.ok(a.includes('h264_nvenc') && a.includes('3000000') && a.includes('expr:gte(t,n_forced*4)'));
  assert.match(q.videoArgs({ ...plan, hdr: '' }, { name: 'h264_qsv' }, true)[1], /format=nv12$/);
  assert.deepEqual(q.videoArgs({ video: 'copy', segment: 'fmp4' }), ['-c:v', 'copy', '-tag:v', 'hvc1']);
});

const has = (cmd) => { try { execFileSync(cmd, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const skip = !(has('ffmpeg') && has('ffprobe')) && 'needs ffmpeg and ffprobe on PATH';

test('with FFmpeg: 1080p→720p H.264, HDR HEVC→normal colours, HEVC copied as fMP4', { skip, timeout: 240_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-w3b-'));
  const make = (name, args) => { const f = path.join(dir, name); execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '10', ...args, '-c:a', 'ac3', f]); return f; };
  const h264 = make('h264.mkv', ['-c:v', 'libx264', '-b:v', '12M', '-g', '25']);
  const hdr = make('hdr.mkv', ['-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-g', '25', '-x265-params', 'colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:log-level=error']);
  const encoder = await q.detectEncoder('ffmpeg');
  // the processor without a graphics card; with one (e.g. NVIDIA on a Windows PC) its encoder, after a real test run
  assert.ok(q.ENCODERS.some((e) => e.name === encoder.name) || encoder.name === 'libx264', encoder.name);
  const zscale = await q.hasZscale('ffmpeg');
  const live = require('../server/live-transcode.cjs')({ baseDir: dir, getConfig: () => ({}), log: () => {} });
  const run = async (file, quality, client) => {
    const plan = q.decide(await q.probeVideo('ffmpeg', file), quality, client);
    const video = { args: q.videoArgs(plan, encoder, zscale), segment: plan.segment, key: JSON.stringify(plan), why: plan.why };
    const st = await live.start({ file, audioTrack: 0, audioCodec: 'Dolby Digital', profile: 'browser', video });
    let s;
    for (let i = 0; i < 1200; i++) { s = live.get(st.sessionId); if (s.ready || s.state === 'error') break; await new Promise((r) => setTimeout(r, 100)); }
    assert.equal(s.ready, true, s.error);
    assert.equal(s.video, plan.why);
    const sdir = path.join(dir, 'live-transcode', st.sessionId);
    return { plan, st, sdir };
  };
  const probe = (f) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', f]).toString()).streams.find((x) => x.codec_type === 'video');
  try {
    const a = await run(h264, q.qualityOf({ remoteQuality: 'hd' }), {});
    assert.equal(a.plan.video, 'encode');
    const va = probe(path.join(a.sdir, 'seg_000000.ts'));
    assert.deepEqual([va.codec_name, va.height], ['h264', 720]);
    live.stop(a.st.sessionId);

    const b = await run(hdr, q.qualityOf({ remoteQuality: 'fhd' }), { hevc: false });
    const vb = probe(path.join(b.sdir, 'seg_000000.ts'));
    assert.deepEqual([vb.codec_name, vb.pix_fmt, vb.height], ['h264', 'yuv420p', 1080]);
    if (zscale) assert.notEqual(vb.color_transfer, 'smpte2084', 'HDR mapped to normal colours');
    live.stop(b.st.sessionId);

    const c = await run(hdr, q.qualityOf({ remoteQuality: 'original' }), { hevc: true });
    assert.deepEqual([c.plan.video, c.plan.segment], ['copy', 'fmp4']);
    assert.ok(fs.existsSync(path.join(c.sdir, 'init.mp4')));
    assert.ok(live.fileFor(c.st.sessionId, 'init.mp4') && live.fileFor(c.st.sessionId, 'seg_000000.m4s'));
    const joined = path.join(dir, 'joined.mp4');
    fs.writeFileSync(joined, Buffer.concat([fs.readFileSync(path.join(c.sdir, 'init.mp4')), fs.readFileSync(path.join(c.sdir, 'seg_000000.m4s'))]));
    const vc = probe(joined);
    assert.deepEqual([vc.codec_name, vc.codec_tag_string], ['hevc', 'hvc1'], 'HEVC untouched, tagged for browsers');
    assert.match(live.playlistText(c.st.sessionId), /init\.mp4/);
    live.stop(c.st.sessionId);
  } finally { live.close(); await removeTempDir(dir); }
});
