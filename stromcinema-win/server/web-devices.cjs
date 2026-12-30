// Strøm Web: which browsers may use this server's library.
//  - A browser sends a pair request with its public key and a 4-digit code that it shows on its own screen.
//  - The request appears on this PC (settings page + Windows notification) with the same code. The owner approves it
//    only when the codes match: the installation ID is not secret, so anyone could send a request.
//  - An approved browser proves on every connection that it holds the private key (checked in a later step, W2).
//  - The owner can remove a browser at any time.
//  - Approval is "Always" or "For tonight" (24 hours: the browser then simply stops being approved).
//  - The owner can mark one of their own approved browsers (a phone) as an approver: it may then answer pair requests too.
// Nothing here is sent to Strøm cloud except the short answer to the browser.
'use strict';
const crypto = require('crypto');

const MAX_PENDING = 5;
const PENDING_MS = 10 * 60_000;
const MAX_DEVICES = 50;
const TONIGHT_MS = 24 * 3600_000;

/** a browser's public key (ECDSA P-256, SPKI, base64) -> its device id (first 16 hex of SHA-256) or '' when unusable */
function deviceIdFor(publicKey) {
  try {
    const der = Buffer.from(String(publicKey || ''), 'base64');
    const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec' || (key.asymmetricKeyDetails || {}).namedCurve !== 'prime256v1') return '';
    return crypto.createHash('sha256').update(der).digest('hex').slice(0, 16).toUpperCase();
  } catch { return ''; }
}

/**
 * W2: the text a browser signs for a connection offer. It names this server, the session, the time and the browser's own
 * DTLS fingerprint (from its offer), so the signature only fits this one encrypted connection: Strøm cloud, which carries
 * the offer, cannot swap in its own connection.
 */
function offerMessage(serverId, session, ts, fingerprint) {
  return ['strom-web-offer', serverId, session, ts, String(fingerprint).toUpperCase()].join('\n');
}
const fingerprintOf = (sdp) => { const m = /a=fingerprint:sha-256 ([0-9A-F:]{95})/i.exec(String(sdp || '')); return m ? m[1].toUpperCase() : ''; };

const cleanText = (s, max) => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

