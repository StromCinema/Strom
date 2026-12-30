// Limits for watching from outside the home, "Watching now", and your own home first.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { removeTempDir } = require('./temp-cleanup.cjs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createActivity, DIRECT_IDLE_MS } = require('../server/activity.cjs');

const web = (id) => ({ kind: 'web', id, name: `Phone ${id}` });
const friend = (id) => ({ kind: 'friend', id, name: `Friend ${id}` });

function setup(limits = {}) {
  let t = 1_000_000;
  const live = new Set();
  const a = createActivity({ limits: () => limits, isLive: (sid) => live.has(sid), now: () => t });
  return { a, live, tick: (ms) => { t += ms; } };
}

test('defaults: 3 from outside in total, 1 per friend', () => {
  const { a } = setup();
  assert.deepEqual(a.limits(), { away: 3, perFriend: 1 });
  assert.deepEqual(setup({ away: 5, perFriend: 2 }).a.limits(), { away: 5, perFriend: 2 });
  assert.deepEqual(setup({ away: 0, perFriend: 'x' }).a.limits(), { away: 3, perFriend: 1 }, 'nonsense falls back to the defaults');
});

test('one film at a time per friend, with a message that says why', () => {
  const { a } = setup();
  assert.equal(a.admit(friend('SC-1'), 'm1', { ownerName: 'Kalles bio' }).ok, true);
  assert.equal(a.admit(friend('SC-1'), 'm1').ok, true, 'the same film again (more of it, a restart) is fine');
  const r = a.admit(friend('SC-1'), 'm2', { ownerName: 'Kalles bio' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Kalles bio lets you watch one film at a time. Stop the other one first.');
  assert.equal(a.admit(friend('SC-2'), 'm2').ok, true, 'another friend may');
});

test('a browser plays one film at a time: a new film replaces the old (and says which live session to stop)', () => {
  const { a, live } = setup();
  const first = a.admit(web('dev1'), 'm1', { kind: 'live' });
  a.attach(first.play.id, 'sess-1', 'Converted to 720p'); live.add('sess-1');
  const second = a.admit(web('dev1'), 'm2', { kind: 'live' });
  assert.equal(second.ok, true);
  assert.deepEqual(second.replaced.map((p) => p.sessionId), ['sess-1']);
  assert.deepEqual(a.list().map((p) => p.who.id + ':' + p.kind), ['dev1:live']);
});

test('total from outside: the fourth is told the server is busy; a replacement does not count twice', () => {
  const { a } = setup();
  a.admit(friend('SC-1'), 'm1'); a.admit(friend('SC-2'), 'm2'); a.admit(web('dev1'), 'm3');
  const r = a.admit(web('dev2'), 'm4', { ownerName: 'Kalles bio' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Kalles bio is busy right now: 3 people are watching. Try again later.');
  assert.equal(a.admit(web('dev1'), 'm5').ok, true, 'dev1 switching film takes its own place');
  assert.equal(a.list().length, 3);
});

test('plays end: direct when nobody asks for more, live when its session is gone or stopped', () => {
  const { a, live, tick } = setup();
  a.admit(web('dev1'), 'm1');
  const l = a.admit(friend('SC-1'), 'm2', { kind: 'live' }); a.attach(l.play.id, 's2'); live.add('s2');
  tick(DIRECT_IDLE_MS - 1000);
  assert.equal(a.list().length, 2);
  a.admit(web('dev1'), 'm1');                 // more of the film: still watching
  tick(DIRECT_IDLE_MS - 1000);
  assert.equal(a.list().length, 2);
  tick(2000);
  assert.deepEqual(a.list().map((p) => p.who.id), ['SC-1']);
  a.renameSession('s2', 's3', 'Converted to 1080p'); live.delete('s2'); live.add('s3');
  assert.equal(a.list()[0].why, 'Converted to 1080p', 'a seek keeps the play');
  a.end('s3');
  assert.deepEqual(a.list(), []);
});

test('Stop in the settings: the play ends and the same viewer cannot simply carry on for a minute', () => {
  const { a, live, tick } = setup();
  const p = a.admit(friend('SC-1'), 'm1', { kind: 'live', title: 'Das Boot (1981)' });
  a.attach(p.play.id, 's1'); live.add('s1');
  assert.deepEqual(a.list().map((x) => [x.title, x.who.name]), [['Das Boot (1981)', 'Friend SC-1']]);
  const stopped = a.stop(p.play.id);
  assert.equal(stopped.sessionId, 's1');
  assert.equal(a.admit(friend('SC-1'), 'm1', { ownerName: 'Kalles bio' }).error, 'Kalles bio stopped this film. Try again in a minute.');
  assert.equal(a.admit(friend('SC-1'), 'm9').ok, true, 'another film is fine');
  a.stop(a.list()[0].id);
  tick(61_000);
  assert.equal(a.admit(friend('SC-1'), 'm1').ok, true);
  assert.equal(a.stop('nope'), null);
});

test('the tunnel tells the server which browser asks, and only the tunnel is believed', () => {
  const p2p = fs.readFileSync(path.join(__dirname, '../server/p2p.cjs'), 'utf8');
  assert.match(p2p, /peer: \/\^SC-\/\.test\(from\) \? from : deviceId \? `WEB-\$\{deviceId\}` : ''/);
  const srv = fs.readFileSync(path.join(__dirname, '../server/strom-server.cjs'), 'utf8');
  const fn = srv.slice(srv.indexOf('const awayOf = (req) =>'), srv.indexOf('const activity = activityMod.createActivity'));
  assert.match(fn, /remoteAddress/);
  assert.match(fn, /webDevices\.isApproved/);
  assert.match(fn, /shares\.allowedCats\(p\)\.length/);
  const tunnel = require('../server/p2p-tunnel.cjs');
  assert.equal(tunnel.isAllowed('/api/play/claim/win-' + 'a'.repeat(24), 'POST'), true);
  assert.equal(tunnel.isAllowed('/api/activity', 'GET'), false, 'the Watching page is for this PC only');
});

const has = (cmd) => { try { execFileSync(cmd, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const skip = !has('ffmpeg') && 'needs ffmpeg on PATH';

test('with FFmpeg: when all live places are taken, a TV at home takes the place of someone outside', { skip, timeout: 120_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-home-'));
  t.after(() => removeTempDir(dir));
  const film = path.join(dir, 'f.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25', '-f', 'lavfi', '-i', 'sine', '-t', '20', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'ac3', film]);
  const live = require('../server/live-transcode.cjs')({ baseDir: dir, getConfig: () => ({}), log: () => {} });
  try {
    const away = [];
    for (const at of [0, 3, 6]) away.push(await live.start({ file: film, audioTrack: 0, audioCodec: 'Dolby Digital', startAt: at, away: true }));
    assert.ok(away.every((s) => s.away === true));
    await assert.rejects(live.start({ file: film, audioTrack: 0, audioCodec: 'Dolby Digital', startAt: 9, away: true }), /converting as many films as it can/);
    const home = await live.start({ file: film, audioTrack: 0, audioCodec: 'Dolby Digital', startAt: 12 });
    assert.ok(live.get(home.sessionId));
    assert.equal(away.filter((s) => live.get(s.sessionId)).length, 2, 'one session from outside gave way');
    assert.equal(live.get(home.sessionId).away, undefined);
  } finally { live.close(); }
});
