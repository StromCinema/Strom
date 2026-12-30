// Strøm Web: approve from the owner's phone, and "For tonight" (24 hours).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createWebDevices, deviceIdFor, TONIGHT_MS } = require('../server/web-devices.cjs');
const tunnel = require('../server/p2p-tunnel.cjs');

const quiet = { log() {}, warn() {} };
const key = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

function setup(initial) {
  const cfg = { installName: 'Hemma' };
  if (initial) cfg.webDevices = initial;
  let clock = 5_000_000, saves = 0;
  const wd = createWebDevices({ getConfig: () => cfg, saveConfig: () => { saves++; }, log: quiet, now: () => clock });
  return { wd, cfg, tick: (ms) => { clock += ms; }, now: () => clock, saves: () => saves };
}
const ask = (wd, k, name = 'Chrome', code = '1234', from = 'WB-0000000000000001') => {
  wd.onPairRequest(from, { session: 's-' + code, publicKey: k, code, name }, () => {});
  return deviceIdFor(k);
};

test('For tonight: approved at once, gone after 24 hours, and the browser is told when', () => {
  const { wd, cfg, tick, now } = setup();
  const k = key(), id = ask(wd, k);
  const r = wd.approve(id, { mode: 'tonight' });
  assert.equal(r.payload.ok, true);
  assert.equal(r.payload.until, now() + TONIGHT_MS);
  assert.equal(wd.isApproved(id), true);
  assert.equal(cfg.webDevices[0].expiresAt, now() + TONIGHT_MS);
  tick(TONIGHT_MS - 1000);
  assert.equal(wd.isApproved(id), true, 'still valid just before the end');
  tick(2000);
  assert.equal(wd.isApproved(id), false, 'refused the moment it runs out');
  assert.equal(wd.list().approved.length, 0);
  assert.equal(cfg.webDevices.length, 0, 'removed from the saved list too');
});

test('after it has run out the browser has to ask again (and is not told it is still approved)', () => {
  const { wd, tick } = setup();
  const k = key(), id = ask(wd, k);
  wd.approve(id, { mode: 'tonight' });
  tick(TONIGHT_MS + 1);
  const replies = [];
  wd.onPairRequest('WB-0000000000000001', { session: 's9', publicKey: k, code: '7777', name: 'Chrome' }, (p) => replies.push(p));
  assert.equal(replies[0].waiting, true);
  assert.equal(wd.list().pending.length, 1);
});

test('Always has no end, and approve(id) without options still means Always', () => {
  const { wd, cfg, tick } = setup();
  const id = ask(wd, key());
  const r = wd.approve(id);
  assert.equal(r.payload.until, undefined);
  assert.equal(cfg.webDevices[0].expiresAt, undefined);
  tick(400 * 24 * 3600_000);
  assert.equal(wd.isApproved(id), true);
});

test('an old saved list without the new fields still works', () => {
  const k = key(), id = deviceIdFor(k);
  const { wd } = setup([{ id, name: 'Old', publicKey: k, addedAt: 1, lastSeen: 0 }]);
  assert.equal(wd.isApproved(id), true);
  assert.equal(wd.isApprover(id), false);
  assert.deepEqual(wd.list().approved[0], { id, name: 'Old', addedAt: 1, lastSeen: 0, approver: false, notifications: false, expiresAt: 0 });
});

test('approver: only a browser the owner marked may answer, and the mark can be taken back', () => {
  const { wd, saves } = setup();
  const phone = ask(wd, key(), 'Phone'); wd.approve(phone);
  assert.equal(wd.isApprover(phone), false, 'not by default');
  assert.equal(wd.isApprover('0000000000000000'), false);
  assert.equal(wd.setApprover('0000000000000000', true), false, 'unknown browser');
  const before = saves();
  assert.equal(wd.setApprover(phone, true), true);
  assert.ok(saves() > before, 'saved');
  assert.equal(wd.isApprover(phone), true);
  assert.equal(wd.list().approved[0].approver, true);
  wd.setApprover(phone, false);
  assert.equal(wd.isApprover(phone), false);
});

