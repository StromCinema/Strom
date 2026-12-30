'use strict';
// Per-playback live HLS sessions. Video is packet-copied; only the selected audio is encoded: to Dolby Digital (AC-3)
// for the TV apps, or to stereo AAC for web browsers (profile 'browser', Strøm Web), which cannot play AC-3/DTS/TrueHD.
//
// Design (why it looks like this):
//  - EVENT playlist (no sliding window): the TV sees one growing playlist that starts at the session's start position,
//    so it can buffer and seek back inside it. The served playlist gets #EXT-X-START:TIME-OFFSET=0 so the player starts
//    at the beginning and not at the "live edge".
//  - No -re: FFmpeg reads with -readrate (faster than real time, with an initial burst) so a buffer builds up quickly,
//    but it still does not remux a 40 GB film to disk in three minutes.
//  - Old segments far behind what the TV last fetched are deleted, so a long film does not fill the disk.
//  - Stream time 0 = the session's startAt (input-side -ss, no -copyts). The client adds startAt itself.
//  - Every stop is logged with a reason, and FFmpeg's exit code + last stderr lines are kept and logged.
//  - Dolby Vision sessions (video.dv, for LG TVs): the picture is copied into fMP4 pieces marked as Dolby Vision, served
//    through a small master playlist that names the Dolby Vision codec. Such a film is big (often 50–80 Mbit/s), so
//    FFmpeg is paused when it is 3 minutes ahead of what the TV has fetched and resumed at 2 minutes: with the 5 minutes
//    kept behind, at most about 8 minutes of the film are ever on the disk.
//  - Dolby Vision profile 7 (video.convert): dv-convert.cjs turns the picture into profile 8.1 with dovi_tool while the
//    film plays and hands it to FFmpeg as an MPEG-TS stream; FFmpeg takes the sound from the film itself. Pausing then
//    pauses the FFmpeg that reads the film (the rest simply waits for it).
const fs = require('fs');
const dvConvert = require('./dv-convert.cjs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');

