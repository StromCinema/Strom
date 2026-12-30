// Notifications on the owner's phone (web-push.cjs): encryption as in RFC 8291 (checked against the RFC's own example),
// the VAPID token, which addresses are accepted, and the whole way from a pair request to an encrypted message that only
// the phone can read. Nothing goes to Strøm Cloud.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const wp = require('../server/web-push.cjs');
const { deviceIdFor } = require('../server/web-devices.cjs');
const u = wp.unb64u;

/** what the phone does: decrypt an aes128gcm message with its own private key and secret */
function decrypt(body, uaPrivate, uaPublic, auth) {
  const salt = body.subarray(0, 16), idlen = body[20], asPublic = body.subarray(21, 21 + idlen), data = body.subarray(21 + idlen);
  const ecdh = crypto.createECDH('prime256v1'); ecdh.setPrivateKey(uaPrivate);
  const secret = ecdh.computeSecret(asPublic);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2, 'last record delimiter');
  return plain.subarray(0, plain.length - 1).toString();
}
/** a phone: its push keys and a subscription like the browser gives */
function phone(endpoint = 'https://fcm.googleapis.com/fcm/send/abc123:xyz') {
  const e = crypto.createECDH('prime256v1'); e.generateKeys();
  const auth = crypto.randomBytes(16);
  return { priv: e.getPrivateKey(), pub: e.getPublicKey(), auth, sub: { endpoint, expirationTime: null, keys: { p256dh: wp.b64u(e.getPublicKey()), auth: wp.b64u(auth) } } };
}

