// Converted films: what is kept on disk behind the player is 5 minutes (75 pieces of 4 s), for every kind of conversion.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('5 minutes behind: 75 pieces of 4 seconds', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-keep-'));
  const live = require('../server/live-transcode.cjs')({ baseDir: dir, getConfig: () => ({}), log: () => {} });
  try {
    assert.equal(live.SEGMENT_SEC, 4);
    assert.equal(live.KEEP_BEHIND, 75);
    assert.equal(live.KEEP_BEHIND * live.SEGMENT_SEC, 300);
  } finally { live.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});

test('pieces more than 5 minutes behind what the player fetched are deleted; the rest stay', { skip: !hasFfmpeg && 'needs ffmpeg on PATH' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-keep-'));
  const film = path.join(dir, 'film.mkv');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '3', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', film]);
  const live = require('../server/live-transcode.cjs')({ baseDir: dir, getConfig: () => ({}), log: () => {} });
  try {
    const st = await live.start({ file: film, audioTrack: 0, audioCodec: 'AAC' });
    let s;
    for (let i = 0; i < 300; i++) { s = live.get(st.sessionId); if (s.state === 'ended' || s.state === 'error') break; await new Promise((r) => setTimeout(r, 100)); }
    assert.equal(s.state, 'ended', s.error);
    // pretend a long film: pieces 0–200 on disk, the player has just asked for piece 200
    const sdir = path.join(dir, 'live-transcode', st.sessionId);
    const name = (n) => `seg_${String(n).padStart(6, '0')}.ts`;
    for (let n = 0; n <= 200; n++) if (!fs.existsSync(path.join(sdir, name(n)))) fs.writeFileSync(path.join(sdir, name(n)), 'x');
    assert.ok(live.fileFor(st.sessionId, name(200)));
    const left = fs.readdirSync(sdir).filter((f) => /^seg_\d+\.ts$/.test(f)).map((f) => Number(f.slice(4, 10))).sort((a, b) => a - b);
    assert.equal(left[0], 125, 'pieces before 200 − 75 are gone');
    assert.equal(left.length, 76, 'the last 5 minutes (75 pieces) and the newest one');
    // a piece far back is simply not there any more (the player then starts again from that point)
    assert.equal(live.fileFor(st.sessionId, name(10)), null);
  } finally { live.close(); await new Promise((r) => setTimeout(r, 1700)); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});
