// Share Your Library, step 2: what a friend sees of your library.
// Only the categories you shared with that friend, and only what is on the cover: no file names, folders, dates you added
// things, what you have watched or where you stopped. Pictures are only served for titles in this list.
'use strict';

const MOVIE_FIELDS = ['id', 'title', 'year', 'tag', 'runtime', 'genres', 'overview', 'tagline', 'director', 'cast', 'rating', 'trailer', 'type', 'badge', 'poster'];
const SHOW_FIELDS = [...MOVIE_FIELDS, 'episodeCount'];

const pick = (o, fields) => { const out = {}; for (const f of fields) if (o[f] !== undefined) out[f] = o[f]; return out; };

function cleanMovie(m) { return pick(m, MOVIE_FIELDS); }

function cleanShow(s) {
  const out = pick(s, SHOW_FIELDS);
  out.seasons = (s.seasons || []).map((se) => ({
    season: se.season,
    episodes: (se.episodes || []).map((e) => ({ id: e.id, season: e.season, episode: e.episode, title: e.title || '' })),
  }));
  return out;
}

/**
 * The catalog for one friend.
 *  cats: the categories of this server ([{ id, name, type }]); allowed: the category ids shared with the friend;
 *  library(catId) / shows(catId): this server's own lists for one category.
 * Returns { catalog, ids } where ids holds every title and episode id the friend may ask for (pictures, later playback).
 */
function buildCatalog({ name, cats, allowed, library, shows, deliveryOf = () => null }) {
  const ids = new Set();
  const sections = [];
  for (const c of cats) {
    if (!allowed.includes(c.id)) continue;
    if (c.type === 'tv') {
      const list = (shows(c.id).shows || []).map(cleanShow);
      for (const s of list) { ids.add(s.id); for (const se of s.seasons) for (const e of se.episodes) { ids.add(e.id); const d = deliveryOf(e.id); if (d) e.delivery = d; } }
      sections.push({ id: c.id, name: c.name, type: 'tv', shows: list });
    } else {
      const list = (library(c.id).movies || []).map(cleanMovie);
      for (const m of list) { ids.add(m.id); const d = deliveryOf(m.id); if (d) m.delivery = d; }   // how it will reach the friend
      sections.push({ id: c.id, name: c.name, type: 'movie', movies: list });
    }
  }
  return { catalog: { name, sections }, ids };
}

// What a friend's server may ask for over the direct connection: the catalog; pictures, track lists, subtitles and
// starting playback of titles in it; and only the live sessions that friend started. Never the film files themselves,
// the full library, our settings or our own sessions.
const ID = '(win-[0-9a-f]{24})';
const FRIEND_TITLE = [
  ['GET', new RegExp(`^/api/tv/poster/${ID}(\\?c=\\d{1,16})?$`)],
  ['GET', new RegExp(`^/api/tv/tracks/${ID}$`)],
  ['GET', new RegExp(`^/api/tv/mediainfo/${ID}$`)],
  ['GET', new RegExp(`^/api/tv/subtitle/${ID}/\\d{1,3}$`)],
  ['GET', new RegExp(`^/api/tv/embedded-sub/${ID}/\\d{1,2}(\\?.*)?$`)],
  ['POST', new RegExp(`^/api/tv/live/${ID}/start$`)],
];
const SESSION = '([0-9a-f-]{36})';
const FRIEND_SESSION = [
  ['GET', new RegExp(`^/api/tv/live/${SESSION}/(status|index\\.m3u8|init\\.mp4|seg_\\d{6}\\.(ts|m4s))$`)],
  ['POST', new RegExp(`^/api/tv/live/${SESSION}/seek$`)],
  ['DELETE', new RegExp(`^/api/tv/live/${SESSION}(\\?.*)?$`)],
];

/** allowedCats(id) -> shared category ids; titleIds(id) -> Set of title/episode ids or null; sessionPeer(sid) -> friend id or '' */
function friendAccess({ allowedCats, titleIds, sessionPeer }) {
  return {
    allowed: (id) => allowedCats(id).length > 0,
    filter: (id, p, method = 'GET') => {
      if (method === 'GET' && (p === '/api/share/catalog' || p === '/api/tv/live/info')) return true;
      for (const [m, re] of FRIEND_TITLE) {
        const hit = m === method && re.exec(p);
        if (hit) { const ids = titleIds(id); return !!ids && ids.has(hit[1]); }
      }
      for (const [m, re] of FRIEND_SESSION) {
        const hit = m === method && re.exec(p);
        if (hit) return sessionPeer(hit[1]) === id;
      }
      return false;
    },
  };
}

module.exports = { buildCatalog, cleanMovie, cleanShow, friendAccess };
