// Direct connections: how many at the same time (Settings → Strøm Cloud), each with its own UDP port.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createWebDevices, deviceIdFor, offerMessage } = require('../server/web-devices.cjs');
const { createP2P, portRange, connectionLimit } = require('../server/p2p.cjs');
const { fakeNdc, fakeHub, fakeOwnerServer, waitSignals } = require('./p2p-fakes.cjs');

const quiet = { log() {}, warn() {} };
const SERVER = 'SC-0000000B';
const FP = Array.from({ length: 32 }, (_, i) => (i * 7 % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');

test('the number of connections: 10 by default, 2–20 allowed, anything else falls back to 10', () => {
  assert.equal(connectionLimit({}), 10);
  assert.equal(connectionLimit({ p2pConnections: 4 }), 4);
  assert.equal(connectionLimit({ p2pConnections: 20 }), 20);
  for (const bad of [0, 1, 21, 2.5, 'x', null, -3]) assert.equal(connectionLimit({ p2pConnections: bad }), 10, String(bad));
});

test('one UDP port per connection: the range follows the number', () => {
  assert.deepEqual(portRange({}), { begin: 46100, end: 46109 });
  assert.deepEqual(portRange({ p2pConnections: 4 }), { begin: 46100, end: 46103 });
  assert.deepEqual(portRange({ p2pConnections: 15, p2pPort: 50000 }), { begin: 50000, end: 50014 });
  assert.deepEqual(portRange({ p2pConnections: 20, p2pPort: 65530 }), { begin: 46100, end: 46119 }, 'a start port too close to 65535: default');
});

function browser() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const sign = (text) => crypto.sign('sha256', Buffer.from(text), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
  return { id: deviceIdFor(spki), spki, sign };
}
const readAll = async (body) => { const parts = []; for await (const c of body) parts.push(c); return Buffer.concat(parts); };

async function world(limit, n) {
  const hub = fakeHub(), ndc = fakeNdc();
  const owner = await fakeOwnerServer(Buffer.alloc(100, 1));
  const clock = { t: Date.now() };
  const cfg = { installName: 'Hemma', cloudUrl: 'https://c', p2pConnections: limit };
  const wd = createWebDevices({ getConfig: () => cfg, saveConfig() {}, log: quiet, now: () => clock.t });
  const people = [];
  for (let i = 0; i < n; i++) {
    const b = browser();
    wd.onPairRequest('WB-0000000000000001', { session: 'p' + i, publicKey: b.spki, code: '1234' }, () => {});
    wd.approve(b.id);
    const web = createP2P({ getConfig: () => ({ cloudUrl: 'https://c' }), cloud: { status: () => ({ enabled: true, id: `WB-00000000000000A${i}` }), authHeaders: () => ({ Authorization: 'Bearer x' }) }, getPort: () => 1, log: quiet, ndc, WebSocketImpl: hub.FakeWebSocket,
      signOffer: (to, p) => ({ sdp: `${p.sdp}\na=fingerprint:sha-256 ${FP}`, device: b.id, ts: clock.t, sig: b.sign(offerMessage(to, p.session, clock.t, FP)) }) });
    people.push(web);
  }
  const logs = [];
  const server = createP2P({ getConfig: () => cfg, cloud: { status: () => ({ enabled: true, id: SERVER }), authHeaders: () => ({ Authorization: 'Bearer x' }) }, getPort: () => owner.port, log: { log: (m) => logs.push(m), warn: (m) => logs.push(m) }, ndc, WebSocketImpl: hub.FakeWebSocket,
    webAuth: { verify: wd.verifyOffer, touch: wd.touch, isApproved: wd.isApproved } });
  server.start(); people.forEach((p) => p.start());
  const stop = async () => { server.stop(); people.forEach((p) => p.stop()); await owner.close(); };
  try { await waitSignals(server, ...people); } catch (e) { await stop(); throw e; }
  return { server, people, ndc, logs, stop };
}

test('connections do not share a port (no UDP mux), and use the range from the settings', async () => {
  const w = await world(3, 1);
  try {
    await readAll((await w.people[0].fetchRemote(SERVER, '/api/tv/library')).body);
    const owned = w.ndc.created.filter((c) => /^owner-/.test(c.name));
    assert.equal(owned.length, 1);
    assert.equal(owned[0].options.enableIceUdpMux, undefined);
    assert.equal(owned[0].options.portRangeBegin, 46100);
    assert.equal(owned[0].options.portRangeEnd, 46102, 'three connections: three ports');
  } finally { await w.stop(); }
});

test('when every place is taken the next browser is told so, and a place frees up when one has been idle', async () => {
  const w = await world(2, 3);
  const realNow = Date.now;
  try {
    await readAll((await w.people[0].fetchRemote(SERVER, '/api/tv/library')).body);
    await readAll((await w.people[1].fetchRemote(SERVER, '/api/tv/library')).body);
    assert.equal(w.server.status().connections.used, 2);
    assert.equal(w.server.status().connections.max, 2);
    await assert.rejects(w.people[2].fetchRemote(SERVER, '/api/tv/library'), /no free connection/);
    assert.ok(w.logs.some((l) => /all 2 connections are in use/.test(l)), 'the owner sees it in the log');
    // three minutes later nobody has used the first two: one of them makes room
    Date.now = () => realNow() + 3 * 60_000;
    const lib = await w.people[2].fetchRemote(SERVER, '/api/tv/library');
    assert.equal(lib.status, 200);
    assert.ok(w.logs.some((l) => /to make room/.test(l)));
    assert.equal(w.server.status().connections.used, 2);
  } finally { Date.now = realNow; await w.stop(); }
});

test('the log says when a connection came through (with the route and how many are in use)', async () => {
  const w = await world(5, 1);
  try {
    await readAll((await w.people[0].fetchRemote(SERVER, '/api/tv/library')).body);
    assert.ok(w.logs.some((l) => /WB-00000000000000A0: connected.* · 1 of 5 connections in use/.test(l)), w.logs.join('\n'));
  } finally { await w.stop(); }
});
