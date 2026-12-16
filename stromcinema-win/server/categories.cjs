// Library categories. "Movies" and "TV series" always exist; the user can add more on the setup page.
// A category has a name (shown as a tab in the app) and a type: "movie" (one title = one file), "tv" (series / seasons /
// episodes) or "music" (albums of audio files; see music.cjs).
// Every media folder belongs to one category (libraryPaths[i].cat = category id).

const DEFAULTS = [
  { id: 'movies', name: 'Movies', type: 'movie', locked: true },
  { id: 'tv', name: 'TV series', type: 'tv', locked: true },
];
const TV_RE = /\btv\b|serie|show/i;

function slug(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'cat';
}

/** the category list from the saved settings: the two defaults first, then the user's own */
function getCategories(config) {
  const raw = Array.isArray(config && config.categories) ? config.categories : [];
  const out = DEFAULTS.map((d) => ({ ...d }));
  const names = new Set(out.map((c) => c.name.toLowerCase()));
  const ids = new Set(out.map((c) => c.id));
  for (const c of raw) {
    if (!c || ids.has(c.id)) continue;
    const name = String(c.name || '').trim().slice(0, 30);
    if (!name || names.has(name.toLowerCase())) continue;
    let id = /^[a-z0-9-]{1,40}$/.test(String(c.id || '')) ? c.id : 'c-' + slug(name);
    while (ids.has(id)) id += '-x';
    ids.add(id); names.add(name.toLowerCase());
    out.push({ id, name, type: c.type === 'tv' || c.type === 'music' || c.type === 'livetv' ? c.type : 'movie', locked: false });
  }
  return out;
}

/** which category a folder entry belongs to (also understands the old format: { path, category: "Movies" | "TV Shows" }) */
function folderCat(entry, cats) {
  if (entry && entry.cat && cats.some((c) => c.id === entry.cat)) return entry.cat;
  const label = String((entry && entry.category) || '').trim();
  const byName = cats.find((c) => c.name.toLowerCase() === label.toLowerCase());
  if (byName) return byName.id;
  return TV_RE.test(label) ? 'tv' : 'movies';
}

const crypto = require('crypto');
const FOLDER_ID = /^f-[0-9a-f]{16}$/;
const newFolderId = () => 'f-' + crypto.randomBytes(8).toString('hex');
const samePath = (a, b) => String(a || '').trim().replace(/[\\/]+$/, '').toLowerCase() === String(b || '').trim().replace(/[\\/]+$/, '').toLowerCase();

/**
 * The folder list as saved by the setup page -> libraryPaths entries.
 * A folder keeps its id when its path is unchanged (previous = the saved libraryPaths); a new folder gets a new random id.
 */
function cleanFolders(list, cats, previous = []) {
  const old = (Array.isArray(previous) ? previous : []).filter((e) => e && typeof e === 'object' && FOLDER_ID.test(e.id || ''));
  const used = new Set();
  return (Array.isArray(list) ? list : [])
    .map((f) => (typeof f === 'string' ? { path: f } : f))
    .filter((f) => f && String(f.path || '').trim())
    .map((f) => {
      const cat = folderCat(f, cats);
      const match = old.find((e) => samePath(e.path, f.path) && !used.has(e.id));
      const id = match ? match.id : newFolderId();
      used.add(id);
      return { id, path: String(f.path).trim(), cat, category: cats.find((c) => c.id === cat).name };
    });
}

/** Give every saved folder a stable id (older settings files have none). Returns true when something changed. */
function ensureFolderIds(config) {
  if (!config || !Array.isArray(config.libraryPaths)) return false;
  let changed = false;
  const used = new Set();
  config.libraryPaths = config.libraryPaths.map((e) => {
    const entry = typeof e === 'string' ? { path: e, category: 'Movies' } : { ...e };
    if (typeof e === 'string') changed = true;
    if (!FOLDER_ID.test(entry.id || '') || used.has(entry.id)) { entry.id = newFolderId(); changed = true; }
    used.add(entry.id);
    return entry;
  });
  return changed;
}

module.exports = { DEFAULTS, getCategories, folderCat, cleanFolders, ensureFolderIds };
