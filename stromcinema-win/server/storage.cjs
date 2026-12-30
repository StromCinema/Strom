'use strict';
// Where Strøm keeps its files (Settings → Storage).
//
// Two kinds:
//  - Your data, always in Windows' own place for app data (%APPDATA%\Strom): settings, your Strøm ID, approved
//    browsers and friends, where you stopped watching, covers, your own posters. Never cleared by "Clear temporary files".
//  - Temporary files, which Strøm makes again by itself when needed: film pieces while a film plays, seek-bar
//    thumbnails, subtitles taken out of films, music converted for browsers. By default next to your data; you can
//    choose another folder (a big or fast disk). A local disk is best: film pieces are written and read at once.
const fs = require('fs');
const path = require('path');

/** the temporary parts: folder name → text on the settings page */
const TEMP_PARTS = [
  { key: 'live-transcode', label: 'Film pieces (only while a film plays)' },
  { key: 'trickplay', label: 'Seek-bar thumbnails' },
  { key: 'subs-cache', label: 'Subtitles taken out of films' },
  { key: 'music-aac', label: 'Music converted for web browsers' },
];

const isNetworkPath = (p) => /^(\\\\|\/\/)/.test(String(p || ''));

/**
 * Checks a folder the user typed: it must be a full path, it is created if missing, and Strøm must be able to write
 * there. Answers { ok, dir, error, network }.
 */
function checkFolder(p, platform = process.platform) {
  const dir = String(p || '').trim().replace(/[\\/]+$/, '');
  if (!dir) return { ok: true, dir: '' };
  const absolute = platform === 'win32' ? /^([a-zA-Z]:[\\/]|\\\\[^\\]+\\[^\\]+)/.test(dir + '\\') : path.isAbsolute(dir);
  if (!absolute) return { ok: false, error: 'Write the whole path, for example D:\\StromTemp.' };
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.strom-write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
  } catch (e) {
    return { ok: false, error: `Strøm cannot write in that folder (${e.code || e.message}).` };
  }
  return { ok: true, dir, network: isNetworkPath(dir) };
}

/** the folder for temporary files this time: the chosen one if it works, otherwise next to the data */
function resolveTempDir(config, dataDir, log = console) {
  const want = String((config && config.tempFolder) || '').trim();
  if (!want) return { dir: dataDir, custom: false, problem: '' };
  const c = checkFolder(want);
  if (c.ok) return { dir: c.dir, custom: true, problem: '' };
  log.warn && log.warn(`[Strøm] temporary files folder ${want} cannot be used (${c.error}); using ${dataDir}`);
  return { dir: dataDir, custom: false, problem: `${want} could not be used: ${c.error} The standard folder is used instead.` };
}

/** bytes and number of files under a folder (0 when it does not exist) */
async function sizeOf(dir) {
  let bytes = 0, files = 0;
  const walk = async (d) => {
    let list;
    try { list = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) await walk(f);
      else { try { bytes += (await fs.promises.stat(f)).size; files++; } catch { /* gone meanwhile */ } }
    }
  };
  await walk(dir);
  return { bytes, files };
}

/** what each part takes: the temporary ones, and (for information) covers and your own posters */
async function usage(tempDir, dataDir) {
  const parts = [];
  for (const p of TEMP_PARTS) parts.push({ key: p.key, label: p.label, ...(await sizeOf(path.join(tempDir, p.key))) });
  const covers = await sizeOf(path.join(dataDir, 'data', 'tv-posters'));
  const custom = await sizeOf(path.join(dataDir, 'data', 'custom-posters'));
  return { parts, tempBytes: parts.reduce((n, p) => n + p.bytes, 0), covers, customPosters: custom };
}

/**
 * Clears the temporary files. keep: names of live-session folders in use (a film playing now is not interrupted).
 * Folders that Windows still holds are skipped quietly. Answers { freed: bytes, skipped: count }.
 */
async function clearTemp(tempDir, { keep = new Set() } = {}) {
  let freed = 0, skipped = 0;
  for (const p of TEMP_PARTS) {
    const root = path.join(tempDir, p.key);
    let list;
    try { list = await fs.promises.readdir(root, { withFileTypes: true }); } catch { continue; }
    for (const e of list) {
      if (p.key === 'live-transcode' && keep.has(e.name)) { skipped++; continue; }
      const f = path.join(root, e.name);
      const s = e.isDirectory() ? await sizeOf(f) : await fs.promises.stat(f).then((st) => ({ bytes: st.size })).catch(() => ({ bytes: 0 }));
      try { await fs.promises.rm(f, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); freed += s.bytes; }
      catch { skipped++; }
    }
  }
  return { freed, skipped };
}

module.exports = { TEMP_PARTS, checkFolder, resolveTempDir, sizeOf, usage, clearTemp, isNetworkPath };
