// Live TV: channels from M3U playlists that the user adds (an address, or ready-made country lists while testing).
//
//  - A category of the type "livetv" holds one or more playlist addresses instead of folders.
//  - The playlists are read here (names, logos, groups, resolution, [Not 24/7] / [Geo-blocked], and the headers a channel
//    needs: referrer and user-agent), kept in livetv-index.json and read again once a day.
//  - Which channels work is learned from use (a channel that plays is marked ok, one that fails is marked dead) and from an
//    optional check the owner starts (a few channels at a time, never automatically for a big list).
//  - The proxy fetches a channel (playlist and pieces) on behalf of a player that cannot do it itself: Strøm Web (https page,
//    no way to set headers) and TV apps for channels that need a referrer. Everything it sends goes through the direct
//    connection (P2P) and the upload limit. Nothing goes through Strøm cloud. Only addresses that came out of a channel's own
//    playlist can be fetched, and never an address inside this home network.
//  - Live TV is never shared with friends (same rule as music).
//
// STORE_BUILD: true in the versions for Microsoft Store, Samsung and LG. Then the ready-made lists (livetv-examples.cjs,
// iptv-org) are not loaded and not offered; "add your own playlist" works the same. Channels a user added are kept.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');

// Electron sets process.windowsStore when Strøm runs as the Microsoft Store (MSIX) package, so the Store version is always a
// Store build without anyone having to change this line.
const STORE_BUILD = false || process.windowsStore === true;

const MAX_PLAYLISTS = 30;
const MAX_PLAYLIST_BYTES = 8 * 1024 * 1024;
const MAX_FAVORITES = 500;
const REFRESH_MS = 24 * 3600_000;
const HEALTH_FRESH_MS = 24 * 3600_000;
const CHECK_PARALLEL = 6;
const CHECK_TIMEOUT_MS = 8000;
const MAX_TOKENS = 6000;
const TOKEN_MS = 6 * 3600_000;
const MAX_SUBPLAYLIST_BYTES = 2 * 1024 * 1024;
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CHANNEL_ID = /^ch-[0-9a-f]{16}$/;

// ─── reading a playlist ───

const KNOWN_FLAGS = /^(not 24\/7|geo-blocked)$/i;
const ATTR = /\s*([A-Za-z0-9_.:-]+)=(?:"([^"]*)"|'([^']*)'|([^\s,"']*))/y;

const channelId = (url) => 'ch-' + crypto.createHash('sha1').update(String(url)).digest('hex').slice(0, 16);

/** "Di TV (1080p) [Not 24/7]" -> { name: 'Di TV', res: 1080, not247: true, geo: false } */
function cleanName(raw) {
  let name = String(raw || '').replace(/[\u0000-\u001f\u007f<>]/g, ' ');
  let res = 0, not247 = false, geo = false;
  name = name.replace(/\((\d{3,4})p\)/gi, (m, n) => { res = Math.max(res, Number(n)); return ' '; });
  name = name.replace(/\[([^\]]*)\]/g, (m, inner) => {
    const parts = inner.split(/[;,]/).map((x) => x.trim());
    if (!parts.length || !parts.every((x) => KNOWN_FLAGS.test(x))) return m;
    for (const p of parts) { if (/not 24\/7/i.test(p)) not247 = true; else geo = true; }
    return ' ';
  });
  name = name.replace(/\s+/g, ' ').trim().slice(0, 80);
  return { name, res, not247, geo };
}

function formatOf(url) {
  let p = '';
  try { p = new URL(url).pathname.toLowerCase(); } catch { /* keep empty */ }
  if (p.endsWith('.mpd')) return 'dash';
  if (/\.(ts|mp4|mkv|avi|flv|mp3|aac|ogg|webm)$/.test(p)) return 'other';
  return 'hls';
}

const cleanUrl = (u) => { try { const x = new URL(String(u).trim()); return /^https?:$/.test(x.protocol) && x.hostname ? x.href : ''; } catch { return ''; } };

