// Music: your own albums (ripped CDs and other audio files) as a library of their own.
//
// A category of the type "music" holds folders of audio files. The server reads each file's tags (artist, album, title,
// track number, year) with FFmpeg once and keeps them in music-index.json, so only new or changed files are read again.
// Files are grouped into albums (album artist + album name, or the folder when a file has no album tag).
//
// Album covers, in this order: a picture in the album's folder (cover.jpg, folder.jpg, front.jpg …); the cover inside the
// audio file; otherwise Cover Art Archive (MusicBrainz, free and without a key), looked up slowly in the background
// (MusicBrainz asks for at most one request a second) and remembered, also when nothing was found.
//
// Playback: the original file (FLAC plays in every modern browser), or a smaller AAC copy made once on request
// ("data saver"), kept in music-aac/. Music is for this home and its own browsers only: friends never get it.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const AUDIO = { '.flac': 'audio/flac', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.aiff': 'audio/aiff', '.aif': 'audio/aiff', '.wma': 'audio/x-ms-wma' };
const LOSSLESS = new Set(['flac', 'alac', 'pcm_s16le', 'pcm_s24le', 'pcm_s16be', 'pcm_s24be', 'pcm_s32le', 'wavpack', 'ape']);
const COVER_NAMES = ['cover', 'folder', 'front', 'album', 'albumart', 'albumartsmall'];
const IMG = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const UA = 'Strom/1.0 ( https://github.com/StromCinema/StromCinema )';
const MB_GAP_MS = 1100;                       // MusicBrainz: at most one request a second
const MISS_RETRY_MS = 14 * 24 * 3600 * 1000;  // a cover that was not found is looked for again after two weeks

const hash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 24);
const trackId = (file) => 'mus-' + hash(file);
const albumId = (catId, key) => 'alb-' + hash(catId + '\n' + key);