test('a time-limited approver loses its power when it runs out; removing a browser removes it too', () => {
  const { wd, tick } = setup();
  const phone = ask(wd, key(), 'Phone'); wd.approve(phone, { mode: 'tonight' }); wd.setApprover(phone, true);
  assert.equal(wd.isApprover(phone), true);
  tick(TONIGHT_MS + 1);
  assert.equal(wd.isApprover(phone), false);
  const p2 = ask(wd, key(), 'Phone 2', '2222'); wd.approve(p2); wd.setApprover(p2, true);
  wd.remove(p2);
  assert.equal(wd.isApprover(p2), false);
});

test('the phone sees who waits and the code, never a key; an answer from the phone works like one from the PC', () => {
  const { wd, cfg } = setup();
  const k = key();
  const id = ask(wd, k, 'Living room TV', '4821', 'WB-00000000000000AA');
  const w = wd.waitingFor();
  assert.deepEqual(Object.keys(w[0]).sort(), ['at', 'code', 'id', 'name']);
  assert.equal(w[0].code, '4821');
  assert.ok(!JSON.stringify(w).includes(k));
  const r = wd.approve(id, { mode: 'tonight', by: 'Phone' });
  assert.equal(r.to, 'WB-00000000000000AA');
  assert.equal(wd.waitingFor().length, 0);
  assert.equal(cfg.webDevices.length, 1);
  assert.equal(wd.approve(id, { mode: 'always' }), null, 'cannot be answered twice');
});

test('deny from the phone tells the browser no; a request that is gone gives null', () => {
  const { wd } = setup();
  const id = ask(wd, key(), 'Tablet', '1111');
  const r = wd.deny(id, { by: 'Phone' });
  assert.deepEqual(r.payload, { kind: 'pair-result', session: 's-1111', ok: false, error: 'denied' });
  assert.equal(wd.deny(id), null);
});

test('the tunnel lets only the two approval addresses through, and the server checks who asks', () => {
  assert.equal(tunnel.isAllowed('/api/web/approvals', 'GET'), true);
  assert.equal(tunnel.isAllowed('/api/web/approvals/0123456789ABCDEF/tonight', 'POST'), true);
  assert.equal(tunnel.isAllowed('/api/web/approvals/0123456789ABCDEF/always', 'POST'), true);
  assert.equal(tunnel.isAllowed('/api/web/approvals/0123456789ABCDEF/deny', 'POST'), true);
  assert.equal(tunnel.isAllowed('/api/web/approvals/0123456789ABCDEF/remove', 'POST'), false);
  assert.equal(tunnel.isAllowed('/api/web/approvals/0123456789ABCDEF/tonight', 'GET'), false);
  assert.equal(tunnel.isAllowed('/api/web/devices', 'GET'), false, 'the PC list stays on this PC');
  assert.equal(tunnel.isAllowed('/api/web/devices/0123456789ABCDEF/approver-on', 'POST'), false, 'a phone cannot make approvers');
  const srv = fs.readFileSync(path.join(__dirname, '../server/strom-server.cjs'), 'utf8');
  const fn = srv.slice(srv.indexOf('const approverOf = (req) =>'), srv.indexOf('// Share Your Library – for the TV apps'));
  assert.match(fn, /remoteAddress/, 'only the tunnel on this PC is believed');
  assert.match(fn, /WEB-/);
  assert.match(fn, /isApprover\(w\[1\]\)/);
  assert.match(fn, /id === me/, 'a browser cannot answer for itself');
  // every route here (the approvals, and the phone's notifications) refuses everyone but the approver phone
  const routes = (fn.match(/app\.(get|post)\('/g) || []).length;
  assert.ok(routes >= 6, `routes: ${routes}`);
  assert.equal((fn.match(/status\(403\)/g) || []).length, routes, 'every route refuses everyone else');
  assert.equal((fn.match(/approverOf\(req\)/g) || []).length, routes, 'each route asks who it is');
  // the PC-only routes keep their guard
  assert.match(srv, /app\.post\('\/api\/web\/devices\/:id\/:action', pcOnly/);
});