/**
 * M3U text -> channels. Tolerates a missing header line, missing attributes, other tags, blank lines, Windows line ends and
 * broken entries (those are skipped). A channel needs a name and an http(s) address; the same address only counts once.
 */
function parseM3u(text, { fallbackGroup = '' } = {}) {
  const lines = String(text || '').replace(/^﻿/, '').split(/\r?\n/);
  const out = [], seen = new Set();
  let cur = null;
  for (let raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      cur = { attrs: {}, name: '', referrer: '', userAgent: '', group: '' };
      const head = /^#EXTINF:\s*-?\d*(?:\.\d+)?\s*/i.exec(line);
      let i = head ? head[0].length : '#EXTINF'.length;
      ATTR.lastIndex = i;
      let a;
      while ((a = ATTR.exec(line))) { cur.attrs[a[1].toLowerCase()] = a[2] !== undefined ? a[2] : a[3] !== undefined ? a[3] : a[4]; i = ATTR.lastIndex; }
      const comma = line.indexOf(',', i);
      cur.name = comma >= 0 ? line.slice(comma + 1) : '';
      continue;
    }
    if (!cur) { if (!line.startsWith('#')) cur = null; continue; }
    if (line.startsWith('#')) {
      let m;
      if ((m = /^#EXTVLCOPT:\s*http-referrer=(.*)$/i.exec(line))) cur.referrer = m[1].trim();
      else if ((m = /^#EXTVLCOPT:\s*http-user-agent=(.*)$/i.exec(line))) cur.userAgent = m[1].trim();
      else if ((m = /^#EXTGRP:(.*)$/i.exec(line))) cur.group = m[1].trim();
      continue;
    }
    // the address line
    const url = cleanUrl(line);
    const info = cleanName(cur.name || cur.attrs['tvg-name'] || '');
    if (url && info.name && !seen.has(url)) {
      seen.add(url);
      const logo = cleanUrl(cur.attrs['tvg-logo'] || '');
      out.push({
        id: channelId(url), name: info.name, url, tvgId: String(cur.attrs['tvg-id'] || '').slice(0, 80), logo,
        group: String(cur.attrs['group-title'] || cur.group || fallbackGroup || '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 60),
        res: info.res, not247: info.not247, geo: info.geo, format: formatOf(url),
        referrer: cleanUrl(cur.referrer), userAgent: cur.userAgent.replace(/[\u0000-\u001f]/g, '').slice(0, 300),
      });
    }
    cur = null;
  }
  return out;
}

// ─── fetching: only public addresses ───

function isPrivateAddress(ip) {
  const s = String(ip || '').toLowerCase();
  if (net.isIPv4(s)) {
    const [a, b] = s.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (net.isIPv6(s)) {
    // WHATWG URL canonicalizes expanded, compressed and dotted IPv4-mapped IPv6 spellings.
    // Reject scope identifiers; a public HTTP proxy never needs an interface-local address.
    if (s.includes('%')) return true;
    let host;
    try { host = new URL(`http://[${s}]/`).hostname.slice(1, -1); } catch { return true; }
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mapped) {
      const hi = parseInt(mapped[1], 16), lo = parseInt(mapped[2], 16);
      return isPrivateAddress([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
    }
    // Only global-unicast IPv6. Exclude transition ranges which can embed IPv4 addresses.
    return !/^[23][0-9a-f]{3}:/.test(host)
      || /^2002:/.test(host) || /^2001:(?:0*:|db8:)/.test(host);
  }
  return true;   // not an address at all
}

/**
 * GET an address and resolve with the response (headers received, body not read yet). Follows up to 5 redirects. Unless
 * allowPrivate, an address inside this home network (or this PC) is refused at every step, also after a redirect and also
 * when a name points there (the check sits in the lookup, so there is no gap between check and connection).
 */
function httpGet(urlStr, { headers = {}, timeoutMs = 12000, allowPrivate = false, maxRedirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const go = (target, left) => {
      let u;
      try { u = new URL(target); } catch { return reject(new Error('bad address')); }
      if (!/^https?:$/.test(u.protocol)) return reject(new Error('bad address'));
      const host = u.hostname.replace(/^\[|\]$/g, '');
      if (!allowPrivate && net.isIP(host) && isPrivateAddress(host)) return reject(new Error('address not allowed'));
      const lookup = (hostname, options, cb) => {
        if (typeof options === 'function') { cb = options; options = {}; }
        dns.lookup(hostname, options, (err, address, family) => {
          if (err) return cb(err);
          const list = Array.isArray(address) ? address : [{ address, family }];
          if (!allowPrivate && list.some((a) => isPrivateAddress(a.address))) return cb(new Error('address not allowed'));
          cb(null, address, family);
        });
      };
      const lib = u.protocol === 'https:' ? https : http;
      const req = lib.request(u, { method: 'GET', headers: { 'User-Agent': DEFAULT_UA, Accept: '*/*', ...headers }, lookup, timeout: timeoutMs }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (left <= 0) return reject(new Error('too many redirects'));
          let next; try { next = new URL(res.headers.location, u).href; } catch { return reject(new Error('bad redirect')); }
          return go(next, left - 1);
        }
        res.finalUrl = u.href;
        resolve(res);
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end();
    };
    go(urlStr, maxRedirects);
  });
}

/** read a response body as text, at most maxBytes (more is cut off) */
function readText(res, maxBytes) {
  return new Promise((resolve, reject) => {
    const parts = []; let n = 0, done = false;
    const finish = () => { if (done) return; done = true; resolve(Buffer.concat(parts).toString('utf8')); };
    res.on('data', (c) => { n += c.length; parts.push(c); if (n > maxBytes) { res.destroy(); finish(); } });
    res.on('end', finish);
    res.on('close', finish);
    res.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

// ─── rewriting HLS playlists for the proxy ───

/** keep the variants that fit capBps (bit/s), always at least the lowest; returns the lines of the master playlist */
function limitVariants(lines, capBps) {
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^#EXT-X-STREAM-INF:/i.test(lines[i])) continue;
    const bw = Number((/BANDWIDTH=(\d+)/i.exec(lines[i]) || [])[1]) || 0;
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || lines[j].startsWith('#'))) j++;
    variants.push({ from: i, to: j, bw });
  }
  if (variants.length < 2) return lines;
  const fit = variants.filter((v) => v.bw > 0 && v.bw <= capBps);
  const keep = new Set((fit.length ? fit : [variants.reduce((a, b) => (b.bw < a.bw ? b : a))]).map((v) => v.from));
  const drop = new Set();
  for (const v of variants) if (!keep.has(v.from)) for (let k = v.from; k <= v.to && k < lines.length; k++) drop.add(k);
  return lines.filter((_, k) => !drop.has(k));
}

// ─── the module ───

function createLiveTv({ getConfig, saveConfig, dataDir, log = console, now = () => Date.now(), storeBuild = STORE_BUILD, allowPrivateHosts = false, examples } = {}) {
  const indexFile = path.join(dataDir || '.', 'livetv-index.json');
  let ex = examples;
  if (ex === undefined) { ex = null; if (!storeBuild) { try { ex = require('./livetv-examples.cjs'); } catch { ex = null; } } }
  if (storeBuild) ex = null;

  let index = null;               // { v, lists: { [playlistId]: { url, fetchedAt, error, channels } }, health: { [channelId]: { ok, at } } }
  let byId = null;                // channel id -> { ch, cat, listId }
  let saveTimer = null;
  const fetching = new Map();   // playlist id -> the reading in progress
  let timer = null;
  const tokens = new Map();       // token -> { ch, url, at }
  let checkJob = null;            // { cat, done, total, cancelled, promise }

  function load() {
    if (index) return index;
    try { const j = JSON.parse(fs.readFileSync(indexFile, 'utf8')); index = j && j.lists && typeof j.lists === 'object' ? { v: 1, lists: j.lists, health: j.health && typeof j.health === 'object' ? j.health : {} } : { v: 1, lists: {}, health: {} }; }
    catch { index = { v: 1, lists: {}, health: {} }; }
    return index;
  }
  function saveSoon() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; flush(); }, 500);
    if (saveTimer.unref) saveTimer.unref();
  }
  function flush() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (!index) return;
    try { fs.mkdirSync(path.dirname(indexFile), { recursive: true }); const tmp = indexFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(index)); fs.renameSync(tmp, indexFile); }
    catch (e) { log.warn('[Live TV] could not save the channel list:', e.message); }
  }
  function rebuild() {
    byId = new Map();
    const lists = playlists();
    for (const p of lists) { const l = load().lists[p.id]; if (l) for (const ch of l.channels) if (!byId.has(ch.id)) byId.set(ch.id, { ch, cat: p.cat, listId: p.id }); }
  }
  const idx = () => { load(); if (!byId) rebuild(); return byId; };

  // ─── what the owner has set up ───
  const cfg = () => { const c = getConfig(); if (!c.livetv || typeof c.livetv !== 'object') c.livetv = {}; return c.livetv; };
  const playlists = () => (Array.isArray(cfg().playlists) ? cfg().playlists : []).filter((p) => p && typeof p.id === 'string' && p.url);
  const playlistsOf = (cat) => playlists().filter((p) => p.cat === cat);
  const newId = () => 'lp-' + crypto.randomBytes(5).toString('hex');

  function addPlaylist({ cat, url, name = '', country = '' }) {
    const u = cleanUrl(url);
    if (!u) return { ok: false, error: 'That is not a web address (it must start with http:// or https://).' };
    if (!/^[a-z0-9-]{1,40}$/.test(String(cat || ''))) return { ok: false, error: 'No Live TV tab to add it to.' };
    const list = playlists();
    const same = list.find((p) => p.url === u && p.cat === cat);
    if (same) return { ok: true, id: same.id, already: true };
    if (list.length >= MAX_PLAYLISTS) return { ok: false, error: `You can have at most ${MAX_PLAYLISTS} playlists.` };
    const entry = { id: newId(), cat, url: u, name: String(name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60) };
    if (country) entry.country = String(country);
    cfg().playlists = [...list, entry];
    saveConfig(); byId = null;
    refresh(entry.id).catch(() => {});
    return { ok: true, id: entry.id };
  }
  function removePlaylist(id) {
    const list = playlists();
    if (!list.some((p) => p.id === id)) return false;
    cfg().playlists = list.filter((p) => p.id !== id);
    delete load().lists[id];
    saveConfig(); saveSoon(); byId = null;
    return true;
  }
  /** the ready-made country lists (testing only): the ticked countries are added, the unticked ones removed */
  function setCountries(cat, codes) {
    if (!ex) return { ok: false, error: 'Ready-made lists are not available in this version.' };
    const want = [...new Set((Array.isArray(codes) ? codes : []).map((c) => String(c).toLowerCase()).filter((c) => ex.COUNTRIES.includes(c)))];
    const have = playlistsOf(cat).filter((p) => p.country);
    for (const p of have) if (!want.includes(p.country)) removePlaylist(p.id);
    const added = [];
    for (const c of want) if (!have.some((p) => p.country === c)) { const r = addPlaylist({ cat, url: ex.playlistUrl(c), name: '', country: c }); if (r.ok) added.push(c); else return r; }
    return { ok: true, added, countries: want };
  }

  // ─── reading playlists ───
  function refresh(id) {
    if (fetching.has(id)) return fetching.get(id);
    const p = playlists().find((x) => x.id === id);
    if (!p) return Promise.resolve(false);
    const job = readPlaylist(p, id).finally(() => { fetching.delete(id); byId = null; saveSoon(); });
    fetching.set(id, job);
    return job;
  }
  async function readPlaylist(p, id) {
    try {
      const res = await httpGet(p.url, { timeoutMs: 20000, allowPrivate: true });   // the owner's own playlist address: may be on their own network
      if (res.statusCode !== 200) { res.resume(); throw new Error(`the address answered ${res.statusCode}`); }
      const text = await readText(res, MAX_PLAYLIST_BYTES);
      if (!/^\s*(#EXTM3U|#EXTINF)/i.test(text.replace(/^﻿/, ''))) throw new Error('that is not an M3U playlist');
      const channels = parseM3u(text, { fallbackGroup: '' });
      load().lists[id] = { url: p.url, fetchedAt: now(), error: '', channels };
      if (!p.name) { const l = load().lists[id]; l.autoName = nameFromUrl(p); }
      log.log(`[Live TV] playlist ${p.country ? p.country.toUpperCase() : p.url}: ${channels.length} channels`);
    } catch (e) {
      const l = load().lists[id] || { url: p.url, fetchedAt: 0, channels: [] };
      l.error = e.message || 'could not read it'; l.lastTry = now();
      load().lists[id] = l;
      log.warn(`[Live TV] could not read ${p.url}: ${l.error}`);
    }
    return true;
  }
  function nameFromUrl(p) {
    if (p.name) return p.name;
    if (p.country && typeof Intl !== 'undefined' && Intl.DisplayNames) { try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(p.country.toUpperCase()) || p.country.toUpperCase(); } catch { /* fall through */ } }
    try { const u = new URL(p.url); return (u.hostname + u.pathname).replace(/\/$/, '').slice(0, 50); } catch { return p.url.slice(0, 50); }
  }
  async function refreshDue() {
    for (const p of playlists()) {
      const l = load().lists[p.id];
      if (!l || (!l.channels.length && (!l.lastTry || now() - l.lastTry > 3600_000)) || now() - (l.fetchedAt || 0) > REFRESH_MS) await refresh(p.id);
    }
  }
  function start() {
    if (timer) return;
    setTimeout(() => refreshDue().catch(() => {}), 3000).unref();
    timer = setInterval(() => refreshDue().catch(() => {}), 3600_000);
    if (timer.unref) timer.unref();
  }
  function stop() { if (timer) clearInterval(timer); timer = null; if (checkJob) checkJob.cancelled = true; flush(); }

  // ─── the channels ───
  const favSet = () => new Set(Array.isArray(cfg().favorites) ? cfg().favorites : []);
  function healthOf(id) {
    const h = load().health[id];
    return h && now() - h.at < 7 * 24 * 3600_000 ? (h.ok ? 'ok' : 'dead') : '';
  }
  /** can a web page play it straight from its source (hls.js)? no headers needed, https, HLS */
  const browserDirect = (ch) => ch.format === 'hls' && !ch.referrer && !ch.userAgent && ch.url.startsWith('https://');

  function channels(cat) {
    load();
    const favs = favSet(), seen = new Set(), out = [];
    for (const p of playlistsOf(cat)) {
      const l = load().lists[p.id];
      if (l) for (const ch of l.channels) {
        if (seen.has(ch.id)) continue;
        seen.add(ch.id);
        const group = ch.group || nameFromUrl(p);
        const o = { id: ch.id, name: ch.name, logo: ch.logo, group, res: ch.res, not247: ch.not247, geo: ch.geo, format: ch.format, fav: favs.has(ch.id), health: healthOf(ch.id), direct: browserDirect(ch), url: ch.url };
        if (ch.referrer) o.referrer = ch.referrer;
        if (ch.userAgent) o.userAgent = ch.userAgent;
        out.push(o);
      }
    }
    out.sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
    return out;
  }
  const count = (cat) => { load(); let n = 0; const seen = new Set(); for (const p of playlistsOf(cat)) { const l = load().lists[p.id]; if (l) for (const ch of l.channels) if (!seen.has(ch.id)) { seen.add(ch.id); n++; } } return n; };
  const channelById = (id) => { const e = CHANNEL_ID.test(String(id)) ? idx().get(String(id)) : null; return e ? e.ch : null; };
  const reading = () => fetching.size > 0;

  function toggleFavorite(id) {
    if (!channelById(id)) return null;
    const list = Array.isArray(cfg().favorites) ? cfg().favorites : [];
    const on = !list.includes(id);
    cfg().favorites = on ? [...list, id].slice(-MAX_FAVORITES) : list.filter((x) => x !== id);
    saveConfig();
    return { fav: on };
  }
  /** a player tells how it went: the channel played (ok) or did not (fail) */
  function report(id, result) {
    if (!channelById(id) || !['ok', 'fail'].includes(result)) return false;
    load().health[id] = { ok: result === 'ok', at: now() };
    saveSoon();
    return true;
  }

  // ─── checking which channels work (started by the owner) ───
  async function probe(ch) {
    try {
      const res = await httpGet(ch.url, { headers: headersFor(ch), timeoutMs: CHECK_TIMEOUT_MS, allowPrivate: allowPrivateHosts });
      if (res.statusCode < 200 || res.statusCode >= 300) { res.resume(); return false; }
      const body = await readText(res, 4096);
      return ch.format === 'dash' ? /<MPD/i.test(body) : /#EXTM3U/.test(body);
    } catch { return false; }
  }
  function check(cat, { force = false } = {}) {
    if (checkJob && !checkJob.finished) return checkJob;
    const todo = channels(cat).filter((c) => c.format !== 'other' && (force || !load().health[c.id] || now() - load().health[c.id].at > HEALTH_FRESH_MS)).map((c) => channelById(c.id));
    const job = { cat, done: 0, total: todo.length, cancelled: false, finished: false, ok: 0, dead: 0 };
    job.promise = (async () => {
      let next = 0;
      const worker = async () => {
        while (!job.cancelled && next < todo.length) {
          const ch = todo[next++];
          const ok = await probe(ch);
          load().health[ch.id] = { ok, at: now() };
          job.done++; if (ok) job.ok++; else job.dead++;
        }
      };
      await Promise.all(Array.from({ length: Math.min(CHECK_PARALLEL, todo.length) }, worker));
      job.finished = true; saveSoon();
    })();
    checkJob = job;
    return job;
  }
  const checkStatus = () => (checkJob ? { cat: checkJob.cat, done: checkJob.done, total: checkJob.total, running: !checkJob.finished, ok: checkJob.ok, dead: checkJob.dead } : null);
  function cancelCheck() { if (checkJob && !checkJob.finished) checkJob.cancelled = true; }

  // ─── the proxy ───
  const headersFor = (ch) => {
    const h = { 'User-Agent': ch.userAgent || DEFAULT_UA };
    if (ch.referrer) h.Referer = ch.referrer;
    return h;
  };
  function tokenFor(ch, abs) {
    const t = now();
    if (tokens.size > MAX_TOKENS) for (const [k, v] of tokens) { if (t - v.at > TOKEN_MS || tokens.size > MAX_TOKENS * 0.8) tokens.delete(k); else break; }
    const tok = crypto.createHash('sha256').update(ch.id + '|' + abs).digest('hex').slice(0, 16);
    tokens.set(tok, { ch: ch.id, url: abs, at: t });
    return tok;
  }
  /** a playlist's addresses -> addresses on this server (relative, so they work under any prefix) */
  function rewrite(text, baseUrl, ch, capBps, prefix) {
    let lines = text.replace(/^﻿/, '').split(/\r?\n/);
    if (capBps > 0 && lines.some((l) => /^#EXT-X-STREAM-INF:/i.test(l))) lines = limitVariants(lines, capBps);
    const abs = (u) => { try { const x = new URL(u, baseUrl); return /^https?:$/.test(x.protocol) ? x.href : ''; } catch { return ''; } };
    return lines.map((line) => {
      if (!line.trim()) return line;
      if (line.startsWith('#')) return line.replace(/URI="([^"]*)"/gi, (m, u) => { const a = abs(u); return a ? `URI="${prefix}${tokenFor(ch, a)}"` : m; });
      const a = abs(line.trim());
      return a ? `${prefix}${tokenFor(ch, a)}` : line;
    }).join('\n');
  }

  /**
   * Fetch a channel's playlist (tok empty) or one address from its playlist (tok), and answer `res` with it. A playlist is
   * rewritten so that everything it points to comes back here; pieces and keys are passed on as they arrive.
   * capBps: the viewer's share of the upload limit (0 = no limit): bigger variants are left out of a master playlist.
   */
  async function proxy(res, ch, tok, { capBps = 0, prefix } = {}) {
    // relative, so the same playlist works under any prefix (this server, or /p2p/ in the browser): the channel's own playlist
    // is index.m3u8 next to the folder p/, a playlist fetched from p/<token> sits inside that folder
    if (prefix === undefined || prefix === '') prefix = tok ? '' : 'p/';
    let target = ch.url;
    if (tok) {
      const t = tokens.get(tok);
      if (!t || t.ch !== ch.id) return res.status(404).type('text/plain').send('Unknown address');
      target = t.url;
    }
    const fail = (code = 502) => { if (!res.headersSent) res.status(code).type('text/plain').send('This channel is not available right now'); else res.destroy(); };
    let up;
    try { up = await httpGet(target, { headers: headersFor(ch), timeoutMs: 12000, allowPrivate: allowPrivateHosts }); } catch (e) { return fail(); }
    if (up.statusCode < 200 || up.statusCode >= 300) { up.resume(); return fail(); }
    res.on('close', () => { try { up.destroy(); } catch { /* gone */ } });
    const type = String(up.headers['content-type'] || '');
    let mode = '', parts = [], size = 0;
    up.on('data', (c) => {
      if (!mode) mode = /mpegurl/i.test(type) || /^(\xEF\xBB\xBF)?#EXTM3U/.test(c.slice(0, 10).toString('latin1')) ? 'playlist' : 'pass';
      if (mode === 'playlist') {
        size += c.length;
        if (size > MAX_SUBPLAYLIST_BYTES) { up.destroy(); return fail(); }
        parts.push(c);
      } else {
        if (!res.headersSent) { res.status(200); res.set({ 'Content-Type': type || 'application/octet-stream', 'Cache-Control': 'no-store' }); if (up.headers['content-length']) res.set('Content-Length', up.headers['content-length']); }
        if (!res.write(c)) { up.pause(); res.once('drain', () => up.resume()); }
      }
    });
    up.on('end', () => {
      if (mode === 'playlist') {
        const text = Buffer.concat(parts).toString('utf8');
        if (!/#EXTM3U/.test(text)) return fail();
        res.status(200).set({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' }).send(rewrite(text, up.finalUrl || target, ch, capBps, prefix));
      } else if (!res.headersSent) res.status(200).end();
      else res.end();
    });
    up.on('error', () => fail());
  }

  // ─── for the settings page ───
  function adminState(cat) {
    load();
    const lists = playlists().map((p) => {
      const l = load().lists[p.id] || {};
      return { id: p.id, cat: p.cat, name: p.name || l.autoName || nameFromUrl(p), country: p.country || '', url: p.country ? '' : p.url, channels: (l.channels || []).length, fetchedAt: l.fetchedAt || 0, error: l.error || '', reading: fetching.has(p.id) };
    });
    return {
      storeBuild, lists, reading: reading(), check: checkStatus(), hideDead: !!cfg().hideDead,
      countries: ex ? ex.COUNTRIES.slice() : [], selected: playlists().filter((p) => p.country).map((p) => p.country),
    };
  }
  function setHideDead(on) { cfg().hideDead = !!on; saveConfig(); }

  return {
    start, stop, flush, addPlaylist, removePlaylist, setCountries, refresh, refreshDue, channels, count, channelById, toggleFavorite, report,
    check, checkStatus, cancelCheck, proxy, adminState, setHideDead, reading, hideDead: () => !!cfg().hideDead, storeBuild, browserDirect,
    _tokens: tokens,
  };
}

module.exports = { STORE_BUILD, createLiveTv, parseM3u, cleanName, formatOf, channelId, isPrivateAddress, limitVariants, httpGet, readText, CHANNEL_ID };
