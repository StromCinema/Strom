// Strøm Web W2: an approved browser connects with a signed offer (bound to its DTLS fingerprint) and reads the library.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createWebDevices, deviceIdFor, offerMessage } = require('../server/web-devices.cjs');
const { createP2P } = require('../server/p2p.cjs');
const { fakeNdc, fakeHub, fakeOwnerServer } = require('./p2p-fakes.cjs');

const quiet = { log() {}, warn() {} };
const SERVER = 'SC-0000000B';
const FP = Array.from({ length: 32 }, (_, i) => (i * 7 % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');

function browser() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const sign = (text) => crypto.sign('sha256', Buffer.from(text), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
  return { spki, id: deviceIdFor(spki), sign };
}
function approved(clock = { t: 5_000_000 }) {
  const cfg = { installName: 'Hemma' };
  const wd = createWebDevices({ getConfig: () => cfg, saveConfig() {}, log: quiet, now: () => clock.t });
  const b = browser();
  wd.onPairRequest('WB-0000000000000001', { session: 'p', publicKey: b.spki, code: '1234' }, () => {});
  wd.approve(b.id);
  return { wd, b, cfg, clock };
}
const offer = (b, { server = SERVER, session = 'sess1', ts, fp = FP, sdp } = {}) => ({
  kind: 'offer', session, device: b.id, ts, sdp: sdp || `v=0\na=fingerprint:sha-256 ${FP}`, sig: b.sign(offerMessage(server, session, ts, fp)),
});

test('a correctly signed offer from an approved browser is accepted once', () => {
  const { wd, b, clock } = approved();
  const o = offer(b, { ts: clock.t });
  assert.equal(wd.verifyOffer(SERVER, o), b.id);
  assert.equal(wd.verifyOffer(SERVER, o), null, 'the same offer cannot be replayed');
});

test('refused: wrong server, old, other fingerprint, unknown or removed browser, bad signature', () => {
  const { wd, b, clock } = approved();
  assert.equal(wd.verifyOffer(SERVER, offer(b, { server: 'SC-0000000C', ts: clock.t, session: 's1' })), null, 'signed for another server');
  assert.equal(wd.verifyOffer(SERVER, offer(b, { ts: clock.t - 6 * 60_000, session: 's2' })), null, 'too old');
  const other = 'AB:' + FP.slice(3);
  assert.equal(wd.verifyOffer(SERVER, offer(b, { ts: clock.t, session: 's3', sdp: `v=0\na=fingerprint:sha-256 ${other}` })), null, 'someone swapped the connection');
  const stranger = browser();
  assert.equal(wd.verifyOffer(SERVER, offer(stranger, { ts: clock.t, session: 's4' })), null, 'not approved');
  const bad = { ...offer(b, { ts: clock.t, session: 's5' }), sig: stranger.sign('x') };
  assert.equal(wd.verifyOffer(SERVER, bad), null, 'bad signature');
  wd.remove(b.id);
  assert.equal(wd.verifyOffer(SERVER, offer(b, { ts: clock.t, session: 's6' })), null, 'removed');
});

test('last used is remembered', () => {
  const { wd, b, cfg, clock } = approved();
  wd.touch(b.id);
  assert.equal(cfg.webDevices[0].lastSeen, clock.t);
});

function client(hub, ndc, id, signOffer) {
  return createP2P({ getConfig: () => ({ cloudUrl: 'https://c' }), cloud: { status: () => ({ enabled: true, id }), authHeaders: () => ({ Authorization: 'Bearer x' }) }, getPort: () => 1, log: quiet, ndc, WebSocketImpl: hub.FakeWebSocket, signOffer });
}
const settle = () => new Promise((r) => setTimeout(r, 30));
const readAll = async (body) => { const parts = []; for await (const c of body) parts.push(c); return Buffer.concat(parts); };

test('through Strøm cloud: approved browser reads the library; a stranger is refused; removal stops it at once', async () => {
  const hub = fakeHub(), ndc = fakeNdc();
  const owner = await fakeOwnerServer(Buffer.alloc(1000, 1));
  const clock = { t: Date.now() };
  const { wd, b } = approved(clock);
  const server = createP2P({ getConfig: () => ({ cloudUrl: 'https://c' }), cloud: { status: () => ({ enabled: true, id: SERVER }), authHeaders: () => ({ Authorization: 'Bearer x' }) }, getPort: () => owner.port, log: quiet, ndc, WebSocketImpl: hub.FakeWebSocket,
    webAuth: { verify: wd.verifyOffer, touch: wd.touch, isApproved: wd.isApproved } });
  const signFor = (who) => (to, p) => ({ sdp: `${p.sdp}\na=fingerprint:sha-256 ${FP}`, device: who.id, ts: clock.t, sig: who.sign(offerMessage(to, p.session, clock.t, FP)) });
  const web = client(hub, ndc, 'WB-00000000000000AA', signFor(b));
  const strangerKey = browser();
  const stranger = client(hub, ndc, 'WB-00000000000000BB', signFor(strangerKey));
  server.start(); web.start(); stranger.start();
  await settle();
  try {
    const lib = await web.fetchRemote(SERVER, '/api/tv/library');
    assert.equal(JSON.parse((await readAll(lib.body)).toString()).movies[0].title, 'Testfilm');
    await assert.rejects(stranger.fetchRemote(SERVER, '/api/tv/library'), /does not allow/);
    wd.remove(b.id);
    const after = await web.fetchRemote(SERVER, '/api/tv/library');
    assert.equal(after.status, 403, 'removed browser: refused on the open connection');
  } finally { server.stop(); web.stop(); stranger.stop(); await owner.close(); }
});
