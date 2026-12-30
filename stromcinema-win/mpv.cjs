// Plays a film with mpv (fullscreen, its own on-screen controls) and reports the position back to the server.
// mpv decodes nearly every format (HEVC, DTS, TrueHD, Atmos ...) and can use the graphics chip for it.
const { spawn } = require('child_process');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = process.platform === 'win32' ? 'mpv.exe' : 'mpv';
const refresh = require('./server/refresh-rate.cjs');

// "Smooth motion": mpv fits the film to the screen's refresh rate itself (no switching, no black screen)
const SMOOTH_ARGS = ['--video-sync=display-resample', '--interpolation', '--tscale=oversample'];
const REFRESH_MODES = ['off', 'smooth', 'switch'];

function findMpv(configured, dirs) {
  const list = [];
  if (configured) list.push(configured, path.join(configured, EXE));
  for (const d of dirs) list.push(path.join(d, 'mpv', EXE), path.join(d, EXE));
  for (const c of list) { try { if (fs.statSync(c).isFile()) return c; } catch { /* next */ } }
  return null;
}

// Strøm's own on-screen controls (mpv-scripts/strom-osc.js). mpv cannot read files inside app.asar, so the packaged
// app keeps the script next to Strom.exe (finish.cjs copies it there).
function findOsc(dirs, name = 'strom-osc.js') {
  for (const d of dirs) {
    const f = path.join(d, 'mpv-scripts', name);
    if (/\.asar([\\/]|$)/i.test(f)) continue;
    try { if (fs.statSync(f).isFile()) return path.resolve(f); } catch { /* next */ }
  }
  return null;
}