test('encryption gives exactly the result in RFC 8291 (Appendix A)', () => {
  const r = wp.encrypt(u('V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24'), u('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'),
    u('BTBZMqHH6r4Tts7J_aSIgg'), { asKeys: { privateKey: u('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw') }, salt: u('DGv6ra1nlYgDCS1FRnbzlw') });
  assert.equal(wp.b64u(r.header), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8');
  assert.equal(wp.b64u(r.ciphertext), '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ');
  // and the RFC's own receiver keys can read it back
  assert.equal(decrypt(r.body, u('q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94'), u('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'), u('BTBZMqHH6r4Tts7J_aSIgg')), 'When I grow up, I want to be a watermelon');
});

test('only the push services of the big browsers are accepted, with a real key and secret', () => {
  for (const ep of ['https://fcm.googleapis.com/fcm/send/x', 'https://web.push.apple.com/QX', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-db5p.notify.windows.com/w/?token=x'])
    assert.ok(wp.checkSubscription(phone(ep).sub), ep);
  for (const ep of ['http://fcm.googleapis.com/x', 'https://192.168.1.10/x', 'https://evil.example.com/x', 'https://fcm.googleapis.com.evil.com/x', 'https://fcm.googleapis.com:8443/x', 'file:///c:/x'])
    assert.equal(wp.checkSubscription(phone(ep).sub), null, ep);
  const p = phone();
  assert.equal(wp.checkSubscription({ ...p.sub, keys: { p256dh: p.sub.keys.p256dh, auth: 'short' } }), null);
  assert.equal(wp.checkSubscription({ ...p.sub, keys: { p256dh: wp.b64u(Buffer.alloc(65, 1)), auth: p.sub.keys.auth } }), null);
  assert.equal(wp.checkSubscription(null), null);
});

test('the server makes its own VAPID keys once; the token is signed by them, for that push service, for 12 hours', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-vapid-'));
  try {
    const v = wp.loadVapid(dir);
    assert.equal(u(v.publicKey).length, 65);
    assert.deepEqual(wp.loadVapid(dir), v, 'kept, not made again');
    const now = 1_800_000_000_000;
    const h = wp.vapidHeader('https://fcm.googleapis.com/fcm/send/abc', v, { now });
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h);
    assert.ok(m, h);
    assert.equal(m[4], v.publicKey);
    const claims = JSON.parse(u(m[2]).toString());
    assert.equal(claims.aud, 'https://fcm.googleapis.com');
    assert.equal(claims.exp, now / 1000 + 12 * 3600);
    assert.match(claims.sub, /^mailto:/);
    const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: wp.b64u(u(v.publicKey).subarray(1, 33)), y: wp.b64u(u(v.publicKey).subarray(33)) }, format: 'jwk' });
    assert.ok(crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key: pub, dsaEncoding: 'ieee-p1363' }, u(m[3])));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('sending: the right headers, a body only the phone can read, and what the push service answers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-vapid-'));
  try {
    const v = wp.loadVapid(dir), p = phone(), sub = wp.checkSubscription(p.sub);
    let seen = null;
    const ok = await wp.send(sub, { title: 'T', body: 'B' }, v, { topic: 'strom-pair', fetchImpl: async (url, o) => { seen = { url, o }; return { status: 201 }; } });
    assert.equal(ok, 'sent');
    assert.equal(seen.url, p.sub.endpoint);
    assert.equal(seen.o.headers['Content-Encoding'], 'aes128gcm');
    assert.equal(seen.o.headers.TTL, '600');
    assert.equal(seen.o.headers.Urgency, 'high');
    assert.equal(seen.o.headers.Topic, 'strom-pair');
    assert.deepEqual(JSON.parse(decrypt(seen.o.body, p.priv, p.pub, p.auth)), { title: 'T', body: 'B' });
    assert.equal(await wp.send(sub, {}, v, { fetchImpl: async () => ({ status: 410 }) }), 'gone');
    assert.equal(await wp.send(sub, {}, v, { fetchImpl: async () => ({ status: 404 }) }), 'gone');
    assert.equal(await wp.send(sub, {}, v, { fetchImpl: async () => ({ status: 500 }) }), 'failed');
    assert.equal(await wp.send(sub, {}, v, { fetchImpl: async () => { throw new Error('offline'); } }), 'failed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the server: only the approver phone may turn them on; a pair request and a friend request reach the phone, encrypted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-push-srv-'));
  const key = (k) => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const mine = key(crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }));
  const other = key(crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }));
  const myId = deviceIdFor(mine), otherId = deviceIdFor(other);
  fs.writeFileSync(path.join(dir, 'strom-config.json'), JSON.stringify({ libraryPaths: [], cloudUrl: '', webDevices: [
    { id: myId, name: 'My phone', publicKey: mine, addedAt: 1, approver: true }, { id: otherId, name: 'Laptop', publicKey: other, addedAt: 1 }] }));
  const sent = [];
  let answer = 201;   // what the pretend push service says
  const pushFetch = async (url, o) => { sent.push({ url, o }); return { status: answer }; };
  const srv = await require('../server/strom-server.cjs').start({ dataDir: dir, port: 0, mdns: false, pushFetch });
  const base = `http://127.0.0.1:${srv.port}`;
  const as = (id, extra = {}) => ({ ...extra, headers: { 'X-Strom-Peer': `WEB-${id}`, 'Content-Type': 'application/json', ...(extra.headers || {}) } });
  try {
    assert.equal((await fetch(`${base}/api/web/push`, as(otherId))).status, 403, 'not an approver');
    assert.equal((await fetch(`${base}/api/web/push`)).status, 403, 'not through the direct connection');
    const info = await (await fetch(`${base}/api/web/push`, as(myId))).json();
    assert.equal(u(info.key).length, 65);
    assert.equal(info.on, false);
    const p = phone();
    let r = await fetch(`${base}/api/web/push`, as(myId, { method: 'POST', body: JSON.stringify({ ...p.sub, endpoint: 'https://evil.example.com/x' }) }));
    assert.equal(r.status, 400);
    r = await fetch(`${base}/api/web/push`, as(myId, { method: 'POST', body: JSON.stringify(p.sub) }));
    assert.equal(r.status, 200);
    assert.equal((await (await fetch(`${base}/api/web/push`, as(myId))).json()).on, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'strom-config.json'), 'utf8')).webDevices.find((d) => d.id === myId).push.endpoint, p.sub.endpoint);
    // a test message
    const t = await (await fetch(`${base}/api/web/push/test`, as(myId, { method: 'POST', body: '{}' }))).json();
    assert.equal(t.result, 'sent');
    assert.match(JSON.parse(decrypt(sent.pop().o.body, p.priv, p.pub, p.auth)).body, /Notifications work/);
    // someone asks to connect: the phone gets name and code, and a link that opens the approval
    const asker = key(crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }));
    srv.webDevices.onPairRequest('WB-123', { publicKey: asker, code: '4821', session: 'sess-push-1', name: "Anna's iPhone" }, () => {});
    for (let i = 0; i < 50 && !sent.length; i++) await new Promise((res) => setTimeout(res, 20));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, p.sub.endpoint);
    const msg = JSON.parse(decrypt(sent[0].o.body, p.priv, p.pub, p.auth));
    assert.equal(msg.title, 'Someone wants to connect');
    assert.match(msg.body, /Anna's iPhone .* Code 4821/);
    assert.equal(msg.url, '/app/?approve=1');
    assert.equal(sent[0].o.headers.Topic, 'strom-pair');
    // the same browser asking again does not ring again
    srv.webDevices.onPairRequest('WB-123', { publicKey: asker, code: '4821', session: 'sess-push-2', name: "Anna's iPhone" }, () => {});
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(sent.length, 1);
    // the phone threw the subscription away (the push service answers 410): it is forgotten
    answer = 410;
    const gone = await (await fetch(`${base}/api/web/push/test`, as(myId, { method: 'POST', body: '{}' }))).json();
    assert.equal(gone.result, 'gone');
    assert.equal(gone.on, false);
    answer = 201;
    srv.webDevices.setPush(myId, wp.checkSubscription(p.sub));
    // turn off
    r = await fetch(`${base}/api/web/push/off`, as(myId, { method: 'POST', body: '{}' }));
    assert.equal((await r.json()).on, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'strom-config.json'), 'utf8')).webDevices.find((d) => d.id === myId).push, undefined);
    // no longer an approver: no notifications either
    srv.webDevices.setPush(myId, wp.checkSubscription(p.sub));
    srv.webDevices.setApprover(myId, false);
    assert.equal(srv.webDevices.pushTargets().length, 0);
  } finally { await srv.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});

test('the tunnel lets the phone reach its notification settings, nothing more', () => {
  const tunnel = fs.readFileSync(path.join(__dirname, '..', 'server', 'p2p-tunnel.cjs'), 'utf8');
  assert.ok(tunnel.includes("new RegExp('^/api/web/push$')"));
  assert.ok(tunnel.includes("new RegExp('^/api/web/push(/test|/off)?$')"));
});
