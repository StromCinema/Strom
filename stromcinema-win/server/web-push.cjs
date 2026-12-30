'use strict';
// Web Push from this Strøm server to the owner's phone (Strøm Web on a phone marked "can approve others").
//
// When someone asks to connect, the phone gets a notification even when Strøm Web is closed. It is sent straight from
// this PC to the phone's push service (Apple, Google, Mozilla or Microsoft): Strøm Cloud is not involved.
//  - Every server makes its own VAPID key pair the first time (data\push-vapid.json). It never leaves this PC.
//  - The message is encrypted for that one phone (RFC 8291, aes128gcm): the push service only sees that something was
//    sent, never the name or the code.
//  - The server proves who it is with a short signed token (VAPID, RFC 8292).
//  - Only the push services of the big browsers are accepted as addresses, so a subscription cannot make this PC call
//    anything else.
// Node's own crypto only; no extra package.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/** push services of the browsers that can install Strøm Web (host must end with one of these) */
const PUSH_HOSTS = ['fcm.googleapis.com', 'android.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];

/** a subscription from a browser, checked: https, a known push service, a P-256 key and a 16-byte secret */
function checkSubscription(sub) {
  if (!sub || typeof sub !== 'object') return null;
  let url;
  try { url = new URL(String(sub.endpoint || '')); } catch { return null; }
  if (url.protocol !== 'https:' || url.port || String(sub.endpoint).length > 1000) return null;
  const host = url.hostname.toLowerCase();
  if (!PUSH_HOSTS.some((h) => host === h || host.endsWith('.' + h))) return null;
  const keys = sub.keys || {};
  const p256dh = unb64u(keys.p256dh), auth = unb64u(keys.auth);
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) return null;
  return { endpoint: url.href, p256dh: b64u(p256dh), auth: b64u(auth) };
}

/** this server's VAPID keys: made once and kept in data\push-vapid.json */
function loadVapid(dataDir) {
  const file = path.join(dataDir, 'data', 'push-vapid.json');
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (v && v.publicKey && v.privatePem) return v;
  } catch { /* make new ones */ }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const raw = publicKey.export({ format: 'jwk' });
  const v = { publicKey: b64u(Buffer.concat([Buffer.from([4]), unb64u(raw.x), unb64u(raw.y)])), privatePem: privateKey.export({ format: 'pem', type: 'pkcs8' }), madeAt: Date.now() };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(v, null, 2));
  return v;
}

/**
 * RFC 8291: encrypts a message for one browser. ua: its public key (65 bytes), auth: its secret (16 bytes).
 * as / salt can be given (for the RFC's own test values); normally they are new for every message.
 */
function encrypt(plaintext, uaPublic, authSecret, { asKeys = null, salt = crypto.randomBytes(16), recordSize = 4096 } = {}) {
  const ecdh = crypto.createECDH('prime256v1');
  if (asKeys) ecdh.setPrivateKey(asKeys.privateKey); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(recordSize);
  const header = Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic]);
  return { header, ciphertext: body, body: Buffer.concat([header, body]) };
}

/** RFC 8292: the Authorization header for one push service */
function vapidHeader(endpoint, vapid, { subject = 'mailto:support@stromcinema.com', now = Date.now() } = {}) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${claims}`), { key: vapid.privatePem, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${vapid.publicKey}`;
}

/**
 * Sends one notification. message: { title, body, url, tag }. Answers 'sent', 'gone' (the phone threw the subscription
 * away: forget it) or 'failed'. ttl: how long the push service keeps it when the phone is off (seconds).
 */
async function send(sub, message, vapid, { fetchImpl = fetch, ttl = 600, topic = '' } = {}) {
  const enc = encrypt(Buffer.from(JSON.stringify(message)), unb64u(sub.p256dh), unb64u(sub.auth));
  const headers = { Authorization: vapidHeader(sub.endpoint, vapid), TTL: String(ttl), Urgency: 'high', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' };
  if (topic) headers.Topic = topic.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
  try {
    const r = await fetchImpl(sub.endpoint, { method: 'POST', headers, body: enc.body, signal: AbortSignal.timeout(15000) });
    if (r.status === 404 || r.status === 410) return 'gone';
    return r.status >= 200 && r.status < 300 ? 'sent' : 'failed';
  } catch { return 'failed'; }
}

module.exports = { PUSH_HOSTS, checkSubscription, loadVapid, encrypt, vapidHeader, send, b64u, unb64u };
