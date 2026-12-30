// Strøm Web: while the server converts, the status says roughly how long it will take (from FFmpeg's progress).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const q = require('../server/stream-quality.cjs');

const has = (cmd) => { try { execFileSync(cmd, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const skip = !(has('ffmpeg') && has('ffprobe')) && 'needs ffmpeg and ffprobe on PATH';

test('with FFmpeg: reading, then converting with an estimate that counts down, then ready (no estimate)', { skip, timeout: 120_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-wait-'));
  const film = path.join(dir, 'f.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=25', '-f', 'lavfi', '-i', 'sine', '-t', '30', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'ac3', film]);
  const live = require('../server/live-transcode.cjs')({ baseDir: dir, getConfig: () => ({}), log: () => {} });
  try {
    const plan = { video: 'encode', width: 1920, height: 1080, bps: 5e6 };
    const st = await live.start({ file: film, audioTrack: 0, audioCodec: 'Dolby Digital', profile: 'browser', video: { args: q.videoArgs(plan, { name: 'libx264' }, false), segment: 'ts', key: 'k', why: 'Converted' } });
    assert.deepEqual(st.prepare, { stage: 'reading', etaSec: null, pct: 0 });
    const seen = [];
    let s;
    for (let i = 0; i < 300; i++) {
      s = live.get(st.sessionId);
      if (s.ready || s.state === 'error') break;
      seen.push(s.prepare);
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(s.ready, true, s.error);
    assert.equal(s.prepare, undefined, 'no estimate once it plays');
    const conv = seen.filter((p) => p.stage === 'converting');
    assert.ok(conv.length > 0, 'an estimate was given');
    for (const p of conv) { assert.ok(p.etaSec >= 1 && p.etaSec < 60, JSON.stringify(p)); assert.ok(p.pct >= 0 && p.pct <= 100); }
    assert.ok(conv[conv.length - 1].pct >= conv[0].pct, 'the bar moves forward');
  } finally { live.close(); await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});
