// Upload limit: fair turns, the total held under the limit (also through the real tunnel), a smaller picture when shared.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { removeTempDir } = require('./temp-cleanup.cjs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { createUploadLimit } = require('../server/upload-limit.cjs');

/** a clock and timers that only move when told to */
function fakeTime() {
  let t = 0;
  const due = [];
  return {
    now: () => t,
    timers: { setTimeout: (fn, ms) => { const h = { at: t + ms, fn }; due.push(h); return h; }, clearTimeout: (h) => { const i = due.indexOf(h); if (i >= 0) due.splice(i, 1); } },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        due.sort((a, b) => a.at - b.at);
        const next = due[0];
        if (!next || next.at > end) break;
        due.shift(); t = next.at; next.fn();
        await new Promise((r) => setImmediate(r));
      }
      t = end;
      await new Promise((r) => setImmediate(r));
    },
  };
}

test('no limit: nothing waits, but the rate is still measured', async () => {
  let t = 10_000;
  const u = createUploadLimit({ getMbps: () => 0, now: () => t });
  for (let i = 0; i < 30; i++) await u.take(125_000);    // 3.75 MB
  t += 1000; for (let i = 0; i < 30; i++) await u.take(125_000);
  t += 1000; for (let i = 0; i < 30; i++) await u.take(125_000);
  t += 1000;
  assert.equal(u.rateMbps(), 30);                         // 3.75 MB a second = 30 Mbit/s
  assert.equal(u.limitMbps(), 0);
});

test('with a limit: two senders share it fairly and the total stays under it', async () => {
  const ft = fakeTime();
  const u = createUploadLimit({ getMbps: () => 8, now: ft.now, timers: ft.timers });   // 8 Mbit/s = 1 MB/s
  const sent = { a: 0, b: 0 };
  let stop = false;
  const sender = async (k) => { while (!stop) { await u.take(64 * 1024); if (!stop) sent[k] += 64 * 1024; } };
  sender('a'); sender('b');
  await ft.advance(4000);
  stop = true;
  const total = sent.a + sent.b;
  assert.ok(total <= 4.4 * 1024 * 1024 && total >= 3.5e6, `about 4 MB in 4 s (got ${total})`);
  assert.ok(Math.abs(sent.a - sent.b) <= 2 * 64 * 1024, `fair: ${sent.a} vs ${sent.b}`);
});

test('through the real tunnel: a 1 MB film at a 4 Mbit/s limit takes about two seconds', { timeout: 30_000 }, async () => {
  const { createP2P } = require('../server/p2p.cjs');
  const { fakeNdc, fakeHub } = require('./p2p-fakes.cjs');
  const body = Buffer.alloc(1024 * 1024, 7);
  const srv = http.createServer((req, res) => { res.setHeader('Content-Type', 'video/mp4'); res.end(body); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const hub = fakeHub(), ndc = fakeNdc(), quiet = { log() {}, warn() {} };
  const upload = createUploadLimit({ getMbps: () => 4 });
  const mk = (id, port, extra) => createP2P({ getConfig: () => ({ cloudUrl: 'https://c' }), cloud: { status: () => ({ enabled: true, id }), authHeaders: () => ({ Authorization: 'Bearer s' }), reconfigure() {} }, getPort: () => port, log: quiet, ndc, WebSocketImpl: hub.FakeWebSocket, ...extra });
  const owner = mk('SC-0000000B', srv.address().port, { pace: (n) => upload.take(n), shareAccess: { allowed: () => true, filter: () => true } });
  const friend = mk('SC-0000000A', 1);
  owner.start(); friend.start();
  await new Promise((r) => setTimeout(r, 30));
  try {
    const t0 = Date.now();
    const r = await friend.fetchRemote('SC-0000000B', '/api/stream/win-' + 'a'.repeat(24));
    let got = 0;
    for await (const c of r.body) got += c.length;
    const sec = (Date.now() - t0) / 1000;
    assert.equal(got, body.length);
    assert.ok(sec > 1.5 && sec < 3.5, `1 MB at 4 Mbit/s ≈ 2 s (took ${sec.toFixed(2)} s)`);
  } finally { owner.stop(); friend.stop(); srv.close(); }
});

const has = (cmd) => { try { execFileSync(cmd, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const skip = !has('ffmpeg') && 'needs ffmpeg on PATH';

test('with FFmpeg: when the upload is shared, a new film gets a smaller picture (and says why)', { skip, timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-cap-'));
  const media = path.join(dir, 'Movies');
  fs.mkdirSync(media);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=25', '-f', 'lavfi', '-i', 'sine', '-t', '4', '-c:v', 'libx264', '-b:v', '6M', '-c:a', 'ac3', path.join(media, 'Film.2020.mkv')]);
  const routes = {};
  const app = new Proxy({}, { get: (_, m) => (p, ...h) => { routes[`${m} ${p}`] = h[h.length - 1]; } });
  let cap = 0;
  const api = require('../server/tv-api.cjs')(app, { getConfig: () => ({ libraryPaths: [media], trickplay: 'off', remoteQuality: 'fhd' }), saveConfig() {}, baseDir: dir,
    axios: { get: async () => { throw new Error('offline'); } }, awayCapBps: () => cap });
  const id = api.library('').movies[0].id;
  const plan = () => new Promise((resolve) => routes['get /api/tv/live/plan/:id']({ params: { id }, query: {} }, { status() { return this; }, json: resolve }));
  try {
    cap = 2e6;                                             // e.g. a 10 Mbit/s limit shared by four
    const shared = await plan();
    assert.equal(shared.direct, false);
    assert.equal(shared.height, 720);
    assert.equal(shared.bps, 2e6);
    assert.match(shared.why, /lower, the upload is shared/);
    cap = 50e6;                                            // plenty: Remote quality decides as before
    assert.doesNotMatch((await plan()).why, /shared/);
    cap = 0;                                               // no limit
    assert.doesNotMatch((await plan()).why, /shared/);
  } finally { api.stopLibraryCheck(); await removeTempDir(dir); }
});
