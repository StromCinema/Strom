// This Strøm server's identity in Strøm cloud (Share Your Library). No user account: an installation ID + a secret key.
//  - Registers the first time a cloud address is set, then sends a heartbeat at start-up and every 6 hours
//    (an installation that is silent for 30 days expires; it then registers again and gets a new ID).
//  - The secret key is stored encrypted with Windows' own protection (Electron safeStorage) when available.
//  - The address is config.cloudUrl. Without one in the config, DEFAULT_CLOUD_URL (below) is used: the test worker
//    until the real domain exists. An empty address turns the cloud off, and then nothing is sent anywhere.
'use strict';
const fs = require('fs');
const path = require('path');

const HEARTBEAT_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = [60e3, 5 * 60e3, 30 * 60e3];   // after a network error: 1 min, 5 min, 30 min, then the normal 6 h
const DEFAULT_NAME = 'Strøm-server';

/** https://… only; http only for a Worker running on this PC (wrangler dev). Returns '' when not usable. */
function cleanCloudUrl(input) {
  const s = String(input || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch { return ''; }
  if (u.username || u.password || u.search || u.hash) return '';
  if (u.protocol === 'https:') return u.origin + u.pathname.replace(/\/+$/, '');
  if (u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname)) return u.origin + u.pathname.replace(/\/+$/, '');
  return '';
}

function cleanName(input) {
  return String(input || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) || DEFAULT_NAME;
}

/**
 * protect / unprotect: (text) -> Buffer and (Buffer) -> text, e.g. Electron safeStorage. Without them the key is stored
 * unencrypted (only when the server runs on its own with plain Node) and a warning is printed.
 */