module.exports = function createLiveTranscoder({ baseDir, getConfig, log = (...a) => console.log('[live]', ...a), pauser = require('./pause-process.cjs').createPauser(), paceMs = 2000 }) {
  const root = path.join(baseDir, 'live-transcode');
  const sessions = new Map();
  fs.mkdirSync(root, { recursive: true });
  try { for (const entry of fs.readdirSync(root, { withFileTypes: true })) if (entry.isDirectory()) fs.rmSync(path.join(root, entry.name), { recursive: true, force: true }); } catch {}
  const MAX_SESSIONS = 3;
  const IDLE_MS = 3 * 60 * 1000;        // no status / playlist / segment request for this long -> session removed
  const READY_SEGMENTS = 2;             // segments needed before the TV may start
  const SEGMENT_SEC = 4;                // -hls_time
  const KEEP_BEHIND_SEC = 5 * 60;       // what is kept on disk behind the newest piece the player fetched: 5 minutes
  const KEEP_BEHIND = Math.round(KEEP_BEHIND_SEC / SEGMENT_SEC);   // = 75 pieces of 4 s; seeking further back starts again from there
  const READ_RATE = 1.25;               // input read speed (x real time) after the initial burst
  const INITIAL_BURST = 45;             // seconds read at full speed at the start
  const DV_AHEAD = Math.round(3 * 60 / SEGMENT_SEC);    // Dolby Vision: pause FFmpeg this many pieces ahead of the TV (3 min)
  const DV_RESUME = Math.round(2 * 60 / SEGMENT_SEC);   // ... and let it go on again at 2 minutes
  const exe = process.platform === 'win32' ? '.exe' : '';
  let cachedFfmpeg = null;
  let cachedVersion = null;             // { major, minor } or 'git' (nightly build: assume new)

  function candidates() {
    const cfg = getConfig ? getConfig() || {} : {};
    const dirs = [path.dirname(process.execPath), process.resourcesPath, baseDir, path.join(__dirname, '..'), __dirname].filter(Boolean);
    return [...(cfg.ffmpegPath ? [cfg.ffmpegPath] : []), ...(process.env.STROM_FFMPEG ? [process.env.STROM_FFMPEG] : []),
      ...dirs.flatMap(d => [path.join(d, 'ffmpeg' + exe), path.join(d, 'ffmpeg', 'ffmpeg' + exe), path.join(d, 'ffmpeg', 'bin', 'ffmpeg' + exe)]), 'ffmpeg'];
  }
  function parseVersion(text) {
    const m = /ffmpeg version (\S+)/.exec(String(text || ''));
    if (!m) return 'git';
    const v = /^n?(\d+)\.(\d+)/.exec(m[1]);
    return v ? { major: Number(v[1]), minor: Number(v[2]) } : 'git';
  }
  function findFfmpeg() {
    if (cachedFfmpeg) return Promise.resolve(cachedFfmpeg);
    return new Promise(resolve => {
      const list = candidates();
      const next = (i) => {
        if (i >= list.length) return resolve(null);
        const bin = list[i];
        if (bin !== 'ffmpeg' && !fs.existsSync(bin)) return next(i + 1);
        execFile(bin, ['-version'], { timeout: 7000, windowsHide: true }, (err, stdout) => {
          if (!err) { cachedFfmpeg = bin; cachedVersion = parseVersion(stdout); log('ffmpeg:', bin, JSON.stringify(cachedVersion)); resolve(bin); } else next(i + 1);
        });
      };
      next(0);
    });
  }
  // dovi_tool (Dolby Vision profile 7 → 8.1): next to FFmpeg (the installer puts it in its ffmpeg folder), or set by
  // doviToolPath / STROM_DOVI_TOOL, or on PATH
  let cachedDovi;
  async function findDoviTool() {
    if (cachedDovi !== undefined) return cachedDovi;
    const cfg = getConfig ? getConfig() || {} : {};
    const ff = await findFfmpeg();
    const list = [cfg.doviToolPath, process.env.STROM_DOVI_TOOL, ff && ff !== 'ffmpeg' ? path.join(path.dirname(ff), 'dovi_tool' + exe) : null,
      ...[process.resourcesPath, baseDir, path.join(__dirname, '..')].filter(Boolean).flatMap((d) => [path.join(d, 'dovi_tool' + exe), path.join(d, 'ffmpeg', 'dovi_tool' + exe)]),
      'dovi_tool'].filter(Boolean);
    for (const bin of list) {
      if (bin !== 'dovi_tool' && !fs.existsSync(bin)) continue;
      const ok = await new Promise((resolve) => execFile(bin, ['--version'], { timeout: 7000, windowsHide: true }, (err, stdout) => resolve(!err && /dovi_tool/i.test(String(stdout)))));
      if (ok) { log('dovi_tool:', bin); return (cachedDovi = bin); }
    }
    return (cachedDovi = null);
  }
  /** ffprobe next to FFmpeg */
  function ffprobeFor(ff) { return ff === 'ffmpeg' ? 'ffprobe' : path.join(path.dirname(ff), 'ffprobe' + exe); }

  function atLeast(major, minor) {
    const v = cachedVersion;
    if (!v || v === 'git') return true;
    return v.major > major || (v.major === major && v.minor >= minor);
  }
  function readArgs() {
    if (atLeast(6, 1)) return ['-readrate', String(READ_RATE), '-readrate_initial_burst', String(INITIAL_BURST)];
    if (atLeast(5, 0)) return ['-readrate', String(READ_RATE)];
    return ['-re'];
  }

  function safeId(id) { return /^[a-f0-9-]{36}$/i.test(String(id || '')); }

  /** Segments listed in the playlist with their start / end time (seconds, stream time) and whether the file still exists. */
  function readPlaylist(s) {
    let text = '';
    try { text = fs.readFileSync(path.join(s.dir, 'index.m3u8'), 'utf8'); } catch { return { segments: [], ended: false }; }
    const segments = [];
    let t = 0, dur = 0;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith('#EXTINF:')) dur = parseFloat(line.slice(8)) || 0;
      else if (line && !line.startsWith('#')) {
        const m = /seg_(\d+)\.(?:ts|m4s)$/.exec(line);
        if (m) segments.push({ n: Number(m[1]), name: line, start: t, end: t + dur });
        t += dur; dur = 0;
      }
    }
    return { segments, ended: /#EXT-X-ENDLIST/.test(text) };
  }

  /** Earliest PTS (seconds) of the video and of the audio in a .ts file (the audio can come several MB in, after the early video). */
  function firstPts(file) {
    let buf;
    try { const fd = fs.openSync(file, 'r'); buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 48 * 1024 * 1024)); const n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd); buf = buf.subarray(0, n); } catch { return null; }
    let v = Infinity, a = Infinity;
    for (let o = 0; o + 188 <= buf.length; o += 188) {
      if (buf[o] !== 0x47 || !(buf[o + 1] & 0x40)) continue;           // sync byte + payload unit start
      const afc = (buf[o + 3] >> 4) & 3;
      let p = o + 4;
      if (afc === 2) continue;
      if (afc === 3) p += 1 + buf[o + 4];
      if (p + 14 > o + 188 || buf[p] !== 0 || buf[p + 1] !== 0 || buf[p + 2] !== 1) continue;
      const sid = buf[p + 3];
      if (!(buf[p + 7] & 0x80)) continue;                               // no PTS
      const b = buf.subarray(p + 9, p + 14);
      const pts = ((b[0] >> 1) & 7) * 1073741824 + ((b[1] << 7) | (b[2] >> 1)) * 32768 + ((b[3] << 7) | (b[4] >> 1));
      const sec = pts / 90000;
      if (sid >= 0xe0 && sid <= 0xef) v = Math.min(v, sec);
      else if ((sid >= 0xc0 && sid <= 0xdf) || sid === 0xbd) a = Math.min(a, sec);
    }
    return Number.isFinite(v) && Number.isFinite(a) ? { v, a } : null;
  }
  /** Film time (seconds) of stream time 0: startAt minus how much earlier than the audio the copied video begins. */
  function filmStartOf(s, firstSegment) {
    if (s.filmStart !== null) return s.filmStart;
    if (!(s.startAt > 0)) return (s.filmStart = 0);
    // (fMP4 pieces are not read: the start position is used as it is)
    const p = firstSegment && /\.ts$/.test(firstSegment.name) && firstPts(path.join(s.dir, firstSegment.name));
    if (!p) return s.startAt;
    const lead = Math.max(0, Math.min(15, p.a - Math.min(p.v, p.a)));
    s.filmStart = Math.max(0, s.startAt - lead);
    log(`session ${s.id.slice(0, 8)} film time of stream 0 = ${s.filmStart.toFixed(3)} s (video starts ${lead.toFixed(3)} s before the audio)`);
    return s.filmStart;
  }

  function publicStatus(s) {
    return { sessionId: s.id, state: s.state, url: `/api/tv/live/${s.id}/${s.dv ? 'master' : 'index'}.m3u8`, startAt: s.startAt, dv: s.dv ? s.dv.profile : undefined,
      audioTrack: s.audioTrack, audioMode: s.audioMode, profile: s.profile, away: s.away || undefined, video: s.videoWhy || undefined, error: s.error || undefined, ready: s.ready,
      ...(s.ready || s.state !== 'running' ? {} : { prepare: prepareOf(s) }) };
  }
  /**
   * Until the first pieces are ready: roughly how long it will take, from FFmpeg's own progress reports
   * (how much of the film it has made, and how fast). { stage: 'reading' | 'converting', etaSec, pct }
   */
  function prepareOf(s) {
    const need = READY_SEGMENTS * SEGMENT_SEC + 0.5;               // stream seconds needed before playback can start
    const p = s.progress;
    if (!p || !(p.outSec > 0) || !(p.speed > 0)) return { stage: 'reading', etaSec: null, pct: 0 };
    const sinceReport = (Date.now() - p.at) / 1000;
    const made = Math.min(need, p.outSec + sinceReport * p.speed);   // carries on between FFmpeg's reports
    return { stage: 'converting', etaSec: Math.max(1, Math.ceil((need - made) / p.speed)), pct: Math.round((made / need) * 100) };
  }
  function remove(s, reason, kill = true) {
    if (!s || s.removed) return;
    s.removed = true; sessions.delete(s.id);
    if (s.paceTimer) clearInterval(s.paceTimer);
    // a paused FFmpeg must run again before it can be stopped (Linux / macOS); on Windows this is harmless
    if (s.paused) { const pid = pausePid(s); s.paused = false; if (pid) pauser.resume(pid); }
    if (s.conv) s.conv.stop();
    log(`session ${s.id.slice(0, 8)} removed (${reason}) after ${Math.round((Date.now() - s.createdAt) / 1000)} s, state=${s.state}`);
    if (kill && s.proc && !s.proc.killed) { try { s.proc.kill(); } catch {} }
    // Windows can keep the files locked for a while after FFmpeg stops (antivirus scanning, the process still closing):
    // try again a few times, so pieces (several GB for Dolby Vision) do not stay until the next start
    const waits = [1500, 3000, 6000, 15000, 30000, 60000];
    const del = (i) => {
      const timer = setTimeout(() => {
        try { fs.rmSync(s.dir, { recursive: true, force: true }); }
        catch (e) { if (i + 1 < waits.length) del(i + 1); else log(`session ${s.id.slice(0, 8)} folder could not be deleted (${e.code || e.message}); it goes at the next start`); }
      }, waits[i]);
      if (timer.unref) timer.unref();
    };
    del(0);
  }

  // away: for Strøm Web or a friend (outside the home). When all places are taken, your own home goes first.
  // dvMode: what the TV asked for ('lg' = keep Dolby Vision), remembered so a seek can ask for the same again
  async function start({ file, audioTrack, audioCodec = '', startAt = 0, channels = 6, replaceSessionId, profile = 'tv', video = null, away = false, dvMode = '' }) {
    if (profile !== 'browser') profile = 'tv';
    // video: { args: FFmpeg picture arguments, segment: 'ts' | 'fmp4', key, why } from stream-quality.cjs (Strøm Web, and a
    // friend's TV through Share Your Library); without it the picture is copied
    const vid = video || { args: ['-c:v', 'copy'], segment: 'ts', key: 'copy', why: '' };
    if (!Number.isFinite(startAt) || startAt < 0) throw new Error('Invalid start position');
    if (replaceSessionId) stop(replaceSessionId, 'replaced by a new session');
    for (const s of sessions.values()) {
      if (s.file === file && s.audioTrack === audioTrack && s.profile === profile && s.videoKey === vid.key && Math.abs(s.startAt - startAt) < 1 && s.state === 'running') {
        s.lastActivity = Date.now();
        log(`session ${s.id.slice(0, 8)} reused`);
        return publicStatus(s);
      }
    }
    if (sessions.size >= MAX_SESSIONS) {
      // your own home first: a TV here takes the place of a session for someone outside; otherwise the oldest idle-ish
      // session gives way instead of refusing the viewer
      const byAge = [...sessions.values()].sort((a, b) => a.lastActivity - b.lastActivity);
      const outside = byAge.find((s) => s.away);
      const victim = !away && outside ? outside : byAge[0] && Date.now() - byAge[0].lastActivity > 20000 ? byAge[0] : null;
      if (victim) remove(victim, victim.away && !away ? 'room for a TV at home' : 'room for a new session');
      else throw new Error(away ? 'This Strøm server is converting as many films as it can right now. Try again later.' : 'Maximum number of live playback sessions reached');
    }
    const ff = await findFfmpeg();
    if (!ff) throw new Error('FFmpeg not found');
    // Dolby Vision profile 7: the picture can only start on a keyframe, and the sound is cut at the same time
    let doviTool = null, keyTime = startAt;
    if (vid.convert) {
      doviTool = await findDoviTool();
      if (!doviTool) throw new Error('dovi_tool not found (needed for Dolby Vision profile 7)');
      keyTime = await dvConvert.keyframeBefore(ffprobeFor(ff), file, startAt);
    }
    const id = crypto.randomUUID();
    const dir = path.join(root, id); fs.mkdirSync(dir, { recursive: true });
    // FFmpeg finds the folder of its init.mp4 by looking for '/' in the playlist path: with Windows '\\' it would put
    // init.mp4 in its working folder instead. So: forward slashes (Windows accepts them) and the session folder as cwd.
    const fwd = (p) => p.replace(/\\/g, '/');
    const playlist = fwd(path.join(dir, 'index.m3u8'));
    const session = { id, dir, file, audioTrack, startAt, state: 'running', ready: false, lastActivity: Date.now(), createdAt: Date.now(), away: !!away,
      proc: null, error: '', progress: null, maxFetched: -1, audioMode: profile === 'browser' ? 'aac' : 'ac3', profile, filmStart: null, videoKey: vid.key, videoWhy: vid.why, segment: vid.segment,
      dv: vid.dv || null, dvMode: dvMode || '', paused: false, pausing: false, paceTimer: null, newest: -1, conv: null, dvBox: vid.dvBox || null };
    sessions.set(id, session);
    if (vid.convert) {
      session.conv = dvConvert.startConversion({ ffmpeg: ff, doviTool, file, keyTime, fps: vid.convert.fps, dir, readArgs: readArgs(), log: (m) => log(`session ${id.slice(0, 8)} ${m}`) });
      // stream time leadSec is film time keyTime (see dv-convert.cjs)
      session.filmStart = keyTime - session.conv.leadSec;
    }

    const ch = Math.max(1, Math.min(8, Number(channels) || 6));
    // -progress pipe:1: FFmpeg reports how much it has made and how fast (key=value lines on stdout) -> estimated wait
    const args = ['-hide_banner', '-nostats', '-loglevel', 'warning', '-progress', 'pipe:1', '-y'];
    if (session.conv) {
      // input 0: the converted picture (MPEG-TS from dv-convert.cjs), input 1: the film, for its sound only
      args.push('-f', 'mpegts', '-i', 'pipe:0');
      if (keyTime > 0) args.push('-ss', keyTime.toFixed(3));
      args.push('-i', file, '-map', '0:v:0', '-map', `1:a:${audioTrack}`, ...vid.args);
    } else {
      args.splice(1, 0, '-nostdin');
      args.push(...readArgs(), ...(vid.inputArgs || []));
      if (startAt > 0) args.push('-ss', startAt.toFixed(3));           // input-side: fast, lands on the keyframe before
      args.push('-fflags', '+genpts', '-i', file,
        '-map', vid.map || '0:v:0', '-map', `0:a:${audioTrack}`,
        ...vid.args);
    }
    // The audio is always encoded (also an AC-3 source): FFmpeg then cuts it exactly at startAt, while the copied video
    // starts at the keyframe before. The gap between the two tells the film time of stream time 0 (see filmStartOf).
    if (profile === 'browser') args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2');   // every browser plays stereo AAC
    else {
      args.push('-c:a', 'ac3', '-b:a', ch <= 2 ? '224k' : '640k');
      if (ch > 6) args.push('-ac', '6');                              // AC-3 is at most 5.1
    }
    args.push('-sn', '-dn', '-max_muxing_queue_size', '4096',
      '-f', 'hls', '-hls_time', String(SEGMENT_SEC), '-hls_list_size', '0', '-hls_playlist_type', 'event', '-start_number', '0',
      '-hls_flags', 'independent_segments+temp_file',
      ...(vid.segment === 'fmp4'
        ? ['-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', fwd(path.join(dir, 'seg_%06d.m4s'))]
        : ['-hls_segment_type', 'mpegts', '-hls_segment_filename', fwd(path.join(dir, 'seg_%06d.ts'))]),
      playlist);

    log(`session ${id.slice(0, 8)} start: track ${audioTrack} (${audioCodec || '?'}, ${session.audioMode}) at ${startAt.toFixed(1)} s\n  ${ff} ${args.map(a => /\s/.test(a) ? `"${a}"` : a).join(' ')}`);
    const proc = spawn(ff, args, { windowsHide: true, cwd: dir, stdio: [session.conv ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    session.proc = proc;
    if (session.conv) {
      proc.stdin.on('error', () => {});   // FFmpeg stopped: the rest is dropped
      session.conv.output.on('error', () => {});
      session.conv.output.pipe(proc.stdin);
      session.conv.done.catch((e) => {
        if (session.removed) return;
        session.state = 'error'; session.error = e.message;
        try { proc.kill(); } catch {}
      });
    }
    if (session.dv) { session.paceTimer = setInterval(() => pace(session), paceMs); if (session.paceTimer.unref) session.paceTimer.unref(); }
    let report = {}, rest = '';
    proc.stdout.on('data', (d) => {
      const lines = (rest + String(d)).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        const i = line.indexOf('=');
        if (i < 0) continue;
        const k = line.slice(0, i).trim(), v = line.slice(i + 1).trim();
        if (k !== 'progress') { report[k] = v; continue; }
        const outSec = Number(report.out_time_us || report.out_time_ms) / 1e6;   // both are microseconds in FFmpeg
        const speed = parseFloat(report.speed);
        if (outSec >= 0 && speed > 0) session.progress = { outSec, speed, at: Date.now() };
        report = {};
      }
    });
    let stderr = '';
    proc.stderr.on('data', d => { stderr = (stderr + String(d)).slice(-8000); });
    proc.on('error', e => { session.state = 'error'; session.error = e.message; log(`session ${id.slice(0, 8)} spawn error: ${e.message}`); });
    proc.on('close', (code, signal) => {
      session.proc = null;
      if (session.conv) session.conv.stop();
      if (session.paceTimer) { clearInterval(session.paceTimer); session.paceTimer = null; }
      const tail = stderr.trim().split('\n').slice(-6).join('\n  ');
      log(`session ${id.slice(0, 8)} ffmpeg exit code=${code} signal=${signal || '-'} removed=${!!session.removed}${tail ? '\n  ' + tail : ''}`);
      if (session.removed) return;
      if (code === 0) { session.state = 'ended'; session.ready = fs.existsSync(playlist); }
      else if (session.state !== 'error') { session.state = 'error'; session.error = stderr.trim().split('\n').slice(-2).join(' ') || `FFmpeg exited with ${code}`; }
    });
    return publicStatus(session);
  }

  /** the program to pause: the FFmpeg that reads the film (for profile 7 the first one of the chain) */
  function pausePid(s) { return s.conv ? s.conv.pid() : s.proc ? s.proc.pid : 0; }

  /** The newest piece FFmpeg has finished (its number), or -1. */
  function newestPiece(s) {
    let n = -1;
    try { for (const f of fs.readdirSync(s.dir)) { const m = /^seg_(\d+)\.(?:ts|m4s)$/.exec(f); if (m) n = Math.max(n, Number(m[1])); } } catch {}
    return n;
  }
  /** Dolby Vision sessions: pause FFmpeg 3 minutes ahead of the TV, resume at 2 minutes (see the top of this file). */
  async function pace(s) {
    if (!s || !s.dv || !s.proc || s.removed || s.pausing || !pausePid(s)) return;
    if (s.paceFailedAt && Date.now() - s.paceFailedAt < 60000) return;   // it did not work: try again in a minute
    s.newest = newestPiece(s);
    const ahead = s.newest - Math.max(0, s.maxFetched);
    const want = s.paused ? ahead > DV_RESUME : ahead >= DV_AHEAD;
    if (want === s.paused) return;
    s.pausing = true;
    const pid = pausePid(s);
    const ok = await (want ? pauser.pause(pid) : pauser.resume(pid));
    s.pausing = false;
    if (ok && !s.removed) {
      s.paused = want;
      log(`session ${s.id.slice(0, 8)} ${want ? 'paused' : 'resumed'}: ${ahead} pieces (${ahead * SEGMENT_SEC} s) ahead of the TV`);
    } else if (!ok) { s.paceFailedAt = Date.now(); log(`session ${s.id.slice(0, 8)} could not ${want ? 'pause' : 'resume'} FFmpeg (it keeps running; trying again in a minute)`); }
  }

  function get(id) {
    const s = sessions.get(id);
    if (!s) return null;
    s.lastActivity = Date.now();
    const pl = readPlaylist(s);
    const present = pl.segments.filter(x => fs.existsSync(path.join(s.dir, x.name)));
    s.ready = present.length >= READY_SEGMENTS || ((s.state === 'ended' || pl.ended) && present.length > 0);
    const filmStart = s.ready ? filmStartOf(s, pl.segments[0]) : s.startAt;
    return {
      ...publicStatus(s),
      segmentCount: pl.segments.length,
      availableFrom: present.length ? present[0].start : 0,       // stream seconds (add startAt for film time)
      availableTo: present.length ? present[present.length - 1].end : 0,
      complete: pl.ended,
      paused: s.paused || undefined,
      filmStart,                                                  // film time (s) of stream time 0 – the client's offset
    };
  }

  /** The served playlist: FFmpeg's file plus #EXT-X-START so the TV begins at the top, not at the newest segment. */
  function playlistText(id) {
    if (!safeId(id)) return null;
    const s = sessions.get(id); if (!s) return null;
    s.lastActivity = Date.now();
    let text;
    try { text = fs.readFileSync(path.join(s.dir, 'index.m3u8'), 'utf8'); } catch { return null; }
    if (!/#EXT-X-START/.test(text)) text = text.replace(/^#EXTM3U\r?\n/, '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES\n');
    return text;
  }

  /**
   * Dolby Vision sessions: a master playlist in front of index.m3u8 that names the picture's codec (dvh1.08.06 etc.),
   * its size and VIDEO-RANGE=PQ, which TVs use to switch their Dolby Vision mode on.
   */
  function masterText(id) {
    if (!safeId(id)) return null;
    const s = sessions.get(id); if (!s || !s.dv) return null;
    s.lastActivity = Date.now();
    const d = s.dv;
    const bw = Math.max(1000000, Math.round((d.bps || 40e6) * 1.2) + 700000);
    const attrs = [`BANDWIDTH=${bw}`, `CODECS="${d.codecs},ac-3"`];
    if (d.width && d.height) attrs.push(`RESOLUTION=${d.width}x${d.height}`);
    if (d.fps) attrs.push(`FRAME-RATE=${d.fps.toFixed(3)}`);
    attrs.push('VIDEO-RANGE=PQ');
    return `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-STREAM-INF:${attrs.join(',')}\nindex.m3u8\n`;
  }

  function fileFor(id, name) {
    if (!safeId(id) || !/^(seg_\d{6}\.(ts|m4s)|init\.mp4)$/.test(name)) return null;
    const s = sessions.get(id); if (!s) return null;
    s.lastActivity = Date.now();
    if (name === 'init.mp4') {
      const f0 = path.join(s.dir, name);
      if (!fs.existsSync(f0)) return null;
      if (s.dvBox) markDolbyVision(s, f0);
      return f0;
    }
    const n = Number(/(\d+)/.exec(name)[1]);
    if (n > s.maxFetched) { s.maxFetched = n; prune(s); if (s.paused) pace(s); }
    const f = path.join(s.dir, name);
    return fs.existsSync(f) ? f : null;
  }

  /** profile 7 → 8.1: FFmpeg cannot write the Dolby Vision box itself (see dv-convert.cjs), so it is added here once */
  function markDolbyVision(s, f) {
    if (s.dvMarked) return;
    try {
      const buf = fs.readFileSync(f);
      const out = dvConvert.addDoviBox(buf, s.dvBox);
      if (out !== buf) { fs.writeFileSync(f + '.tmp', out); fs.renameSync(f + '.tmp', f); }
      s.dvMarked = true;
    } catch (e) { log(`session ${s.id.slice(0, 8)} could not mark the picture as Dolby Vision: ${e.message}`); }
  }

  function prune(s) {
    const limit = s.maxFetched - KEEP_BEHIND;
    if (limit <= 0) return;
    try {
      for (const f of fs.readdirSync(s.dir)) {
        const m = /^seg_(\d+)\.(?:ts|m4s)$/.exec(f);
        if (m && Number(m[1]) < limit) { try { fs.unlinkSync(path.join(s.dir, f)); } catch {} }
      }
    } catch {}
  }

  function stop(id, reason = 'stop') { const s = sessions.get(String(id || '')); if (s) { s.state = 'stopped'; remove(s, reason); } }
  function cleanup() {
    const now = Date.now();
    for (const s of sessions.values()) {
      if (now - s.lastActivity > IDLE_MS) remove(s, 'idle timeout');
      else if (s.state === 'error' && now - s.createdAt > 30000) remove(s, 'error kept 30 s');
    }
  }
  const cleanupTimer = setInterval(cleanup, 30000); if (cleanupTimer.unref) cleanupTimer.unref();
  function close() { clearInterval(cleanupTimer); for (const s of [...sessions.values()]) remove(s, 'server closing'); }
  /** the session's remembered Dolby Vision wish ('' when none), so a seek asks for the same picture again */
  const dvModeOf = (id) => { const s = sessions.get(String(id || '')); return s ? s.dvMode : ''; };
  /** the ids (= folder names) of the sessions that exist now: "Clear temporary files" leaves these alone */
  const activeIds = () => [...sessions.keys()];
  return { start, get, fileFor, playlistText, masterText, dvModeOf, stop, close, findFfmpeg, findDoviTool, activeIds, KEEP_BEHIND, SEGMENT_SEC, DV_AHEAD, DV_RESUME, _pace: pace };
};
