// Samsung Tizen player for Strøm Cinema: Samsung's AVPlay (webapis.avplay) with an on-screen UI that mirrors the
// Android ExoPlayer screen (PlayerActivity.java): title + clock, control bar, seek row with preview thumbnails,
// audio / subtitle pickers, subtitle style (Aa) panel, info panel.
//
// AVPlay draws the video on a hardware plane BEHIND the web page, so while a film plays the app is hidden and the
// page background is transparent. Everything on screen here is a DOM overlay.
//
// playVideo(opts) -> Promise<{ positionMs, durationMs }>   (same contract as the Android ExoPlayer plugin)
// opts: url, title, startTimeMs, movieId, progressUrl, audioIndex, convertedFrom, subtitleIndex, subtitleOff, subUrl,
//       subMime, subLang, subEmbCount, preferredAudio, preferredSubtitle, liveAudio
//
// Live mode (opts.liveAudio = server audio track index): for audio the TV cannot decode (DTS, TrueHD ...). The server
// makes an HLS stream from the resume point: the video is copied as it is, only that audio track is encoded to
// Dolby Digital. Film time = live.filmStart + AVPlay time. A seek inside what the server has made is a normal
// seekTo; anything else (and an audio change) starts a new session at the new position. The live stream carries no
// subtitles, so embedded TEXT subtitles come from the server as WebVTT and are drawn by this overlay.
//
// Remote:  hidden controls : OK = pause / play (+ show controls), Left / Right = -/+ 10 s, Up / Down = show controls
//          controls shown  : Left / Right = move, OK = select, Down = seek bar (under the buttons), Up = back to the buttons
//          seek bar        : Left / Right = -/+ 30 s (preview, jumps after a short pause)
//          Rewind / Fast-forward = -/+ 30 s, Play / Pause / Stop keys, Back = close panel -> hide controls -> exit

import { setInputBlock } from './input.js';
import { absoluteUrl } from './api.js';
import { fetchTracks, defaultAudio, defaultSub, loadChoices, saveChoices } from './tracks.js';
import { dlog } from './debug.js';
import { startLive, stopLive, liveStatus, embeddedSubUrl } from './liveHls.js';
import { createSubChunks, mergeCues } from './subChunks.js';
import { playLiveTizen } from './tizenLive.js';

/* ---------------------------------------------------------------- helpers */

let mediaKeysRegistered = false;
function registerMediaKeys() {
  if (mediaKeysRegistered) return;
  mediaKeysRegistered = true;
  try {
    const dev = window.tizen && window.tizen.tvinputdevice;
    if (!dev) return;
    ['MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaRewind', 'MediaFastForward'].forEach((k) => {
      try { dev.registerKey(k); } catch (e) { /* key not available on this model */ }
    });
  } catch (e) { /* ignore */ }
}

const pad2 = (n) => (n < 10 ? '0' + n : String(n));
function fmtTime(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? h + ':' + pad2(m) + ':' + pad2(sec) : m + ':' + pad2(sec);
}
function clockText() { const d = new Date(); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }

/** SRT / WebVTT text -> [{ s, e, t }] (ms). Anything else (ASS ...) gives an empty list. */
function parseCues(text) {
  const cues = [];
  const stamp = '(?:(\\d+):)?(\\d{1,2}):(\\d{2})[.,](\\d{1,3})';
  const re = new RegExp(stamp + '\\s*-->\\s*' + stamp);
  const ms = (h, m, s, f) => (Number(h || 0) * 3600 + Number(m) * 60 + Number(s)) * 1000 + Number((f + '00').slice(0, 3));
  String(text || '').replace(/^﻿/, '').replace(/\r/g, '').split(/\n{2,}/).forEach((block) => {
    const lines = block.split('\n');
    const at = lines.findIndex((l) => l.indexOf('-->') >= 0);
    if (at < 0) return;
    const m = re.exec(lines[at]);
    if (!m) return;
    const t = lines.slice(at + 1).join('\n').replace(/<[^>]*>/g, '').replace(/\{\\[^}]*\}/g, '').trim();
    if (t) cues.push({ s: ms(m[1], m[2], m[3], m[4]), e: ms(m[5], m[6], m[7], m[8]), t });
  });
  return cues.sort((a, b) => a.s - b.s);
}

function describeError(e) {
  if (!e) return 'unknown error';
  if (typeof e === 'string') return e;
  const parts = [];
  ['name', 'code', 'message'].forEach((k) => { if (e[k] !== undefined && e[k] !== '') parts.push(k + ': ' + e[k]); });
  return parts.join(', ') || String(e);
}

function fileNameOf(url) {
  try { return decodeURIComponent(String(url).split('path=')[1] || String(url)).split(/[\\/]/).pop(); } catch (e) { return String(url).slice(-60); }
}

/** Asks the server (HEAD request) what it would send for this URL, to tell network problems from codec problems. */
function probeUrl(url) {
  return fetch(url, { method: 'HEAD' })
    .then((r) => {
      const len = Number(r.headers.get('content-length')) || 0;
      return 'Server: HTTP ' + r.status + ', ' + (r.headers.get('content-type') || 'no content-type') +
        (len ? ', ' + (len / 1048576).toFixed(0) + ' MB' : '') + ', ranges: ' + (r.headers.get('accept-ranges') || 'not announced');
    })
    .catch((err) => 'Server check failed: ' + (err && err.message ? err.message : err));
}

function mk(tag, css, parent, text) {
  const e = document.createElement(tag);
  if (css) e.style.cssText = css;
  if (text !== undefined && text !== null && text !== '') e.textContent = text;
  if (parent) parent.appendChild(e);
  return e;
}

/** AVPlay stream-info "extra_info" is a JSON string; keys vary between firmware versions, so read them loosely. */
function parseExtra(x) {
  let o = x;
  if (typeof x === 'string') { try { o = JSON.parse(x); } catch (e) { o = {}; } }
  const out = {};
  if (o && typeof o === 'object') Object.keys(o).forEach((k) => { out[k.toLowerCase().replace(/[^a-z0-9]/g, '')] = o[k]; });
  return out;
}
const firstOf = (o, keys) => { for (let i = 0; i < keys.length; i++) { const v = o[keys[i]]; if (v !== undefined && v !== null && v !== '') return v; } return ''; };

/* ---------------------------------------------------------------- subtitle style (shared with nothing else, kept in localStorage) */

const STYLE_KEY = 'strom_sub_style';
const COLORS = [
  { name: 'White', css: '#ffffff' }, { name: 'Yellow', css: '#ffeb3b' }, { name: 'Green', css: '#00e676' },
  { name: 'Cyan', css: '#00e5ff' }, { name: 'Light gray', css: '#bdbdbd' },
];
const FONTS = [{ name: 'Regular', w: 400 }, { name: 'Medium', w: 600 }, { name: 'Bold', w: 800 }];
const SIZE_MIN = 10, SIZE_MAX = 60, SIZE_STEP = 2;
const POS_MIN = 0, POS_MAX = 25, POS_DEFAULT = 9;   // subtitle height above the bottom edge, % of the screen

function loadStyle() {
  const d = { color: 0, size: 20, font: 1, pos: POS_DEFAULT };
  try {
    const v = JSON.parse(localStorage.getItem(STYLE_KEY) || '{}');
    if (v && typeof v === 'object') {
      if (v.color >= 0 && v.color < COLORS.length) d.color = v.color | 0;
      if (v.size >= SIZE_MIN && v.size <= SIZE_MAX) d.size = v.size | 0;
      if (v.font >= 0 && v.font < FONTS.length) d.font = v.font | 0;
      if (v.pos >= POS_MIN && v.pos <= POS_MAX) d.pos = v.pos | 0;
    }
  } catch (e) { /* defaults */ }
  return d;
}
function saveStyle(s) { try { localStorage.setItem(STYLE_KEY, JSON.stringify(s)); } catch (e) { /* ignore */ } }

/* ---------------------------------------------------------------- colours (same palette as the Android player) */

const ACCENT = '#9d8aff', DEEP = '#6c48ec', MUTED = '#b3a8d4', DARK = '#1a1033';

/* ---------------------------------------------------------------- the player */

