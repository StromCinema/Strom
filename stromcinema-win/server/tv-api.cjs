'use strict';
/**
 * Strøm TV API — everything the Android TV front end needs, in one additive module.
 *
 * Mounted from strom-server.cjs:
 *   const { fileById } = require('./tv-api.cjs')(app, { getConfig, saveConfig, baseDir, axios, thisPcOnly });
 *
 * Routes
 *   GET  /api/tv/library    movies with parsed title/year, case type (uhd | bluray), poster URL, resume point,
 *                           plus the shelf look settings. Poster matching runs in the background; the response
 *                           carries `pending` so the TV can poll again until all covers are in.

 *   GET  /api/tv/shows      TV series (folders marked "TV Shows"): one entry per show with seasons -> episodes,
 *                           cover, and the episode to continue with.
 *   GET  /api/tv/poster/:id poster image (downloaded from TMDB once, then served from disk -> TV works offline)
 *   POST /api/tv/progress   { id, positionMs, durationMs }  (sent by the native player while playing)
 *   GET  /api/tv/settings   shelf look settings
 *   POST /api/tv/settings   { pose, fit, round, speed, sort, language, quality, background, intro }
 *   POST /api/tv/refresh    rescan folders + retry unmatched covers
 *   GET  /api/tv/tracks/:id audio + subtitle tracks of a film/episode (read from the file) and subtitle files next to it
 *   GET  /api/tv/subtitle/:id/:n  a subtitle file that sits next to the film
 *
 * All state lives next to the server in ./data (tv-metadata.json, tv-progress.json, tv-posters/).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const tracks = require('./tracks.cjs');
const categories = require('./categories.cjs');

const VIDEO_EXT = ['.mp4', '.m4v', '.mkv', '.avi', '.mov', '.webm', '.ts'];
const BG_PRESETS = ['purple', 'blue', 'teal', 'green', 'wine', 'charcoal', 'black'];
const SETTINGS_DEFAULTS = Object.freeze({
  pose: 'fan',        // 'fan' (faces turn to the centre) | 'shelf' (spines towards you) | 'grid' (flat posters, like Plex / Kodi)
  fit: 'fill',        // 'fill' | 'fit' | 'stretch'  – how the poster sits in the case
  round: 1.5,         // top corner radius in px
  speed: 0.65,        // browsing animation speed (0.35 – 1.2)
  sort: 'title',      // 'title' | 'added'
  language: 'sv-SE',  // TMDB language for titles/overviews
  background: 'purple', // preset name or a #rrggbb colour
  intro: 'on',        // start-up intro: 'on' (with sound) | 'silent' | 'off'
  preferredAudio: 'eng',     // 3-letter language code, or 'any'
  preferredSubtitle: 'off',  // 'off' or a 3-letter language code
  quality: 'smooth',  // 'smooth' (lighter 3D, best on TV hardware) | 'full' (all reflections)
  audioConvert: 'auto', // Android TV: convert TrueHD/DTS audio to Dolby Digital. 'auto' (only if the TV cannot play it) | 'on' | 'off'
  refreshRate: 'off',   // Android TV: switch the TV's refresh rate to fit the film (23.976 fps -> 23.976 Hz). 'off' | 'switch'
  dolbyVision: 'on',    // LG: send Dolby Vision profile 5 / 8 films as Dolby Vision (work in progress). 'on' | 'off'
  gridColumns: 'auto',  // Layout Grid: posters per row, 'auto' (fits the screen) or 6 / 8 / … / 20; each device can choose its own (View settings)
  trickplay: 'on',    // seek preview thumbnails (needs ffmpeg): 'on' | 'off'
  trailers: 'auto',   // trailers (YouTube): 'auto' (play inside the app where the TV can) | 'youtube' (open the TV's YouTube app) | 'off' (hide the trailer button)
});

// ─── release-name parsing (port of the cover app's titleParser.js) ────────────
const YEAR = /^(19|20)\d{2}$/;
const JUNK = new RegExp('^(' + [
  '\\d{3,4}[pi]', '4k', 'uhd', 'hd', 'sd',
  'blu-?ray', 'bdrip', 'brrip', 'bdremux', 'remux', 'web-?dl', 'webrip', 'hdtv', 'dvdrip', 'dvdscr', 'hddvd',
  'x26[45]', 'h26[45]', 'hevc', 'avc', 'av1', 'xvid', 'divx',
  '(dd|ddp|eac3|ac3|aac|dts|flac|opus|truehd|atmos)(\\+|\\d)*', 'dts-?(hd|x)',
  'hdr\\d*\\+?', 'dv', 'dovi', 'dolby', '10bit', '8bit', 'sdr', '3d', 'hsbs',
  'proper', 'repack', 'internal', 'swesub', 'nordic', 'dubbed', 'subbed',
].join('|') + ')$', 'i');
const EDITION = /\s+(the\s+)?(final|director'?s|directors|ultimate|extended|theatrical|redux|special|collector'?s|anniversary|unrated|uncut|remastered|restored|imax|criterion)(\s+(cut|edition|version))?(\s.*)?$/i;
const GENERIC = /^(movie|film|video|main|title|sample|stream|feature|\d{1,6})$/i;
const WRAPPER = /^(bdmv|stream|video_ts|certificate|playlist|backup|disc\d*|cd\d|part\d)$/i;

function baseName(fileName) {
  return String(fileName || '').replace(/\.[^./\\]+$/, '');
}

function parseReleaseName(input) {
  let s = baseName(input);
  s = s.replace(/\[(\d{4})\]/g, ' $1 ').replace(/\[[^\]]*\]/g, ' ').replace(/[(){}]/g, ' ');
  s = s.replace(/\bh[. ]?26([45])\b/gi, ' h26$1 ');
  const tokens = s.split(/[._\s]+/).filter(Boolean);
  let junkIdx = tokens.findIndex((t, i) => i > 0 && JUNK.test(t));
  if (junkIdx === -1) junkIdx = tokens.length;
  let yearIdx = -1;
  for (let i = 1; i < junkIdx; i++) if (YEAR.test(tokens[i])) yearIdx = i;
  const year = yearIdx > 0 ? tokens[yearIdx] : '';
  const titleTokens = tokens.slice(0, yearIdx > 0 ? yearIdx : junkIdx);
  const title = titleTokens.join(' ').replace(/\s+/g, ' ').trim() || tokens.join(' ').trim();
  return { title, year };
}

function searchAttempts(input) {
  const { title, year } = parseReleaseName(input);
  const noEdition = title.replace(EDITION, '').trim();
  const list = [];
  if (year) list.push({ query: title, year });
  if (year) list.push({ query: `${title} ${year}` });
  list.push({ query: title });
  if (noEdition && noEdition !== title) {
    if (year) list.push({ query: noEdition, year });
    list.push({ query: noEdition });
  }
  // "S W A T" / "M A S H" (dots turned into spaces) -> also try the letters joined: "SWAT"
  const joined = title.replace(/\b(?:[A-Za-z] ){1,}[A-Za-z]\b/g, (m) => m.replace(/ /g, ''));
  if (joined !== title) { if (year) list.push({ query: joined, year }); list.push({ query: joined }); }
  const seen = new Set();
  return list.filter((a) => { const k = `${a.query}|${a.year || ''}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

// "movie.mkv" / "00000.m2ts" say nothing about the film -> fall back to the folder name.
function releaseNameFor(fullPath, rootDir) {
  const rel = path.relative(rootDir, fullPath);
  const parts = rel.split(/[\\/]/).filter(Boolean);
  const file = baseName(parts.pop() || '');
  const generic = (n) => { const p = parseReleaseName(n); return !p.year && GENERIC.test(p.title.replace(/\s+/g, '')); };
  if (!generic(file)) return file;
  for (let i = parts.length - 1; i >= 0; i--) if (!WRAPPER.test(parts[i]) && !generic(parts[i])) return parts[i] + '.mkv'; // (parseReleaseName strips a file extension, so give folder names one)
  return file;
}

// Which case a file gets (4K UHD = black, everything else = Blu-ray blue) and the small
// badge printed in the case header. Only facts found in the file name are shown.
function caseInfo(relPath) {
  if (/(2160p|\b4k\b|\buhd\b)/i.test(relPath)) {
    if (/dolby[ ._-]?vision|\bdovi\b|\bdv\b/i.test(relPath)) return { type: 'uhd', badge: 'DOLBY VISION' };
    if (/\bhdr(10)?\+?\b/i.test(relPath)) return { type: 'uhd', badge: 'HDR' };
    return { type: 'uhd', badge: '2160p' };
  }
  const res = /(1080|720|576|480)[pi]/i.exec(relPath);
  return { type: 'bluray', badge: res ? `${res[1]}p` : '' };
}

// ─── TV episodes ──────────────────────────────────────────────────────────────
const EP_SXE = /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]?e(\d{1,3})(?:[ ._-]?e\d{1,3})*(?![a-z0-9])/i;
const EP_NXN = /(?:^|[^a-z0-9])(\d{1,2})x(\d{2,3})(?![a-z0-9])/i;
const EP_ONLY = /(?:^|[^a-z0-9])e(?:p(?:isode)?)?[ ._-]?(\d{1,3})(?![a-z0-9])/i;
const SEASON_DIR = /^(season|säsong|sasong|series|s)[ ._-]*(\d{1,2})\b/i;

/** Splits "Show.Name.2019.S02E05.Episode.Title.1080p.mkv" (or Show/Season 2/05.mkv) into show / season / episode. */
function parseEpisode(fullPath, rootDir) {
  const parts = path.relative(rootDir, fullPath).split(/[\\/]/).filter(Boolean);
  const file = baseName(parts.pop() || '');
  let season = null, episode = null, cut = -1, afterIdx = 0;
  let m = EP_SXE.exec(file);
  if (m) { season = +m[1]; episode = +m[2]; cut = m.index; afterIdx = m.index + m[0].length; }
  else if ((m = EP_NXN.exec(file))) { season = +m[1]; episode = +m[2]; cut = m.index; afterIdx = m.index + m[0].length; }
  else if ((m = EP_ONLY.exec(file))) { episode = +m[1]; cut = m.index; afterIdx = m.index + m[0].length; }
  const folderSeason = parts.map((x) => SEASON_DIR.exec(x)).filter(Boolean).pop();
  if (season === null) season = folderSeason ? +folderSeason[2] : 1;
  // show name: the folder right under the library folder wins (consistent across releases), else the file name
  const showFolder = parts.find((x) => !SEASON_DIR.test(x));
  let showRaw = showFolder || '';
  // season-pack folders: "Dexter.Resurrection.S01.1080p.AMZN.WEB-DL..." / "Show.2019.S01-S03.COMPLETE" / "Show Season 2" -> keep only the show name (and year)
  showRaw = showRaw.replace(/[ ._-]+(s\d{1,2}(e\d{1,3})?(-?s?\d{1,2})?|seasons?[ ._-]*\d+|complete|säsong[ ._-]*\d+)([ ._-].*)?$/i, '');
  if (!showRaw) showRaw = cut > 0 ? file.slice(0, cut) : file;
  let { title, year } = parseReleaseName(showRaw + '.mkv'); // (a dummy extension keeps "Show.2019" from losing its year)
  if (!title) ({ title, year } = parseReleaseName(file + '.mkv'));
  let epTitle = '';
  if (afterIdx) {
    const rest = file.slice(afterIdx).replace(/\[[^\]]*\]/g, ' ');
    const toks = rest.split(/[._\s]+/).filter(Boolean);
    let j = toks.findIndex((t) => JUNK.test(t) || YEAR.test(t));
    if (j === -1) j = toks.length;
    epTitle = toks.slice(0, j).join(' ').replace(/^[-–]\s*/, '').trim();
  }
  return { show: title, year, season, episode, epTitle };
}

