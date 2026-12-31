// This Strøm server's identity in Strøm cloud (Share Your Library). No user account: an installation ID + a secret key.
//  - Registers the first time a cloud address is set, then sends a heartbeat at start-up and every 6 hours
//    (an installation that is silent for 30 days expires; it then registers again and gets a new ID).
//  - The secret key is stored encrypted with Windows' own protection (Electron safeStorage) when available.
//  - New installations start with Cloud off; existing settings are preserved.
//    The default service address is used when the owner opts in.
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
  let timer = null, failures = 0, running = null, stopped = false, generation = 0, controller = null;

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

  // Every request belongs to one configuration generation and one exact Cloud base URL.
  let observedUrl = cloudUrl(), completedGeneration = -1;
  function observeUrl() {
    const target = cloudUrl();
    if (target !== observedUrl) {
      observedUrl = target;
      generation++;
      failures = 0;
      if (controller) controller.abort();
    }
    return target;
  }
  const current = (target, version) => !stopped && target === cloudUrl() && version === generation;
  const activeIdentity = () => !stopped && cloudUrl() && identity && identity.cloudUrl === cloudUrl() ? identity : null;

  async function call(target, version, method, route, body, credentials = null) {
    if (!current(target, version) || (credentials && credentials.cloudUrl !== target)) throw new Error('Cloud configuration changed');
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (credentials) { headers['X-Strom-Installation'] = credentials.id; headers.Authorization = `Bearer ${credentials.secret}`; }
    const ctl = new AbortController();
    controller = ctl;
    const t = setTimeout(() => ctl.abort(), 15000);
    try {
      const r = await doFetch(target + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctl.signal, redirect: 'error' });
      let j = {};
      try { j = await r.json(); } catch { /* not json */ }
      return { status: r.status, body: j };
    } finally { clearTimeout(t); if (controller === ctl) controller = null; }
  }

  async function register(target, version) {
    const r = await call(target, version, 'POST', '/install/register', { name: wantedName() });
    if (!current(target, version)) return;
    if (r.status !== 201 || !r.body.id || !r.body.secret) throw Object.assign(new Error(r.body.message || `registration failed (${r.status})`), { status: r.status });
    identity = { cloudUrl: target, id: r.body.id, secret: r.body.secret, name: r.body.name, expiresAt: r.body.expiresAt };
    save();
    log.log(`[Strøm cloud] registered as ${identity.id}`);
  }

  async function heartbeat(target, version) {
    const credentials = identity;
    const r = await call(target, version, 'POST', '/install/heartbeat', { name: wantedName() }, credentials);
    if (!current(target, version)) return;
    if (r.status === 401) {
      log.warn(`[Strøm cloud] ${credentials.id} is ${r.body.error === 'expired' ? 'expired' : 'not known'}; registering again`);
      identity = null; save();
      await register(target, version);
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

  /** Register if needed, then heartbeat. Settings changes during a request get a fresh run. */
  function sync() {
    observeUrl();
    if (running) return running;
    running = Promise.resolve().then(async () => {
      while (!stopped) {
        const target = observeUrl(), version = generation;
        if (timer) timers.clearTimeout(timer); timer = null;
        if (!target) { state = 'off'; lastError = ''; completedGeneration = version; return; }
        if (identity && identity.cloudUrl !== target) { identity = null; save(); }
        state = state === 'ok' && identity ? 'ok' : 'connecting';
        try {
          if (!identity) await register(target, version);
          else await heartbeat(target, version);
          if (!current(target, version)) continue;
          state = 'ok'; lastError = ''; failures = 0;
          schedule(HEARTBEAT_MS);
        } catch (e) {
          if (!current(target, version)) continue;
          const network = !e.status;
          state = network ? 'offline' : 'error';
          lastError = network ? 'Strøm cloud could not be reached.' : e.message;
          log.warn('[Strøm cloud]', lastError);
          schedule(RETRY_MS[Math.min(failures, RETRY_MS.length - 1)] * (e.status === 429 ? 2 : 1));
          failures = Math.min(failures + 1, RETRY_MS.length);
        }
        completedGeneration = version;
        return;
      }
    }).finally(() => { running = null; });
    return running;
  }

  return {
    start: () => { stopped = false; return sync(); },
    stop: () => { stopped = true; generation++; if (controller) controller.abort(); if (timer) timers.clearTimeout(timer); timer = null; state = 'off'; lastError = ''; },
    /** after the settings were saved */
    reconfigure: () => {
      failures = 0;
      const previous = generation;
      observeUrl();
      // Also cover a configuration change in the final promise turn of an older run.
      if (running && generation !== previous) return running.then(() => {
        if (!stopped && completedGeneration !== generation) return sync();
      });
      return sync();
    },
    /** for the settings page – never contains the secret key or another Cloud's ID */
    status: () => {
      const enabled = !!cloudUrl(), active = activeIdentity();
      return {
        enabled, state: !enabled || stopped ? 'off' : cloudUrl() !== observedUrl || (identity && !active) ? 'connecting' : state, error: enabled && !stopped && cloudUrl() === observedUrl && (!identity || active) ? lastError : '',
        id: active ? active.id : '', name: active ? active.name : wantedName(), expiresAt: active ? active.expiresAt : 0,
        keyProtected: !!protect,
      };
    },
    /** headers only for the currently configured Cloud (never when stopped or disabled) */
    authHeaders: () => {
      const active = activeIdentity();
      return active ? { 'X-Strom-Installation': active.id, Authorization: `Bearer ${active.secret}` } : null;
    },
  };
}

/** the Strøm cloud a new installation uses until its owner changes it (shared movie info, Strøm Web, sharing) */
const DEFAULT_CLOUD_URL = 'https://strom-cloud.stromweb.workers.dev';

/** Fresh installs (including an unreadable config) are local-only. Preserve the effective defaults of older configs. */
function initialConfig(saved) {
  const legacy = saved && typeof saved === 'object' && !Array.isArray(saved);
  const config = { libraryPaths: [], tmdbApiKey: '', cloudUrl: legacy ? DEFAULT_CLOUD_URL : '', ...(legacy ? saved : {}) };
  config.upnp = legacy && typeof saved.upnp === 'boolean' ? saved.upnp : !!(legacy && cleanCloudUrl(config.cloudUrl));
  return config;
}

/** First-start choices: an explicit opt-in, with automatic forwarding only when Cloud is enabled. */
function applyRemoteChoice(config, remoteAccess, automaticForwarding) {
  if (typeof remoteAccess !== 'boolean' || typeof automaticForwarding !== 'boolean') return false;
  config.cloudUrl = remoteAccess ? cleanCloudUrl(config.cloudUrl) || DEFAULT_CLOUD_URL : '';
  config.upnp = remoteAccess && automaticForwarding;
  return true;
}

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

module.exports = { createCloud, cleanCloudUrl, cleanName, DEFAULT_NAME, HEARTBEAT_MS, DEFAULT_CLOUD_URL, initialConfig, applyRemoteChoice, siteUrls, isSiteUrl };
