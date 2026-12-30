// Strøm Web subtitles: picture subtitles (PGS / VobSub) burned into the picture; subtitle addresses through the tunnel.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { removeTempDir } = require('./temp-cleanup.cjs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const q = require('../server/stream-quality.cjs');
const tunnel = require('../server/p2p-tunnel.cjs');

const PROBE = `  Duration: 02:00:00.00, start: 0.000000, bitrate: 30000 kb/s
  Stream #0:0: Video: h264 (High), yuv420p(tv, bt709, progressive), 1920x1080, 23.98 fps
  Stream #0:1(eng): Audio: dts (DTS-HD MA), 48000 Hz, 5.1(side)
  Stream #0:2(swe): Subtitle: subrip
  Stream #0:3(eng): Subtitle: hdmv_pgs_subtitle (pgssub), 1920x1080`;

test('subtitle streams are read in order, with the size of picture subtitles', () => {
  assert.deepEqual(q.parseProbe(PROBE).subs, [{ codec: 'subrip', width: 0, height: 0 }, { codec: 'hdmv_pgs_subtitle', width: 1920, height: 1080 }]);
});

test('burning in always converts, at the exact output size', () => {
  const p = q.parseProbe(PROBE);
  const orig = q.qualityOf({ remoteQuality: 'original' });
  assert.equal(q.decide({ ...p, bitrate: 8e6 }, orig).video, 'copy', 'without subtitles it would be copied');
  const b = q.decide({ ...p, bitrate: 8e6 }, orig, {}, { burn: { n: 1 } });
  assert.equal(b.video, 'encode');
  assert.deepEqual(b.burn, { n: 1, width: 1920, height: 1080 });
  assert.match(b.why, /subtitles burned in$/);
  const uhd = q.decide({ codec: 'hevc', bitDepth: 10, hdr: 'pq', width: 3840, height: 2160, bitrate: 60e6 }, q.qualityOf({ remoteQuality: 'fhd' }), {}, { burn: { n: 0 } });
  assert.deepEqual(uhd.burn, { n: 0, width: 1920, height: 1080 });
  const scope = q.decide({ codec: 'h264', bitDepth: 8, width: 1920, height: 800, bitrate: 9e6 }, q.qualityOf({ remoteQuality: 'hd' }), {}, { burn: { n: 0 } });
  assert.deepEqual([scope.burn.width, scope.burn.height], [1280, 534]);
});

test('the FFmpeg graph: picture scaled (and HDR mapped) first, then the subtitle drawn on top', () => {
  const plan = { video: 'encode', width: 1920, height: 1080, bps: 5e6, hdr: 'pq', burn: { n: 3, width: 1920, height: 1080 } };
  const a = q.videoArgs(plan, { name: 'h264_nvenc' }, true);
  const g = a[a.indexOf('-filter_complex') + 1];
  assert.ok(!a.includes('-vf'));
  assert.match(g, /^\[0:v:0\]scale=1920:1080:flags=bicubic,zscale=t=linear.*tonemap.*\[base\];\[0:s:3\]scale=1920:1080\[subs\];\[base\]\[subs\]overlay=eof_action=pass:repeatlast=0,format=yuv420p\[v\]$/);
  assert.equal(q.videoMap(plan), '[v]');
  assert.equal(q.videoMap({ video: 'encode' }), '0:v:0');
});

test('tunnel: subtitles inside the film (whole or a few minutes) and the plan with a subtitle', () => {
  const I = 'win-' + 'c'.repeat(24);
  for (const p of [`/api/tv/embedded-sub/${I}/0`, `/api/tv/embedded-sub/${I}/12?from=3600.5&dur=300`, `/api/tv/live/plan/${I}?hevc=1&sub=3`]) assert.equal(tunnel.isAllowed(p), true, p);
  for (const p of [`/api/tv/embedded-sub/${I}/0?from=1;rm`, `/api/tv/embedded-sub/${I}/999`, `/api/tv/live/plan/${I}?sub=1`]) assert.equal(tunnel.isAllowed(p), false, p);
});