function createWebDevices({ getConfig, saveConfig, notify = () => {}, onNewRequest = () => {}, log = console, now = () => Date.now() }) {
  const pending = new Map();   // deviceId -> { deviceId, publicKey, name, code, from, session, at }
  const seenSessions = new Map(); // session -> time (an offer cannot be replayed)

  const stored = () => (Array.isArray(getConfig().webDevices) ? getConfig().webDevices : []);
  const expired = (d) => !!d.expiresAt && d.expiresAt <= now();
  /** approved browsers that have not run out ("For tonight" ends by itself) */
  const devices = () => stored().filter((d) => !expired(d));
  const prune = () => {
    for (const [id, p] of pending) if (now() - p.at > PENDING_MS) pending.delete(id);
    if (stored().some(expired)) { getConfig().webDevices = devices(); saveConfig(); log.log('[Strøm Web] a time-limited browser has run out'); }
  };

  /** a pair request arrived from a browser (from = its WB-… id). reply(payload) answers the browser. */
  function onPairRequest(from, payload, reply) {
    prune();
    const deviceId = deviceIdFor(payload.publicKey);
    const code = String(payload.code || '');
    const answer = (p) => reply({ kind: 'pair-result', session: payload.session, ...p });
    if (!deviceId || !/^\d{4}$/.test(code)) return answer({ ok: false, error: 'bad_request' });
    if (devices().some((d) => d.id === deviceId)) return answer({ ok: true, already: true, serverName: getConfig().installName || 'Strøm-server' });
    if (!pending.has(deviceId) && pending.size >= MAX_PENDING) { log.warn('[Strøm Web] too many waiting pair requests; ignoring a new one'); return answer({ ok: false, error: 'busy' }); }
    const req = { deviceId, publicKey: String(payload.publicKey), name: cleanText(payload.name, 60) || 'Web browser', code, from, session: payload.session, at: now() };
    const isNew = !pending.has(deviceId);
    pending.set(deviceId, req);
    log.log(`[Strøm Web] pair request from "${req.name}" (code ${code})`);
    if (isNew) try { notify('Strøm Web wants access', `${req.name} wants to use your library. Code ${code}. Open Strøm settings to approve or deny.`); } catch { /* no notifications */ }
    if (isNew) try { onNewRequest({ name: req.name, code }); } catch { /* the phone is told on a best-effort basis */ }
    answer({ ok: false, waiting: true });
  }

  /** returns the reply to send to the browser ({ to, payload }) or null */
  function approve(deviceId, { mode = 'always', by = '' } = {}) {
    prune();
    const req = pending.get(deviceId);
    if (!req) return null;
    pending.delete(deviceId);
    const list = devices().filter((d) => d.id !== deviceId);
    const entry = { id: deviceId, name: req.name, publicKey: req.publicKey, addedAt: now(), lastSeen: 0 };
    if (mode === 'tonight') entry.expiresAt = now() + TONIGHT_MS;
    list.push(entry);
    getConfig().webDevices = list.slice(-MAX_DEVICES);
    saveConfig();
    log.log(`[Strøm Web] approved "${req.name}"${mode === 'tonight' ? ' for 24 hours' : ''}${by ? ` (answered on ${by})` : ''}`);
    return { to: req.from, payload: { kind: 'pair-result', session: req.session, ok: true, serverName: getConfig().installName || 'Strøm-server', ...(entry.expiresAt ? { until: entry.expiresAt } : {}) } };
  }

  /** the owner marks one of their own approved browsers (a phone) as one that may answer pair requests, or takes that back */
  function setApprover(deviceId, on) {
    prune();
    const d = devices().find((x) => x.id === deviceId);
    if (!d) return false;
    if (on) d.approver = true; else { delete d.approver; delete d.push; }   // notifications only go to approvers
    saveConfig();
    log.log(`[Strøm Web] "${d.name}" ${on ? 'can now approve other browsers' : 'can no longer approve other browsers'}`);
    return true;
  }

  function deny(deviceId, { by = '' } = {}) {
    prune();
    const req = pending.get(deviceId);
    if (!req) return null;
    pending.delete(deviceId);
    log.log(`[Strøm Web] denied "${req.name}"${by ? ` (answered on ${by})` : ''}`);
    return { to: req.from, payload: { kind: 'pair-result', session: req.session, ok: false, error: 'denied' } };
  }

  function remove(deviceId) {
    const before = stored().length;
    getConfig().webDevices = stored().filter((d) => d.id !== deviceId);
    if (getConfig().webDevices.length !== before) { saveConfig(); log.log(`[Strøm Web] removed browser ${deviceId}`); return true; }
    return false;
  }

  /**
   * W2: check a browser's connection offer. Returns the device id when it is signed by an approved browser, for this
   * server, within 5 minutes, for the DTLS fingerprint in the offer, and not seen before; otherwise null.
   */
  function verifyOffer(serverId, payload) {
    const t = now();
    for (const [k, v] of seenSessions) if (t - v > 10 * 60_000) seenSessions.delete(k);
    const deviceId = String(payload.device || '').toUpperCase();
    const ts = Number(payload.ts);
    const session = String(payload.session || '');
    const d = devices().find((x) => x.id === deviceId);
    if (!d || !/^[\w-]{4,40}$/.test(session) || !Number.isFinite(ts) || Math.abs(t - ts) > 5 * 60_000 || seenSessions.has(session)) return null;
    const fp = fingerprintOf(payload.sdp);
    if (!fp || typeof payload.sig !== 'string') return null;
    let ok = false;
    try {
      const key = { key: Buffer.from(d.publicKey, 'base64'), format: 'der', type: 'spki', dsaEncoding: 'ieee-p1363' };
      ok = crypto.verify('sha256', Buffer.from(offerMessage(serverId, session, ts, fp)), key, Buffer.from(payload.sig, 'base64'));
    } catch { ok = false; }
    if (!ok) { log.warn(`[Strøm Web] refused a connection: bad signature from browser ${deviceId}`); return null; }
    seenSessions.set(session, t);
    return deviceId;
  }

  /** remember when a browser was last used (saved at most once an hour per browser) */
  function touch(deviceId) {
    const d = devices().find((x) => x.id === deviceId);
    if (!d) return;
    const prev = d.lastSeen || 0;
    d.lastSeen = now();
    if (d.lastSeen - prev > 60 * 60_000) saveConfig();
  }

  /** push notifications for an approver's phone (web-push.cjs): store its subscription, or forget it (null) */
  function setPush(deviceId, sub) {
    const d = devices().find((x) => x.id === deviceId && x.approver === true);
    if (!d) return false;
    if (sub) d.push = { ...sub, at: now() }; else delete d.push;
    saveConfig();
    log.log(`[Strøm Web] notifications ${sub ? 'turned on' : 'turned off'} for "${d.name}"`);
    return true;
  }

  return {
    onPairRequest, approve, deny, remove, verifyOffer, touch, setApprover, setPush,
    /** the phones to notify: approvers with a subscription */
    pushTargets: () => devices().filter((d) => d.approver === true && d.push && d.push.endpoint).map((d) => ({ id: d.id, name: d.name, sub: d.push })),
    hasPush: (deviceId) => devices().some((d) => d.id === deviceId && d.approver === true && !!(d.push && d.push.endpoint)),
    /** is this browser (still) approved? checked on every request, so removing a browser (or "For tonight" running out) stops it at once */
    isApproved: (deviceId) => devices().some((d) => d.id === deviceId),
    /** may this approved browser answer pair requests? (the owner's own phone, marked on this PC) */
    isApprover: (deviceId) => devices().some((d) => d.id === deviceId && d.approver === true),
    /** what an approver's browser may see: who is waiting, with the code to compare. Never keys. */
    waitingFor: () => { prune(); return [...pending.values()].map((p) => ({ id: p.deviceId, name: p.name, code: p.code, at: p.at })); },
    nameOf: (deviceId) => { const d = devices().find((x) => x.id === deviceId); return d ? d.name : ''; },
    /** for the settings page: never the keys */
    list: () => { prune(); return {
      pending: [...pending.values()].map((p) => ({ id: p.deviceId, name: p.name, code: p.code, at: p.at })),
      approved: devices().map((d) => ({ id: d.id, name: d.name, addedAt: d.addedAt, lastSeen: d.lastSeen || 0, approver: d.approver === true, notifications: !!(d.approver && d.push && d.push.endpoint), expiresAt: d.expiresAt || 0 })),
    }; },
    /** W2: the stored public key of an approved browser, or null */
    publicKeyOf: (deviceId) => { const d = devices().find((x) => x.id === deviceId); return d ? d.publicKey : null; },
  };
}

module.exports = { TONIGHT_MS, createWebDevices, deviceIdFor, offerMessage, fingerprintOf };
