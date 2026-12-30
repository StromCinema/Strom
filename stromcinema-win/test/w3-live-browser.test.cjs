// Strøm Web W3: the live stream for browsers copies the picture and makes the sound stereo AAC (needs FFmpeg; skipped without).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { removeTempDir } = require('./temp-cleanup.cjs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const has = (cmd) => { try { execFileSync(cmd, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const skip = !(has('ffmpeg') && has('ffprobe')) && 'needs ffmpeg and ffprobe on PATH';

test('browser profile: AAC stereo sound, copied picture; the TV profile stays AC-3', { skip, timeout: 120_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-w3-'));
  const film = path.join(dir, 'film.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '14', '-c:v', 'libx264', '-g', '25', '-c:a', 'ac3', '-ac', '6', film]);
  const live = require('../server/live-transcode.cjs')({ baseDir: dir, getConfig: () => ({}), log: () => {} });
  try {
    const probe = async (profile) => {
      const st = await live.start({ file: film, audioTrack: 0, audioCodec: 'Dolby Digital', channels: 6, profile });
      assert.equal(st.profile, profile);
      let s;
      for (let i = 0; i < 200; i++) { s = live.get(st.sessionId); if (s.ready || s.state === 'error') break; await new Promise((r) => setTimeout(r, 100)); }
      assert.equal(s.ready, true, s.error);
      const seg = path.join(dir, 'live-transcode', st.sessionId, 'seg_000000.ts');
      const out = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', seg]).toString()).streams;
      live.stop(st.sessionId);
      return { v: out.find((x) => x.codec_type === 'video'), a: out.find((x) => x.codec_type === 'audio'), audioMode: st.audioMode };
    };
    const web = await probe('browser');
    assert.equal(web.v.codec_name, 'h264', 'picture copied');
    assert.equal(web.a.codec_name, 'aac');
    assert.equal(web.a.channels, 2);
    assert.equal(web.audioMode, 'aac');
    const tv = await probe('tv');
    assert.equal(tv.a.codec_name, 'ac3', 'TV apps unchanged');
  } finally { live.close(); await removeTempDir(dir); }
});

test('tunnel: live start (POST with body) and stop (DELETE) reach the server; other methods are refused', async () => {
  const http = require('http');
  const tunnel = require('../server/p2p-tunnel.cjs');
  const { wrapChannel } = require('../server/p2p.cjs');
  const { channelPair } = require('./p2p-fakes.cjs');
  const seen = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { seen.push({ m: req.method, u: req.url, b }); res.setHeader('Content-Type', 'application/json'); res.end('{"ok":true}'); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const ask = async (path, method, body) => {
    const pair = channelPair('r');
    tunnel.serve(wrapChannel(pair.remote), { port: srv.address().port, log: { log() {}, warn() {} } });
    const p = tunnel.request(wrapChannel(pair.local), { path, method, body });
    pair.openBoth();
    const r = await p; for await (const _ of r.body) { /* drain */ } return r.status;
  };
  try {
    const S = '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0';
    assert.equal(await ask('/api/tv/live/win-' + 'a'.repeat(24) + '/start', 'POST', { audioTrack: 1, startAt: 30, profile: 'browser' }), 200);
    assert.deepEqual(seen[0], { m: 'POST', u: '/api/tv/live/win-' + 'a'.repeat(24) + '/start', b: '{"audioTrack":1,"startAt":30,"profile":"browser"}' });
    assert.equal(await ask(`/api/tv/live/${S}?reason=closed`, 'DELETE'), 200);
    assert.equal(seen[1].m, 'DELETE');
    assert.equal(await ask('/api/setup', 'POST', { mpvPath: 'x' }), 403);
    assert.equal(await ask('/api/tv/live/win-' + 'a'.repeat(24) + '/start', 'POST', { pad: 'x'.repeat(5000) }), 403, 'body too big');
    assert.equal(seen.length, 2, 'refused requests never reach the server');
  } finally { srv.close(); }
});