function makeId(fullPath) {
  return 'win-' + crypto.createHash('sha1').update(fullPath).digest('hex').slice(0, 24);
}

module.exports = function mountTvApi(app, ctx) {
  const { getConfig, saveConfig, baseDir } = ctx;
  let delivery = null;   // delivery.cjs, set once FFmpeg and the quality rules are at hand (below)
  const audioOf = (file) => (delivery ? delivery.audioOf(file) : '');
  const pcOnly = ctx.thisPcOnly || ((req, res, next) => next()); // settings: only this PC may change them
  const axios = ctx.axios || require('axios');
  const TMDB = ctx.tmdbBase || 'https://api.themoviedb.org/3';
  // w500 (500x750) is still sharper than a case on the TV (~350 px wide) and has 60 % fewer pixels than w780 to decode.
  // Covers already on disk keep their old size; empty data\tv-posters once to fetch them again.
  const IMG = ctx.imageBase || 'https://image.tmdb.org/t/p/w500';
  const DATA_DIR = path.join(baseDir, 'data');
  const POSTER_DIR = path.join(DATA_DIR, 'tv-posters');
  const META_FILE = path.join(DATA_DIR, 'tv-metadata.json');
  const PROGRESS_FILE = path.join(DATA_DIR, 'tv-progress.json');

  // your own posters (Settings → Posters): kept apart from the TMDB covers, so TMDB never replaces them
  const CUSTOM_DIR = path.join(DATA_DIR, 'custom-posters');
  fs.mkdirSync(POSTER_DIR, { recursive: true });
  fs.mkdirSync(CUSTOM_DIR, { recursive: true });
  /** your own poster for a title: { file, v } (v changes with every new upload), or null */
  function customPoster(id) {
    const file = path.join(CUSTOM_DIR, `${id}.jpg`);
    try { return { file, v: Math.round(fs.statSync(file).mtimeMs) }; } catch { return null; }
  }
  /** the poster address in the library: your own first (with ?c= so TVs fetch the new one), then TMDB's */
  function posterUrl(id, matched, m) {
    const own = customPoster(id);
    if (own) return `/api/tv/poster/${id}?c=${own.v}`;
    return matched && m && m.posterPath ? `/api/tv/poster/${id}` : '';
  }

  const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
  const writeJson = (file, value) => { try { fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8'); } catch (e) { console.warn('[TV] could not write', path.basename(file), e.message); } };

  let metadata = readJson(META_FILE, {});     // id -> { tmdbId, title, year, overview, posterPath, notFound, checkedAt }
  let progress = readJson(PROGRESS_FILE, {}); // id -> { positionMs, durationMs, updatedAt }
  let progressTimer = null;
  const saveMetadata = () => writeJson(META_FILE, metadata);
  const saveProgressSoon = () => {
    if (progressTimer) return;
    progressTimer = setTimeout(() => { progressTimer = null; writeJson(PROGRESS_FILE, progress); }, 1500);
  };

  // ─── settings (live in strom-config.json under "tv") ───────────────────────
  function getSettings() {
    const raw = (getConfig().tv) || {};
    const s = { ...SETTINGS_DEFAULTS };
    if (raw.pose === 'fan' || raw.pose === 'shelf' || raw.pose === 'grid') s.pose = raw.pose;
    if (['fill', 'fit', 'stretch'].includes(raw.fit)) s.fit = raw.fit;
    if (Number.isFinite(Number(raw.round))) s.round = Math.max(0, Math.min(12, Number(raw.round)));
    if (Number.isFinite(Number(raw.speed))) s.speed = Math.max(0.35, Math.min(1.2, Number(raw.speed)));
    if (raw.sort === 'title' || raw.sort === 'added') s.sort = raw.sort;
    if (BG_PRESETS.includes(raw.background) || /^#[0-9a-fA-F]{6}$/.test(String(raw.background || ''))) s.background = raw.background;
    if (['on', 'silent', 'off'].includes(raw.intro)) s.intro = raw.intro;
    if (raw.preferredAudio === 'any' || /^[a-z]{3}$/.test(raw.preferredAudio || '')) s.preferredAudio = raw.preferredAudio;
    if (raw.preferredSubtitle === 'off' || /^[a-z]{3}$/.test(raw.preferredSubtitle || '')) s.preferredSubtitle = raw.preferredSubtitle;
    if (raw.quality === 'smooth' || raw.quality === 'full') s.quality = raw.quality;
    if (['auto', 'on', 'off'].includes(raw.audioConvert)) s.audioConvert = raw.audioConvert;
    if (raw.refreshRate === 'off' || raw.refreshRate === 'switch') s.refreshRate = raw.refreshRate;
    if (raw.dolbyVision === 'on' || raw.dolbyVision === 'off') s.dolbyVision = raw.dolbyVision;
    if (raw.gridColumns === 'auto' || [6, 8, 10, 12, 14, 16, 18, 20].includes(Number(raw.gridColumns))) s.gridColumns = raw.gridColumns === 'auto' ? 'auto' : Number(raw.gridColumns);
    if (raw.trickplay === 'on' || raw.trickplay === 'off') s.trickplay = raw.trickplay;
    if (['auto', 'youtube', 'off'].includes(raw.trailers)) s.trailers = raw.trailers;
    if (typeof raw.language === 'string' && /^[a-z]{2}(-[A-Z]{2})?$/.test(raw.language)) s.language = raw.language;
    return s;
  }

  // ─── library scan ───────────────────────────────────────────────────────────
  const scanCaches = {};
  const cats = () => categories.getCategories(getConfig());
  // The folders of one category (catId), or all folders of one type (kind) when no category is given.
  function libraryRoots(kind = 'movie', catId = '') {
    const list = cats();
    return (getConfig().libraryPaths || [])
      .map((e) => (typeof e === 'string' ? { path: e, category: 'Movies' } : e))
      .filter((e) => {
        if (!e || !e.path) return false;
        const id = categories.folderCat(e, list);
        if (catId) return id === catId;
        const c = list.find((x) => x.id === id);
        return !!c && c.type === kind;
      })
      .map((e) => path.normalize(e.path));
  }

  function scanLibrary(force, kind = 'movie', catId = '') {
    const cacheKey = catId || '*' + kind;
    const scanCache = scanCaches[cacheKey];
    if (!force && scanCache && Date.now() - scanCache.at < 60_000) return scanCache.files;
    const files = [];
    const walk = (dir, root) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full, root); continue; }
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!VIDEO_EXT.includes(ext)) continue;
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (/(^|[^a-z])sample([^a-z]|$)/i.test(entry.name) && st.size < 100 * 1024 * 1024) continue;
        files.push({ full, root, ext, size: st.size, addedAt: st.mtimeMs });
      }
    };
    for (const root of libraryRoots(kind, catId)) {
      if (fs.existsSync(root)) walk(root, root); else console.warn('[TV] library path not found:', root);
    }
    scanCaches[cacheKey] = { at: Date.now(), files };
    return files;
  }

  // ─── TMDB matching (background, 3 at a time, results cached on disk) ────────
  const queue = [];
  const queued = new Set();
  let workers = 0;

  /**
   * Where movie info comes from: your own TMDB key, or the shared key on the Strøm cloud.
   * tmdbSource 'auto' (default): own key if one is saved, else the cloud; 'cloud': always the cloud; 'own': only your key.
   */
  function tmdbSource() {
    const cfg = getConfig();
    const key = String(cfg.tmdbApiKey || '').trim();
    const mode = cfg.tmdbSource === 'cloud' || cfg.tmdbSource === 'own' ? cfg.tmdbSource : 'auto';
    if (mode === 'own' || (mode === 'auto' && key)) return key ? { kind: 'own', key } : null;
    const c = ctx.tmdbCloud ? ctx.tmdbCloud() : null;   // { url, headers } once registered with a Strøm cloud
    return c && c.url && c.headers ? { kind: 'cloud', url: c.url, headers: c.headers } : null;
  }

  async function tmdbGet(pathname, params) {
    const src = tmdbSource();
    if (!src) throw Object.assign(new Error('no TMDB key and no Strøm cloud'), { response: { status: 401 } });
    if (src.kind === 'cloud') {
      const res = await axios.get(`${src.url}/tmdb${pathname}`, { params, headers: { ...src.headers, accept: 'application/json' }, timeout: 15000, maxRedirects: 0 });
      return res.data;
    }
    const key = src.key;
    const isToken = key.startsWith('eyJ');
    const res = await axios.get(`${TMDB}${pathname}`, {
      params: isToken ? params : { ...params, api_key: key },
      headers: isToken ? { accept: 'application/json', Authorization: `Bearer ${key}` } : undefined,
      timeout: 15000,
    });
    return res.data;
  }

  async function matchOne(item) {
    const language = getSettings().language;
    const isTv = item.kind === 'tv';
    for (const a of searchAttempts(item.rawName)) {
      const params = { query: a.query, include_adult: 'false', language, page: '1' };
      if (a.year) params[isTv ? 'first_air_date_year' : 'year'] = a.year;
      const data = await tmdbGet(isTv ? '/search/tv' : '/search/movie', params);
      if (data && data.results && data.results.length) {
        const { year } = parseReleaseName(item.rawName);
        const date = (r) => (isTv ? r.first_air_date : r.release_date) || '';
        const best = (year && data.results.find((r) => date(r).startsWith(year))) || data.results[0];
        return {
          tmdbId: best.id,
          title: (isTv ? best.name || best.original_name : best.title || best.original_title) || '',
          year: date(best).slice(0, 4),
          overview: (best.overview || '').slice(0, 300),
          posterPath: best.poster_path || '',
          checkedAt: Date.now(),
        };
      }
    }
    return { notFound: true, checkedAt: Date.now(), raw: item.rawName };
  }

  // runtime + genres need a second TMDB call ("details"); done once per title and saved with the cover info
  async function detailsOf(tmdbId, isTv) {
    const language = getSettings().language, lang2 = language.slice(0, 2);
    const base = isTv ? '/tv/' : '/movie/';
    try {
      // one request also brings cast/crew and trailers; videos are asked for in the cover language, English, or language-less
      const d = await tmdbGet(`${base}${tmdbId}`, { language, append_to_response: 'credits,videos', include_video_language: [...new Set([lang2, 'en', 'null'])].join(',') });
      let overview = d.overview || '';
      if (!overview && lang2 !== 'en') { try { overview = (await tmdbGet(`${base}${tmdbId}`, { language: 'en-US' })).overview || ''; } catch { /* keep empty */ } }
      const runtime = isTv ? ((d.episode_run_time || [])[0] || 0) : (d.runtime || 0);
      const crew = (d.credits && d.credits.crew) || [];
      const director = isTv ? (d.created_by || []).map((x) => x.name) : crew.filter((c) => c.job === 'Director').map((c) => c.name);
      const cast = ((d.credits && d.credits.cast) || []).slice(0, 6).map((c) => c.name).filter(Boolean);
      let vids = ((d.videos && d.videos.results) || []).filter((v) => v.site === 'YouTube' && v.key);
      if (!vids.length) {   // nothing in the cover language / English: ask for the film's videos on their own (TMDB default language)
        for (const l of ['en-US', undefined]) {
          try { const v = await tmdbGet(`${base}${tmdbId}/videos`, l ? { language: l } : {}); vids = ((v && v.results) || []).filter((x) => x.site === 'YouTube' && x.key); } catch { /* no videos */ }
          if (vids.length) break;
        }
      }
      const rank = (v) => (v.type === 'Trailer' ? 0 : v.type === 'Teaser' ? 2 : 4) + (v.official ? 0 : 1) + (v.iso_639_1 === lang2 ? 0 : v.iso_639_1 === 'en' ? 0.5 : 0.8);
      const trailer = vids.length ? vids.slice().sort((x, y) => rank(x) - rank(y))[0].key : '';
      return {
        runtime, genres: (d.genres || []).map((g) => g.name).filter(Boolean).slice(0, 3), detailsAt: Date.now(), detailsV: 3,
        fullOverview: overview.slice(0, 1200), tagline: (d.tagline || '').slice(0, 160), director: director.slice(0, 3), cast,
        rating: d.vote_average ? Math.round(d.vote_average * 10) / 10 : 0, trailer,
      };
    } catch (e) {
      if (e.response && e.response.status === 404) return { runtime: 0, genres: [], detailsAt: Date.now(), detailsV: 3 };
      throw e;
    }
  }

  async function pump() {
    if (workers >= 3) return;
    workers++;
    try {
      while (queue.length) {
        const item = queue.shift();
        try {
          const prev = metadata[item.id];
          if (prev && prev.tmdbId) {
            metadata[item.id] = { ...prev, ...(await detailsOf(prev.tmdbId, item.kind === 'tv')) };
          } else {
            const found = await matchOne(item);
            if (found.tmdbId) Object.assign(found, await detailsOf(found.tmdbId, item.kind === 'tv').catch(() => ({})));
            metadata[item.id] = found;
          }
          saveMetadata();
        } catch (e) {
          const status = e.response && e.response.status;
          const viaCloud = (tmdbSource() || {}).kind === 'cloud';
          if (status === 401 || status === 403 || (viaCloud && (status === 429 || status === 503))) {
            console.warn(viaCloud
              ? `[TV] Strøm cloud movie info is not available right now (${status}${e.response.data && e.response.data.message ? ': ' + e.response.data.message : ''}). Trying again later.`
              : '[TV] TMDB rejected the API key — check it on the setup page. Stopping cover matching.');
            queue.length = 0;
          } else {
            console.warn(`[TV] TMDB lookup failed for "${item.rawName}":`, e.message);
          }
        } finally {
          queued.delete(item.id);
        }
      }
    } finally {
      workers--;
    }
  }

  function enqueueMissing(items, retryNotFound) {
    if (!tmdbSource()) return;
    const retryBefore = Date.now() - 24 * 3600 * 1000;
    for (const item of items) {
      const m = metadata[item.id];
      const needs = !m || (m.notFound && m.raw !== item.rawName) || (retryNotFound && m.notFound && (m.checkedAt || 0) < retryBefore) || (m.tmdbId && (m.detailsAt === undefined || m.detailsV !== 3));
      if (needs && !queued.has(item.id)) { queued.add(item.id); queue.push(item); }
    }
    if (queue.length) { pump(); pump(); pump(); }
  }

  // ─── building the library payload ───────────────────────────────────────────
  function buildLibrary(force, catId = '') {
    const settings = getSettings();
    const files = scanLibrary(force, 'movie', catId);
    const items = files.map((f) => {
      const rawName = releaseNameFor(f.full, f.root);
      const parsed = parseReleaseName(rawName);
      return { id: makeId(f.full), file: f, rawName, parsed };
    });
    enqueueMissing(items, force);
    trickplay.enqueue(items.map((it) => ({ id: it.id, full: it.file.full })));

    const hasKey = !!tmdbSource();
    const movies = items.map((it) => {
      const m = metadata[it.id] || {};
      const matched = !!m.tmdbId;
      const title = (matched && m.title) || it.parsed.title || it.rawName;
      const year = (matched && m.year) || it.parsed.year || '';
      const p = progress[it.id];
      const dur = p ? Number(p.durationMs) || 0 : 0;
      const pos = p ? Number(p.positionMs) || 0 : 0;
      const finished = dur > 0 && pos >= dur * 0.95;
      const resumeMs = p && pos >= 30_000 && !finished ? Math.round(pos) : 0;
      return {
        id: it.id,
        title,
        year,
        tag: (matched && m.overview) || '',
        runtime: (matched && m.runtime) || 0,
        genres: (matched && m.genres) || [],
        overview: (matched && (m.fullOverview || m.overview)) || '', tagline: (matched && m.tagline) || '', director: (matched && m.director) || [], cast: (matched && m.cast) || [], rating: (matched && m.rating) || 0, trailer: (matched && m.trailer) || '',
        type: caseInfo(path.relative(it.file.root, it.file.full)).type,
        badge: caseInfo(path.relative(it.file.root, it.file.full)).badge,
        poster: posterUrl(it.id, matched, m),
        stream: `/api/stream/${it.id}`,
        fileName: path.basename(it.file.full),
        audioCodec: audioOf(it.file.full),   // the TV apps show whether this TV needs the sound converted
        addedAt: it.file.addedAt,
        resumeMs,
        durationMs: dur,
        watched: finished,
      };
    });
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    if (settings.sort === 'added') movies.sort((a, b) => b.addedAt - a.addedAt);
    else movies.sort((a, b) => collator.compare(a.title, b.title));

    const pending = hasKey ? queued.size : 0;
    return { movies, settings, pending, tmdb: hasKey, folders: libraryRoots('movie', catId).length, tvFolders: libraryRoots('tv').length, category: catId || 'movies' };
  }

  function progressInfo(id) {
    const p = progress[id];
    const dur = p ? Number(p.durationMs) || 0 : 0;
    const pos = p ? Number(p.positionMs) || 0 : 0;
    const finished = dur > 0 && pos >= dur * 0.95;
    return { dur, pos, finished, resumeMs: p && pos >= 30_000 && !finished ? Math.round(pos) : 0, updatedAt: p ? p.updatedAt || 0 : 0 };
  }

  function buildShows(force, catId = '') {
    const settings = getSettings();
    const files = scanLibrary(force, 'tv', catId);
    trickplay.enqueue(files.map((f) => ({ id: makeId(f.full), full: f.full })));
    const groups = new Map();
    for (const f of files) {
      const info = parseEpisode(f.full, f.root);
      const key = info.show.toLowerCase().replace(/[^a-z0-9åäöæøü]+/g, '');
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, { key, title: info.show, year: info.year, files: [] });
      const g = groups.get(key);
      if (!g.year && info.year) g.year = info.year;
      g.files.push({ f, info });
    }
    const showItems = [...groups.values()].map((g) => ({
      id: makeId('show:' + g.key), kind: 'tv', rawName: g.year ? `${g.title} ${g.year}` : g.title, group: g,
    }));
    enqueueMissing(showItems, force);

    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    const hasKey = !!tmdbSource();
    const shows = showItems.map((it) => {
      const g = it.group, m = metadata[it.id] || {}, matched = !!m.tmdbId;
      // order: season, episode, then file name; files without an episode number are numbered in name order
      g.files.sort((a, b) => a.info.season - b.info.season || collator.compare(path.basename(a.f.full), path.basename(b.f.full)));
      const counters = {};
      const eps = g.files.map(({ f, info }) => {
        counters[info.season] = (counters[info.season] || 0) + 1;
        const episode = info.episode !== null ? info.episode : counters[info.season];
        const id = makeId(f.full), pi = progressInfo(id);
        return { id, season: info.season, episode, title: info.epTitle, stream: `/api/stream/${id}`,
                 fileName: path.basename(f.full), audioCodec: audioOf(f.full), addedAt: f.addedAt, resumeMs: pi.resumeMs, durationMs: pi.dur, watched: pi.finished, updatedAt: pi.updatedAt, root: f.root, full: f.full };
      });
      eps.sort((a, b) => a.season - b.season || a.episode - b.episode);
      // continue with: the episode you were last in the middle of, else the one after the last finished one, else the first
      let cont = eps[0];
      const touched = eps.filter((e) => e.updatedAt).sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (touched) cont = touched.resumeMs > 0 || !touched.watched ? touched : (eps[eps.indexOf(touched) + 1] || touched);
      const seasons = [];
      for (const e of eps) {
        let s = seasons.find((x) => x.season === e.season);
        if (!s) { s = { season: e.season, episodes: [] }; seasons.push(s); }
        s.episodes.push({ id: e.id, season: e.season, episode: e.episode, title: e.title, stream: e.stream, fileName: e.fileName, audioCodec: e.audioCodec, resumeMs: e.resumeMs, durationMs: e.durationMs, watched: e.watched });
      }
      const ci = caseInfo(path.relative(eps[0].root, eps[0].full));
      return {
        id: it.id,
        title: (matched && m.title) || g.title,
        year: (matched && m.year) || g.year || '',
        tag: (matched && m.overview) || '',
        runtime: (matched && m.runtime) || 0,
        genres: (matched && m.genres) || [],
        overview: (matched && (m.fullOverview || m.overview)) || '', tagline: (matched && m.tagline) || '', director: (matched && m.director) || [], cast: (matched && m.cast) || [], rating: (matched && m.rating) || 0, trailer: (matched && m.trailer) || '',
        type: ci.type, badge: ci.badge,
        poster: posterUrl(it.id, matched, m),
        fileName: path.basename(path.dirname(eps[0].full)),
        addedAt: Math.max(...eps.map((e) => e.addedAt)),
        episodeCount: eps.length,
        watchedCount: eps.filter((e) => e.watched).length,
        continueId: cont.id,
        seasons,
      };
    });
    if (settings.sort === 'added') shows.sort((a, b) => b.addedAt - a.addedAt);
    else shows.sort((a, b) => collator.compare(a.title, b.title));
    return { shows, settings, pending: hasKey ? queued.size : 0, tmdb: hasKey, folders: libraryRoots('tv', catId).length, category: catId || 'tv' };
  }

  // ?cat=<category id> limits a list to one category (it must be of the right type); no ?cat = every folder of that type
  function catParam(req, kind) {
    const id = String(req.query.cat || '');
    const c = id && cats().find((x) => x.id === id);
    return c && c.type === kind ? c.id : '';
  }
  // the tabs of the app: every category that has folders (Movies and TV series are always listed)
  app.get('/api/tv/categories', (req, res) => {
    const list = cats().filter((c) => c.type !== 'music' && c.type !== 'livetv');   // music has its own API (/api/music); the TV apps do not play it yet
    const roots = list.map((c) => ({ id: c.id, name: c.name, type: c.type, folders: libraryRoots(c.type, c.id).length }));
    const tabs = roots.filter((c) => c.folders > 0 || list.find((x) => x.id === c.id).locked);
    // Share Your Library: apps that know about friends' libraries ask with ?shares=1 and get one tab per friend
    // ({ id: 'share:SC-…', type: 'share' }); older apps never see them
    if (req.query.shares === '1' && ctx.shareTabs) tabs.push(...ctx.shareTabs());
    // Live TV tabs: only for apps that can play channels (?live=1; the Windows app so far), and only once there are channels
    if (req.query.live === '1' && ctx.liveTabs) tabs.push(...ctx.liveTabs());
    res.json({ categories: tabs });
  });

  app.get('/api/tv/library', (req, res) => {
    try {
      res.json(buildLibrary(req.query.refresh === '1', catParam(req, 'movie')));
    } catch (e) {
      console.error('[TV] library failed:', e);
      res.status(500).json({ error: e.message });
    }
  });

  app.get('/api/tv/shows', (req, res) => {
    try {
      res.json(buildShows(req.query.refresh === '1', catParam(req, 'tv')));
    } catch (e) {
      console.error('[TV] shows failed:', e);
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/api/tv/refresh', pcOnly, (req, res) => {
    try { Object.keys(scanCaches).forEach((k) => delete scanCaches[k]); buildShows(true); res.json(buildLibrary(true)); } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // ─── posters ────────────────────────────────────────────────────────────────
  const posterDownloads = new Map();
  app.get('/api/tv/poster/:id', async (req, res) => {
    const id = String(req.params.id || '');
    if (!/^win-[0-9a-f]{24}$/.test(id)) return res.status(400).end();
    const own = customPoster(id);
    if (own) { res.set('Cache-Control', 'public, max-age=86400'); return res.type('jpeg').sendFile(own.file); }
    const file = path.join(POSTER_DIR, `${id}.jpg`);
    try {
      if (!fs.existsSync(file)) {
        const m = metadata[id];
        if (!m || !m.posterPath) return res.status(404).end();
        if (!posterDownloads.has(id)) {
          const job = axios.get(`${IMG}${m.posterPath}`, { responseType: 'arraybuffer', timeout: 20000 })
            .then((r) => { fs.writeFileSync(file, Buffer.from(r.data)); })
            .finally(() => posterDownloads.delete(id));
          posterDownloads.set(id, job);
        }
        await posterDownloads.get(id);
      }
      res.set('Cache-Control', 'public, max-age=86400');
      res.type('jpeg').sendFile(file);
    } catch (e) {
      console.warn(`[TV] poster ${id} unavailable:`, e.message);
      if (!res.headersSent) res.status(502).end();
    }
  });

  // ─── your own posters (Settings → Posters, this PC only) ─────────────────────
  // Every film and series, with its poster. Uploading one replaces the TMDB cover everywhere (TV apps, Strøm Web,
  // friends) until it is removed again; TMDB never changes it. Pictures are made into a JPEG of at most 1000 px wide.
  function allTitles() {
    const out = [];
    for (const c of cats()) {
      if (c.type === 'movie') for (const m of buildLibrary(false, c.id).movies) out.push({ id: m.id, title: m.title, year: m.year, kind: 'movie', category: c.name, poster: m.poster });
      else if (c.type === 'tv') for (const s of buildShows(false, c.id).shows) out.push({ id: s.id, title: s.title, year: s.year, kind: 'tv', category: c.name, poster: s.poster });
    }
    return out.map((t) => ({ ...t, custom: !!customPoster(t.id) })).sort((a, b) => String(a.title).localeCompare(String(b.title)));
  }
  const imageKind = (b) => (b.length > 12 && b[0] === 0xff && b[1] === 0xd8 ? 'jpeg' : b.length > 12 && b.readUInt32BE(0) === 0x89504e47 ? 'png'
    : b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' ? 'webp' : '');
  app.get('/api/posters', pcOnly, (req, res) => res.json({ titles: allTitles() }));
  app.post('/api/posters/:id', pcOnly, require('express').raw({ type: () => true, limit: '20mb' }), async (req, res) => {
    const id = String(req.params.id || '');
    if (!/^win-[0-9a-f]{24}$/.test(id) || !allTitles().some((t) => t.id === id)) return res.status(404).json({ error: 'No such film or series.' });
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const kind = imageKind(body);
    if (!kind) return res.status(400).json({ error: 'Choose a JPEG, PNG or WebP picture.' });
    const upload = path.join(CUSTOM_DIR, `${id}.upload.${kind}`), tmp = path.join(CUSTOM_DIR, `${id}.new.jpg`), dest = path.join(CUSTOM_DIR, `${id}.jpg`);
    try {
      fs.writeFileSync(upload, body);
      const ff = await liveTranscoder.findFfmpeg();
      let made = false;
      if (ff) {
        made = await new Promise((resolve) => require('child_process').execFile(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-i', upload,
          '-vf', "scale='min(1000,iw)':-2", '-frames:v', '1', '-update', '1', '-q:v', '3', tmp], { windowsHide: true, timeout: 30000 }, (err) => resolve(!err && fs.existsSync(tmp))));
      }
      if (!made) {
        if (kind !== 'jpeg') return res.status(400).json({ error: 'That picture could not be read (FFmpeg is needed for PNG and WebP).' });
        fs.copyFileSync(upload, tmp);
      }
      fs.renameSync(tmp, dest);
      console.log(`[TV] own poster saved for ${titleOf(id) || id}`);
      const own = customPoster(id);
      res.json({ ok: true, poster: `/api/tv/poster/${id}?c=${own ? own.v : Date.now()}` });
    } catch (e) {
      res.status(500).json({ error: `The poster could not be saved: ${e.message}` });
    } finally {
      try { fs.unlinkSync(upload); } catch {}
      try { fs.unlinkSync(tmp); } catch {}
    }
  });
  app.delete('/api/posters/:id', pcOnly, (req, res) => {
    const id = String(req.params.id || '');
    if (!/^win-[0-9a-f]{24}$/.test(id)) return res.status(400).end();
    try { fs.unlinkSync(path.join(CUSTOM_DIR, `${id}.jpg`)); } catch { /* there was none */ }
    const m = metadata[id];
    res.json({ ok: true, poster: m && m.posterPath ? `/api/tv/poster/${id}` : '' });
  });

  // ─── audio / subtitle tracks ─────────────────────────────────────────────────
  function fileById(id) {
    if (!/^win-[0-9a-f]{24}$/.test(id)) return null;
    for (const c of cats()) for (const f of scanLibrary(false, c.type, c.id)) if (makeId(f.full) === id) return f.full;
    return null;
  }
  app.get('/api/tv/tracks/:id', async (req, res) => {
    const id = String(req.params.id || '');
    const file = fileById(id);
    if (!file) return res.status(404).json({ error: 'unknown film' });
    try {
      const emb = await tracks.readEmbedded(file);
      const ext = tracks.findExternalSubs(file).map((x) => ({ n: x.n, label: x.label, lang: x.lang, langName: x.langName, codec: x.codec, forced: x.forced, mime: x.mime, url: `/api/tv/subtitle/${id}/${x.n}` }));
      res.json({ audio: emb.audio, subs: emb.subs, external: ext });
    } catch (e) {
      console.warn('[TV] could not read tracks:', e.message);
      res.json({ audio: [], subs: [], external: [] });
    }
  });
  app.get('/api/tv/subtitle/:id/:n', (req, res) => {
    const file = fileById(String(req.params.id || ''));
    const item = file && tracks.findExternalSubs(file).find((x) => x.n === Number(req.params.n));
    if (!item) return res.status(404).end();
    res.set('Content-Type', item.mime + '; charset=utf-8').set('Cache-Control', 'no-store');
    res.sendFile(item.full);
  });


  // ─── live audio-only transcoding (video packet-copy + HLS) ──────────────────
  // The old whole-film MKV conversion API is intentionally retired.
  // temporary files (film pieces, thumbnails, subtitles) go to the folder chosen under Settings → Storage
  const tempBase = ctx.tempDir || ctx.baseDir;
  const liveTranscoder = require('./live-transcode.cjs')({ baseDir: tempBase, getConfig });
  process.once('exit', () => liveTranscoder.close());
  app.get('/api/tv/live/info', async (req, res) => res.json({ ffmpeg: !!(await liveTranscoder.findFfmpeg()), maxSessions: 3, mode: 'hls-audio-only' }));
  // Strøm Web (and later friends): copy the picture or convert it, following the owner's quality setting
  const quality = require('./stream-quality.cjs');
  // burnSub: a picture subtitle track to draw into the picture (only when the owner allows it: Playback → Picture subtitles)
  /** Remote quality, made smaller when this viewer's share of the upload limit (capBps) is lower */
  function qualityFor(capBps = 0) {
    const q = quality.qualityOf(getConfig());
    if (!(capBps > 0 && capBps < q.bps)) return q;
    const bps = Math.max(1.5e6, Math.round(capBps));
    return { ...q, bps, height: Math.min(q.height || 2160, bps < 4e6 ? 720 : bps < 9e6 ? 1080 : 2160), shared: true };
  }
  // capBps: the share of the upload limit this viewer may use (0 = no limit); lower than Remote quality -> a smaller picture
  async function browserPlan(file, hevc, burnSub, capBps = 0) {
    const ff = await liveTranscoder.findFfmpeg();
    if (!ff) return { error: 'FFmpeg not found' };
    let burn = null;
    if (Number.isInteger(burnSub) && burnSub >= 0 && burnSub <= 60 && getConfig().webPictureSubs !== 'off') {
      const t = await tracks.readEmbedded(file);
      const sub = t.subs.find((x) => x.index === burnSub);
      if (sub && sub.image) burn = { n: burnSub };
    }
    const q = qualityFor(capBps);
    const shared = q.shared;
    const plan = quality.decide(await quality.probeVideo(ff, file), q, { hevc }, { burn });
    if (shared && plan.video === 'encode') plan.why += ' · lower, the upload is shared';
    if (plan.video === 'encode') await withEncoder(ff, plan);
    return plan;
  }
  /** picks the encoder and colour filters for a picture that is converted (and says which in plan.why) */
  async function withEncoder(ff, plan) {
    const [enc, zscale, placebo] = await Promise.all([quality.detectEncoder(ff), quality.hasZscale(ff), plan.dv5 ? quality.hasPlacebo(ff) : false]);
    plan.encoder = enc; plan.zscale = zscale; plan.placebo = placebo;
    plan.why += ` · ${enc.name === 'libx264' ? 'processor' : enc.label}`;
    if (plan.dv5 && !placebo) plan.why += ' (colours may look wrong: Dolby Vision profile 5 needs a graphics card with Vulkan)';
    else if (plan.hdr && !zscale && !plan.dv5) plan.why += ' (colours may look pale: this FFmpeg cannot map HDR)';
    return plan;
  }
  // Our own TVs normally get the picture copied as it is (only the sound is converted). Two exceptions, asked for by the
  // TV app (body.dv):
  //  - 'lg':  an LG TV and a Dolby Vision profile 5 / 8 film: copied into pieces marked as Dolby Vision, so the TV turns
  //           (profile 7, 4K Blu-ray: made into 8.1 while it plays, see dv-convert.cjs)
  //           Dolby Vision on (Settings → TV apps → Dolby Vision on LG; work in progress). The LG app falls back to the
  //           original file by itself if the TV cannot play it.
  //  - 'sdr': a TV without Dolby Vision (Samsung) and a profile 5 film, which has no normal HDR picture inside and would
  //           show green / purple colours: converted to normal colours (libplacebo on the graphics card).
  // Returns the picture part for live-transcode.cjs, or null (copied as before).
  async function tvVideo(file, dvMode) {
    if (dvMode !== 'lg' && dvMode !== 'sdr') return null;
    const ff = await liveTranscoder.findFfmpeg();
    if (!ff) return null;
    const probe = await quality.probeVideo(ff, file);
    if (dvMode === 'lg') {
      if (getSettings().dolbyVision === 'off') return null;
      if (quality.dvCopyable(probe)) return quality.dvCopyVideo(probe);
      // profile 7 → 8.1 with dovi_tool (without it the film plays as HDR10, as before)
      if (quality.dvConvertible(probe) && await liveTranscoder.findDoviTool()) return quality.dvConvertVideo(probe);
      return null;
    }
    if (probe.dovi !== 5) return null;
    const enc = await quality.detectEncoder(ff);
    // the processor cannot convert 4K in real time: 1080p then
    const plan = await withEncoder(ff, quality.decide(probe, { bps: 0, height: enc.name === 'libx264' ? 1080 : 0 }, { hevc: false }));
    return { args: quality.videoArgs(plan, plan.encoder, plan.zscale), inputArgs: quality.inputArgs(plan), map: quality.videoMap(plan), segment: plan.segment,
      why: 'Dolby Vision profile 5 to normal colours · ' + plan.why, key: ['sdr', plan.height, plan.bps, plan.encoder.name, plan.placebo ? 'p' : 'z'].join('/') };
  }
  // Share Your Library: a friend's TV plays our films through their Strøm server. The picture follows Remote quality
  // (copied when it fits, else converted); the sound is Dolby Digital, as for our own TVs. Each session remembers which
  // friend started it and for which film, so nobody else can use, seek or stop it.
  const friendSessions = new Map();   // sessionId -> { peer, mediaId, burn }
  const friendOf = (req) => (ctx.friendOf ? ctx.friendOf(req) : '');
  const capOf = (req) => (ctx.awayCapBps ? ctx.awayCapBps(req) : 0);
  async function friendVideo(file, burnSub, capBps = 0) {
    const plan = await browserPlan(file, true, burnSub, capBps);
    if (plan.error) throw new Error(plan.error);
    // TVs play a copied picture (also HEVC) best in plain MPEG-TS pieces
    if (plan.video === 'copy') return { args: ['-c:v', 'copy'], segment: 'ts', key: 'copy', why: plan.why };
    return { args: quality.videoArgs(plan, plan.encoder, plan.zscale), inputArgs: quality.inputArgs(plan), map: quality.videoMap(plan), segment: plan.segment, why: plan.why,
      key: ['friend', plan.video, plan.segment, plan.height, plan.bps, plan.encoder ? plan.encoder.name : '', plan.burn ? 's' + plan.burn.n : ''].join('/') };
  }
  function rememberFriendSession(status, entry) {
    for (const sid of [...friendSessions.keys()]) if (!liveTranscoder.get(sid)) friendSessions.delete(sid);
    if (status && status.sessionId) friendSessions.set(status.sessionId, entry);
  }

  app.get('/api/tv/live/plan/:id', async (req, res) => {
    const file = fileById(String(req.params.id || ''));
    if (!file) return res.status(404).json({ error: 'unknown film' });
    const sub = req.query.sub !== undefined ? Number(req.query.sub) : undefined;
    const plan = await browserPlan(file, req.query.hevc === '1', sub, capOf(req));
    const subsPrefs = { preferred: getSettings().preferredSubtitle, picture: getConfig().webPictureSubs === 'off' ? 'off' : 'burn' };
    if (plan.error) return res.json({ direct: false, error: plan.error, subs: subsPrefs });
    res.json({ direct: plan.direct, video: plan.video, why: plan.why, height: plan.height, bps: plan.bps, burn: !!plan.burn, subs: subsPrefs });
  });

  app.post('/api/tv/live/:id/start', async (req, res) => {
    const id = String(req.params.id || '');
    const file = fileById(id);
    if (!file) return res.status(404).json({ state: 'error', error: 'unknown film' });
    const body = req.body || {};
    const track = Number(body.audioTrack);
    const startAt = Number(body.startAt || 0);
    if (!Number.isInteger(track) || track < 0 || track > 40) return res.status(400).json({ state: 'error', error: 'bad audio track' });
    if (!Number.isFinite(startAt) || startAt < 0) return res.status(400).json({ state: 'error', error: 'bad start position' });
    // from outside the home (Strøm Web, a friend): the limits in Settings → Watching
    const away = ctx.awayOf ? ctx.awayOf(req) : null;
    let play = null;
    if (away && ctx.activity) {
      const a = ctx.activity.admit(away, id, { kind: 'live', title: titleOf(id), ownerName: ctx.ownerName ? ctx.ownerName() : 'This Strøm server' });
      if (!a.ok) return res.status(429).json({ state: 'error', error: a.error });
      for (const r of a.replaced) if (r.sessionId) liveTranscoder.stop(r.sessionId, 'the same browser started another film');
      play = a.play;
    }
    const started = (status) => { if (play) ctx.activity.attach(play.id, status.sessionId, status.video || ''); return status; };
    try {
      const t = await tracks.readEmbedded(file);
      const a = t.audio.find(x => x.index === track);
      if (!a) return res.status(400).json({ state: 'error', error: 'audio track not found' });
      const peer = friendOf(req);
      if (peer) {
        const burn = Number.isInteger(body.burnSub) ? body.burnSub : undefined;
        // the TV players restart a session further on when the viewer seeks far: only the friend's own session can be replaced
        const old = body.replaceSessionId && (friendSessions.get(String(body.replaceSessionId)) || {}).peer === peer ? String(body.replaceSessionId) : undefined;
        const status = started(await liveTranscoder.start({ file, audioTrack: track, audioCodec: a.codec, startAt, channels: a.channels, profile: 'tv', video: await friendVideo(file, burn, capOf(req)), replaceSessionId: old, away: true }));
        if (old) friendSessions.delete(old);
        rememberFriendSession(status, { peer, mediaId: id, burn });
        return res.status(202).json(status);
      }
      const profile = body.profile === 'browser' ? 'browser' : 'tv';
      const dvMode = profile === 'tv' && (body.dv === 'lg' || body.dv === 'sdr') ? body.dv : '';
      let video = dvMode ? await tvVideo(file, dvMode) : null;
      if (profile === 'browser') {
        const plan = await browserPlan(file, body.hevc === true, Number.isInteger(body.burnSub) ? body.burnSub : undefined, capOf(req));
        if (plan.error) return res.status(500).json({ state: 'error', error: plan.error });
        video = { args: quality.videoArgs(plan, plan.encoder, plan.zscale), inputArgs: quality.inputArgs(plan), map: quality.videoMap(plan), segment: plan.segment, why: plan.why,
          key: [plan.video, plan.segment, plan.height, plan.bps, plan.encoder ? plan.encoder.name : '', plan.burn ? 's' + plan.burn.n : ''].join('/') };
      }
      const status = started(await liveTranscoder.start({ file, audioTrack: track, audioCodec: a.codec, startAt, channels: a.channels, replaceSessionId: body.replaceSessionId, profile, video, away: !!away, dvMode }));
      res.status(202).json(status);
    } catch (e) { res.status(500).json({ state: 'error', error: e.message }); }
  });
  app.get('/api/tv/live/:sessionId/status', (req, res) => {
    const status = liveTranscoder.get(String(req.params.sessionId || ''));
    if (!status) return res.status(404).json({ error: 'session not found' });
    res.json(status);
  });
  app.post('/api/tv/live/:sessionId/seek', async (req, res) => {
    const current = liveTranscoder.get(String(req.params.sessionId || ''));
    if (!current) return res.status(404).json({ error: 'session not found' });
    const old = String(req.params.sessionId || '');
    const session = req.body || {};
    const startAt = Number(session.startAt);
    if (!Number.isFinite(startAt) || startAt < 0) return res.status(400).json({ error: 'bad seek position' });
    // Re-resolve the media through the library ID rather than trusting a client path.
    const mediaId = String(session.mediaId || '');
    const file = fileById(mediaId);
    if (!file) return res.status(400).json({ error: 'mediaId required' });
    try {
      const a = (await tracks.readEmbedded(file)).audio.find(x => x.index === current.audioTrack);
      if (!a) return res.status(400).json({ error: 'audio track not found' });
      const friend = friendSessions.get(old);
      if (friend) {
        if (friendOf(req) !== friend.peer || mediaId !== friend.mediaId) return res.status(403).json({ error: 'not your session' });
        const status = await liveTranscoder.start({ file, audioTrack: current.audioTrack, audioCodec: a.codec, startAt, channels: a.channels, replaceSessionId: old, profile: 'tv', video: await friendVideo(file, friend.burn, capOf(req)), away: true });
        if (ctx.activity) ctx.activity.renameSession(old, status.sessionId, status.video);
        friendSessions.delete(old);
        rememberFriendSession(status, friend);
        return res.status(202).json(status);
      }
      const dvMode = current.profile === 'tv' ? liveTranscoder.dvModeOf(old) : '';
      let video = dvMode ? await tvVideo(file, dvMode) : null;
      if (current.profile === 'browser') {
        const plan = await browserPlan(file, session.hevc === true, undefined, capOf(req));
        if (!plan.error) video = { args: quality.videoArgs(plan, plan.encoder, plan.zscale), inputArgs: quality.inputArgs(plan), segment: plan.segment, why: plan.why, key: [plan.video, plan.segment, plan.height, plan.bps, plan.encoder ? plan.encoder.name : ''].join('/') };
      }
      const status = await liveTranscoder.start({ file, audioTrack: current.audioTrack, audioCodec: a.codec, startAt, channels: a.channels, replaceSessionId: old, profile: current.profile, video, away: !!current.away, dvMode });
      if (ctx.activity) ctx.activity.renameSession(old, status.sessionId, status.video);
      res.status(202).json(status);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.get('/api/tv/live/:sessionId/:asset', (req, res) => {
    const id = String(req.params.sessionId || ''), asset = String(req.params.asset || '');
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (asset === 'master.m3u8') {
      const text = liveTranscoder.masterText(id);
      if (text === null) return res.status(404).end();
      return res.set('Content-Type', 'application/vnd.apple.mpegurl').send(text);
    }
    if (asset === 'index.m3u8') {
      const text = liveTranscoder.playlistText(id);
      if (text === null) return res.status(404).end();
      return res.set('Content-Type', 'application/vnd.apple.mpegurl').send(text);
    }
    const f = liveTranscoder.fileFor(id, asset);
    if (!f) return res.status(404).end();
    res.set('Content-Type', asset.endsWith('.m4s') ? 'video/iso.segment' : asset === 'init.mp4' ? 'video/mp4' : 'video/mp2t').sendFile(f);
  });
  app.delete('/api/tv/live/:sessionId', (req, res) => {
    const why = String((req.query && req.query.reason) || 'client DELETE').slice(0, 60);
    liveTranscoder.stop(String(req.params.sessionId || ''), `${why} from ${req.ip}`);
    friendSessions.delete(String(req.params.sessionId || ''));
    if (ctx.activity) ctx.activity.end(String(req.params.sessionId || ''));
    res.json({ ok: true });
  });

  // ─── embedded text subtitles as WebVTT (for LG webOS, which cannot read subtitles inside an .mkv) ───
  // GET /api/tv/embedded-sub/:id/:n[?from=s&dur=s]  – n = the `index` of an entry in `subs` from /api/tv/tracks/:id
  // (text subtitles only). Without ?from the first request for a big film can take minutes (ffmpeg reads the whole
  // file); the result is cached. With ?from only a few minutes are read, see embeddedsub.cjs.
  const subExtractor = require('./embeddedsub.cjs')({ baseDir: tempBase, ffmpegPath: liveTranscoder.findFfmpeg });
  app.get('/api/tv/embedded-sub/:id/:n', async (req, res) => {
    const id = String(req.params.id || '');
    const file = fileById(id);
    if (!file) return res.status(404).json({ error: 'unknown film' });
    const n = Number(req.params.n);
    if (!Number.isInteger(n) || n < 0 || n > 60) return res.status(400).json({ error: 'bad track' });
    try {
      const t = await tracks.readEmbedded(file);
      const sub = t.subs.find((x) => x.index === n);
      if (!sub) return res.status(404).json({ error: 'no such subtitle track' });
      if (sub.image) return res.status(415).json({ error: 'picture subtitles cannot be shown as text' });
      res.set('Content-Type', 'text/vtt; charset=utf-8').set('Cache-Control', 'no-store')
        .set('Access-Control-Expose-Headers', 'X-Sub-Complete, X-Sub-From, X-Sub-To');
      // ?from=<s>&dur=<s>: only that part of the film (fast); the whole track is then extracted in the background.
      // When the whole track is already on disk it is sent instead, marked X-Sub-Complete: 1.
      if (req.query.from !== undefined && !subExtractor.cachedPath({ id, file, n })) {
        const part = await subExtractor.chunk({ file, n, from: Number(req.query.from), dur: Number(req.query.dur) });
        subExtractor.warm({ id, file, n });
        res.set('X-Sub-From', String(part.from)).set('X-Sub-To', String(part.to)).send(part.text);
        return;
      }
      const vtt = await subExtractor.get({ id, file, n });
      res.set('X-Sub-Complete', '1');
      res.sendFile(vtt);
    } catch (e) {
      console.warn('[TV] could not extract subtitle:', e.message);
      if (!res.headersSent) res.status(500).json({ error: e.message });
    }
  });

  // ─── technical info for the player's Info panel (codec, bitrate, HDR, audio formats) ───
  // GET /api/tv/mediainfo/:id   (header-only read with ffmpeg -i, cached)
  const mediaInfo = require('./mediainfo.cjs');
  app.get('/api/tv/mediainfo/:id', async (req, res) => {
    const file = fileById(String(req.params.id || ''));
    if (!file) return res.status(404).json({ error: 'unknown film' });
    try {
      const info = await mediaInfo.get(file, liveTranscoder.findFfmpeg);
      if (!info) return res.status(503).json({ error: 'ffmpeg not found' });
      res.set('Cache-Control', 'no-store').json(info);
    } catch (e) {
      console.warn('[TV] could not read media info:', e.message);
      res.status(500).json({ error: e.message });
    }
  });

  // ─── seek preview thumbnails (trick play) ────────────────────────────────────
  // JSON: { state, interval, tileW, tileH, cols, rows, count, sheets, ready, done }  – 202 while nothing is ready yet
  // JPG:  /api/tv/trickplay/:id/:n.jpg  – sheet n holds cols*rows tiles, left-to-right, top-to-bottom
  const trickplay = require('./trickplay.cjs')({ baseDir: tempBase, ffmpegPath: liveTranscoder.findFfmpeg, getEnabled: () => getSettings().trickplay !== 'off' });
  app.get('/api/tv/trickplay/:id', (req, res) => {
    const id = String(req.params.id || '');
    if (getSettings().trickplay === 'off') return res.status(404).json({ state: 'off' });   // previews switched off: the TV shows none
    const file = fileById(id);
    if (!file) return res.status(404).json({ state: 'none' });
    trickplay.prioritize(id, file);      // opening a film puts it first in line
    const info = trickplay.info(id);
    res.set('Cache-Control', 'no-store');
    if (info.state === 'error' || info.state === 'none') return res.status(404).json(info);
    res.status(info.ready ? 200 : 202).json(info);
  });
  app.get('/api/tv/trickplay/:id/:n.jpg', (req, res) => {
    const id = String(req.params.id || '');
    if (getSettings().trickplay === 'off') return res.status(404).end();
    if (!/^win-[0-9a-f]{24}$/.test(id)) return res.status(404).end();
    const f = trickplay.sheetPath(id, Number(req.params.n));
    if (!f) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=3600');
    res.sendFile(f);
  });

  // ─── progress ───────────────────────────────────────────────────────────────
  // the TV app's debug overlay (gear menu) posts its event log here so it shows up in this console
  app.post('/api/tv/debug', (req, res) => {
    const lines = Array.isArray(req.body && req.body.lines) ? req.body.lines.slice(0, 60) : [];
    for (const l of lines) console.log('[TV debug] ' + String(l).slice(0, 300));
    try {   // also keep them in a file: data/tv-debug.log (cut down to the newest part when it gets big)
      const f = path.join(DATA_DIR, 'tv-debug.log');
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.appendFileSync(f, lines.map((l) => String(l).slice(0, 300) + '\n').join(''));
      if (fs.statSync(f).size > 512 * 1024) fs.writeFileSync(f, fs.readFileSync(f, 'utf8').slice(-256 * 1024));
    } catch { /* logging must never break the server */ }
    res.json({ ok: true });
  });

  app.post('/api/tv/progress', (req, res) => {
    const { id, positionMs, durationMs } = req.body || {};
    if (!/^win-[0-9a-f]{24}$/.test(String(id || ''))) return res.status(400).json({ ok: false, error: 'bad id' });
    const pos = Number(positionMs), dur = Number(durationMs);
    if (!Number.isFinite(pos) || pos < 0) return res.status(400).json({ ok: false, error: 'bad position' });
    progress[id] = {
      positionMs: Math.round(pos),
      durationMs: Number.isFinite(dur) && dur > 0 ? Math.round(dur) : ((progress[id] && progress[id].durationMs) || 0),
      updatedAt: Date.now(),
    };
    saveProgressSoon();
    res.json({ ok: true });
  });

  // ─── settings ───────────────────────────────────────────────────────────────
  app.get('/api/tv/settings', (req, res) => res.json(getSettings()));
  app.post('/api/tv/settings', pcOnly, (req, res) => {
    const cfg = getConfig();
    const before = getSettings();
    const body = req.body || {};
    cfg.tv = { ...(cfg.tv || {}), ...body };
    const clean = getSettings();
    // a value that is not one of the choices keeps the old one (instead of falling back to the default)
    for (const k of Object.keys(body)) {
      if (k in SETTINGS_DEFAULTS && clean[k] === SETTINGS_DEFAULTS[k] && String(body[k]) !== String(SETTINGS_DEFAULTS[k])) clean[k] = before[k];
    }
    cfg.tv = clean;
    saveConfig();
    res.json(clean);
  });

  console.log('[Strøm] TV API ready (/api/tv/library, /api/tv/shows, /api/tv/poster/:id, /api/tv/progress, /api/tv/settings)');
  /** for the setup page: what converts the picture on this PC */
  async function encoderInfo() {
    const ff = await liveTranscoder.findFfmpeg();
    if (!ff) return 'FFmpeg not found – put ffmpeg.exe next to Strøm to convert films';
    return (await quality.detectEncoder(ff)).label;
  }
  /** for the settings page: 'own', 'cloud' or 'none' */
  const tmdbInfo = () => (tmdbSource() || { kind: 'none' }).kind;

  /** one category's lists, for what friends see (share-catalog.cjs) */
  const library = (catId) => buildLibrary(false, catId);
  const shows = (catId) => buildShows(false, catId);

  // how each film reaches someone outside: Direct, Sound converted or Picture converted (delivery.cjs)
  delivery = require('./delivery.cjs').createDelivery({ baseDir, findFfmpeg: liveTranscoder.findFfmpeg, quality, tracks });
  const deliveryOf = (id, client, capBps = 0, hevc = false) => { const f = fileById(id); return f ? delivery.verdict(f, { client, hevc, q: qualityFor(capBps) }) : null; };
  // Strøm Web: the verdict for every film and episode, for the badges on the cards (ids still being read are left out)
  app.get('/api/tv/delivery', (req, res) => {
    const hevc = req.query.hevc === '1', cap = capOf(req), items = {};
    for (const c of cats()) {
      if (c.type === 'music' || c.type === 'livetv') continue;
      const ids = c.type === 'tv' ? (buildShows(false, c.id).shows || []).flatMap((sh) => (sh.seasons || []).flatMap((se) => (se.episodes || []).map((e) => e.id))) : (buildLibrary(false, c.id).movies || []).map((m) => m.id);
      for (const id of ids) { const v = deliveryOf(id, 'web', cap, hevc); if (v) items[id] = v; }
    }
    res.json({ items, reading: delivery.waiting() });
  });
  /** a film's or an episode's name, for "Watching now" */
  function titleOf(id) {
    try {
      for (const c of cats()) {
        if (c.type === 'music' || c.type === 'livetv') continue;
        if (c.type === 'tv') {
          for (const sh of buildShows(false, c.id).shows || []) for (const se of sh.seasons || []) for (const e of se.episodes || []) if (e.id === id) return `${sh.title} · S${se.season}E${e.episode}`;
        } else { const m = (buildLibrary(false, c.id).movies || []).find((x) => x.id === id); if (m) return m.title + (m.year ? ` (${m.year})` : ''); }
      }
    } catch { /* unknown */ }
    return '';
  }
  /** Share Your Library: which friend started a live session ('' for our own) */
  const sessionPeer = (sid) => (friendSessions.get(String(sid)) || {}).peer || '';
  /** how far this server's viewers got in a film (also a friend's film, by its id) */
  const progressOf = (id) => { const p = progressInfo(id); return { resumeMs: p.resumeMs, durationMs: p.dur, watched: p.finished, updatedAt: p.updatedAt }; };

  // ─── Look for new films: the folders are read now and then in the background ─────────────────────────────
  // Only the folder listings are read (names, sizes, dates), never the films themselves. Building the lists again
  // starts the same background work as opening the shelf: covers and movie info (TMDB), the film info that decides
  // Direct / Converted (delivery.cjs) and the seek previews. So a new film is ready before anyone opens the shelf.
  // config.libraryCheck: 'off' | '15m' | '1h' (default) | '6h'. A timer looks every minute whether a check is due,
  // so a changed setting works at once. The first check runs a minute after start and only learns what is there.
  const CHECK_EVERY = { off: 0, '15m': 15 * 60e3, '1h': 60 * 60e3, '6h': 6 * 60 * 60e3 };
  const timers = ctx.timers || { setInterval, clearInterval };
  const now = ctx.now || Date.now;
  const checkSetting = () => { const v = getConfig().libraryCheck; return Object.prototype.hasOwnProperty.call(CHECK_EVERY, v) ? v : '1h'; };
  let known = null;          // id -> name, from the last check (null before the first)
  let lastCheck = { at: 0, added: [], removed: 0, total: 0, first: false, error: '' };
  let checking = false;
  const startedAt = now();

  /** every film and episode in the folders now: id -> "Title (year)" / "Show · S1E2" */
  function listEverything() {
    Object.keys(scanCaches).forEach((k) => delete scanCaches[k]);    // read the folders again
    const all = new Map();
    for (const c of cats()) {
      if (c.type === 'movie') for (const m of buildLibrary(true, c.id).movies || []) all.set(m.id, m.title + (m.year ? ` (${m.year})` : ''));
      else if (c.type === 'tv') {
        for (const sh of buildShows(true, c.id).shows || []) for (const se of sh.seasons || []) for (const e of se.episodes || []) all.set(e.id, `${sh.title} · S${se.season}E${e.episode}`);
      }
    }
    return all;
  }

  /** look now: what came and what went since the last check */
  function checkLibrary() {
    if (checking) return lastCheck;
    checking = true;
    try {
      const all = listEverything();
      const added = known ? [...all].filter(([id]) => !known.has(id)).map(([, name]) => name) : [];
      const removed = known ? [...known.keys()].filter((id) => !all.has(id)).length : 0;
      const first = !known;
      known = all;
      lastCheck = { at: now(), added, removed, total: all.size, first, error: '' };
      if (added.length) console.log(`[Strøm] Library: ${added.length} new ${added.length === 1 ? 'title' : 'titles'} found: ${added.slice(0, 10).join(', ')}${added.length > 10 ? ', …' : ''}`);
      if (removed) console.log(`[Strøm] Library: ${removed} ${removed === 1 ? 'title is' : 'titles are'} gone from the folders`);
    } catch (e) {
      lastCheck = { ...lastCheck, at: now(), error: e.message };
      console.warn('[Strøm] Library check failed:', e.message);
    } finally { checking = false; }
    return lastCheck;
  }

  function checkTick() {
    const every = CHECK_EVERY[checkSetting()];
    if (!every) return;
    const since = lastCheck.at || startedAt;
    if (now() - since >= (lastCheck.at ? every : 60e3)) checkLibrary();
  }
  const checkTimer = ctx.libraryCheck === false ? null : timers.setInterval(checkTick, 60e3);
  if (checkTimer && checkTimer.unref) checkTimer.unref();

  /** for the settings page */
  const libraryCheckStatus = () => {
    const every = CHECK_EVERY[checkSetting()];
    return { every: checkSetting(), lastAt: lastCheck.at, added: lastCheck.added.length, addedNames: lastCheck.added.slice(0, 10), removed: lastCheck.removed, total: lastCheck.total, first: lastCheck.first, error: lastCheck.error,
      nextAt: every ? (lastCheck.at ? lastCheck.at + every : startedAt + 60e3) : 0 };
  };
  const stopLibraryCheck = () => { if (checkTimer) timers.clearInterval(checkTimer); };

  return { parseReleaseName, searchAttempts, releaseNameFor, makeId, fileById, encoderInfo, tmdbInfo, library, shows, sessionPeer, progressOf, findFfmpeg: liveTranscoder.findFfmpeg, titleOf, stopLive: (sid, why) => liveTranscoder.stop(sid, why), isLive: (sid) => !!liveTranscoder.get(sid), deliveryOf,
    checkLibrary, checkTick, libraryCheckStatus, stopLibraryCheck, LIBRARY_CHECK: Object.keys(CHECK_EVERY), liveSessionIds: () => liveTranscoder.activeIds() };
};
module.exports.parseReleaseName = parseReleaseName;
module.exports.searchAttempts = searchAttempts;
module.exports.releaseNameFor = releaseNameFor;
module.exports.caseInfo = caseInfo;
module.exports.parseEpisode = parseEpisode;