function createCloud({ getConfig, dataDir, protect, unprotect, fetchImpl, log = console, timers = { setTimeout, clearTimeout } }) {
  const FILE = path.join(dataDir, 'strom-identity.json');
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  let identity = load();          // { cloudUrl, id, secret, name, expiresAt }
  let state = 'off';              // off | connecting | ok | offline | error
  let lastError = '';
  let timer = null, failures = 0, running = null, stopped = false;

  function load() {
    try {
      const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      let secret = '';
      if (j.secretProtected && unprotect) secret = unprotect(Buffer.from(j.secretProtected, 'base64'));
      else if (typeof j.secret === 'string') secret = j.secret;
      if (!j.id || !secret) return null;
      return { cloudUrl: j.cloudUrl, id: j.id, secret, name: j.name, expiresAt: j.expiresAt };
    } catch (e) {
      if (e.code !== 'ENOENT') log.warn('[Strøm cloud] could not read the saved identity:', e.message);
      return null;
    }
  }
  function save() {
    if (!identity) { try { fs.unlinkSync(FILE); } catch { /* none */ } return; }
    const out = { cloudUrl: identity.cloudUrl, id: identity.id, name: identity.name, expiresAt: identity.expiresAt };
    if (protect) out.secretProtected = protect(identity.secret).toString('base64');
    else { out.secret = identity.secret; log.warn('[Strøm cloud] no system encryption available: the installation key is stored unencrypted in ' + FILE); }
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(out, null, 2), { encoding: 'utf8', mode: 0o600 });
  }

  const cloudUrl = () => cleanCloudUrl((getConfig() || {}).cloudUrl);
  const wantedName = () => cleanName((getConfig() || {}).installName);

  async function call(method, route, body, auth) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth) { headers['X-Strom-Installation'] = identity.id; headers.Authorization = `Bearer ${identity.secret}`; }
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 15000);
    try {
      const r = await doFetch(cloudUrl() + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctl.signal });
      let j = {};
      try { j = await r.json(); } catch { /* not json */ }
      return { status: r.status, body: j };
    } finally { clearTimeout(t); }
  }

  async function register() {
    const r = await call('POST', '/install/register', { name: wantedName() });
    if (r.status !== 201 || !r.body.id || !r.body.secret) throw Object.assign(new Error(r.body.message || `registration failed (${r.status})`), { status: r.status });
    identity = { cloudUrl: cloudUrl(), id: r.body.id, secret: r.body.secret, name: r.body.name, expiresAt: r.body.expiresAt };
    save();
    log.log(`[Strøm cloud] registered as ${identity.id}`);
  }

  async function heartbeat() {
    const r = await call('POST', '/install/heartbeat', { name: wantedName() }, true);
    if (r.status === 401) {
      // expired or unknown (for example a new cloud database): start over with a new installation ID
      log.warn(`[Strøm cloud] ${identity.id} is ${r.body.error === 'expired' ? 'expired' : 'not known'}; registering again`);
      identity = null; save();
      await register();
      return;
    }
    if (r.status !== 200) throw Object.assign(new Error(r.body.message || `heartbeat failed (${r.status})`), { status: r.status });
    identity.name = r.body.name; identity.expiresAt = r.body.expiresAt;
    save();
  }

  function schedule(ms) {
    if (timer) timers.clearTimeout(timer);
    if (stopped) return;
    timer = timers.setTimeout(() => { timer = null; sync(); }, ms);
    if (timer && timer.unref) timer.unref();
  }

  /** Register if needed, then heartbeat. Safe to call any time (one run at a time). */
  function sync() {
    if (running) return running;
    running = (async () => {
      if (!cloudUrl()) { state = 'off'; lastError = ''; if (timer) timers.clearTimeout(timer); timer = null; return; }
      if (identity && identity.cloudUrl !== cloudUrl()) { identity = null; save(); } // another cloud: new identity there
      state = state === 'ok' ? 'ok' : 'connecting';
      try {
        if (!identity) await register();
        else await heartbeat();
        state = 'ok'; lastError = ''; failures = 0;
        schedule(HEARTBEAT_MS);
      } catch (e) {
        const network = !e.status;
        state = network ? 'offline' : 'error';
        lastError = network ? 'Strøm cloud could not be reached.' : e.message;
        log.warn('[Strøm cloud]', lastError);
        schedule(RETRY_MS[Math.min(failures, RETRY_MS.length - 1)] * (e.status === 429 ? 2 : 1));
        failures = Math.min(failures + 1, RETRY_MS.length);
      }
    })().finally(() => { running = null; });
    return running;
  }

  return {
    start: () => { stopped = false; return sync(); },
    stop: () => { stopped = true; if (timer) timers.clearTimeout(timer); timer = null; },
    /** after the settings were saved */
    reconfigure: () => { failures = 0; return sync(); },
    /** for the settings page – never contains the secret key */
    status: () => ({
      enabled: !!cloudUrl(), state, error: lastError,
      id: identity ? identity.id : '', name: identity ? identity.name : wantedName(), expiresAt: identity ? identity.expiresAt : 0,
      keyProtected: !!protect,
    }),
    /** headers for later steps (invitations, shares); null when not registered */
    authHeaders: () => (identity ? { 'X-Strom-Installation': identity.id, Authorization: `Bearer ${identity.secret}` } : null),
  };
}

/** the Strøm cloud a new installation uses until its owner changes it (shared movie info, Strøm Web, sharing) */
const DEFAULT_CLOUD_URL = 'https://strom-cloud.stromweb.workers.dev';

/** The Strøm website on the same address as Strøm Cloud: the product page (/), Strøm Web (/app/) and the privacy page
 *  (/privacy/). With Strøm Cloud turned off the default address is used, so the privacy policy can always be opened. */
function siteUrls(cloudUrl) {
  const base = cleanCloudUrl(cloudUrl) || DEFAULT_CLOUD_URL;
  return { site: base, app: `${base}/app/`, privacy: `${base}/privacy/` };
}
/** true for an https (or local test) address on the Strøm website: the desktop app opens those in the browser */
function isSiteUrl(url, cloudUrl) {
  const { site } = siteUrls(cloudUrl);
  const u = String(url || '');
  return u.startsWith(site + '/') && !/[\s"'<>]/.test(u);
}

module.exports = { createCloud, cleanCloudUrl, cleanName, DEFAULT_NAME, HEARTBEAT_MS, DEFAULT_CLOUD_URL, siteUrls, isSiteUrl };