export function playVideo(opts) {
  opts = opts || {};
  if (opts.live) return playLiveTizen(opts.live);     // Live TV: tizenLive.js
  return new Promise((resolve, reject) => {
    const av = window.webapis && window.webapis.avplay;
    if (!av) {
      reject(new Error('Samsung AVPlay is not available (webapis.js was not loaded).'));
      return;
    }
    registerMediaKeys();

    const startMs = Math.max(0, Math.round(Number(opts.startTimeMs) || 0));
    let curMs = startMs, durMs = 0;
    let closed = false, prepared = false, userPaused = false, endWith = null;
    let pendingSeek = null, seekTimer = null, osdTimer = null, subTimer = null, clockTimer = null, guardTimer = null;
    let lastReport = 0, osdOn = false, msgKind = '', lastTimeTick = 0, lastSubTry = 0;
    let host = '';
    try { host = new URL(opts.progressUrl).host; } catch (e) { /* no progress url */ }

    // live HLS session (see the header)
    let liveWanted = typeof opts.liveAudio === 'number' && !!opts.movieId && !!opts.progressUrl;
    // Dolby Vision profile 5 has no normal HDR picture inside: Samsung TVs (no Dolby Vision) would show green / purple
    // colours, so the server converts such a film to normal colours while it plays (dvMode 'sdr', see begin())
    let dvMode = '';
    // a friend's film (Share Your Library): the live session runs on their server through ours (opts.apiBase); where you
    // stopped is still saved on your own server (opts.progressUrl)
    const apiBase = opts.apiBase || (opts.progressUrl ? String(opts.progressUrl).replace(/\/progress$/, '') : '');
    const tracksHost = opts.apiBase ? String(opts.apiBase).replace(/^https?:\/\//, '').replace(/\/api\/tv\/?$/, '') : host;
    let live = null;                                   // { sessionId, url, filmStart, availableFrom, availableTo }
    let liveTrack = liveWanted ? opts.liveAudio : null;
    let restarting = false, liveEdgeChecked = false, liveStatusTimer = null, filmDurMs = 0;
    const filmMs = (ms) => (live ? Math.round(live.filmStart * 1000) + ms : ms);

    // data about the film
    let data = null;                                   // server track lists
    let audioList = [];                                // [{ label, sel }] sel = AVPlay AUDIO track index
    let subList = [];                                  // [{ label, lang, k, i|url, sel }]
    let curAudio = null;                               // index in audioList
    let curSub = null;                                 // null = off, else an entry of subList
    let cues = [];
    let subChunks = null;                              // piece-by-piece loader for an embedded text subtitle (subChunks.js)
    let style = loadStyle();

    // ---- screen: hide the app and let the video plane show through
    const rootEl = document.getElementById('root');
    const docEl = document.documentElement;
    const bodyEl = document.body;
    if (rootEl) rootEl.style.visibility = 'hidden';
    docEl.style.setProperty('background', 'transparent', 'important');
    bodyEl.style.setProperty('background', 'transparent', 'important');
    const holder = mk('object', 'position:fixed;left:0;top:0;width:100%;height:100%;z-index:-1;');
    holder.setAttribute('type', 'application/avplayer');
    bodyEl.appendChild(holder);

    /* ------------------------------------------------------------ UI */
    const root = mk('div', 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483000;pointer-events:none;color:#fff;overflow:hidden;' +
      "font-family:'Instrument Sans',Arial,sans-serif;");
    bodyEl.appendChild(root);

    // 70 % of the screen width, centred: a long line wraps like on TV / Android instead of running edge to edge
    const subEl = mk('div', 'position:absolute;left:15%;right:15%;bottom:9%;text-align:center;line-height:1.25;white-space:pre-line;', root);
    const msgEl = mk('div', 'position:absolute;left:50%;top:50%;-webkit-transform:translate(-50%,-50%);transform:translate(-50%,-50%);display:none;' +
      'font-weight:600;padding:1.4vh 2.6vh;border-radius:1vh;background:rgba(0,0,0,.7);text-align:center;max-width:80%;white-space:pre-line;font-size:2.8vh;', root);

    const top = mk('div', 'position:absolute;left:0;right:0;top:0;padding:3.5vh 4vw 8vh;opacity:0;-webkit-transition:opacity .25s;transition:opacity .25s;' +
      'background:linear-gradient(180deg,rgba(0,0,0,.75),rgba(0,0,0,0));', root);
    const titleEl = mk('div', 'font-size:3.4vh;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-right:12vh;', top, opts.title || '');
    const clockEl = mk('div', 'position:absolute;right:4vw;top:3.5vh;font-size:3vh;font-weight:600;font-variant-numeric:tabular-nums;', top, clockText());

    const bottom = mk('div', 'position:absolute;left:0;right:0;bottom:0;padding:12vh 4vw 4vh;opacity:0;-webkit-transition:opacity .25s;transition:opacity .25s;' +
      'background:linear-gradient(0deg,rgba(0,0,0,.88),rgba(0,0,0,0));', root);

    // seek preview (above the bar)
    const PW = 200 * 1.35, PH = 112 * 1.35;            // preview size in px at 1080p
    const preview = mk('div', 'position:absolute;display:none;width:' + PW + 'px;text-align:center;', bottom);
    const pImg = mk('div', 'width:' + PW + 'px;height:' + PH + 'px;border-radius:8px;border:2px solid ' + ACCENT + ';background-color:#000;background-repeat:no-repeat;', preview);
    const pTime = mk('div', 'font-size:2.4vh;font-weight:700;margin-top:.6vh;text-shadow:0 0 4px #000;', preview, '0:00');

    // control bar
    const chipRow = mk('div', 'display:flex;align-items:center;margin-bottom:2.4vh;', bottom);
    const chips = [];
    const ICONS = {
      rew: '<svg width="28" height="28" viewBox="0 0 24 24"><path fill="currentColor" d="M12 5V2L7 6.5 12 11V8a5 5 0 1 1-5 5H5a7 7 0 1 0 7-8z"/></svg>',
      fwd: '<svg width="28" height="28" viewBox="0 0 24 24"><path fill="currentColor" d="M12 5V2l5 4.5L12 11V8a5 5 0 1 0 5 5h2a7 7 0 1 1-7-8z"/></svg>',
      play: '<svg width="30" height="30" viewBox="0 0 24 24"><path fill="currentColor" d="M7 4.5v15l13-7.5z"/></svg>',
      pause: '<svg width="30" height="30" viewBox="0 0 24 24"><path fill="currentColor" d="M6 4h4.5v16H6zM13.5 4H18v16h-4.5z"/></svg>',
      info: '<svg width="28" height="28" viewBox="0 0 24 24"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 15h-2v-6h2zm0-8h-2V7h2z"/></svg>',
    };
    const addChip = (id, html, run, wide) => {
      const el = mk('div', 'display:-webkit-box;display:flex;align-items:center;justify-content:center;height:6.4vh;min-width:' + (wide ? '0' : '6.4vh') + ';padding:0 ' + (wide ? '2.4vh' : '1.6vh') +
        ';margin-right:1.6vh;border-radius:3.2vh;font-size:2.4vh;font-weight:700;white-space:nowrap;border:3px solid transparent;box-sizing:border-box;', chipRow);
      el.innerHTML = html;
      chips.push({ id, el, run });
      return chips.length - 1;
    };
    const cRew = addChip('rew', ICONS.rew + '<span style="margin-left:.6vh">10</span>', () => scrub(-10000), false);
    const cPlay = addChip('play', ICONS.play, () => togglePause(), false);
    const cFwd = addChip('fwd', '<span style="margin-right:.6vh">10</span>' + ICONS.fwd, () => scrub(10000), false);
    const cAudio = addChip('audio', 'Audio', () => openPanel('audio'), true);
    const cSubs = addChip('subs', 'Subtitles Off', () => openPanel('subs'), true);
    const cAa = addChip('aa', 'Aa', () => openPanel('style'), true);
    const cInfo = addChip('info', ICONS.info, () => openPanel('info'), false);

    // seek row
    const seekRow = mk('div', 'display:flex;align-items:center;padding:.6vh 0;', bottom);
    const tCur = mk('div', 'min-width:11vh;font-size:2.6vh;font-weight:600;font-variant-numeric:tabular-nums;', seekRow, '0:00');
    const bar = mk('div', 'position:relative;flex:1;height:1vh;margin:0 2vh;border-radius:1vh;background:rgba(255,255,255,.28);', seekRow);
    const fill = mk('div', 'height:100%;width:0;border-radius:1vh;background:' + ACCENT + ';', bar);
    const knob = mk('div', 'position:absolute;top:50%;left:0;width:2.2vh;height:2.2vh;margin:-1.1vh 0 0 -1.1vh;border-radius:50%;background:#e9e4ff;', bar);
    const tTot = mk('div', 'min-width:11vh;text-align:right;font-size:2.6vh;font-weight:600;font-variant-numeric:tabular-nums;', seekRow, '0:00');

    // side panel
    const panelEl = mk('div', 'position:absolute;right:4vw;top:11vh;width:40vw;display:none;padding:2.2vh 2vw;border-radius:2vh;box-sizing:border-box;' +
      'background:rgba(20,12,45,.95);border:2px solid rgba(157,138,255,.35);', root);

    /* ------------------------------------------------------------ small helpers */
    const log = (m) => { try { dlog('avplay', m); } catch (e) { /* ignore */ } };
    const state = () => { try { return av.getState(); } catch (e) { return ''; } };
    const isPlaying = () => state() === 'PLAYING';

    const say = (t, kind) => {
      msgKind = t ? (kind || '') : '';
      msgEl.textContent = t || '';
      msgEl.style.display = t ? 'block' : 'none';
    };

    // the user's height; while the controls are up the text sits above them (not while choosing a style: then you see the real spot)
    let styleOpen = false;
    const placeSub = () => {
      const lift = osdOn && !styleOpen;
      subEl.style.bottom = (lift ? Math.max(style.pos, 27) : style.pos) + '%';
    };
    const applySubStyle = () => {
      const px = Math.round(style.size * 2 * (window.innerHeight || 1080) / 1080);
      subEl.style.fontSize = px + 'px';
      subEl.style.fontWeight = String(FONTS[style.font].w);
      subEl.style.color = COLORS[style.color].css;
      subEl.style.textShadow = '0 0 4px #000,0 0 8px #000,2px 2px 4px #000';
      placeSub();
    };
    applySubStyle();

    const langTag = (s) => {
      const l = String((s && (s.lang || s.langName)) || '').trim();
      if (!l) return '';
      return (l.length <= 3 ? l : l.slice(0, 2)).toUpperCase();
    };
    const updateChipLabels = () => {
      chips[cPlay].el.innerHTML = userPaused ? ICONS.play : ICONS.pause;
      chips[cSubs].el.textContent = 'Subtitles ' + (curSub ? (langTag(curSub) || 'On') : 'Off');
      chips[cAudio].el.textContent = 'Audio' + (audioList.length > 1 && curAudio !== null && audioList[curAudio] ? ' ' + (audioList[curAudio].short || '') : '');
    };

    /* ------------------------------------------------------------ focus / controls */
    let zone = 'ctrl';          // 'ctrl' = button row, 'seek' = seek bar
    let focusIdx = cPlay;
    const paintFocus = () => {
      chips.forEach((c, i) => {
        const on = osdOn && !panel && zone === 'ctrl' && i === focusIdx;
        c.el.style.background = on ? '#fff' : 'rgba(255,255,255,.16)';
        c.el.style.color = on ? DARK : '#fff';
        c.el.style.borderColor = on ? DEEP : 'transparent';
      });
      const sOn = osdOn && !panel && zone === 'seek';
      bar.style.height = sOn ? '1.5vh' : '1vh';
      knob.style.boxShadow = sOn ? '0 0 0 .7vh rgba(157,138,255,.45)' : 'none';
      knob.style.background = sOn ? '#fff' : '#e9e4ff';
    };

    const refreshOsd = () => {
      const shown = pendingSeek !== null ? pendingSeek : curMs;
      tCur.textContent = fmtTime(shown);
      tTot.textContent = fmtTime(durMs);
      const frac = durMs ? Math.max(0, Math.min(1, shown / durMs)) : 0;
      fill.style.width = (frac * 100) + '%';
      knob.style.left = (frac * 100) + '%';
      clockEl.textContent = clockText();
      updateChipLabels();
      paintFocus();
    };

    const setOverlayVisible = (on) => {
      osdOn = on;
      top.style.opacity = on ? '1' : '0';
      bottom.style.opacity = on ? '1' : '0';
      placeSub();
      if (!on) hidePreview();
      refreshOsd();
    };
    const armHide = () => {
      clearTimeout(osdTimer);
      if (userPaused || panel || pendingSeek !== null) return;
      osdTimer = setTimeout(() => { if (!panel && !userPaused && pendingSeek === null) setOverlayVisible(false); }, 4000);
    };
    const showOsd = () => { setOverlayVisible(true); armHide(); };

    /* ------------------------------------------------------------ trick-play preview */
    const trick = { ok: false, interval: 0, tw: 0, th: 0, cols: 0, rows: 0, count: 0, sheets: 0, ready: 0, loaded: [], stop: false };
    const trickBase = (!opts.apiBase && opts.progressUrl && /\/progress$/.test(opts.progressUrl) && opts.movieId)   // no previews for a friend's film
      ? opts.progressUrl.replace(/\/progress$/, '') + '/trickplay/' + encodeURIComponent(opts.movieId) : '';
    const trickLoop = (attempt) => {
      if (trick.stop || closed || !trickBase || attempt > 720) return;
      let wait = 15000;
      fetch(trickBase).then((r) => {
        if (r.status === 404) { trick.stop = true; return null; }
        if (r.status !== 200) { wait = 4000; return null; }
        return r.json();
      }).then((j) => {
        if (j && j.sheets > 0) {
          if (!trick.ok) {
            trick.interval = j.interval; trick.tw = j.tileW; trick.th = j.tileH; trick.cols = j.cols; trick.rows = j.rows;
            trick.count = j.count; trick.sheets = j.sheets; trick.ok = true;
          }
          trick.ready = j.ready;
          for (let n = 0; n < trick.ready && n < trick.sheets; n++) {
            if (!trick.loaded[n]) {
              const img = new Image();
              img.src = trickBase + '/' + n + '.jpg';
              trick.loaded[n] = img;
            }
          }
          if (j.done && trick.loaded.length >= trick.sheets) trick.stop = true;
          wait = trick.loaded.length < trick.ready ? 2000 : 10000;
        }
      }).catch(() => {}).then(() => { if (!trick.stop && !closed) setTimeout(() => trickLoop(attempt + 1), wait); });
    };
    function hidePreview() { preview.style.display = 'none'; }
    const showPreview = (posMs, frac) => {
      if (!trick.ok || trick.count <= 0) { hidePreview(); return; }
      const tile = Math.max(0, Math.min(trick.count - 1, Math.floor(posMs / 1000 / trick.interval)));
      const per = trick.cols * trick.rows;
      const sheet = Math.floor(tile / per);
      const img = trick.loaded[sheet];
      if (!img || !img.complete || !img.naturalWidth) { hidePreview(); return; }
      const idx = tile % per, x = (idx % trick.cols) * trick.tw, y = Math.floor(idx / trick.cols) * trick.th;
      const sc = PW / trick.tw;
      pImg.style.backgroundImage = 'url("' + img.src + '")';
      pImg.style.backgroundSize = (trick.cols * trick.tw * sc) + 'px ' + (trick.rows * trick.th * sc) + 'px';
      pImg.style.backgroundPosition = (-x * sc) + 'px ' + (-y * sc) + 'px';
      pTime.textContent = fmtTime(posMs);
      preview.style.display = 'block';
      // horizontally above the knob, clamped to the screen; vertically just over the chip row
      const bw = bottom.clientWidth || 1920, bl = bar.getBoundingClientRect();
      let left = bl.left + frac * bl.width - PW / 2;
      left = Math.max(16, Math.min(bw - PW - 16, left));
      preview.style.left = left + 'px';
      const rowTop = chipRow.offsetTop;
      preview.style.top = (rowTop - PH - 56) + 'px';
    };

    /* ------------------------------------------------------------ progress back to the server */
    const report = (force) => {
      if (!opts.progressUrl || !opts.movieId || !(curMs > 0)) return;
      const now = Date.now();
      if (!force && now - lastReport < 10000) return;
      lastReport = now;
      try {
        fetch(opts.progressUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: opts.movieId, positionMs: Math.round(curMs), durationMs: Math.round(durMs) }),
        }).catch(() => {});
      } catch (e) { /* ignore */ }
    };

    /* ------------------------------------------------------------ leaving */
    let onKey = null;
    const finish = (err) => {
      if (closed) return;
      closed = true;
      trick.stop = true;
      clearTimeout(seekTimer); clearTimeout(osdTimer); clearTimeout(subTimer); clearInterval(clockTimer); clearInterval(guardTimer);
      clearInterval(liveStatusTimer);
      if (!err) report(true);
      log('closing at ' + Math.round(curMs / 1000) + ' s' + (err ? ' (error)' : ''));
      try { av.stop(); } catch (e) { /* not playing */ }
      try { av.close(); } catch (e) { /* already closed */ }
      if (live) { stopLive(apiBase, live.sessionId, 'player closed'); live = null; }
      if (subChunks) { subChunks.stop(); subChunks = null; }
      window.removeEventListener('keydown', onKey, true);
      setInputBlock(null);
      if (root.parentNode) root.parentNode.removeChild(root);
      if (holder.parentNode) holder.parentNode.removeChild(holder);
      docEl.style.removeProperty('background');
      bodyEl.style.removeProperty('background');
      if (rootEl) rootEl.style.visibility = '';
      if (err) reject(err);
      else resolve({ positionMs: Math.round(curMs), durationMs: Math.round(durMs) });
    };
    const fail = (message) => {
      if (endWith) return;
      endWith = { err: prepared ? null : new Error(message.split('\n')[0]) };
      log('FAILED: ' + message.replace(/\n/g, ' | '));
      say(message + '\n\n(press any key)');
      setTimeout(() => finish(endWith.err), 90000);
    };

    /* ------------------------------------------------------------ playback actions */
    const togglePause = (key) => {
      if (!prepared) return;
      const playing = isPlaying();
      if (key === 19 || (key !== 415 && playing)) { userPaused = true; try { av.pause(); } catch (e) { /* ignore */ } report(true); }
      else { userPaused = false; try { av.play(); } catch (e) { /* ignore */ } }
      showOsd();
      if (userPaused) clearTimeout(osdTimer);          // stays on screen while paused
    };

    // move the position by a step; several presses = one jump, after a short pause (with a preview picture)
    const scrub = (delta) => {
      if (!prepared) return;
      const base = pendingSeek !== null ? pendingSeek : curMs;
      let t = base + delta;
      if (durMs) t = Math.min(t, durMs - 1000);
      pendingSeek = Math.max(0, t);
      setOverlayVisible(true);
      clearTimeout(osdTimer);
      const frac = durMs ? pendingSeek / durMs : 0;
      showPreview(pendingSeek, frac);
      clearTimeout(seekTimer);
      seekTimer = setTimeout(commitSeek, 700);
    };
    function commitSeek() {
      clearTimeout(seekTimer);
      if (pendingSeek === null) return;
      const to = Math.round(pendingSeek);
      pendingSeek = null;
      curMs = to;
      hidePreview();
      if (!cues.length && curSub && curSub.k === 'ext') subEl.textContent = '';
      log('seek to ' + Math.round(to / 1000) + ' s');
      if (live) liveSeek(to);
      else { try { av.seekTo(to, () => {}, (e) => log('seek failed: ' + describeError(e))); } catch (e) { /* ignore */ } }
      refreshOsd();
      armHide();
    }

    /* ------------------------------------------------------------ live session: seek / restart */
    const refreshLiveStatus = () => {
      if (!live) return Promise.resolve(null);
      const id = live.sessionId;
      return liveStatus(apiBase, id).then((st) => {
        if (st && live && live.sessionId === id) { live.availableFrom = st.availableFrom; live.availableTo = st.availableTo; live.complete = st.complete; }
        return st;
      });
    };
    // inside what the server has made: a normal seek in the stream; otherwise a new session there
    function liveSeek(toMs) {
      const cur = live;
      refreshLiveStatus().then((st) => {
        if (closed || live !== cur) return;
        if (!st) { restartLive(toMs, liveTrack, 'session gone'); return; }
        const rel = toMs - Math.round(cur.filmStart * 1000);
        const from = Math.round((st.availableFrom || 0) * 1000), to = Math.round((st.availableTo || 0) * 1000) - (st.complete ? 500 : 4000);
        if (rel >= from && rel <= to) {
          try {
            av.seekTo(rel, () => log('live seek done'), (e) => { log('live seek failed: ' + describeError(e) + ', new session'); restartLive(toMs, liveTrack, 'seek failed'); });
          } catch (e) { restartLive(toMs, liveTrack, 'seek threw'); }
        } else restartLive(toMs, liveTrack, 'outside ' + Math.round(from / 1000) + '-' + Math.round(to / 1000) + ' s');
      });
    }
    // stop AVPlay, ask the server for a new session at toMs (with this audio track), open it and play
    function restartLive(toMs, track, why) {
      if (closed) return;
      if (restarting) { log('restart already running, ignored (' + why + ')'); return; }
      restarting = true;
      log('live restart at ' + Math.round(toMs / 1000) + ' s, audio ' + track + ' (' + why + ')');
      const wasPaused = userPaused;
      const old = live;
      prepared = false;
      curMs = toMs;
      subEl.textContent = "";
      say('Loading…');
      try { av.stop(); } catch (e) { /* ignore */ }
      try { av.close(); } catch (e) { /* ignore */ }
      startLive({ base: apiBase, id: opts.movieId, audioTrack: track, startAt: toMs / 1000, replaceSessionId: old && old.sessionId, dv: dvMode || undefined, cancelled: () => closed })
        .then((next) => {
          if (closed) { stopLive(apiBase, next.sessionId, 'player closed while restarting'); return; }
          live = next; liveTrack = track; liveEdgeChecked = false;
          log('live session ' + next.sessionId.slice(0, 8) + ', film time of stream 0 = ' + next.filmStart.toFixed(2) + ' s');
          openStream(next.url, () => {
            prepared = true;
            restarting = false;
            try { av.setSilentSubtitle(true); } catch (e) { /* ignore */ }
            try { av.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX'); } catch (e) { /* ignore */ }
            say('');
            if (wasPaused) { userPaused = true; refreshOsd(); return; }
            try { av.play(); } catch (e) { fail('Could not start playback.'); }
          });
        })
        .catch((e) => {
          restarting = false;
          if (closed || (e && e.message === 'cancelled')) return;
          live = null;
          fail('The server could not continue the stream:\n' + (e && e.message ? e.message : e));
        });
    }

    /* ------------------------------------------------------------ tracks */
    const avTracks = (type) => {
      try { return (av.getTotalTrackInfo() || []).filter((t) => t.type === type); } catch (e) { return []; }
    };
    const langOfTrack = (t) => String(firstOf(parseExtra(t && t.extra_info), ['language', 'tracklang', 'lang']) || '').toLowerCase();

    const buildTrackLists = () => {
      const audios = avTracks('AUDIO'), texts = avTracks('TEXT');
      audioList = []; subList = [];
      const conv = typeof opts.convertedFrom === 'number';
      if (liveWanted) {
        // the stream holds one (encoded) audio track; another choice starts a new session
        (data && data.audio ? data.audio : []).forEach((a) => {
          audioList.push({ label: a.label || 'Audio ' + (a.index + 1), short: (a.lang || '').toUpperCase(), sel: null, srv: a.index });
        });
        if (data) {
          (data.subs || []).filter((s) => !s.image).forEach((s) => {
            subList.push({ k: 'ext', embIndex: s.index, url: embeddedSubUrl(apiBase, opts.movieId, s.index), rel: null, mime: 'text/vtt',
              label: s.label || 'Subtitle ' + (s.index + 1), lang: s.lang, langName: s.langName, forced: s.forced });
          });
          (data.external || []).forEach((x) => {
            subList.push({ k: 'ext', url: absoluteUrl(host, x.url), rel: x.url, mime: x.mime, label: x.label || 'External subtitle', lang: x.lang, langName: x.langName, forced: x.forced });
          });
        }
        return;
      }
      if (data && data.audio && data.audio.length) {
        data.audio.forEach((a) => {
          if (conv && a.index !== opts.convertedFrom) return;           // a converted copy holds just that track
          const sel = conv ? (audios[0] ? audios[0].index : null) : (audios[a.index] ? audios[a.index].index : null);
          audioList.push({ label: a.label || 'Audio ' + (a.index + 1), short: (a.lang || '').toUpperCase(), sel, srv: a.index });
        });
      } else {
        audios.forEach((t, n) => audioList.push({ label: 'Audio ' + (n + 1) + (langOfTrack(t) ? ' · ' + langOfTrack(t) : ''), short: langOfTrack(t).toUpperCase(), sel: t.index, srv: n }));
      }
      // embedded subtitles: the TV lists only the tracks it can show as text, so match by position when the counts agree
      const emb = data && data.subs ? data.subs : [];
      const nonImg = emb.filter((s) => !s.image);
      const textFor = (s) => {
        if (!texts.length) return null;
        if (texts.length === emb.length) return texts[s.index] || null;
        if (texts.length === nonImg.length) return texts[nonImg.indexOf(s)] || null;
        const m = texts.filter((t) => { const l = langOfTrack(t); return l && s.lang && (l === s.lang || l.slice(0, 2) === String(s.lang).slice(0, 2)); });
        return m[0] || null;
      };
      if (data && apiBase && opts.movieId) {
        // Embedded TEXT subtitles come from the server (exactly the chosen track, by its number), drawn by this overlay.
        // Matching our list to AVPlay's own TEXT list went wrong when the counts differ (many tracks, several of one
        // language, unknown language): e.g. "English" and "English SDH" both landed on the English *forced* track.
        // AVPlay's track (avSel) is only kept as a fallback when the server cannot send the subtitle.
        nonImg.forEach((s) => {
          const t = textFor(s);
          subList.push({ k: 'ext', embIndex: s.index, url: embeddedSubUrl(apiBase, opts.movieId, s.index), rel: null, mime: 'text/vtt',
            label: s.label || 'Subtitle ' + (s.index + 1), lang: s.lang, langName: s.langName, forced: s.forced, avSel: t ? t.index : null });
        });
        (data.external || []).forEach((x) => {
          subList.push({ k: 'ext', url: absoluteUrl(host, x.url), rel: x.url, mime: x.mime, label: x.label || 'External subtitle', lang: x.lang, langName: x.langName, forced: x.forced });
        });
      } else if (data) {
        nonImg.forEach((s) => {
          const t = textFor(s);
          if (t) subList.push({ k: 'emb', i: s.index, label: s.label || 'Subtitle ' + (s.index + 1), lang: s.lang, langName: s.langName, forced: s.forced, sel: t.index });
        });
        (data.external || []).forEach((x) => {
          subList.push({ k: 'ext', url: absoluteUrl(host, x.url), rel: x.url, mime: x.mime, label: x.label || 'External subtitle', lang: x.lang, langName: x.langName, forced: x.forced });
        });
      } else {
        texts.forEach((t, n) => subList.push({ k: 'emb', i: n, label: 'Subtitle ' + (n + 1) + (langOfTrack(t) ? ' · ' + langOfTrack(t) : ''), lang: langOfTrack(t), sel: t.index }));
        if (opts.subUrl) subList.push({ k: 'ext', url: opts.subUrl, rel: opts.subUrl, mime: opts.subMime, label: 'External subtitle', lang: opts.subLang });
      }
    };

    const saveChoice = (patch) => {
      if (!opts.movieId) return;
      try {
        const all = loadChoices();
        all[opts.movieId] = Object.assign({}, all[opts.movieId], patch);
        saveChoices(all);
      } catch (e) { /* ignore */ }
    };

    const selectAudio = (n, remember) => {
      const a = audioList[n];
      if (live && a) {
        if (n === curAudio) return;
        curAudio = n;
        if (remember) saveChoice({ a: a.srv });
        refreshOsd();
        restartLive(curMs, a.srv, 'audio -> ' + a.label);
        return;
      }
      if (!a || a.sel === null || a.sel === undefined) return;
      try { av.setSelectTrack('AUDIO', a.sel); curAudio = n; log('audio -> ' + a.label); } catch (e) { log('audio switch failed: ' + describeError(e)); return; }
      if (remember && typeof opts.convertedFrom !== 'number' && typeof a.srv === 'number') saveChoice({ a: a.srv });
      refreshOsd();
    };

    // null = subtitles off
    const selectSub = (entry, remember) => {
      if (subChunks) { subChunks.stop(); subChunks = null; }
      if (remember) subSticky = true;                 // the viewer chose in the menu: the start-up re-apply must leave it alone
      clearTimeout(subTimer);
      subEl.textContent = '';
      cues = [];
      curSub = entry;
      if (!entry) {
        try { av.setSilentSubtitle(true); } catch (e) { /* ignore */ }
        log('subtitles off');
        if (remember) saveChoice({ s: 'off' });
      } else if (entry.k === 'emb') {
        try { av.setSelectTrack('TEXT', entry.sel); av.setSilentSubtitle(false); } catch (e) { log('subtitle switch failed: ' + describeError(e)); }
        log('subtitles -> ' + entry.label);
        if (remember) saveChoice({ s: { k: 'emb', i: entry.i } });
      } else {
        try { av.setSilentSubtitle(true); } catch (e) { /* ignore */ }
        if (subChunks) { subChunks.stop(); subChunks = null; }
        if (typeof entry.embIndex === 'number') {
          // embedded text subtitle (live mode): the minutes around the play position first, the rest while playing
          say('Loading subtitles…', 'sub');
          cues = [];
          subChunks = createSubChunks({
            url: entry.url,
            onText: (t) => {
              if (msgKind === 'sub') say('');
              if (curSub !== entry) return;
              mergeCues(cues, parseCues(t), (c) => c.s);
              updateCue(curMs);
            },
            onError: (e) => {
              if (msgKind === 'sub') say('');
              log('subtitle piece failed: ' + describeError(e));
              // nothing loaded yet and the TV has this track itself: let AVPlay show it instead
              if (curSub === entry && !cues.length && !live && entry.avSel !== null && entry.avSel !== undefined) {
                if (subChunks) { subChunks.stop(); subChunks = null; }
                log('subtitles -> AVPlay track ' + entry.avSel + ' (server could not send it)');
                curSub = { k: 'emb', i: entry.embIndex, sel: entry.avSel, label: entry.label };
                try { av.setSelectTrack('TEXT', entry.avSel); av.setSilentSubtitle(false); } catch (err) { /* ignore */ }
              }
            },
          });
          subChunks.need(curMs / 1000);
        } else fetch(entry.url).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); }).then((t) => {
          if (msgKind === 'sub') say('');
          if (curSub !== entry) return;
          cues = parseCues(t);
          if (!cues.length) { say('This subtitle format is not supported on this TV.'); setTimeout(() => { if (msgEl.textContent.indexOf('subtitle format') >= 0) say(''); }, 3500); }
        }).catch((e) => { if (msgKind === 'sub') say(''); log('subtitle load failed: ' + describeError(e)); });
        log('subtitles -> ' + entry.label);
        if (remember && typeof entry.embIndex === 'number') saveChoice({ s: { k: 'emb', i: entry.embIndex } });
        else if (remember) saveChoice({ s: { k: 'ext', url: entry.rel, mime: entry.mime, lang: entry.lang, embCount: data && data.subs ? data.subs.length : 0 } });
      }
      refreshOsd();
    };

    // AVPlay ignores setSelectTrack('TEXT') / setSilentSubtitle(false) until the film is really playing, so the choice made in
    // onPrepared (the one from the start screen) can be lost. This applies the wanted embedded track again once time is moving,
    // and again after the resume jump. A choice the viewer makes later in the menu (subSticky) is never overridden.
    let subWanted = null, subRetries = 0, subSticky = false;
    const reapplySub = (why) => {
      if (closed || subSticky || !subWanted || subWanted.k !== 'emb' || curSub !== subWanted) return;
      try {
        av.setSelectTrack('TEXT', subWanted.sel);
        av.setSilentSubtitle(false);
        log('subtitles re-applied (' + why + ') -> ' + subWanted.label);
      } catch (e) { log('subtitle re-apply failed: ' + describeError(e)); }
    };

    const updateCue = (ms) => {
      if (subChunks && curSub && curSub.embIndex !== undefined) subChunks.need(ms / 1000);
      if (!curSub || curSub.k !== 'ext' || !cues.length) return;
      let hit = null;
      for (let i = 0; i < cues.length; i++) {
        if (cues[i].s > ms) break;
        if (ms < cues[i].e) hit = cues[i];
      }
      const t = hit ? hit.t : '';
      if (subEl.textContent !== t) subEl.textContent = t;
    };

    /* ------------------------------------------------------------ side panels */
    let panel = null;           // { type, items, idx, off, row }
    const VISIBLE = 7;

    function openPanel(type) {
      clearTimeout(osdTimer);
      if (type === 'audio') {
        const items = audioList.map((a, n) => ({ label: a.label, active: n === curAudio, run: () => { selectAudio(n, true); closePanel(); } }));
        if (!items.length) items.push({ label: 'No audio tracks reported', active: false, run: () => closePanel() });
        panel = { type, title: 'Audio', items, idx: Math.max(0, items.findIndex((x) => x.active)), off: 0 };
      } else if (type === 'subs') {
        const items = [{ label: 'Off', active: !curSub, run: () => { selectSub(null, true); closePanel(); } }];
        subList.forEach((s) => items.push({ label: s.label, active: curSub === s, run: () => { selectSub(s, true); closePanel(); } }));
        panel = { type, title: 'Subtitles', items, idx: Math.max(0, items.findIndex((x) => x.active)), off: 0 };
      } else if (type === 'style') {
        panel = { type, title: 'Subtitle style', row: 0 };
        subEl.textContent = 'This is how subtitles will look.';
        styleOpen = true; placeSub();
      } else {
        panel = { type: 'info', title: 'Info', lines: infoLines(), off: 0 };
      }
      renderPanel();
    }
    function closePanel() {
      panel = null;
      panelEl.style.display = 'none';
      if (subEl.textContent === 'This is how subtitles will look.') subEl.textContent = '';
      styleOpen = false; placeSub();
      refreshOsd();
      armHide();
    }
    const rowCss = (on) => 'display:flex;align-items:center;height:5.6vh;padding:0 1.6vh;margin-bottom:.6vh;border-radius:1.2vh;font-size:2.4vh;font-weight:600;' +
      'border:3px solid ' + (on ? DEEP : 'transparent') + ';background:' + (on ? '#fff' : 'rgba(255,255,255,.08)') + ';color:' + (on ? DARK : '#fff') + ';';

    function renderPanel() {
      if (!panel) return;
      panelEl.style.display = 'block';
      panelEl.innerHTML = '';
      mk('div', 'font-size:2.8vh;font-weight:800;margin-bottom:1.6vh;color:' + ACCENT + ';', panelEl, panel.title);
      if (panel.items) {
        if (panel.idx < panel.off) panel.off = panel.idx;
        if (panel.idx >= panel.off + VISIBLE) panel.off = panel.idx - VISIBLE + 1;
        panel.items.slice(panel.off, panel.off + VISIBLE).forEach((it, k) => {
          const on = panel.off + k === panel.idx;
          const r = mk('div', rowCss(on), panelEl);
          mk('div', 'width:3vh;font-weight:800;color:' + (on ? DEEP : ACCENT) + ';', r, it.active ? '✓' : '');
          mk('div', 'flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;', r, it.label);
        });
        if (panel.items.length > VISIBLE) mk('div', 'font-size:2vh;color:' + MUTED + ';margin-top:.6vh;text-align:center;', panelEl, (panel.idx + 1) + ' / ' + panel.items.length);
      } else if (panel.type === 'style') {
        const rows = [
          ['Color', COLORS[style.color].name],
          ['Size', style.size + ' sp'],
          ['Font', FONTS[style.font].name],
          ['Position', style.pos + ' %'],
        ];
        rows.forEach((rw, n) => {
          const on = n === panel.row;
          const r = mk('div', rowCss(on), panelEl);
          mk('div', 'width:14vh;', r, rw[0]);
          mk('div', 'flex:1;text-align:center;', r, '◀  ' + rw[1] + '  ▶');
        });
        mk('div', 'font-size:2vh;color:' + MUTED + ';margin-top:1vh;', panelEl, 'Up / Down: choose   Left / Right: change   Back: done');
      } else {
        const lines = panel.lines;
        const win = lines.slice(panel.off, panel.off + 11);
        win.forEach((ln) => {
          if (ln.head) mk('div', 'font-size:2.2vh;font-weight:800;color:' + ACCENT + ';margin:1.2vh 0 .4vh;text-transform:uppercase;letter-spacing:.1vh;', panelEl, ln.head);
          else {
            const r = mk('div', 'display:flex;font-size:2.3vh;line-height:3.4vh;', panelEl);
            mk('div', 'width:15vh;color:' + MUTED + ';', r, ln.k);
            mk('div', 'flex:1;font-weight:600;word-break:break-word;', r, ln.v);
          }
        });
        if (lines.length > 11) mk('div', 'font-size:2vh;color:' + MUTED + ';margin-top:.8vh;text-align:center;', panelEl, 'Up / Down: scroll');
      }
    }

    function infoLines() {
      const L = [];
      let infos = [];
      try { infos = av.getCurrentStreamInfo() || []; } catch (e) { infos = []; }
      const of = (type) => infos.filter((x) => x.type === type);
      L.push({ head: 'Video' });
      const v = parseExtra((of('VIDEO')[0] || {}).extra_info);
      const w = Number(firstOf(v, ['width', 'videowidth'])), h = Number(firstOf(v, ['height', 'videoheight']));
      const vcodec = firstOf(v, ['fourcc', 'codec', 'codecname', 'videocodec']);
      if (vcodec) L.push({ k: 'Codec', v: String(vcodec) });
      if (w && h) {
        const badge = w >= 3200 ? '4K' : w >= 1800 ? '1080p' : w >= 1200 ? '720p' : 'SD';
        L.push({ k: 'Resolution', v: w + ' × ' + h + '  (' + badge + ')' });
      }
      const fps = firstOf(v, ['framerate', 'fps', 'framespersecond']);
      if (fps) L.push({ k: 'Frame rate', v: String(fps) + ' fps' });
      const vbr = Number(firstOf(v, ['bitrate', 'videobitrate']));
      if (vbr) L.push({ k: 'Bitrate', v: (vbr > 100000 ? (vbr / 1e6).toFixed(1) : vbr) + ' Mbps' });
      if (!vcodec && !(w && h)) L.push({ k: 'Details', v: 'Not reported by the TV' });
      L.push({ k: 'Aspect', v: 'Original ratio (letterbox)' });

      L.push({ head: 'Audio' });
      const a = parseExtra((of('AUDIO')[0] || {}).extra_info);
      const ca = curAudio !== null ? audioList[curAudio] : null;
      if (ca) L.push({ k: 'Track', v: ca.label });
      const acodec = firstOf(a, ['fourcc', 'codec', 'codecname', 'audiocodec']);
      if (acodec) L.push({ k: 'Codec', v: String(acodec) });
      const ch = firstOf(a, ['channels', 'channelcount', 'audiochannels']);
      if (ch) L.push({ k: 'Channels', v: String(ch) });
      const sr = Number(firstOf(a, ['samplerate', 'samplingrate']));
      if (sr) L.push({ k: 'Sample rate', v: (sr / 1000).toFixed(sr % 1000 ? 1 : 0) + ' kHz' });
      const abr = Number(firstOf(a, ['bitrate', 'audiobitrate']));
      if (abr) L.push({ k: 'Bitrate', v: (abr > 5000 ? Math.round(abr / 1000) : abr) + ' kbps' });
      const alang = firstOf(a, ['language', 'lang']);
      if (alang) L.push({ k: 'Language', v: String(alang) });
      if (typeof opts.convertedFrom === 'number') L.push({ k: 'Note', v: 'Converted to Dolby Digital by the server' });
      if (live) L.push({ k: 'Note', v: 'Live stream: video copied, audio encoded to Dolby Digital by the server' });

      L.push({ head: 'Subtitles' });
      if (!curSub) L.push({ k: 'Selected', v: 'Off' });
      else {
        L.push({ k: 'Selected', v: curSub.label });
        if (curSub.langName || curSub.lang) L.push({ k: 'Language', v: curSub.langName || curSub.lang });
        L.push({ k: 'Source', v: typeof curSub.embIndex === 'number' ? 'Embedded (sent by the server as text)' : curSub.k === 'ext' ? 'External file' : 'Embedded in the video file' });
      }
      L.push({ head: 'File' });
      L.push({ k: 'Name', v: fileNameOf(opts.url) });
      L.push({ k: 'Length', v: fmtTime(durMs) });
      return L;
    }

    const panelKey = (k) => {
      const p = panel;
      if (p.items) {
        if (k === 38) p.idx = Math.max(0, p.idx - 1);
        else if (k === 40) p.idx = Math.min(p.items.length - 1, p.idx + 1);
        else if (k === 13 || k === 32) { const it = p.items[p.idx]; if (it) it.run(); return; }
      } else if (p.type === 'style') {
        if (k === 38) p.row = Math.max(0, p.row - 1);
        else if (k === 40) p.row = Math.min(3, p.row + 1);
        else if (k === 37 || k === 39) {
          const d = k === 39 ? 1 : -1;
          if (p.row === 0) style.color = (style.color + d + COLORS.length) % COLORS.length;
          else if (p.row === 1) style.size = Math.max(SIZE_MIN, Math.min(SIZE_MAX, style.size + d * SIZE_STEP));
          else if (p.row === 2) style.font = (style.font + d + FONTS.length) % FONTS.length;
          else style.pos = Math.max(POS_MIN, Math.min(POS_MAX, style.pos + d));
          saveStyle(style);
          applySubStyle();
        } else if (k === 13) { closePanel(); return; }
      } else {
        if (k === 38) p.off = Math.max(0, p.off - 1);
        else if (k === 40) p.off = Math.min(Math.max(0, p.lines.length - 11), p.off + 1);
        else if (k === 13) { closePanel(); return; }
      }
      renderPanel();
    };

    /* ------------------------------------------------------------ remote control */
    const back = () => {
      if (panel) { closePanel(); return; }
      if (osdOn) { setOverlayVisible(false); return; }
      finish();
    };

    onKey = (e) => {
      const k = e.keyCode;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (endWith) { if (!e.repeat) finish(endWith.err); return; }
      const once = k === 13 || k === 415 || k === 19 || k === 10252 || k === 10009 || k === 413 || k === 27 || k === 8 || k === 32;
      if (e.repeat && once) return;

      // keys that always do the same thing
      if (k === 10009 || k === 27 || k === 8) { back(); return; }
      if (k === 413) { finish(); return; }
      if (k === 415 || k === 19 || k === 10252) { togglePause(k); return; }
      if (k === 412) { scrub(-30000); return; }
      if (k === 417) { scrub(30000); return; }

      if (panel) { showPanelTick(); panelKey(k); return; }

      if (!osdOn) {
        if (k === 13 || k === 32) { zone = 'ctrl'; focusIdx = cPlay; togglePause(k); }
        else if (k === 37) { zone = 'seek'; scrub(-10000); }
        else if (k === 39) { zone = 'seek'; scrub(10000); }
        else if (k === 40) { zone = 'seek'; showOsd(); }   // Down: the seek bar, the bottom row
        else if (k === 38) { zone = 'ctrl'; showOsd(); }   // Up: the button row above it
        else showOsd();
        return;
      }

      armHide();
      if (zone === 'seek') {
        if (k === 37) scrub(-30000);
        else if (k === 39) scrub(30000);
        else if (k === 38) { commitSeek(); zone = 'ctrl'; refreshOsd(); }   // Up: back to the buttons
        else if (k === 13 || k === 32) { if (pendingSeek !== null) commitSeek(); else togglePause(k); }
        return;
      }
      if (k === 37) focusIdx = Math.max(0, focusIdx - 1);
      else if (k === 39) focusIdx = Math.min(chips.length - 1, focusIdx + 1);
      else if (k === 40) zone = 'seek';                                    // Down: the seek bar under the buttons
      else if (k === 13 || k === 32) { chips[focusIdx].run(); return; }
      refreshOsd();
    };
    const showPanelTick = () => { /* panels stay open until closed */ };
    window.addEventListener('keydown', onKey, true);
    setInputBlock(() => {});                   // the app underneath gets no keys while a film plays

    /* ------------------------------------------------------------ start */
    const begin = async () => {
      say('Loading…');
      try { if (tracksHost && opts.movieId) data = await fetchTracks(tracksHost, opts.movieId); } catch (e) { /* tracks unknown */ }
      if (closed) return;
      if (data) log('tracks: ' + data.audio.length + ' audio, ' + data.subs.length + ' embedded subtitles, ' + (data.external || []).length + ' external');

      // wanted audio / subtitle (set by the app from the viewer's earlier choice or the settings)
      let wantAudio = typeof opts.audioIndex === 'number' ? opts.audioIndex : null;
      let wantSub = null;                                       // { k:'emb', i } | { k:'ext', url } | null (off)
      if (opts.subtitleOff) wantSub = null;
      else if (typeof opts.subtitleIndex === 'number') wantSub = { k: 'emb', i: opts.subtitleIndex };
      else if (opts.subUrl) wantSub = { k: 'ext', url: opts.subUrl };
      else if (data && opts.preferredSubtitle && opts.preferredSubtitle !== 'off') {
        const d = defaultSub(data, opts.preferredSubtitle);
        if (d && d.k === 'emb') wantSub = { k: 'emb', i: d.i };
        else if (d && d.k === 'ext') wantSub = { k: 'ext', url: absoluteUrl(host, d.url) };
      }
      if (wantAudio === null && data) { const d = defaultAudio(data, opts.preferredAudio); if (d) wantAudio = d.index; }

      const onPrepared = () => {
        if (closed) return;
        prepared = true;
        try { durMs = av.getDuration() || 0; } catch (e) { /* unknown */ }
        if (live) durMs = filmDurMs || durMs;              // AVPlay only knows the part the server has made so far
        log('prepared, duration ' + Math.round(durMs / 1000) + ' s, state ' + state());
        // ALWAYS hide the TV's own subtitles first; they only come back when the viewer has chosen embedded subtitles
        try { av.setSilentSubtitle(true); } catch (e) { /* ignore */ }
        try { av.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX'); } catch (e) { /* ignore */ }
        buildTrackLists();

        // audio
        let ai = 0;
        if (typeof opts.convertedFrom === 'number') ai = 0;
        else if (wantAudio !== null) { const f = audioList.findIndex((x) => x.srv === wantAudio); if (f >= 0) ai = f; }
        curAudio = audioList.length ? ai : null;
        if (audioList.length && !(typeof opts.convertedFrom === 'number') && ai > 0) selectAudio(ai, false);
        else if (audioList.length && typeof opts.convertedFrom !== 'number') { /* the TV's default is the first track */ }

        // subtitles
        let entry = null;
        if (wantSub) {
          entry = wantSub.k === 'emb' ? subList.find((s) => (s.k === 'emb' && s.i === wantSub.i) || s.embIndex === wantSub.i)
            : subList.find((s) => s.k === 'ext' && s.url === wantSub.url) || { k: 'ext', url: wantSub.url, rel: wantSub.url, mime: opts.subMime, label: 'External subtitle', lang: opts.subLang };
        }
        selectSub(entry || null, false);
        subWanted = entry && entry.k === 'emb' ? entry : null;
        updateChipLabels();
        say('');

        // start playing first, then jump to the resume point (a jump before the first play can leave the TV stuck buffering)
        try { av.play(); } catch (e) { fail('Could not start playback.'); return; }
        log('play() called');
        if (startMs > 5000 && !live) {                        // a live stream already starts at the resume point
          setTimeout(() => {
            if (closed) return;
            log('resuming at ' + Math.round(startMs / 1000) + ' s');
            try {
              av.seekTo(startMs, () => { log('resume seek done'); reapplySub('after resume'); }, (e) => { log('resume seek failed: ' + describeError(e)); say('Could not jump to the saved position.\nPlaying from the start.'); setTimeout(() => { if (msgKind === '') say(''); }, 3500); curMs = 0; });
            } catch (e) { log('resume seek threw: ' + describeError(e)); }
          }, 300);
        }
        showOsd();
        trickLoop(0);
      };

      // Dolby Vision profile 5 (own films only): a live stream with the picture in normal colours
      let info = null;
      if (opts.movieId && apiBase && !opts.apiBase) {
        info = await fetch(apiBase + '/mediainfo/' + encodeURIComponent(opts.movieId)).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (closed) return;
        const v = info && info.video;
        if (v && v.dvProfile === 5 && /hevc/i.test(String(v.codec || '')) && opts.progressUrl) {
          dvMode = 'sdr';
          if (!liveWanted) { liveWanted = true; liveTrack = wantAudio !== null ? wantAudio : 0; }
          log('Dolby Vision profile 5: the server converts the picture to normal colours');
        }
      }
      // live mode: the server makes the stream first (from the resume point)
      let streamUrl = opts.url;
      if (liveWanted) {
        const waitText = opts.apiBase ? 'Your friend\'s server is preparing the film…' : dvMode ? 'Preparing the picture (Dolby Vision to normal colours)…' : 'Preparing Dolby Digital sound…';
        say(waitText);
        try {
          if (!info) info = await fetch(apiBase + '/mediainfo/' + encodeURIComponent(opts.movieId)).then((r) => (r.ok ? r.json() : null)).catch(() => null);
          if (info && info.durationSec) filmDurMs = Math.round(info.durationSec * 1000);
          if (closed) return;
          live = await startLive({ base: apiBase, id: opts.movieId, audioTrack: liveTrack, startAt: startMs / 1000, dv: dvMode || undefined, cancelled: () => closed,
            onWait: (ms) => { if (ms > 4000) say(waitText.replace(/…$/, '… ') + Math.round(ms / 1000) + ' s'); } });
        } catch (e) {
          if (closed || (e && e.message === 'cancelled')) return;
          fail('The server could not make the ' + (dvMode ? 'stream' : 'Dolby Digital stream') + ':\n' + (e && e.message ? e.message : e));
          return;
        }
        if (closed) { stopLive(apiBase, live.sessionId, 'player closed while starting'); live = null; return; }
        streamUrl = live.url;
        log('live session ' + live.sessionId.slice(0, 8) + ', film time of stream 0 = ' + live.filmStart.toFixed(2) + ' s');
        // keep the known range fresh, so a seek can stay inside the stream
        liveStatusTimer = setInterval(() => { if (live && !restarting) refreshLiveStatus(); }, 15000);
      }

      try {
        log('open ' + fileNameOf(streamUrl) + ' (resume ' + Math.round(startMs / 1000) + ' s)');
        openStream(streamUrl, onPrepared);
      } catch (e) {
        fail('Could not start the Samsung player: ' + (e && e.message ? e.message : e));
      }
    };

    const listener = {
      onbufferingstart: () => { log('buffering start'); say('Buffering…', 'buf'); },
      onbufferingprogress: (p) => say('Buffering… ' + p + '%', 'buf'),
      onbufferingcomplete: () => {
        log('buffering complete, state ' + state());
        if (msgKind === 'buf') say('');
        if (prepared && !userPaused && !endWith && state() !== 'PLAYING') { try { av.play(); log('play() after buffering'); } catch (e) { /* ignore */ } }
      },
      oncurrentplaytime: (ms) => {
        lastTimeTick = Date.now();
        if (restarting) return;
        // an EVENT playlist can make a player start at the newest segment; this stream must start at its top
        if (live && !liveEdgeChecked) {
          liveEdgeChecked = true;
          if (ms > 15000) { log('started at ' + Math.round(ms / 1000) + ' s of the stream, jumping to its start'); try { av.seekTo(0); } catch (e) { /* ignore */ } return; }
        }
        if (subWanted && !subSticky && subRetries < 3 && (subRetries === 0 || ms - lastSubTry > 1500)) { subRetries++; lastSubTry = ms; reapplySub('playing, try ' + subRetries); }
        if (pendingSeek === null) curMs = filmMs(ms);
        if (msgKind === 'buf') say('');               // time is moving, so it is not buffering any more
        if (osdOn) refreshOsd();
        updateCue(filmMs(ms));
        report(false);
      },
      onevent: (type, d) => { if (type !== 'PLAYER_MSG_NONE') log('event ' + type + ' ' + (d || '')); },
      onerror: (type) => {
        if (restarting) { log('error while restarting (ignored): ' + type); return; }
        // "Play without sound": the TV cannot decode the audio and may complain on pause / seek. That must not throw the viewer out.
        if (opts.noSound && prepared && !closed) {
          log('ignored error (no sound): ' + type);
          say('The TV can not play the sound of this film.');
          setTimeout(() => { if (msgKind === '') say(''); }, 3500);
          return;
        }
        fail('Playback error: ' + type);
      },
      onsubtitlechange: (duration, text) => {
        if (!curSub || curSub.k !== 'emb') return;     // subtitles are off (or external): ignore what the TV reports
        clearTimeout(subTimer);
        // AVPlay sends a two-line cue as "line 1<br>line 2": keep that break (stripping every tag joined the lines)
        subEl.textContent = String(text || '').replace(/<br\s*\/?>/gi, '\n').replace(/\\N/g, '\n').replace(/<[^>]*>/g, '');
        const d = Number(duration);
        if (text && d > 0) subTimer = setTimeout(() => { subEl.textContent = ''; }, d);
      },
      ondrmevent: () => {},
      onstreamcompleted: () => {
        log('stream completed');
        if (restarting) return;
        if (live && filmDurMs && curMs < filmDurMs - 60000) { restartLive(curMs, liveTrack, 'stream ended early'); return; }
        if (durMs) curMs = durMs;
        finish();
      },
    };

    // open + prepare one stream (the file, or a live session's playlist); used again for every live restart
    function openStream(url, onReady) {
      av.open(url);
      try {                                                   // do not wait for a big pre-buffer before starting
        av.setBufferingParam('PLAYER_BUFFER_FOR_PLAY', 'PLAYER_BUFFER_SIZE_IN_SECOND', 5);
        av.setBufferingParam('PLAYER_BUFFER_FOR_RESUME', 'PLAYER_BUFFER_SIZE_IN_SECOND', 8);
      } catch (e) { log('setBufferingParam not supported: ' + describeError(e)); }
      av.setListener(listener);
      av.setDisplayRect(0, 0, window.innerWidth, window.innerHeight);
      try { av.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX'); } catch (e) { log('setDisplayMethod failed: ' + describeError(e)); }
      av.prepareAsync(onReady, (e) => {
        if (closed) return;
        restarting = false;
        const base = 'Could not open the video\n' + describeError(e) + '\n' + fileNameOf(url);
        fail(base);
        probeUrl(url).then((line) => { if (!closed) say(base + '\n' + line + '\n\n(press any key)'); });
      });
    }

    clockTimer = setInterval(() => { if (osdOn) clockEl.textContent = clockText(); }, 10000);
    // safety net: if the TV paused itself (not the viewer) once buffering is over, start again
    guardTimer = setInterval(() => {
      if (!prepared || closed || userPaused || endWith) return;
      const s = state();
      if ((s === 'PAUSED' || s === 'READY') && msgKind !== 'buf') { try { av.play(); log('guard: play() from ' + s); } catch (e) { /* ignore */ } }
    }, 4000);
    refreshOsd();
    begin();
  });
}