/** FFmpeg's description of a file ("ffmpeg -i file") -> tags, length and codec */
function parseInfo(text) {
  const out = { tags: {}, durationSec: 0, codec: '', hasPicture: false, sampleRate: 0, bits: 0 };
  const lines = String(text).split(/\r?\n/);
  let inMeta = false;
  for (const line of lines) {
    if (/^ {2}Metadata:/.test(line)) { inMeta = true; continue; }
    if (inMeta) {
      const m = /^ {4}([^:]+?)\s*:\s?(.*)$/.exec(line);
      if (m && !/^ {5}/.test(line)) { const k = m[1].trim().toLowerCase(); if (!(k in out.tags)) out.tags[k] = m[2].trim(); continue; }
      inMeta = false;
    }
    const d = /^ {2}Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
    if (d) out.durationSec = +d[1] * 3600 + +d[2] * 60 + parseFloat(d[3]);
    const a = /Stream #0:\d+.*?: Audio: ([a-z0-9_]+)(?:[^,]*)?,\s*(\d+) Hz(?:,[^,]*,\s*([a-z0-9]+))?/.exec(line);
    if (a && !out.codec) { out.codec = a[1]; out.sampleRate = +a[2]; const b = /s(16|24|32)/.exec(a[3] || ''); if (b) out.bits = +b[1]; }
    if (/Stream #0:\d+.*Video:.*\(attached pic\)/.test(line)) out.hasPicture = true;
  }
  return out;
}

const num = (v) => { const n = parseInt(String(v || '').split('/')[0], 10); return Number.isFinite(n) && n > 0 ? n : 0; };
const yearOf = (v) => { const m = /(\d{4})/.exec(String(v || '')); return m ? m[1] : ''; };

/** one file's details for the library, from FFmpeg's description and the file's place */
function trackFrom(file, info) {
  const t = info.tags;
  const base = path.basename(file, path.extname(file));
  const m = /^(?:(\d{1,2})[-. ]+)?(?:(\d{1,3})[ ._-]+)?(.+)$/.exec(base);   // "01 - Title", "1-03 Title"
  const albumArtist = t.album_artist || t.albumartist || t['album artist'] || '';
  return {
    file,
    title: t.title || (m ? m[3] : base).replace(/_/g, ' ').trim(),
    artist: t.artist || albumArtist || '',
    albumArtist,
    album: t.album || '',
    track: num(t.track) || (m && m[2] ? num(m[2]) : m && m[1] && !m[2] ? num(m[1]) : 0),
    disc: num(t.disc || t.discnumber),
    year: yearOf(t.date || t.year || t.originaldate),
    genre: t.genre || '',
    durationSec: Math.round(info.durationSec || 0),
    codec: info.codec,
    lossless: LOSSLESS.has(info.codec),
    sampleRate: info.sampleRate,
    bits: info.bits,
    hasPicture: info.hasPicture,
  };
}

/** files grouped into albums: [{ id, title, artist, year, tracks: [...] }], newest additions do not matter: sorted by artist, year */
function groupAlbums(catId, tracks) {
  const groups = new Map();
  for (const t of tracks) {
    const folder = path.dirname(t.file);
    const artist = t.albumArtist || t.artist || '';
    // no album tag: the folder is the album (and its name, without "Artist - " in front, the title)
    const title = t.album || path.basename(folder).replace(/^.*? - /, '');
    const key = (t.album ? (artist || '?').toLowerCase() + '\n' + t.album.toLowerCase() : 'folder:' + folder.toLowerCase());
    if (!groups.has(key)) groups.set(key, { id: albumId(catId, key), title, artist, year: '', folder, tracks: [], artists: new Set() });
    const g = groups.get(key);
    g.tracks.push(t);
    if (t.artist) g.artists.add(t.artist);
    if (t.year && (!g.year || t.year < g.year)) g.year = t.year;
  }
  const out = [];
  for (const g of groups.values()) {
    g.tracks.sort((a, b) => (a.disc || 1) - (b.disc || 1) || (a.track || 999) - (b.track || 999) || a.file.localeCompare(b.file));
    if (!g.artist) g.artist = g.artists.size === 1 ? [...g.artists][0] : g.artists.size > 1 ? 'Various artists' : 'Unknown artist';
    delete g.artists;
    out.push(g);
  }
  out.sort((a, b) => a.artist.localeCompare(b.artist, undefined, { sensitivity: 'base' }) || (a.year || '9999').localeCompare(b.year || '9999') || a.title.localeCompare(b.title));
  return out;
}

function createMusic({ getConfig, baseDir, tempDir, findFfmpeg, axios, log = console, categories, foldersOf, now = () => Date.now() }) {
  const indexFile = path.join(baseDir, 'music-index.json');
  const coverDir = path.join(baseDir, 'music-covers');
  const aacDir = path.join(tempDir || baseDir, 'music-aac');   // temporary (Settings → Storage)
  let index = {};                                   // file -> { size, mtimeMs, track }
  try { index = JSON.parse(fs.readFileSync(indexFile, 'utf8')) || {}; } catch { index = {}; }
  let saveTimer = null;
  const saveIndex = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => { try { fs.writeFileSync(indexFile, JSON.stringify(index)); } catch (e) { log.warn('[Music] could not save the index:', e.message); } }, 2000); if (saveTimer.unref) saveTimer.unref(); };

  const queue = [];                                 // files waiting to be read
  const queued = new Set();
  let reading = 0;
  const views = new Map();                          // catId -> { at, albums, byTrack, byAlbum }

  function readTags(file) {
    return new Promise(async (resolve) => {
      const ff = await findFfmpeg();
      if (!ff) return resolve(null);
      execFile(ff, ['-hide_banner', '-i', file], { windowsHide: true, timeout: 20000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => resolve(parseInfo(stderr)));
    });
  }
  function pump() {
    while (reading < 3 && queue.length) {
      const job = queue.shift();
      reading++;
      readTags(job.file).then((info) => {
        if (info) { index[job.file] = { size: job.size, mtimeMs: job.mtimeMs, track: trackFrom(job.file, info) }; saveIndex(); }
      }).catch(() => {}).finally(() => { reading--; queued.delete(job.file); views.clear(); pump(); });
    }
  }

  /** the audio files of a category's folders; new or changed files are queued to be read */
  function scan(catId) {
    const files = [];
    const walk = (dir, depth) => {
      if (depth > 12) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { if (!e.name.startsWith('.')) walk(full, depth + 1); continue; }
        if (e.isFile() && AUDIO[path.extname(e.name).toLowerCase()]) files.push(full);
      }
    };
    for (const root of foldersOf(catId)) walk(root, 0);
    const tracks = [];
    for (const file of files) {
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      const known = index[file];
      if (known && known.size === st.size && known.mtimeMs === st.mtimeMs) { tracks.push(known.track); continue; }
      if (!queued.has(file)) { queued.add(file); queue.push({ file, size: st.size, mtimeMs: st.mtimeMs }); }
    }
    pump();
    return { tracks, total: files.length };
  }

  function view(catId, force = false) {
    const hit = views.get(catId);
    if (!force && hit && now() - hit.at < 30_000) return hit;
    const { tracks, total } = scan(catId);
    const albums = groupAlbums(catId, tracks);
    const byTrack = new Map(), byAlbum = new Map();
    for (const a of albums) { byAlbum.set(a.id, a); for (const t of a.tracks) byTrack.set(trackId(t.file), { track: t, album: a }); }
    const v = { at: now(), albums, byTrack, byAlbum, total, read: tracks.length };
    views.set(catId, v);
    return v;
  }
  const musicCats = () => categories().filter((c) => c.type === 'music');
  const findAlbum = (id) => { for (const c of musicCats()) { const a = view(c.id).byAlbum.get(id); if (a) return a; } return null; };
  const findTrack = (id) => { for (const c of musicCats()) { const t = view(c.id).byTrack.get(id); if (t) return t; } return null; };

  const albumSummary = (a) => ({
    id: a.id, title: a.title, artist: a.artist, year: a.year, trackCount: a.tracks.length,
    durationSec: a.tracks.reduce((s, t) => s + (t.durationSec || 0), 0), lossless: a.tracks.every((t) => t.lossless),
    cover: `/api/music/cover/${a.id}`,
  });
  const trackSummary = (t) => ({
    id: trackId(t.file), title: t.title, artist: t.artist, track: t.track, disc: t.disc, durationSec: t.durationSec,
    codec: t.codec, lossless: t.lossless, sampleRate: t.sampleRate, bits: t.bits, stream: `/api/music/stream/${trackId(t.file)}`,
  });

  // ─── covers ───────────────────────────────────────────────────────────────
  const coverFile = (id) => path.join(coverDir, `${id}.jpg`);
  const missFile = path.join(coverDir, 'not-found.json');
  let misses = {};
  try { misses = JSON.parse(fs.readFileSync(missFile, 'utf8')) || {}; } catch { misses = {}; }
  const lookups = [];                                // albums waiting for Cover Art Archive
  let lookingUp = false;

  function folderPicture(folder) {
    let names;
    try { names = fs.readdirSync(folder); } catch { return ''; }
    const pics = names.filter((n) => IMG[path.extname(n).toLowerCase()]);
    for (const want of COVER_NAMES) { const hit = pics.find((n) => path.basename(n, path.extname(n)).toLowerCase() === want); if (hit) return path.join(folder, hit); }
    return pics.length === 1 ? path.join(folder, pics[0]) : '';
  }
  async function embeddedPicture(a) {
    const t = a.tracks.find((x) => x.hasPicture);
    const ff = t && await findFfmpeg();
    if (!ff) return '';
    fs.mkdirSync(coverDir, { recursive: true });
    const out = coverFile(a.id);
    await new Promise((resolve) => execFile(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-i', t.file, '-an', '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=600:600:force_original_aspect_ratio=decrease', out],
      { windowsHide: true, timeout: 20000 }, () => resolve()));
    return fs.existsSync(out) && fs.statSync(out).size > 0 ? out : '';
  }
  async function lookupNext() {
    if (lookingUp || !lookups.length || !axios) return;
    lookingUp = true;
    const a = lookups.shift();
    try {
      const q = (s) => '"' + String(s).replace(/["\\]/g, ' ') + '"';
      const query = `releasegroup:${q(a.title)}` + (a.artist && !/^(various|unknown) artists?$/i.test(a.artist) ? ` AND artist:${q(a.artist)}` : '');
      const r = await axios.get('https://musicbrainz.org/ws/2/release-group/', { params: { query, fmt: 'json', limit: 1 }, headers: { 'User-Agent': UA, Accept: 'application/json' }, timeout: 15000 });
      const rg = (r.data && r.data['release-groups'] || [])[0];
      let saved = false;
      if (rg && rg.score >= 90) {
        await new Promise((res) => setTimeout(res, MB_GAP_MS));
        try {
          const img = await axios.get(`https://coverartarchive.org/release-group/${rg.id}/front-500`, { responseType: 'arraybuffer', headers: { 'User-Agent': UA }, timeout: 20000, maxRedirects: 5 });
          if (img.status === 200 && img.data && img.data.byteLength > 1000) { fs.mkdirSync(coverDir, { recursive: true }); fs.writeFileSync(coverFile(a.id), Buffer.from(img.data)); saved = true; }
        } catch { /* no cover for that release */ }
      }
      if (!saved) { misses[a.id] = now(); try { fs.mkdirSync(coverDir, { recursive: true }); fs.writeFileSync(missFile, JSON.stringify(misses)); } catch { /* fine */ } }
    } catch (e) {
      log.warn(`[Music] MusicBrainz lookup failed for "${a.artist} – ${a.title}": ${e.message}`);
      misses[a.id] = now() - MISS_RETRY_MS + 3600 * 1000;   // try again in an hour
    }
    setTimeout(() => { lookingUp = false; lookupNext(); }, MB_GAP_MS).unref?.();
  }

  /** the picture to show for an album: { file, type } or null (a lookup may still be running) */
  async function cover(id) {
    const a = findAlbum(id);
    if (!a) return null;
    if (fs.existsSync(coverFile(id))) return { file: coverFile(id), type: 'image/jpeg' };
    const own = folderPicture(a.folder);
    if (own) return { file: own, type: IMG[path.extname(own).toLowerCase()] };
    const emb = await embeddedPicture(a);
    if (emb) return { file: emb, type: 'image/jpeg' };
    if (!(misses[id] && now() - misses[id] < MISS_RETRY_MS) && !lookups.some((x) => x.id === id) && a.title) { lookups.push(a); lookupNext(); }
    return null;
  }

  // ─── data saver: a smaller AAC copy, made once ────────────────────────────
  const making = new Map();
  function aacCopy(t) {
    const out = path.join(aacDir, `${trackId(t.file)}.m4a`);
    if (fs.existsSync(out)) return Promise.resolve(out);
    if (making.has(out)) return making.get(out);
    const job = (async () => {
      const ff = await findFfmpeg();
      if (!ff) throw new Error('FFmpeg not found');
      fs.mkdirSync(aacDir, { recursive: true });
      const tmp = out + '.part';
      await new Promise((resolve, reject) => {
        const p = spawn(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-i', t.file, '-vn', '-map', '0:a:0', '-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart', '-f', 'mp4', tmp], { windowsHide: true, stdio: 'ignore' });
        p.on('error', reject);
        p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`FFmpeg exited with ${code}`))));
      });
      fs.renameSync(tmp, out);
      return out;
    })().finally(() => making.delete(out));
    making.set(out, job);
    return job;
  }

  function sendFile(req, res, file, type) {
    let size; try { size = fs.statSync(file).size; } catch { return res.status(404).end(); }
    let begin = 0, end = size - 1, status = 200;
    const m = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
    if (m) {
      if (m[1] !== '') { begin = parseInt(m[1], 10); end = m[2] !== '' ? Math.min(parseInt(m[2], 10), size - 1) : size - 1; }
      else if (m[2] !== '') begin = Math.max(0, size - parseInt(m[2], 10));
      if (!(begin >= 0 && begin < size && begin <= end)) return res.status(416).set('Content-Range', `bytes */${size}`).end();
      status = 206;
    }
    const headers = { 'Content-Length': end - begin + 1, 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
    if (status === 206) headers['Content-Range'] = `bytes ${begin}-${end}/${size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD') return res.end();
    const rs = fs.createReadStream(file, { start: begin, end });
    rs.on('error', () => res.end());
    req.on('close', () => rs.destroy());
    rs.pipe(res);
  }

  // ─── the API (home network and the owner's own Strøm Web browsers) ───────
  function mount(app) {
    app.get('/api/music/libraries', (req, res) => {
      res.json({ libraries: musicCats().map((c) => { const v = view(c.id); return { id: c.id, name: c.name, albums: v.albums.length, tracks: v.read, reading: Math.max(0, v.total - v.read) }; }) });
    });
    app.get('/api/music/albums', (req, res) => {
      const cat = musicCats().find((c) => c.id === String(req.query.cat || '')) || musicCats()[0];
      if (!cat) return res.json({ albums: [], reading: 0 });
      const v = view(cat.id, req.query.refresh === '1');
      res.json({ id: cat.id, name: cat.name, albums: v.albums.map(albumSummary), reading: Math.max(0, v.total - v.read) });
    });
    app.get('/api/music/album/:id', (req, res) => {
      const a = findAlbum(String(req.params.id));
      if (!a) return res.status(404).json({ error: 'Album not found.' });
      res.json({ album: albumSummary(a), tracks: a.tracks.map(trackSummary) });
    });
    app.get('/api/music/cover/:id', async (req, res) => {
      const c = await cover(String(req.params.id));
      if (!c) return res.status(404).end();
      res.set('Cache-Control', 'max-age=86400');
      sendFile(req, res, c.file, c.type);
    });
    const stream = async (req, res) => {
      const hit = findTrack(String(req.params.id));
      if (!hit) return res.status(404).end();
      if (req.query.fmt === 'aac' && !(hit.track.codec === 'aac' && path.extname(hit.track.file).toLowerCase() === '.m4a')) {
        try { return sendFile(req, res, await aacCopy(hit.track), 'audio/mp4'); }
        catch (e) { return res.status(500).json({ error: e.message }); }
      }
      sendFile(req, res, hit.track.file, AUDIO[path.extname(hit.track.file).toLowerCase()] || 'application/octet-stream');
    };
    app.get('/api/music/stream/:id', stream);
    app.head('/api/music/stream/:id', stream);
  }

  return { mount, view, cover, findTrack, findAlbum, scan, _queue: queue, stop: () => clearTimeout(saveTimer) };
}

module.exports = { createMusic, parseInfo, trackFrom, groupAlbums, trackId, albumId, AUDIO };
