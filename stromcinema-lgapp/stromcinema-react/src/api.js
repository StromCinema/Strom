// Everything the TV says to the Strøm server over HTTP. The server owns all settings and files;
// the TV only ever asks "what is in the library?" and "play this".

export const DEFAULT_PORT = 5000;

/** "192.168.1.20", "http://192.168.1.20:5000/" or "nas.local" -> "host:port", or '' if it can't be an address. */
export function normalizeHost(input) {
  let s = String(input || '').trim().replace(/^https?:\/\//i, '').replace(/[/?#].*$/, '');
  if (!s) return '';
  if (!/^[A-Za-z0-9._-]+(:\d{1,5})?$/.test(s)) return '';
  if (!s.includes(':')) s += `:${DEFAULT_PORT}`;
  const port = Number(s.split(':')[1]);
  return port >= 1 && port <= 65535 ? s : '';
}

export const baseUrl = (host) => `http://${host}`;
export const absoluteUrl = (host, p) => (!p ? '' : /^https?:\/\//i.test(p) ? p : `${baseUrl(host)}${p}`);

async function timedFetch(url, ms, options) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...options, signal: ctl.signal }); } finally { clearTimeout(timer); }
}

/** true only if a Strøm server answers at this address. */
export async function ping(host, ms = 2500) {
  try {
    const r = await timedFetch(`${baseUrl(host)}/api/ping`, ms);
    if (!r.ok) return false;
    const j = await r.json();
    return j && j.service === 'strom';
  } catch { return false; }
}

export class LibraryError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

/** The category tabs: [{ id, name, type: 'movie' | 'tv' }]. null = an older server (then the app shows just Movies and TV series). */
export async function fetchCategories(host, { live = false } = {}) {
  try {
    // ?shares=1: friends' libraries come as extra tabs ({ id: 'share:SC-…', type: 'share', share: 'SC-…' }); older servers ignore it
    const r = await timedFetch(`${baseUrl(host)}/api/tv/categories?shares=1${live ? '&live=1' : ''}`, 8000);
    if (!r.ok) return null;
    const j = await r.json();
    return j && Array.isArray(j.categories) && j.categories.length ? j.categories : null;
  } catch { return null; }
}

/** kind: 'movies' -> /api/tv/library, 'tv' -> /api/tv/shows; cat = a category id (empty = every folder of that kind) */
export async function fetchLibrary(host, { refresh = false, kind = 'movies', cat = '' } = {}) {
  let r;
  const q = [cat ? `cat=${encodeURIComponent(cat)}` : '', refresh ? 'refresh=1' : ''].filter(Boolean).join('&');
  try {
    r = await timedFetch(`${baseUrl(host)}/api/tv/${kind === 'tv' ? 'shows' : 'library'}${q ? `?${q}` : ''}`, 30000);
  } catch {
    throw new LibraryError('The server did not answer.', 'offline');
  }
  if (r.status === 404) throw new LibraryError('This server is too old for the TV app (it has no /api/tv/library). Copy tv-api.cjs next to plexus-server.cjs and restart the server.', 'old-server');
  if (!r.ok) throw new LibraryError(`The server answered with an error (${r.status}).`, 'error');
  return r.json();
}

// ─── Live TV (channels are played by mpv on Windows, by the TV's own player on a TV) ───────────
/** { name, reading, channels: [{ id, name, logo, group, res, not247, geo, format, fav, health, direct, url, referrer?, userAgent? }] }, or null */
export async function fetchLive(host, cat) {
  try {
    const r = await timedFetch(`${baseUrl(host)}/api/livetv/channels?cat=${encodeURIComponent(cat)}`, 30000);
    if (!r.ok) return null;
    const j = await r.json();
    return j && Array.isArray(j.channels) ? j : null;
  } catch { return null; }
}
export const toggleLiveFavorite = (host, id) => jsonCall(host, `/api/livetv/favorite/${id}`, 'POST');

// ─── Share Your Library ──────────────────────────────────────────────────────
/** the address of a friend's server, through ours: works with every helper that takes a host ("ip:port/api/remote/SC-…") */
export const remoteHost = (host, owner) => `${host}/api/remote/${owner}`;

/**
 * A friend's library: { id, name, state: 'online' | 'offline' | 'waiting' | 'removed', message, sections: [{ id, name, type: 'movie' | 'tv', movies | shows }] }.
 * Every film, show and episode gets `remote` (the friend's ID), so playback knows where it comes from.
 */
export async function fetchShare(host, owner, refresh = false) {
  try {
    const r = await timedFetch(`${baseUrl(host)}/api/tv/share/${owner}${refresh ? '?refresh=1' : ''}`, 30000);
    if (!r.ok) return { id: owner, state: 'offline', sections: [], message: `The server answered with an error (${r.status}).` };
    const j = await r.json();
    const mark = (x) => ({ ...x, remote: owner });
    j.sections = (Array.isArray(j.sections) ? j.sections : []).map((sec) => (sec.type === 'tv'
      ? { ...sec, shows: (sec.shows || []).map((sh) => ({ ...mark(sh), seasons: (sh.seasons || []).map((se) => ({ ...se, episodes: (se.episodes || []).map(mark) })) })) }
      : { ...sec, movies: (sec.movies || []).map(mark) }));
    return j;
  } catch { return { id: owner, state: 'offline', sections: [], message: 'Your Strøm server did not answer.' }; }
}

async function jsonCall(host, path, method = 'GET', body) {
  try {
    const r = await timedFetch(`${baseUrl(host)}${path}`, 15000, body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    return r.ok ? j : { error: j.error || `The server answered with an error (${r.status}).` };
  } catch { return { error: 'The server did not answer.' }; }
}
/** { myId, libraries: [{ id, name, state, note }] } – the friends' libraries this server has added */
export const listShares = (host) => jsonCall(host, '/api/shares');
export const addShare = (host, code, label) => jsonCall(host, '/api/shares', 'POST', { code, label });
export const removeShare = (host, id) => jsonCall(host, `/api/shares/${id}`, 'DELETE');

/** Probe every address of the TV's own /24 for a Strøm server (fallback when mDNS is blocked by the router). */
export async function scanSubnet(ip, { onProgress, alive = () => true, port = DEFAULT_PORT } = {}) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return null;
  const prefix = parts.slice(0, 3).join('.');
  const hosts = [];
  for (let i = 1; i <= 254; i++) hosts.push(`${prefix}.${i}:${port}`);
  // Two passes: a quick one, then a slower and gentler one. A TV on Wi-Fi often needs more than 700 ms for the first answer from a
  // computer it has not talked to yet (the address lookup on the network), so the quick pass alone can miss the server.
  let found = null;
  for (const [timeout, workers] of [[900, 40], [2500, 24]]) {
    let next = 0, done = 0;
    const worker = async () => {
      while (!found && alive() && next < hosts.length) {
        const h = hosts[next++];
        if (await ping(h, timeout)) found = h;
        done++;
        if (onProgress) onProgress(done / hosts.length);
      }
    };
    await Promise.all(Array.from({ length: workers }, worker));
    if (found || !alive()) break;
  }
  return found;
}

export function formatResume(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const mm = String(m).padStart(h ? 2 : 1, '0'), ss = String(sec).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
