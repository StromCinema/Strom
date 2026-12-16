// Live TV on an LG TV (webOS): one <video> element plays one channel at a time, with a small on-screen display (number, name, clock).
//
// playLiveLG({ apiBase, index, channels: [{ id, name, fav, streams: [address, ...] }] }) -> Promise<{ index, channelId }>
//
// Remote:  Up / CH-  = the channel before, Down / CH+ = the next one (the same as in the Windows app),
//          OK = show the display, OK again while it is shown (or yellow at once) = favourite on / off, Back or Stop = leave.
// A channel's addresses are tried one after the other: when the TV cannot open the first (the source needs a certificate the TV
// does not know, ...) the next is used; the last one is the Strøm server's own relay. Every channel that played, or did not,
// is reported to the server, which learns from it which channels work.

import { setInputBlock } from './input.js';
import { liveSeen, liveFavorite } from './liveStreams.js';
import { dlog } from './debug.js';

const OPEN_TIMEOUT_MS = 20000;      // an address that has not started playing by then is given up on
const KEY_GAP_MS = 350;             // a held channel key changes channel at most this often

const pad2 = (n) => (n < 10 ? '0' + n : String(n));
const clockText = () => { const d = new Date(); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); };
function mk(tag, css, parent, text) {
  const el = document.createElement(tag);
  if (css) el.style.cssText = css;
  if (text !== undefined) el.textContent = text;
  if (parent) parent.appendChild(el);
  return el;
}