/** a minimal PGS (.sup) stream: one display set with a solid white box, and one that clears it */
function pgsBox({ width, height, x, y, w, h, until }) {
  const u16 = (n) => [(n >> 8) & 255, n & 255];
  const seg = (ptsSec, type, data) => {
    const pts = Math.round(ptsSec * 90000);
    return Buffer.from([0x50, 0x47, (pts >>> 24) & 255, (pts >> 16) & 255, (pts >> 8) & 255, pts & 255, 0, 0, 0, 0, type, ...u16(data.length), ...data]);
  };
  const pcs = (t, objects, state, n) => seg(t, 0x16, [...u16(width), ...u16(height), 0x10, ...u16(n), state, 0, 0, objects ? 1 : 0, ...(objects ? [0, 0, 0, 0, ...u16(x), ...u16(y)] : [])]);
  const wds = (t) => seg(t, 0x17, [1, 0, ...u16(x), ...u16(y), ...u16(w), ...u16(h)]);
  const line = [0x00, 0xc0 | (w >> 8), w & 255, 0x01, 0x00, 0x00];           // w pixels of colour 1, end of line
  const rle = [].concat(...Array.from({ length: h }, () => line));
  const len = rle.length + 4;
  return Buffer.concat([
    pcs(0, true, 0x80, 0), wds(0),
    seg(0, 0x14, [0, 0, 0, 16, 128, 128, 0, 1, 235, 128, 128, 255]),        // palette: 0 transparent, 1 white
    seg(0, 0x15, [0, 0, 0, 0xc0, (len >> 16) & 255, (len >> 8) & 255, len & 255, ...u16(w), ...u16(h), ...rle]),
    seg(0, 0x80, []),
    pcs(until, false, 0x00, 1), wds(until), seg(until, 0x80, []),
  ]);
}

const has = (cmd) => { try { execFileSync(cmd, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const skip = !(has('ffmpeg') && has('ffprobe')) && 'needs ffmpeg and ffprobe on PATH';

test('with FFmpeg: a picture subtitle is burned in and can be seen in the picture', { skip, timeout: 180_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-burn-'));
  t.after(() => removeTempDir(dir));
  // a real PGS subtitle (Blu-ray format): a white box low in the picture, shown from 0 to 9 s
  const sup = path.join(dir, 's.sup');
  fs.writeFileSync(sup, pgsBox({ width: 640, height: 360, x: 120, y: 280, w: 400, h: 60, until: 9 }));
  const plainFilm = path.join(dir, 'plain.mkv'), film = path.join(dir, 'film.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '10', '-c:v', 'libx264', '-g', '25', '-c:a', 'ac3', plainFilm]);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', plainFilm, '-i', sup, '-map', '0', '-map', '1', '-c', 'copy', film]);
  const probe = await q.probeVideo('ffmpeg', film);
  assert.equal(probe.subs[0].codec, 'hdmv_pgs_subtitle');
  const live = require('../server/live-transcode.cjs')({ baseDir: dir, getConfig: () => ({}), log: () => {} });
  const enc = await q.detectEncoder('ffmpeg');
  const brightness = async (plan) => {
    const video = { args: q.videoArgs(plan, enc, false), map: q.videoMap(plan), segment: plan.segment, key: JSON.stringify(plan), why: plan.why };
    const st = await live.start({ file: film, audioTrack: 0, audioCodec: 'Dolby Digital', profile: 'browser', video });
    let s;
    for (let i = 0; i < 600; i++) { s = live.get(st.sessionId); if (s.ready || s.state === 'error') break; await new Promise((r) => setTimeout(r, 100)); }
    assert.equal(s.ready, true, s.error);
    const seg = path.join(dir, 'live-transcode', st.sessionId, 'seg_000000.ts');
    // the lower third of a frame 2 s in, as grey bytes: the subtitle is white text on black
    const raw = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', seg, '-ss', '2', '-frames:v', '1', '-vf', 'crop=iw:ih/3:0:ih*2/3,format=gray', '-f', 'rawvideo', '-']);
    live.stop(st.sessionId);
    return raw.reduce((sum, v) => sum + v, 0) / raw.length;
  };
  try {
    const quality = q.qualityOf({ remoteQuality: 'hd' });
    const plain = await brightness(q.decide(probe, quality, {}));
    const burned = await brightness(q.decide(probe, quality, {}, { burn: { n: 0 } }));
    assert.ok(plain < 3, `black picture without subtitle (${plain})`);
    assert.ok(burned > plain + 2, `the subtitle text shows in the picture (${plain} -> ${burned})`);
  } finally { live.close(); }
});
