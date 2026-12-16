// How each film reaches someone outside the home: sent as it is, or with the sound or the picture converted.
//
// The picture and sound formats of every film are read once in the background (FFmpeg and the file's own track list)
// and kept in media-index.json. The verdict follows the same rules as playback itself:
//  - Strøm Web: the original file is sent as it is when the browser can show the picture within Remote quality and play
//    the sound (AAC, Opus, MP3, FLAC, Vorbis); otherwise a live stream with the picture copied (only the sound converted)
//    or the picture converted too.
//  - A friend's TV: always a live stream; the picture is copied when it fits Remote quality, and the sound becomes Dolby
//    Digital unless it already is (or is AAC, which every TV plays).
'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const WEB_AUDIO = new Set(['AAC', 'Opus', 'MP3', 'FLAC', 'Vorbis']);
const TV_AUDIO = new Set(['Dolby Digital', 'AAC']);
const LABEL = { direct: 'Direct', sound: 'Sound converted', picture: 'Picture converted' };

/** { kind: 'direct' | 'sound' | 'picture', label, why } from a film's formats and a plan from stream-quality.decide */
function verdictOf({ plan, audio, client }) {
  const a = (audio || []).find((x) => x.default) || (audio || [])[0] || null;
  const codec = a ? a.codec : '';
  if (client === 'friend') {
    if (plan.video === 'encode') return { kind: 'picture', label: LABEL.picture, why: plan.why };
    if (!codec || TV_AUDIO.has(codec)) return { kind: 'direct', label: LABEL.direct, why: 'Original picture and sound' };
    return { kind: 'sound', label: LABEL.sound, why: `${codec} → Dolby Digital, original picture` };
  }
  if (plan.video === 'encode') return { kind: 'picture', label: LABEL.picture, why: plan.why + (codec && !WEB_AUDIO.has(codec) ? ` · ${codec} → AAC` : '') };
  if (plan.direct && (!codec || WEB_AUDIO.has(codec))) return { kind: 'direct', label: LABEL.direct, why: 'The original file, nothing converted' };
  return { kind: 'sound', label: LABEL.sound, why: `${codec && !WEB_AUDIO.has(codec) ? codec + ' → AAC' : 'Sound converted for the browser'}, original picture` };
}

function createDelivery({ baseDir, findFfmpeg, quality, tracks, log = console }) {
  const indexFile = path.join(baseDir, 'media-index.json');
  let index = {};
  try { index = JSON.parse(fs.readFileSync(indexFile, 'utf8')) || {}; } catch { index = {}; }
  let saveTimer = null;
  const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => { try { fs.writeFileSync(indexFile, JSON.stringify(index)); } catch (e) { log.warn('[Strøm] could not save media-index.json:', e.message); } }, 3000); if (saveTimer.unref) saveTimer.unref(); };
  const queue = [], queued = new Set();
  let reading = 0;

  const statOf = (file) => { try { const st = fs.statSync(file); return { size: st.size, mtimeMs: st.mtimeMs }; } catch { return null; } };
  function known(file) {
    const e = index[file], st = e && statOf(file);
    return e && st && e.size === st.size && e.mtimeMs === st.mtimeMs ? e : null;
  }
  async function read(file) {
    const ff = await findFfmpeg();
    const st = statOf(file);
    if (!ff || !st) return;
    const text = await new Promise((resolve) => execFile(ff, ['-hide_banner', '-i', file], { windowsHide: true, timeout: 20000, maxBuffer: 2 * 1024 * 1024 }, (e, so, se) => resolve(se)));
    const probe = quality.parseProbe(text);
    let audio = [];
    try { audio = ((await tracks.readEmbedded(file)).audio || []).map((a) => ({ codec: a.codec, default: !!a.default })); } catch { /* none */ }
    index[file] = { size: st.size, mtimeMs: st.mtimeMs, probe, audio };
    save();
  }
  function pump() {
    while (reading < 2 && queue.length) {
      const file = queue.shift();
      reading++;
      read(file).catch(() => {}).finally(() => { reading--; queued.delete(file); pump(); });
    }
  }

  /**
   * The verdict for one file, or null while its formats are still being read (it is queued).
   * client: 'web' | 'friend'; hevc: the browser shows HEVC; q: the quality cap ({ bps, height }) for this viewer.
   */
  function verdict(file, { client = 'web', hevc = false, q }) {
    const e = known(file);
    if (!e) { if (!queued.has(file)) { queued.add(file); queue.push(file); pump(); } return null; }
    const plan = quality.decide(e.probe, q, { hevc: client === 'friend' ? true : hevc });
    return verdictOf({ plan, audio: e.audio, client });
  }

  /** the default sound track's format ('' while unknown: the file is then read in the background) */
  function audioOf(file) {
    const e = known(file);
    if (!e) { if (!queued.has(file)) { queued.add(file); queue.push(file); pump(); } return ''; }
    const a = (e.audio || []).find((x) => x.default) || (e.audio || [])[0];
    return a ? a.codec : '';
  }

  return { verdict, audioOf, waiting: () => queue.length + reading, _index: () => index, stop: () => clearTimeout(saveTimer) };
}

module.exports = { createDelivery, verdictOf, LABEL };
