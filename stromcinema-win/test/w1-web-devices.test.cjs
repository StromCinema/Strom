// Strøm Web W1: a browser asks for access with its public key and a code; the owner approves on this PC.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createWebDevices, deviceIdFor } = require('../server/web-devices.cjs');
const { createP2P } = require('../server/p2p.cjs');
const { fakeNdc, fakeHub } = require('./p2p-fakes.cjs');

const quiet = { log() {}, warn() {} };
const browserKey = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

function setup(t0 = 1_000_000) {
  const cfg = { installName: 'Hemma' };
  let saves = 0, clock = t0;
  const notes = [];
  const wd = createWebDevices({ getConfig: () => cfg, saveConfig: () => { saves++; }, notify: (title, body) => notes.push(body), log: quiet, now: () => clock });
  return { wd, cfg, notes, saves: () => saves, tick: (ms) => { clock += ms; } };
}

test('device id: only a P-256 public key is accepted', () => {
  assert.match(deviceIdFor(browserKey()), /^[0-9A-F]{16}$/);
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  assert.equal(deviceIdFor(rsa), '');
  assert.equal(deviceIdFor('not a key'), '');
});

test('a request waits for the owner, who sees the same code (also as a notification)', () => {
  const { wd, notes } = setup();
  const replies = [];
  wd.onPairRequest('WB-0000000000000001', { kind: 'pair-request', session: 's1', publicKey: browserKey(), code: '4821', name: 'Chrome on Windows' }, (p) => replies.push(p));
  assert.deepEqual(replies[0], { kind: 'pair-result', session: 's1', ok: false, waiting: true });
  const list = wd.list();
  assert.equal(list.pending.length, 1);
  assert.equal(list.pending[0].code, '4821');
  assert.equal(list.pending[0].name, 'Chrome on Windows');
  assert.ok(!JSON.stringify(list).includes('publicKey'), 'keys never shown');
  assert.match(notes[0], /4821/);
});

test('approve: the browser is remembered and told so; asking again later is answered at once', () => {
  const { wd, cfg, saves } = setup();
  const key = browserKey(), id = deviceIdFor(key);
  wd.onPairRequest('WB-0000000000000001', { session: 's1', publicKey: key, code: '1234', name: 'Edge on Windows' }, () => {});
  const r = wd.approve(id);
  assert.deepEqual(r, { to: 'WB-0000000000000001', payload: { kind: 'pair-result', session: 's1', ok: true, serverName: 'Hemma' } });
  assert.equal(cfg.webDevices.length, 1);
  assert.equal(saves(), 1);
  assert.equal(wd.publicKeyOf(id), key);
  const again = [];
  wd.onPairRequest('WB-0000000000000002', { session: 's2', publicKey: key, code: '9999' }, (p) => again.push(p));
  assert.equal(again[0].ok, true);
  assert.equal(again[0].already, true);
  assert.equal(wd.list().pending.length, 0);
});

test('deny and remove', () => {
  const { wd, cfg } = setup();
  const a = browserKey(), b = browserKey();
  wd.onPairRequest('WB-0000000000000001', { session: 's1', publicKey: a, code: '1111' }, () => {});
  assert.equal(wd.deny(deviceIdFor(a)).payload.error, 'denied');
  assert.equal(wd.list().pending.length, 0);
  wd.onPairRequest('WB-0000000000000002', { session: 's2', publicKey: b, code: '2222' }, () => {});
  wd.approve(deviceIdFor(b));
  assert.equal(wd.remove(deviceIdFor(b)), true);
  assert.equal(cfg.webDevices.length, 0);
  assert.equal(wd.publicKeyOf(deviceIdFor(b)), null);
  assert.equal(wd.approve('0000000000000000'), null, 'nothing waiting');
});

test('bad requests, at most 5 waiting, requests expire after 10 minutes', () => {
  const { wd, tick } = setup();
  const r = [];
  wd.onPairRequest('WB-0000000000000001', { session: 'x', publicKey: browserKey(), code: '12' }, (p) => r.push(p));
  wd.onPairRequest('WB-0000000000000001', { session: 'y', publicKey: 'junk', code: '1234' }, (p) => r.push(p));
  assert.deepEqual(r.map((p) => p.error), ['bad_request', 'bad_request']);
  for (let i = 0; i < 5; i++) wd.onPairRequest('WB-000000000000000' + i, { session: 's' + i, publicKey: browserKey(), code: '1234' }, () => {});
  const sixth = [];
  wd.onPairRequest('WB-0000000000000009', { session: 's9', publicKey: browserKey(), code: '1234' }, (p) => sixth.push(p));
  assert.equal(sixth[0].error, 'busy');
  tick(10 * 60_000 + 1);
  assert.equal(wd.list().pending.length, 0, 'expired');
});

test('through Strøm cloud: a browser asks, the owner approves, the browser gets the answer', async () => {
  const hub = fakeHub();
  const { wd } = setup();
  const server = createP2P({ getConfig: () => ({ cloudUrl: 'https://c' }), cloud: { status: () => ({ enabled: true, id: 'SC-0000000B' }), authHeaders: () => ({ Authorization: 'Bearer x' }) }, getPort: () => 1, log: quiet, ndc: fakeNdc(), WebSocketImpl: hub.FakeWebSocket, onPairRequest: wd.onPairRequest });
  server.start();
  const browser = new hub.FakeWebSocket('wss://c/web/connect?id=WB-00000000000000AA');
  const got = [];
  browser.onmessage = (ev) => got.push(JSON.parse(ev.data));
  await new Promise((r) => setTimeout(r, 20));
  browser.send(JSON.stringify({ type: 'auth' }));
  await new Promise((r) => setTimeout(r, 20));
  const key = browserKey();
  browser.send(JSON.stringify({ type: 'signal', to: 'SC-0000000B', ref: 's1', payload: { kind: 'pair-request', session: 's1', publicKey: key, code: '4821', name: 'Chrome on Android' } }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(got.find((m) => m.type === 'signal').payload.waiting, true);
  const r = wd.approve(deviceIdFor(key));
  server.send(r.to, r.payload);
  await new Promise((r2) => setTimeout(r2, 20));
  const result = got.filter((m) => m.type === 'signal').pop().payload;
  assert.equal(result.ok, true);
  assert.equal(result.serverName, 'Hemma');
  server.stop();
});