// fileForUrl(url) -> the film's file on this PC for a Strøm stream address (/api/stream/<id>), or null
// findFfmpeg() -> ffmpeg's path (for the seek preview thumbnails), or null
// spawnImpl: only for the tests (a fake mpv started through node, which also works on Windows); the app uses child_process.spawn
// serverHost: Player only – the chosen server ("ip:port"); Live TV may tell it which channels played, like a local one
// display / probeFps / settleMs: "Match the screen to the film" (config.refreshMatch 'off' | 'smooth' | 'switch').
//   display: { read(), set(hz) } for the main screen (refresh-rate.cjs; Windows only, null elsewhere – then nothing is
//   switched); probeFps(fileOrUrl) -> the film's frame rate; settleMs: how long the TV may take to show the new rate.
function createPlayer({ getConfig, dataDir, searchDirs, fileForUrl, findFfmpeg, spawnImpl = spawn, serverHost = () => '',
  display = process.platform === 'win32' ? refresh.windowsDisplay() : null, probeFps = null, settleMs = 2000, log = (...a) => console.log('[mpv]', ...a) }) {
  const confFile = path.join(dataDir, 'mpv-input.conf');
  const styleFile = path.join(dataDir, 'mpv-sub-style.json');
  const trickplay = require('./mpv-trickplay.cjs');

  function play(opts) { return opts && opts.live ? playLive(opts.live) : playFilmMatched(opts || {}); }

  /** the film's frame rate, read by ffmpeg from the file (or the server's stream address in Player only) */
  async function readFps(target) {
    if (probeFps) return probeFps(target);
    const ff = findFfmpeg && (await findFfmpeg());
    if (!ff) return null;
    const text = await new Promise((resolve) => {
      require('child_process').execFile(ff, ['-hide_banner', '-nostdin', '-i', target], { timeout: 8000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => resolve(String(stderr || '')));
    });
    const v = require('./server/mediainfo.cjs').parse(text).video;
    return v && v.fps > 0 ? v.fps : null;
  }

  /**
   * "Switch refresh rate": the main screen gets the rate that fits the film before mpv opens.
   * state 'switched' (restore() puts the old rate back), 'already' (the rate fits as it is) or 'none' (nothing fits,
   * no screen information, or the switch failed – then mpv smooths the motion itself instead).
   */
  async function matchRefresh(target) {
    if (!display) return { state: 'none' };
    try {
      const [fps, screen] = await Promise.all([readFps(target).catch(() => null), display.read().catch(() => null)]);
      if (!fps || !screen) return { state: 'none' };
      const hz = refresh.chooseRate(fps, screen.hz, screen.rates);
      if (hz == null) {
        const now = refresh.fit(refresh.realRate(screen.hz), fps);
        return { state: now ? 'already' : 'none' };
      }
      if (!(await display.set(hz))) { log(`could not switch the screen to ${hz} Hz for ${fps} fps`); return { state: 'none' }; }
      log(`screen ${screen.hz} Hz -> ${hz} Hz for a ${fps} fps film`);
      if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));      // the TV shows black while it changes
      return { state: 'switched', restore: async () => { const ok = await display.set(screen.hz); log(ok ? `screen back to ${screen.hz} Hz` : `could not put the screen back to ${screen.hz} Hz`); } };
    } catch { return { state: 'none' }; }
  }

  async function playFilmMatched(opts) {
    const cfg = getConfig() || {};
    const mode = REFRESH_MODES.includes(cfg.refreshMatch) ? cfg.refreshMatch : 'off';
    let extra = [], m = { state: 'none' };
    if (mode === 'smooth') extra = SMOOTH_ARGS;
    else if (mode === 'switch') {
      let target = opts.url;
      try { const p = fileForUrl && fileForUrl(opts.url); if (p && fs.existsSync(p)) target = p; } catch { /* keep url */ }
      m = await matchRefresh(target);
      if (m.state === 'none') extra = SMOOTH_ARGS;            // nothing to switch to: smooth instead
    }
    try { return await playFilm(opts, extra); }
    finally { if (m.restore) await m.restore(); }           // also when mpv could not start or crashed
  }

  function playFilm({ url, title, startTimeMs, movieId, progressUrl, preferredAudio, preferredSubtitle, audioIndex, subtitleIndex, subtitleOff, subUrl, subEmbCount }, extraArgs = []) {
    return new Promise((resolve, reject) => {
      const cfg = getConfig() || {};
      const mpvPath = findMpv(cfg.mpvPath, searchDirs) || EXE; // last resort: whatever "mpv" is on the PATH

      // a local file is played straight from disk (faster and seeks better than HTTP)
      let target = url;
      try { const p = fileForUrl && fileForUrl(url); if (p && fs.existsSync(p)) target = p; } catch { /* keep url */ }

      // Esc / Backspace leave the film, like Back on the TV remote
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(confFile, 'ESC quit\nBS quit\nq quit\nMEDIA_STOP quit\nENTER cycle pause\n');

      const pipeName = `strom-mpv-${process.pid}-${Date.now()}`;
      const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\${pipeName}` : path.join(os.tmpdir(), pipeName + '.sock');
      const args = [
        '--fs', `--input-ipc-server=${pipe}`, '--force-window=immediate', `--force-media-title=${title || ''}`,
        '--hwdec=auto-safe', '--keep-open=no', '--save-position-on-quit=no', `--input-conf=${confFile}`, '--cursor-autohide=1500',
      ];
      const osc = findOsc(searchDirs);
      // mpv's own controls are switched off by the script itself (osc-visibility never), so an mpv build without
      // JavaScript still has its usual controls instead of none
      if (osc) args.push('--osd-bar=no', '--osd-on-seek=no', `--script=${osc}`, `--script-opts=strom_osc-stylefile=${styleFile}`);
      if (startTimeMs > 0) args.push(`--start=${(startTimeMs / 1000).toFixed(3)}`);
      // audio / subtitle: what the viewer picked on the shelf, else the server's language defaults.
      // mpv numbers tracks from 1 in file order; a subtitle file loaded with --sub-file comes after the film's own ones.
      const lang3 = (x) => (/^[a-z]{3}$/.test(x || '') && x !== 'off' && x !== 'any' ? x : '');
      if (Number.isInteger(audioIndex) && audioIndex >= 0) args.push(`--aid=${audioIndex + 1}`);
      else if (lang3(preferredAudio) && preferredAudio !== 'any') args.push(`--alang=${preferredAudio}`);
      if (typeof subUrl === 'string' && /^https?:\/\//i.test(subUrl)) args.push(`--sub-file=${subUrl}`, `--sid=${(Number(subEmbCount) || 0) + 1}`);
      else if (Number.isInteger(subtitleIndex) && subtitleIndex >= 0) args.push(`--sid=${subtitleIndex + 1}`);
      else if (subtitleOff) args.push('--sid=no');
      else if (lang3(preferredSubtitle)) args.push(`--slang=${preferredSubtitle}`);
      else args.push('--sid=no');
      if (cfg.passthrough) args.push('--audio-spdif=ac3,eac3,dts,dts-hd,truehd', '--audio-exclusive=yes');
      args.push(...extraArgs);                              // "Match the screen to the film": smooth motion
      args.push('--', target);

      let child;
      try { child = spawnImpl(mpvPath, args, { stdio: 'ignore' }); } catch (e) { reject(e); return; }

      let posSec = 0, durSec = 0, finished = false, socket = null, lastPost = 0, retry = null, thumbs = null;
      const send = (cmd) => { if (socket && !socket.destroyed) socket.write(JSON.stringify({ command: cmd }) + '\n'); };
      // seek preview thumbnails: same address the TV apps use (next to the progress address); off on the server = none
      const trickUrl = progressUrl && /\/progress$/.test(progressUrl) && movieId ? progressUrl.replace(/\/progress$/, '') + '/trickplay/' + encodeURIComponent(movieId) : '';
      const startThumbs = (screenH) => {
        if (thumbs || !osc || !trickUrl || !findFfmpeg) return;
        thumbs = trickplay.start({ url: trickUrl, screenH, findFfmpeg, send: (info) => send(['script-message-to', 'strom_osc', 'strom-trick', JSON.stringify(info)]) });
      };
      const post = () => {
        if (!progressUrl || !movieId || !(posSec > 0)) return;
        fetch(progressUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: movieId, positionMs: Math.round(posSec * 1000), durationMs: Math.round(durSec * 1000) }) }).catch(() => {});
      };
      const connect = (tries) => {
        if (finished) return;
        const s = net.createConnection(pipe);
        let buf = '';
        s.on('connect', () => {
          socket = s;
          s.write(JSON.stringify({ command: ['observe_property', 1, 'time-pos'] }) + '\n');
          s.write(JSON.stringify({ command: ['observe_property', 2, 'duration'] }) + '\n');
          // the script says "ready" with the screen height; it may have said so before we were connected, so ask too
          s.write(JSON.stringify({ command: ['get_property', 'osd-height'], request_id: 9 }) + '\n');
          setTimeout(() => startThumbs(1080), 4000);
        });
        s.on('data', (d) => {
          buf += d.toString('utf8');
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 1);
            let m; try { m = JSON.parse(line); } catch { continue; }
            if (m.request_id === 9 && typeof m.data === 'number' && m.data > 0) startThumbs(m.data);
            if (m.event === 'client-message' && Array.isArray(m.args) && m.args[0] === 'strom-osc-ready') startThumbs(Number(m.args[1]) || 1080);
            if (m.event === 'property-change' && typeof m.data === 'number') {
              if (m.name === 'time-pos') { posSec = m.data; if (Date.now() - lastPost > 10000) { lastPost = Date.now(); post(); } }
              else if (m.name === 'duration') durSec = m.data;
            }
          }
        });
        s.on('error', () => { if (!socket && tries > 0 && !finished) retry = setTimeout(() => connect(tries - 1), 200); });
      };
      connect(50); // mpv needs a moment before its pipe exists

      child.on('error', (e) => { if (thumbs) thumbs.stop(); if (finished) return; finished = true; clearTimeout(retry); reject(new Error(e.code === 'ENOENT' ? 'mpv-not-found' : e.message)); });
      child.on('close', () => {
        if (thumbs) thumbs.stop();
        if (finished) return;
        finished = true; clearTimeout(retry);
        if (socket) socket.destroy();
        post();
        resolve({ positionMs: Math.round(posSec * 1000), durationMs: Math.round(durSec * 1000) });
      });
    });
  }

  // ─── Live TV: channels from the server's lists; up / down (and the channel keys) change channel without leaving mpv ───
  // live: { base: 'host:port' of this PC's server, channels: [{ id, name, url, referrer, userAgent, fav }], index }
  const LIVE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  const cleanChannel = (c) => (c && /^ch-[0-9a-f]{16}$/.test(String(c.id)) && /^https?:\/\/\S+$/i.test(String(c.url || '')) && String(c.name || '').trim()
    ? { id: c.id, name: String(c.name).slice(0, 80), url: c.url, referrer: /^https?:\/\/\S+$/i.test(String(c.referrer || '')) ? c.referrer : '', userAgent: String(c.userAgent || '').replace(/[\r\n]/g, '').slice(0, 300), fav: !!c.fav }
    : null);

  function playLive(live) {
    return new Promise((resolve, reject) => {
      const cfg = getConfig() || {};
      const mpvPath = findMpv(cfg.mpvPath, searchDirs) || EXE;
      const channels = (Array.isArray(live && live.channels) ? live.channels : []).slice(0, 5000).map(cleanChannel).filter(Boolean);
      if (!channels.length) return reject(new Error('No channel to play'));
      const given = String((live && live.base) || '');
      const m = /^(127\.0\.0\.1|localhost):(\d{1,5})$/.exec(given);
      const base = m ? `http://${m[1]}:${m[2]}` : (given && given === serverHost() ? `http://${given}` : '');
      let cur = Math.min(Math.max(0, Number(live.index) || 0), channels.length - 1);
      const script = findOsc(searchDirs, 'strom-live.js');
      fs.mkdirSync(dataDir, { recursive: true });
      // Esc, Backspace and q leave; Enter pauses (same as films)
      fs.writeFileSync(confFile, 'ESC quit\nBS quit\nq quit\nMEDIA_STOP quit\nENTER cycle pause\n');

      const reportSeen = (ch, ok) => { if (base) fetch(`${base}/api/livetv/seen/${ch.id}/${ok ? 'ok' : 'fail'}`, { method: 'POST' }).catch(() => {}); };
      let restartAt = null, done = false;

      const launch = () => {
        const ch0 = channels[cur];
        const pipeName = `strom-mpv-${process.pid}-${Date.now()}`;
        const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\${pipeName}` : path.join(os.tmpdir(), pipeName + '.sock');
        const args = [
          '--fs', `--input-ipc-server=${pipe}`, '--force-window=immediate', `--force-media-title=${ch0.name}`,
          '--hwdec=auto-safe', '--keep-open=yes', '--idle=yes', '--save-position-on-quit=no', `--input-conf=${confFile}`, '--cursor-autohide=1500',
          '--cache=yes', '--demuxer-max-bytes=64MiB', '--network-timeout=15', `--user-agent=${ch0.userAgent || LIVE_UA}`, `--referrer=${ch0.referrer || ''}`,
        ];
        // the channel script draws the name, LIVE and the channel number, and takes over the arrow keys (mpv's own controls are off)
        if (script) args.push('--osc=no', '--osd-bar=no', '--osd-on-seek=no', `--script=${script}`);
        if (cfg.passthrough) args.push('--audio-spdif=ac3,eac3,dts,dts-hd,truehd', '--audio-exclusive=yes');
        // Live TV: "Smooth motion" also applies; the refresh rate is never switched (every channel change would go black)
        if ((getConfig() || {}).refreshMatch === 'smooth') args.push(...SMOOTH_ARGS);
        args.push('--', ch0.url);

        let child;
        try { child = spawnImpl(mpvPath, args, { stdio: 'ignore' }); } catch (e) { done = true; reject(e); return; }
        let socket = null, closed = false, retry = null, status = 'connecting', reqId = 100;
        const send = (cmd, id) => { if (socket && !socket.destroyed) socket.write(JSON.stringify(id ? { command: cmd, request_id: id } : { command: cmd }) + '\n'); };
        const tell = () => send(['script-message-to', 'strom_live', 'strom-live', JSON.stringify({ name: channels[cur].name, index: cur, total: channels.length, fav: !!channels[cur].fav, status })]);
        const switchTo = (i) => {
          cur = ((i % channels.length) + channels.length) % channels.length;
          const ch = channels[cur];
          status = 'connecting';
          // the options are read when the next channel is opened; if this mpv does not allow changing them, start mpv again instead
          send(['set_property', 'user-agent', ch.userAgent || LIVE_UA], 31);
          send(['set_property', 'referrer', ch.referrer || ''], 32);
          send(['set_property', 'force-media-title', ch.name]);
          send(['loadfile', ch.url, 'replace']);
          tell();
        };
        const connect = (tries) => {
          if (closed) return;
          const s = net.createConnection(pipe);
          let buf = '';
          s.on('connect', () => { socket = s; tell(); });
          s.on('data', (d) => {
            buf += d.toString('utf8');
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, i); buf = buf.slice(i + 1);
              let ev; try { ev = JSON.parse(line); } catch { continue; }
              if ((ev.request_id === 31 || ev.request_id === 32) && ev.error && ev.error !== 'success' && restartAt === null) { restartAt = cur; send(['quit']); continue; }
              if (ev.event === 'file-loaded') { status = 'live'; reportSeen(channels[cur], true); tell(); }
              else if (ev.event === 'end-file' && ev.reason === 'error') { status = 'error'; reportSeen(channels[cur], false); tell(); }
              else if (ev.event === 'client-message' && Array.isArray(ev.args)) {
                if (ev.args[0] === 'strom-channel') switchTo(cur + (Number(ev.args[1]) < 0 ? -1 : 1));
                else if (ev.args[0] === 'strom-live-ready') tell();
                else if (ev.args[0] === 'strom-favorite' && base) {
                  const ch = channels[cur];
                  fetch(`${base}/api/livetv/favorite/${ch.id}`, { method: 'POST' }).then((r) => r.json()).then((j) => { ch.fav = !!(j && j.fav); tell(); }).catch(() => {});
                }
              }
            }
          });
          s.on('error', () => { if (!socket && tries > 0 && !closed) retry = setTimeout(() => connect(tries - 1), 200); });
        };
        connect(50);
        child.on('error', (e) => { closed = true; clearTimeout(retry); if (done) return; done = true; reject(new Error(e.code === 'ENOENT' ? 'mpv-not-found' : e.message)); });
        child.on('close', () => {
          closed = true; clearTimeout(retry);
          if (socket) socket.destroy();
          if (done) return;
          if (restartAt !== null) { cur = restartAt; restartAt = null; launch(); return; }
          done = true;
          resolve({ index: cur, channelId: channels[cur].id });
        });
      };
      launch();
    });
  }
  return { play, findMpv: () => findMpv((getConfig() || {}).mpvPath, searchDirs) };
}

module.exports = { createPlayer, findMpv };
