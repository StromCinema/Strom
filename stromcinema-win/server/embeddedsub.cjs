'use strict';
/**
 * Extracts ONE embedded text subtitle track of a film as WebVTT, for players that cannot read
 * subtitles inside an .mkv/.mp4 themselves (LG webOS).
 *
 *   - `n` is the position among the subtitle tracks in file order (the same `index` that
 *     /api/tv/tracks/:id reports in `subs`), which is what ffmpeg's `-map 0:s:n` counts.
 *   - Picture subtitles (PGS, VobSub, DVB) cannot be turned into text – callers must check `image` first.
 *   - ffmpeg has to read through the whole file to collect the subtitle packets, so the FIRST extraction
 *     of a big film (tens of GB) can take minutes. The result is cached in <baseDir>/subs-cache.
 *   - chunk() is the fast way in: it jumps to a time and reads only a few minutes of the file, so a
 *     subtitle shows within seconds. The client asks for the next chunk while the film plays, and the
 *     whole track is extracted in the background (at limited speed) for next time.
 * Needs ffmpeg (same lookup as the audio conversion).
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const KEEP_FILES = 60;            // cached .vtt files kept on disk (oldest are deleted)
const TIMEOUT_MS = 20 * 60 * 1000; // give up after 20 minutes

module.exports = function createSubExtractor({ baseDir, ffmpegPath }) {
  const dir = path.join(baseDir, 'subs-cache');
  const jobs = new Map(); // key -> Promise<string path>

  const nameFor = (id, n) => `${id}-s${n}.vtt`;

  function prune(keepName) {
    try {
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.vtt') && f !== keepName)
        .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
      for (const x of files.slice(Math.max(0, KEEP_FILES - 1))) { try { fs.unlinkSync(path.join(dir, x.f)); } catch { /* in use */ } }
    } catch { /* no folder yet */ }
  }

  function runFfmpeg(ff, args, timeoutMs) {
    return new Promise((resolve, reject) => {
      let err = '';
      const chunks = [];
      const p = spawn(ff, args, { windowsHide: true });
      const timer = setTimeout(() => { try { p.kill(); } catch { /* ignore */ } }, timeoutMs);
      p.stdout.on('data', (d) => chunks.push(d));
      p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
      p.on('error', (e) => { clearTimeout(timer); reject(e); });
      p.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
        else reject(new Error(err.trim().split('\n').pop() || ('ffmpeg exited with ' + code)));
      });
    });
  }

  /**
   * WebVTT for [from, from + dur) seconds of the film, with the film's own times (-copyts).
   * Reads only that part of the file, so it takes seconds even for a big film.
   */
  async function chunk({ file, n, from, dur }) {
    const ff = await ffmpegPath();
    if (!ff) throw new Error('ffmpeg not found');
    const start = Math.max(0, Number(from) || 0), end = start + Math.max(10, Math.min(1800, Number(dur) || 300));
    const args = ['-nostdin', '-v', 'error'];
    if (start > 0) args.push('-ss', start.toFixed(3));
    args.push('-copyts', '-i', file, '-map', `0:s:${Number(n)}`, '-to', end.toFixed(3), '-c:s', 'webvtt', '-f', 'webvtt', 'pipe:1');
    const text = await runFfmpeg(ff, args, 120000);
    return { text, from: start, to: end };
  }

  /** Full file already extracted? Then its path, otherwise null. */
  function cachedPath({ id, file, n }) {
    const out = path.join(dir, nameFor(id, n));
    try {
      const a = fs.statSync(out), b = fs.statSync(file);
      if (a.size > 0 && a.mtimeMs >= b.mtimeMs) return out;
    } catch { /* not extracted yet */ }
    return null;
  }

  async function extract(id, file, n, out, background) {
    const ff = await ffmpegPath();
    if (!ff) throw new Error('ffmpeg not found');
    fs.mkdirSync(dir, { recursive: true });
    prune(path.basename(out));
    const part = out + '.part';
    // in the background the read speed is limited, so the film that is playing keeps the disk
    const slow = background ? ['-readrate', '12'] : [];
    const args = ['-y', '-nostdin', '-v', 'error', ...slow, '-i', file, '-map', `0:s:${Number(n)}`, '-c:s', 'webvtt', '-f', 'webvtt', part];
    await new Promise((resolve, reject) => {
      let err = '';
      const p = spawn(ff, args, { windowsHide: true });
      const timer = setTimeout(() => { try { p.kill(); } catch { /* ignore */ } }, TIMEOUT_MS);
      p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
      p.on('error', (e) => { clearTimeout(timer); reject(e); });
      p.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) {
          try { fs.renameSync(part, out); resolve(); return; } catch (e) { err = e.message; }
        }
        try { fs.unlinkSync(part); } catch { /* ignore */ }
        reject(new Error(err.trim().split('\n').pop() || ('ffmpeg exited with ' + code)));
      });
    });
    return out;
  }

  /** Path of the cached .vtt for (film id, subtitle track n); extracts it first when needed. */
  function get({ id, file, n, background = false }) {
    const out = path.join(dir, nameFor(id, n));
    if (cachedPath({ id, file, n })) { try { fs.utimesSync(out, new Date(), new Date()); } catch { /* ignore */ } return Promise.resolve(out); }
    const key = `${id}|${n}`;
    if (jobs.has(key)) return jobs.get(key);
    const run = () => extract(id, file, n, out, background)
      // an FFmpeg older than 5.0 does not know -readrate: try again without it
      .catch((e) => (background && /readrate|Unrecognized option/i.test(e.message) ? extract(id, file, n, out, false) : Promise.reject(e)));
    const job = run().finally(() => jobs.delete(key));
    jobs.set(key, job);
    return job;
  }

  /** Start a full background extraction once (errors are only logged). */
  function warm({ id, file, n }) {
    if (cachedPath({ id, file, n }) || jobs.has(`${id}|${n}`)) return;
    get({ id, file, n, background: true }).catch((e) => console.warn('[TV] background subtitle extraction failed:', e.message));
  }

  return { get, chunk, cachedPath, warm };
};