export function playLiveLG(live) {
  return new Promise((resolve, reject) => {
    const channels = (live && Array.isArray(live.channels) ? live.channels : []).filter((c) => c && c.id && Array.isArray(c.streams) && c.streams.length);
    if (!channels.length) { reject(new Error('No channel to play')); return; }

    const apiBase = live.apiBase || '';
    let index = Math.min(Math.max(0, Number(live.index) || 0), channels.length - 1);
    let gen = 0, streamNo = 0, closed = false, playing = false, seenReported = false;
    let osdOn = false, osdTimer = null, openTimer = null, msgTimer = null, clockTimer = null, lastKey = 0;
    const log = (m) => { try { dlog('live', m); } catch (e) { /* ignore */ } };

    const video = document.createElement('video');
    Object.assign(video.style, { position: 'fixed', inset: '0', width: '100%', height: '100%', background: '#000', objectFit: 'contain', zIndex: '99999' });
    video.controls = false;
    video.autoplay = true;
    document.body.appendChild(video);

    const root = mk('div', 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:100000;pointer-events:none;color:#fff;overflow:hidden;font-family:\'Instrument Sans\',Arial,sans-serif;');
    document.body.appendChild(root);
    const top = mk('div', 'position:absolute;left:0;right:0;top:0;padding:3.5vh 4vw 8vh;opacity:0;transition:opacity .25s;background:linear-gradient(180deg,rgba(0,0,0,.78),rgba(0,0,0,0));', root);
    const row = mk('div', 'display:flex;align-items:center;', top);
    mk('div', 'font-size:2.2vh;font-weight:800;letter-spacing:.12em;padding:.5vh 1.4vh;border-radius:.8vh;background:#e5484d;margin-right:2vh;', row, 'LIVE');
    const numEl = mk('div', 'font-size:3.4vh;font-weight:700;color:#b3a8d4;margin-right:2vh;font-variant-numeric:tabular-nums;', row, '');
    const nameEl = mk('div', 'font-size:3.8vh;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:60vw;', row, '');
    const starEl = mk('div', 'font-size:3.4vh;color:#ffd45c;margin-left:1.6vh;', row, '');
    const clockEl = mk('div', 'position:absolute;right:4vw;top:3.5vh;font-size:3vh;font-weight:600;font-variant-numeric:tabular-nums;', top, clockText());
    mk('div', 'margin-top:1.2vh;font-size:2.2vh;color:#b3a8d4;', top, 'Up / Down or CH+ / CH-: change channel   ·   OK or yellow: favourite   ·   Back: leave');
    const msgEl = mk('div', 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);display:none;font-weight:600;padding:1.4vh 2.6vh;border-radius:1vh;background:rgba(0,0,0,.72);text-align:center;max-width:80%;white-space:pre-line;font-size:2.8vh;', root);

    const say = (t, ms) => {
      clearTimeout(msgTimer);
      msgEl.textContent = t || '';
      msgEl.style.display = t ? 'block' : 'none';
      if (t && ms) msgTimer = setTimeout(() => { msgEl.style.display = 'none'; }, ms);
    };
    const paintChannel = () => {
      const ch = channels[index];
      numEl.textContent = (index + 1) + ' / ' + channels.length;
      nameEl.textContent = ch.name || '';
      starEl.textContent = ch.fav ? '★' : '';
      clockEl.textContent = clockText();
    };
    const showOsd = () => {
      paintChannel();
      top.style.opacity = '1';
      osdOn = true;
      clearTimeout(osdTimer);
      osdTimer = setTimeout(() => { top.style.opacity = '0'; osdOn = false; }, 4000);
    };

    // ---- one channel
    const stopVideo = () => {
      try { video.pause(); } catch (e) { /* ignore */ }
      try { video.removeAttribute('src'); video.load(); } catch (e) { /* ignore */ }
    };
    const started = (my) => {
      if (my !== gen || closed || playing) return;
      playing = true;
      clearTimeout(openTimer);
      say('');
      log('playing ' + channels[index].name + ' (address ' + (streamNo + 1) + ')');
      if (!seenReported) { seenReported = true; liveSeen(apiBase, channels[index].id, true); }
    };
    const channelFailed = (my, why) => {
      if (my !== gen || closed) return;
      clearTimeout(openTimer);
      log('channel failed: ' + channels[index].name + ' - ' + why);
      if (!seenReported) { seenReported = true; liveSeen(apiBase, channels[index].id, false); }
      say('This channel does not work right now.\nPress Up / Down to change channel.');
      showOsd();
    };
    const nextAddress = (my, why) => {
      if (my !== gen || closed) return;
      clearTimeout(openTimer);
      log('address ' + (streamNo + 1) + ' failed: ' + why);
      stopVideo();
      streamNo++;
      if (streamNo < channels[index].streams.length) openAddress(my);
      else channelFailed(my, why);
    };
    function openAddress(my) {
      const url = channels[index].streams[streamNo];
      clearTimeout(openTimer);
      openTimer = setTimeout(() => nextAddress(my, 'no picture after ' + (OPEN_TIMEOUT_MS / 1000) + ' s'), OPEN_TIMEOUT_MS);
      log('open ' + url.replace(/[?#].*$/, '').slice(0, 90));
      try {
        video.src = url;
        const no = streamNo;                    // a play() that fails after the next address was opened belongs to the old one
        const p = video.play();
        if (p && p.catch) p.catch((e) => { if (my === gen && no === streamNo && !playing && e && e.name !== 'AbortError') nextAddress(my, 'play() refused: ' + e.name); });
      } catch (e) { nextAddress(my, 'could not start: ' + (e && e.message)); }
    }
    const tune = (i) => {
      index = ((i % channels.length) + channels.length) % channels.length;
      const my = ++gen;
      streamNo = 0; playing = false; seenReported = false;
      clearTimeout(openTimer);
      stopVideo();
      say('Loading…');
      showOsd();
      openAddress(my);
    };
    // the events belong to whichever channel is current: a stale one (after a channel change) is ignored through `gen`
    const onPlaying = () => started(gen);
    const onTime = () => { if (!playing && video.currentTime > 0) started(gen); };
    const onWaiting = () => { if (!closed && playing) say('Buffering…'); };
    const onCanPlay = () => { if (!closed && playing) say(''); };
    const onError = () => { const e = video.error; if (video.getAttribute('src')) nextAddress(gen, 'media error ' + (e ? e.code : '?')); };
    const onEnded = () => nextAddress(gen, 'the stream ended');
    video.addEventListener('playing', onPlaying);
    video.addEventListener('timeupdate', onTime);
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('canplay', onCanPlay);
    video.addEventListener('error', onError);
    video.addEventListener('ended', onEnded);

    // ---- leaving
    let onKey = null;
    const finish = () => {
      if (closed) return;
      closed = true; gen++;
      clearTimeout(osdTimer); clearTimeout(openTimer); clearTimeout(msgTimer); clearInterval(clockTimer);
      video.removeEventListener('error', onError);
      stopVideo();
      window.removeEventListener('keydown', onKey, true);
      setInputBlock(null);
      video.remove();
      root.remove();
      resolve({ index, channelId: channels[index].id });
    };

    const toggleFavourite = () => {
      const ch = channels[index];
      liveFavorite(apiBase, ch.id).then((r) => {
        if (closed || !r || typeof r.fav !== 'boolean') return;
        ch.fav = r.fav;
        paintChannel();
        say(r.fav ? '★ Added to favourites' : 'Removed from favourites', 1800);
        showOsd();
      });
    };

    onKey = (e) => {
      const k = e.keyCode;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (k === 461 || k === 10009 || k === 27 || k === 8 || k === 413 || e.key === 'GoBack') { if (!e.repeat) finish(); return; }
      if (k === 405) { if (!e.repeat) toggleFavourite(); return; }   // yellow
      const step = (k === 38 || k === 33 || k === 428) ? -1 : (k === 40 || k === 34 || k === 427) ? 1 : 0;
      if (step) {
        const now = Date.now();
        if (now - lastKey < KEY_GAP_MS) return;
        lastKey = now;
        tune(index + step);
        return;
      }
      if (k === 13) { if (e.repeat) return; if (osdOn) toggleFavourite(); else showOsd(); return; }   // OK
      showOsd();
    };
    window.addEventListener('keydown', onKey, true);
    setInputBlock(() => {});                   // the app underneath gets no keys while a channel plays
    clockTimer = setInterval(() => { clockEl.textContent = clockText(); }, 10000);
    tune(index);
  });
}
