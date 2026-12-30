import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { absoluteUrl, baseUrl, fetchCategories, fetchLibrary, fetchShare, fetchLive, toggleLiveFavorite, remoteHost, formatResume } from './api.js';
import SharedLibraries from './SharedLibraries.jsx';
import { verdictFor, SHORT } from './delivery.js';
import { useNeedsSound } from './soundRule.js';
import { startLive, stopLive } from './liveHls.js';
import LiveTv from './LiveTv.jsx';
import { playVideo, isDesktop, supportsLiveTv, askAboutAudio, isLG, exitApp } from './native.lg.js';
import { livePayload } from './liveStreams.js';
import Episodes from './Episodes.jsx';
import { usePosters } from './posters.js';
import TrackPicker from './TrackPicker.jsx';
import Trailer from './Trailer.jsx';
import LocalSettings, { loadLocalPrefs, saveLocalPrefs } from './LocalSettings.jsx';
import { hasFfmpeg, needsConvert, prepareAudioEx, unfriendly } from './convert.js';
import AudioAsk from './AudioAsk.jsx';
import { fetchTracks, loadChoices, saveChoices, defaultAudio, defaultSub, playableAlternative, audioShort, subShort } from './tracks.js';
import { applyBackground } from './theme.js';
import { useInput, keyTime } from './input.js';
import DebugLog from './DebugLog.jsx';
import { dlog, setLogHost } from './debug.js';
import { markPlaying, clearPlaying, saveLibCache, loadLibCache } from './session.js';
import { isDemo, demoClipUrl, DEMO_CREDIT } from './demo.js';

// Object.fromEntries does not exist in the TV's old Chromium 63
const fromPairs = (pairs) => { const o = {}; pairs.forEach(([k, v]) => { o[k] = v; }); return o; };
const PLAYER_RUNS_LIVE = isLG;   // the LG player runs live sessions itself (also when the viewer seeks far)
const DEFAULT_CATS = [{ id: 'movies', name: 'Movies', type: 'movie' }, { id: 'tv', name: 'TV series', type: 'tv' }];
const TONES = ['teal', 'gold', 'rose', 'blue', 'navy', 'amber', 'violet'];
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };

function ExitDialog({ onCancel, onChangeServer, onExit, demo, onDemo, onLeaveDemo }) {
  const items = [
    { t: 'Cancel', run: onCancel },
    { t: isDesktop ? 'Settings' : demo ? 'Connect to my server' : 'Change server', run: onChangeServer },
    // the Windows app has its server built in: the demo is opened and closed from here
    ...(isDesktop && (demo ? onLeaveDemo : onDemo) ? [demo ? { t: 'Back to my library', run: onLeaveDemo } : { t: 'Try the demo', run: onDemo }] : []),
    { t: 'Exit app', run: onExit },
  ];
  const [f, setF] = useState(0);
  useInput((name) => {
    if (name === 'left' || name === 'up') setF((x) => Math.max(0, x - 1));
    else if (name === 'right' || name === 'down') setF((x) => Math.min(items.length - 1, x + 1));
    else if (name === 'enter') items[f].run();
    else if (name === 'back') onCancel();
    return true;
  });
  return (
    <div className="dialog-backdrop">
      <div className="dialog">
        <h2>Leave Strøm?</h2>
        <div className="gate-actions">
          {items.map((it, i) => <button key={it.t} tabIndex={-1} className={`btn ${i === f ? 'is-focus' : ''}`} onClick={it.run}>{it.t}</button>)}
        </div>
      </div>
    </div>
  );
}

/* ---------- parts that only render again when THEIR data changes (React.memo) ----------
   Moving the selection used to rebuild every case's faces and every grid card. On the TV that was a large part of the
   time per key press. Now a move only re-renders what changed: in the grid the old and the new selected card, on the
   shelf the case positions (CSS variables) while the case artwork (front, spine) is reused. */
const CaseFront = React.memo(function CaseFront({ m, type, u }) {
  return <>
    <span className="case-header">{type === 'uhd' ? <><b>4K</b><span>ULTRA HD</span></> : <b>BLU-RAY</b>}{m.badge && <small>{m.badge}</small>}</span>
    <span className={`poster-art ${u ? 'has-poster' : ''}`} style={u ? { backgroundImage: `url(${u})` } : undefined}>
      {!u && <><i className="orb" /><i className="shape" /><span className="art-lines" /><span className="art-title">{m.title}</span><span className="art-tag">{m.fileName || m.tag}</span>{m.year && <span className="art-footer"><span>{m.year}</span></span>}</>}
    </span>
    <span className="case-bottom" /><i className="gloss" aria-hidden="true" />
  </>;
});
const CaseSpine = React.memo(function CaseSpine({ m, type }) {
  return <>
    <span className="sp-top">{type === 'uhd' ? <><b>4K</b><i>ULTRA HD</i></> : <b>BLU-RAY</b>}</span>
    <span className="sp-title"><span>{m.title}</span></span>
    <span className="sp-foot">{m.year && <i>{m.year}</i>}</span>
  </>;
});
const GridCard = React.memo(function GridCard({ m, i, sel, focus, u, isTv, selRef, onPick, dlKind }) {
  const pct = isTv ? (m.episodeCount ? m.watchedCount / m.episodeCount : 0) : (m.durationMs && m.resumeMs ? m.resumeMs / m.durationMs : 0);
  const done = isTv ? pct >= 1 : !!m.watched;
  return (
    <div role="button" ref={sel ? selRef : null} tabIndex={-1} aria-label={m.title}
      className={`pcard ${sel ? 'sel' : ''} ${focus ? 'is-focus' : ''}`}
      onClick={() => onPick(i, sel)}>
      <span className={`pposter ${u ? 'has-poster' : ''}`} style={u ? { backgroundImage: `url(${u})` } : undefined}>
        {!u && <span className="pfallback">{m.title}</span>}
        {m.type === 'uhd' && <i className="pchip">4K</i>}
        {done && <i className="ptick">✓</i>}
        {dlKind && <i className={`pdl pdl-${dlKind}`}>{SHORT[dlKind]}</i>}
        {!done && pct > 0 && <i className="pbar"><b style={{ width: `${Math.round(Math.min(1, pct) * 100)}%` }} /></i>}
      </span>
      <span className="ptitle">{m.title}</span>
      <span className="pyear">{m.year || ''}</span>
    </div>
  );
});

const fmtRuntime = (m) => (m > 0 ? (m >= 60 ? `${Math.floor(m / 60)}H ${String(m % 60).padStart(2, '0')}M` : `${m}M`) : '');
const epLabel = (e) => `S${e.season}E${e.episode}`;
const flatEpisodes = (show) => (show ? show.seasons.flatMap((s) => s.episodes) : []);
const continueEpisode = (show) => { const all = flatEpisodes(show); return all.find((e) => e.id === show.continueId) || all[0]; };

export default function Library({ host, onChangeServer, onLostServer, onExit, onDemo, onLeaveDemo }) {
  // the last library the server sent is kept on the device: the shelf shows at once after an app restart while the fresh list loads
  const [boot] = useState(() => { const c = loadLibCache(); return c && c.host === host ? c : null; });
  const [clockTime, setClockTime] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setClockTime(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);
  const [cats, setCats] = useState(boot && boot.cats ? boot.cats : DEFAULT_CATS);   // the tabs (the server's categories)
  const [data, setData] = useState(boot ? boot.data : {});        // library payload per category id (null = failed to load)
  const movies = useMemo(() => data.movies || Object.values(data).find((p) => p && !p.channels) || null, [data]);   // any loaded payload: settings and the TMDB flag are the same in all of them
  const [debugOpen, setDebugOpen] = useState(false);
  const [error, setError] = useState(null);
  const [category, setCategory] = useState(lsGet('strom_category') || 'movies');
  const [selected, setSelected] = useState(0);
  const [zone, setZone] = useState('shelf');     // tabs | shelf | actions
  const [action, setAction] = useState(0);
  const [dialog, setDialog] = useState(false);
  const [episodesOf, setEpisodesOf] = useState(null); // show id while the episode list is open
  const [playing, setPlaying] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);   // grid layout: OK on a poster opens Play / Info / Audio / Subtitles
  const [flipped, setFlipped] = useState(false); // the centre case is turned round to show its info
  const [trailerNote, setTrailerNote] = useState(false);   // 'No trailer available' flash
  const [trailerOpen, setTrailerOpen] = useState(false);
  const infoRef = useRef(null);
  const [prep, setPrep] = useState(null);       // { pct } while the server converts the audio for this TV
  const prepCancel = useRef(false);
  const [audioAsk, setAudioAsk] = useState(null);   // { title, message, options, resolve }: the viewer is asked what to do about audio the TV can't play
  const askAudio = (spec) => new Promise((resolve) => setAudioAsk({ ...spec, resolve }));
  const [picker, setPicker] = useState(null);     // 'audio' | 'subs' while a track list is open
  const [trk, setTrk] = useState(null);           // { id, data } tracks of the film under the cursor
  const [choices, setChoices] = useState(loadChoices); // what the viewer picked per film: { a: audio index, s: 'off' | {k:'emb'|'ext', ...} }
  const [caseW, setCaseW] = useState(300);
  const wanted = useRef({});
  const selSaveTimer = useRef(null);     // selected title per category id (kept in localStorage as strom_sel_<id>)
  const wantedOf = (c) => { if (wanted.current[c] === undefined) wanted.current[c] = lsGet('strom_sel_' + c); return wanted.current[c]; };
  const alive = useRef(true);

  useEffect(() => {
    setLogHost(host);
    dlog('library', boot ? `shelf shown from the saved copy (${Math.round((Date.now() - boot.at) / 1000)} s old, ${Object.values(boot.data).reduce((n, p) => n + (p && (p.movies || p.shows) ? (p.movies || p.shows).length : 0), 0)} titles)` : 'no saved copy: waiting for the server');
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback(async (refresh = false) => {
    const t0 = performance.now();
    try {
      const list = await fetchCategories(host, { live: supportsLiveTv });          // null = an older server: just Movies and TV series
      const use = list || DEFAULT_CATS;
      const got = await Promise.all(use.map(async (c) => {
        if (c.type === 'share') return [c.id, await fetchShare(host, c.share, refresh)];
        if (c.type === 'livetv') return [c.id, await fetchLive(host, c.id)];   // channels (never kept in the saved copy)   // a friend's library (never throws)
        try { return [c.id, await fetchLibrary(host, { refresh, kind: c.type === 'tv' ? 'tv' : 'movies', cat: list ? c.id : '' })]; }
        catch (e) { if (c.id === 'movies') throw e; return [c.id, null]; }    // Movies failing = no connection; another list failing just shows empty
      }));
      if (!alive.current) return;
      const next = fromPairs(got);
      setCats(use); setData(next); setError(null);
      const keep = fromPairs(Object.entries(next).filter(([id]) => !use.some((c) => c.id === id && c.type === 'livetv')));   // a channel list can be thousands of lines
      saveLibCache(host, use.filter((c) => c.type !== 'livetv'), keep);
      dlog('library', `loaded from server in ${Math.round(performance.now() - t0)} ms (${got.map(([id, p]) => `${id}: ${p && (p.movies || p.shows) ? (p.movies || p.shows).length : 0}`).join(', ')}${refresh ? ', refresh' : ''})`);
    } catch (e) {
      if (alive.current) { setError(e); dlog('library', `server error: ${e && e.message ? e.message : e}`); }
    }
  }, [host]);

  useEffect(() => { alive.current = true; load(); return () => { alive.current = false; }; }, [load]);

  // keep polling while covers are still being matched, or while the server is unreachable
  const pending = Math.max(0, ...Object.values(data).map((p) => (p ? p.pending || 0 : 0)));
  useEffect(() => {
    if (!(pending > 0 || error)) return undefined;
    const t = setInterval(() => load(), error ? 5000 : 4000);
    return () => clearInterval(t);
  }, [pending, error, load]);

  const activeCat = cats.find((c) => c.id === category) || cats[0] || DEFAULT_CATS[0];
  const payload = data[activeCat.id] || null;
  // a friend's tab (Share Your Library) holds their shared movies and series: small chips next to the tab pick which
  const [secOf, setSecOf] = useState(() => { try { return JSON.parse(lsGet('strom_secs') || '{}') || {}; } catch { return {}; } });
  const isShare = activeCat.type === 'share';
  const isLive = activeCat.type === 'livetv';
  const shareSections = isShare && payload && Array.isArray(payload.sections) ? payload.sections.filter((x) => ((x.type === 'tv' ? x.shows : x.movies) || []).length) : [];
  const secIdx = isShare ? Math.min(secOf[activeCat.id] || 0, Math.max(0, shareSections.length - 1)) : 0;
  const section = isShare ? shareSections[secIdx] || null : null;
  const isTv = isShare ? !!section && section.type === 'tv' : activeCat.type === 'tv';
  const view = isShare ? `${activeCat.id}#${secIdx}` : activeCat.id;   // what the remembered selection belongs to
  const setSection = (i) => setSecOf((o) => { const n = { ...o, [activeCat.id]: i }; lsSet('strom_secs', JSON.stringify(n)); return n; });
  useEffect(() => { if (Object.keys(data).length && activeCat.id !== category) setCategory(activeCat.id); }, [activeCat.id, category, data]);   // the saved tab no longer exists on the server
  // this device's own view choices (gear icon) win over the server's; "Server default" = nothing stored
  const [local, setLocal] = useState(loadLocalPrefs);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sharedOpen, setSharedOpen] = useState(false);
  const serverSettings = (movies && movies.settings) || { pose: 'fan', fit: 'fill', round: 1.5, speed: 0.65 };
  const settings = { ...serverSettings, ...local };
  const trailersOff = settings.trailers === 'off';   // server setting: hide the trailer button
  const setPref = (k, v) => setLocal((p) => { const n = { ...p }; if (v === undefined) delete n[k]; else n[k] = v; saveLocalPrefs(n); return n; });
  const resetPrefs = () => { saveLocalPrefs({}); setLocal({}); };
  const items = useMemo(() => {
    if (isLive) return [];
    const list = isShare ? (section ? (isTv ? section.shows : section.movies) || [] : []) : payload ? (isTv ? payload.shows : payload.movies) : [];
    if (local.sort && local.sort !== serverSettings.sort) {
      const col = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      return local.sort === 'added' ? [...list].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)) : [...list].sort((a, b) => col.compare(a.title, b.title));
    }
    return list;
  }, [payload, isTv, isLive, section, local.sort, serverSettings.sort]);   // eslint-disable-line react-hooks/exhaustive-deps
  const smooth = settings.quality !== 'full';
  const gridMode = settings.pose === 'grid';   // flat poster grid instead of the 3D cases
  useEffect(() => { if (settings.background) applyBackground(settings.background); }, [settings.background]);
  useEffect(() => { if (settings.intro) { try { localStorage.setItem('strom_intro', settings.intro); } catch { /* ignore */ } } }, [settings.intro]);   // smooth = lighter 3D (fewer layers), the default on TV hardware

  // restore the previously selected title per category (and keep the selection on the same title when the list updates)
  const idsRef = useRef('');
  useEffect(() => {
    const key = view + ':' + items.map((m) => m.id).join('|');
    if (key === idsRef.current) return;
    idsRef.current = key;
    if (!items.length) { setSelected(0); return; }
    const i = items.findIndex((m) => m.id === wantedOf(view));
    setSelected(i >= 0 ? i : 0);
  }, [items, view]);

  const current = items[Math.min(selected, Math.max(0, items.length - 1))];
  // Direct / Sound converted / Picture converted, on the cards and in the info line
  const needsSound = useNeedsSound(settings);
  const currentDl = verdictFor(current, needsSound);
  useEffect(() => {
    if (current) {
      wanted.current[view] = current.id;
      // saved half a second after the cursor stops (localStorage is a synchronous flash write on the TV)
      clearTimeout(selSaveTimer.current);
      const cat = view, id = current.id;
      selSaveTimer.current = setTimeout(() => lsSet('strom_sel_' + cat, id), 500);
    }
  }, [current, view]);
  const switchCategory = (c) => { if (c === category) return; dlog('ui', `tab -> ${c}`); setCategory(c); lsSet('strom_category', c); setZone('tabs'); setAction(0); };

  useEffect(() => { setFlipped(false); setTrailerNote(false); setTrailerOpen(false); setActionsOpen(false); }, [selected, view]);

  // poster grid: how many posters fit in a row (the D-pad needs it for up / down) and keeping the selected one in view
  const [cols, setCols] = useState(7);
  const gridRef = useRef(null);
  const selRef = useRef(null);
  useEffect(() => {
    if (!gridMode) return undefined;
    // posters per row: a number chosen in View settings on this device (the gear) or on the server's setup page, else
    // 'auto': posters about a fifth of the screen height wide, so a 16:9 screen gets about 8 and an ultrawide more
    const calc = () => {
      const el = gridRef.current; if (!el) return;
      const w = Number(settings.gridColumns);
      const n = w >= 4 && w <= 20 ? Math.round(w) : Math.max(4, Math.min(20, Math.round(el.clientWidth / (0.215 * window.innerHeight))));
      setCols((c) => (c === n ? c : n));
    };
    calc(); window.addEventListener('resize', calc);
    return () => window.removeEventListener('resize', calc);
  }, [gridMode, !!movies, category, settings.gridColumns]);   // eslint-disable-line react-hooks/exhaustive-deps
  // scroll the grid in whole rows, so a row is never cut off under the tabs and the gap above the first visible row stays the same
  useEffect(() => {
    const wrap = gridRef.current, el = selRef.current;
    if (!gridMode || !wrap || !el) return;
    const cards = wrap.querySelectorAll('.pcard');
    const grid = wrap.firstElementChild;
    const pad = parseFloat(getComputedStyle(grid).paddingTop) || 24;
    const rowTop = (r) => (cards[Math.min(cards.length - 1, r * cols)] || el).offsetTop;
    const r = Math.floor(selected / cols);
    const top = rowTop(r), bottom = top + el.offsetHeight;
    let target = null;
    if (top - pad < wrap.scrollTop) target = Math.max(0, top - pad);
    else if (bottom + pad * 0.6 > wrap.scrollTop + wrap.clientHeight) {
      const need = bottom + pad * 0.6 - wrap.clientHeight;
      let rr = 0; while (rr < r && rowTop(rr) - pad < need) rr++;   // first row that starts below what has to scroll away
      target = Math.max(0, rowTop(rr) - pad);
    }
    if (target !== null) wrap.scrollTo({ top: target, behavior: 'smooth' });
  }, [selected, gridMode, cols, category, items.length]);

  const move = useCallback((d) => setSelected((i) => Math.max(0, Math.min(items.length - 1, i + d))), [items.length]);
  // one stable click handler for all grid cards (a new function per render would make every card render again)
  const pickRef = useRef(null);
  pickRef.current = (i, sel) => (sel ? (setAction(0), setActionsOpen(true)) : setSelected(i));
  const pickCard = useCallback((i, sel) => pickRef.current(i, sel), []);

  // perf: time from the key press until the moved shelf is on screen, logged as an average of 10 moves
  const navStat = useRef({ n: 0, sum: 0, max: 0 });
  useEffect(() => {
    const k = keyTime();
    if (!k) return;
    requestAnimationFrame(() => setTimeout(() => {          // runs after the frame that shows the new selection
      const ms = performance.now() - k;
      if (ms > 3000) return;                                // not caused by a key press
      const st = navStat.current;
      st.n += 1; st.sum += ms; st.max = Math.max(st.max, ms);
      if (st.n >= 10) {
        dlog('perf', `nav ${Math.round(st.sum / st.n)} ms average, slowest ${Math.round(st.max)} ms (10 moves, ${gridMode ? 'grid' : 'shelf'})`);
        st.n = 0; st.sum = 0; st.max = 0;
      }
    }, 0));
  }, [selected]);   // eslint-disable-line react-hooks/exhaustive-deps

  // A friend's film: their server converts it (by their Remote quality) and it comes here over the direct connection.
  // Samsung (and LG) run the live session in their own player, which also handles seeking far; Android gets the address.
  const [starting, setStarting] = useState(null);     // { name } while a friend's server starts a film
  const [remoteError, setRemoteError] = useState('');
  async function playRemote(target, fromStart, title, c, trackOpts) {
    const rhost = remoteHost(host, target.remote);
    const apiBase = `${baseUrl(rhost)}/api/tv`;
    const friend = (cats.find((x) => x.share === target.remote) || {}).name || 'your friend';
    const data = await fetchTracks(rhost, target.id);
    if (!data || !data.audio || !data.audio.length) throw new Error(`Could not reach ${friend}'s Strøm server. Their PC may be off.`);
    const tr = (typeof c.a === 'number' && data.audio.find((x) => x.index === c.a)) || defaultAudio(data, settings.preferredAudio);
    const startMs = fromStart ? 0 : target.resumeMs || 0;
    const progressUrl = `${baseUrl(host)}/api/tv/progress`;   // where you stopped is kept on your own server
    markPlaying();
    dlog('player', `start (shared by ${target.remote}): ${title}`);
    let res;
    if (PLAYER_RUNS_LIVE) {
      res = await playVideo({ url: '', title, startTimeMs: startMs, movieId: target.id, progressUrl, ...trackOpts, audioIndex: tr.index, liveAudio: tr.index, forceLive: true, apiBase });
    } else {
      prepCancel.current = false;
      setStarting({ name: friend });
      let s;
      try { s = await startLive({ base: apiBase, id: target.id, audioTrack: tr.index, startAt: startMs / 1000, cancelled: () => prepCancel.current, timeoutMs: 90000 }); }
      finally { setStarting(null); }
      const sub = c.s && c.s !== 'off' ? c.s : null;
      const subOpts = sub && sub.k === 'emb' && !(data.subs.find((x) => x.index === sub.i) || {}).image ? { subUrl: `${apiBase}/embedded-sub/${target.id}/${sub.i}`, subMime: 'text/vtt', subLang: (data.subs.find((x) => x.index === sub.i) || {}).lang || '' }
        : sub && sub.k === 'ext' ? { subUrl: absoluteUrl(host, sub.url), subMime: sub.mime, subLang: sub.lang } : { subtitleOff: true };
      const info = await fetch(`${apiBase}/mediainfo/${target.id}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      try {
        res = await playVideo({ url: s.url, title, startTimeMs: 0, positionOffsetMs: Math.round(s.filmStart * 1000), filmDurationMs: info && info.durationSec ? Math.round(info.durationSec * 1000) : 0, movieId: target.id, progressUrl,
          preferredAudio: trackOpts.preferredAudio, preferredSubtitle: 'off', audioIndex: 0, ...subOpts });
      } finally { stopLive(apiBase, s.sessionId, 'player closed'); }
    }
    clearPlaying();
    dlog('player', `closed (position ${Math.round(((res && res.positionMs) || 0) / 1000)} s)`);
    setTimeout(() => alive.current && load(), 1000);
  }

  // one place that starts playback for a movie or an episode
  const playItem = useCallback(async (target, fromStart, title) => {
    if (!target || playing) return;
    setPlaying(true);
    setActionsOpen(false);
    try {
      const c = choices[target.id] || {};
      const trackOpts = { preferredAudio: settings.preferredAudio || 'any', preferredSubtitle: settings.preferredSubtitle || 'off' };
      if (target.demoClip) {          // the demo (demo.js): a short clip inside the app, nothing kept on any server
        markPlaying();
        dlog('player', `start demo clip: ${title}`);
        await playVideo({ url: demoClipUrl(target), title, startTimeMs: 0, movieId: '' });
        clearPlaying();
      } else if (target.remote) await playRemote(target, fromStart, title, c, trackOpts);   // a friend's film (Share Your Library)
      else {
      if (typeof c.a === 'number') trackOpts.audioIndex = c.a;
      if (c.s === 'off') trackOpts.subtitleOff = true;
      else if (c.s && c.s.k === 'emb') trackOpts.subtitleIndex = c.s.i;
      else if (c.s && c.s.k === 'ext') Object.assign(trackOpts, { subUrl: absoluteUrl(host, c.s.url), subMime: c.s.mime, subLang: c.s.lang, subEmbCount: c.s.embCount || 0 });
      let playUrl = absoluteUrl(host, target.stream);
      // TV can't play this audio (TrueHD / DTS-HD)? ask what to do (Samsung) or let the server make a Dolby Digital copy first
      // LG webOS owns its live HLS audio path inside lgPlayer.js; do not invoke the retired whole-file converter here.
      if (!isDesktop && !isLG && settings.audioConvert !== 'off') {
        const data = await fetchTracks(host, target.id);
        const explicit = typeof c.a === 'number';
        const tr = data && (explicit ? data.audio.find((x) => x.index === c.a) : defaultAudio(data, settings.preferredAudio));
        const mode = settings.audioConvert || 'auto';
        if (tr && (await needsConvert(tr, mode))) {
          const remember = (idx) => setChoices(() => { const all = loadChoices(); const n = { ...all, [target.id]: { ...all[target.id], a: idx } }; saveChoices(n); return n; });
          const ask = askAboutAudio && mode !== 'on';
          // a track of the same language that the TV can play (not offered when the viewer picked this very track)
          const alt = ask && !explicit ? playableAlternative(data, tr, unfriendly) : null;
          const ff = ask ? await hasFfmpeg(host) : true;
          let convert = true;
          const leave = () => { clearPlaying(); setPlaying(false); };
          if (ask && alt) {
            const pick = await askAudio({
              title: 'Audio',
              message: `${audioShort(tr)} can't be played on this TV.${ff ? '' : ' The server can not convert it either (ffmpeg not found).'}`,
              options: [{ key: 'play', label: `Play ${audioShort(alt)}`, note: 'starts at once' },
                ...(ff ? [{ key: 'convert', label: `Convert ${audioShort(tr)} to Dolby Digital`, note: 'short wait' }] : []),
                { key: 'cancel', label: 'Cancel' }],
            });
            setAudioAsk(null);
            if (pick === 'cancel') { leave(); return; }
            if (pick === 'play') { trackOpts.audioIndex = alt.index; remember(alt.index); convert = false; }
            else remember(tr.index);                       // 'convert': next time this film converts without asking
          } else if (ask && !ff) {
            const pick = await askAudio({
              title: 'Audio',
              message: `The sound of this film (${audioShort(tr)}) can't be played on this TV, and the server can not convert it (ffmpeg not found).`,
              options: [{ key: 'mute', label: 'Play without sound' }, { key: 'cancel', label: 'Cancel' }],
            });
            setAudioAsk(null);
            if (pick === 'cancel') { leave(); return; }
            trackOpts.noSound = true; convert = false;
          }
          if (convert) {
            prepCancel.current = false;
            setPrep({ pct: 0 });
            const r = await prepareAudioEx({ host, id: target.id, track: tr.index, onProgress: (p) => setPrep({ pct: p }), cancelled: () => prepCancel.current });
            setPrep(null);
            if (prepCancel.current || r.error === 'cancelled') { leave(); return; }
            if (r.url) { playUrl = absoluteUrl(host, r.url); trackOpts.audioIndex = 0; trackOpts.convertedFrom = tr.index; }   // the copy holds just this one audio track
            else if (askAboutAudio) {
              const altNow = playableAlternative(data, tr, unfriendly);
              const pick = await askAudio({
                title: 'Audio',
                message: `The server could not convert the sound (${r.message || 'unknown error'}).`,
                options: [...(altNow ? [{ key: 'play', label: `Play ${audioShort(altNow)}` }] : []), { key: 'mute', label: 'Play without sound' }, { key: 'cancel', label: 'Cancel' }],
              });
              setAudioAsk(null);
              if (pick === 'cancel') { leave(); return; }
              if (pick === 'play') trackOpts.audioIndex = altNow.index; else trackOpts.noSound = true;
            }
          }
        }
      }
      markPlaying();
      dlog('player', `start: ${title}`);
      const res = await playVideo({
        url: playUrl, title,
        startTimeMs: fromStart ? 0 : target.resumeMs || 0,
        movieId: target.id, progressUrl: `${baseUrl(host)}/api/tv/progress`, ...trackOpts,
        dolbyVision: settings.dolbyVision === 'off' ? 'off' : 'on',   // LG: Dolby Vision profile 5 / 8 (work in progress)
      });
      const pos = (res && res.positionMs) || 0, dur = (res && res.durationMs) || 0;
      clearPlaying();
      dlog('player', `closed, app was NOT restarted (position ${Math.round(pos / 1000)} s)`);
      const resumeMs = pos >= 30000 && (!dur || pos < dur * 0.95) ? pos : 0;
      const upd = (x) => (x.id === target.id ? { ...x, resumeMs, durationMs: dur || x.durationMs } : x);
      setData((all) => fromPairs(Object.entries(all).map(([id, p]) => [id, !p ? p : p.movies ? { ...p, movies: p.movies.map(upd) }
        : p.shows ? { ...p, shows: p.shows.map((sh) => ({ ...sh, seasons: sh.seasons.map((se) => ({ ...se, episodes: se.episodes.map(upd) })) })) } : p])));
      setTimeout(() => alive.current && load(), 1000);
      }
    } catch (e) { dlog('player', `closed or failed to start${e && e.message ? ': ' + e.message : ''}`); if (target.remote && e && e.message && e.message !== 'cancelled') setRemoteError(e.message); }
    clearPlaying();
    // the player saves the audio / subtitle picked during playback straight to storage: read it back, so the film
    // card shows it and the next start / resume uses it
    setChoices(loadChoices());
    setPlaying(false);
    setAction(0);
  }, [playing, host, load, choices, settings]);

  const playEpisode = useCallback((show, ep, fromStart) => playItem(ep, fromStart, `${show.title} · ${epLabel(ep)}${ep.title ? ` · ${ep.title}` : ''}`), [playItem]);

  // the buttons under the title (also drives the D-pad)
  // the film (or the episode to continue with) whose audio / subtitle tracks the two extra buttons are about
  const trackTarget = current ? (isTv ? continueEpisode(current) : current) : null;
  const trackId = trackTarget ? trackTarget.id : '';
  useEffect(() => {
    setTrk(null); setPicker(null);
    if (!trackId) return undefined;
    let dead = false;
    const from = trackTarget && trackTarget.remote ? remoteHost(host, trackTarget.remote) : host;   // a friend's film: their track list
    const t = setTimeout(async () => { const d = await fetchTracks(from, trackId); if (!dead) setTrk({ id: trackId, data: d }); }, 250);
    return () => { dead = true; clearTimeout(t); };
  }, [host, trackId]);   // eslint-disable-line react-hooks/exhaustive-deps
  const trackData = trk && trk.id === trackId ? trk.data : null;
  const choice = choices[trackId] || {};
  // starts from what is in storage now (the player may have saved a choice since this screen loaded)
  const setChoice = (patch) => setChoices(() => { const all = loadChoices(); const n = { ...all, [trackId]: { ...all[trackId], ...patch } }; saveChoices(n); return n; });
  const curAudio = trackData && (typeof choice.a === 'number' ? trackData.audio.find((x) => x.index === choice.a) : defaultAudio(trackData, settings.preferredAudio));
  const curSub = !trackData ? null : choice.s === 'off' ? null : choice.s ? choice.s : defaultSub(trackData, settings.preferredSubtitle);
  const subText = !curSub ? 'Off' : curSub.k === 'emb' ? subShort(trackData.subs.find((x) => x.index === curSub.i) || {}) : subShort(trackData.external.find((x) => x.url === curSub.url) || {});

  const buttons = useMemo(() => {
    if (!current) return [];
    let list;
    if (isTv) {
      const ep = continueEpisode(current);
      if (!ep) return [];
      list = [
        { text: ep.resumeMs > 0 ? `Resume ${epLabel(ep)} · ${formatResume(ep.resumeMs)}` : `Play ${epLabel(ep)}`, primary: true, run: () => playEpisode(current, ep, false) },
        { text: 'Episodes', run: () => setEpisodesOf(current.id) },
      ];
    } else {
      list = [{ text: current.resumeMs > 0 ? `Resume ${formatResume(current.resumeMs)}` : 'Play', primary: true, run: () => playItem(current, false, current.title) }];
      if (current.resumeMs > 0) list.push({ text: 'Start over', run: () => playItem(current, true, current.title) });
    }
    list.push({ text: 'Info', keep: true, run: () => setFlipped(true) });
    if (trackData) {
      if (trackData.audio.length > 1) list.push({ text: `Audio · ${curAudio ? audioShort(curAudio) : 'Auto'}`, keep: true, run: () => setPicker('audio') });
      if (trackData.subs.length + trackData.external.length > 0) list.push({ text: `Subtitles · ${subText}`, keep: true, run: () => setPicker('subs') });
    }
    return list;
  }, [current, isTv, playItem, playEpisode, trackData, curAudio, subText]);

  // covers of the OTHER tab (around the title that was last selected there) stay loaded, so switching tabs is instant
  const otherCovers = useMemo(() => {
    const here = cats.findIndex((c) => c.id === activeCat.id);
    const out = [];
    for (const ci of [here - 1, here + 1]) {         // the tab to the left and the one to the right
      const c = cats[ci], p = c && data[c.id];
      const list = p ? (p.shows || p.movies || []) : [];
      const at = Math.max(0, list.findIndex((m) => m.id === wantedOf(c.id)));
      for (let d = 0; d <= 10; d++) for (const i of d === 0 ? [at] : [at - d, at + d]) { const it = list[i]; if (it && it.poster && !out.includes(it.poster)) out.push(it.poster); }
    }
    return out;
  }, [cats, activeCat.id, data]);   // eslint-disable-line react-hooks/exhaustive-deps
  const posterUrl = usePosters(host, items, Math.min(selected, Math.max(0, items.length - 1)), gridMode ? cols * 4 : 8, otherCovers);
  const z = zone === 'gear' ? 'gear' : (items.length || isLive ? zone : 'tabs');
  // Live TV: the player (ExoPlayer / AVPlay / the LG video element, mpv on Windows) plays the channels and changes channel itself (Up / Down)
  const liveKeys = useRef(() => false);
  const playLiveList = useCallback(async (list, index) => {
    if (playing || !list || !list[index]) return;
    setPlaying(true);
    let last = null;
    try {
      last = await playVideo({ live: livePayload(host, list, index) });   // { index, channelId }: the channel the viewer ended on
    } catch { /* the player has already shown why (mpv missing ...) */ }
    setPlaying(false);
    load();   // favourites and "did not work" marks may have changed while watching
    return last;
  }, [playing, host, load]);
  const favoriteLive = useCallback(async (id) => {
    const r = await toggleLiveFavorite(host, id);
    if (r && !r.error) setData((d) => { const n = { ...d }; for (const k of Object.keys(n)) if (n[k] && n[k].channels) n[k] = { ...n[k], channels: n[k].channels.map((c) => (c.id === id ? { ...c, fav: !!r.fav } : c)) }; return n; });
  }, [host]);
  // Back on the start page (shelf / tabs): LG's store rules (webOS 23-25) want the TV's Home screen straight away,
  // without the app's own "exit?" question. Other platforms keep the question.
  const leaveApp = () => { if (isLG) exitApp(); else setDialog(true); };
  useInput((name, e) => {
    if (prep || starting) { if (name === 'back') prepCancel.current = true; return true; }
    if (remoteError) { if (name === 'back' || name === 'enter') setRemoteError(''); return true; }
    // Magic Remote / mouse wheel: browse the shelf (a row at a time in the grid); anywhere else it is Up / Down
    if (name === 'wheel') {
      if (playing || dialog || picker || flipped || actionsOpen || !items.length || (z !== 'shelf' && z !== 'actions')) return false;
      move((e && e.wheel > 0 ? 1 : -1) * (gridMode ? cols : 1));
      return true;
    }
    if (flipped && !playing && !dialog && !picker) {
      if (name === 'back' || name === 'left' || name === 'right') {
        setFlipped(false); setTrailerNote(false);
        if (name === 'left') setTimeout(() => move(-1), 120); else if (name === 'right') setTimeout(() => move(1), 120);
      } else if (name === 'up' || name === 'down') {
        if (infoRef.current) infoRef.current.scrollBy({ top: name === 'down' ? 70 : -70, behavior: 'smooth' });
      } else if (name === 'enter') {
        if (trailersOff) { /* trailers are switched off */ }
        else if (current && current.trailer) setTrailerOpen(true);
        else { setTrailerNote(true); setTimeout(() => setTrailerNote(false), 2200); }
      }
      return true;
    }
    if (gridMode && actionsOpen && !playing && !dialog && !picker) {
      if (name === 'left') setAction((a) => Math.max(0, a - 1));
      else if (name === 'right') setAction((a) => Math.min(buttons.length - 1, a + 1));
      else if (name === 'up' || name === 'down') {
        // the buttons wrap onto several rows: Up / Down jump to the nearest button in the row above / below
        const els = [...document.querySelectorAll('.ga-actions .btn')].map((e) => e.getBoundingClientRect());
        const cur = els[action];
        if (cur) {
          const cx = cur.left + cur.width / 2, dir = name === 'down' ? 1 : -1;
          let best = -1, bestRow = Infinity, bestDx = Infinity;
          els.forEach((r, i) => {
            const dy = (r.top - cur.top) * dir;
            if (dy < cur.height / 2) return;                       // not in a row above / below
            const dx = Math.abs(r.left + r.width / 2 - cx);
            if (dy < bestRow - 2 || (Math.abs(dy - bestRow) <= 2 && dx < bestDx)) { best = i; bestRow = dy; bestDx = dx; }
          });
          if (best >= 0) setAction(best);
        }
      } else if (name === 'enter' || name === 'playpause') {
        const b = name === 'playpause' ? buttons[0] : buttons[action];
        if (b) { if (!b.keep) setActionsOpen(false); b.run(); }
      } else if (name === 'back') { setActionsOpen(false); setAction(0); }
      return true;
    }
    if (playing) return true;
    if (dialog) return false;
    if (error && !movies) {
      if (name === 'enter') load(true);
      else if (name === 'back') leaveApp();
      return true;
    }
    if (z === 'gear') {
      if (name === 'left' || name === 'back') setZone('tabs');
      else if (name === 'enter') setSettingsOpen(true);
      else if (name === 'down' && (items.length || isLive)) setZone('shelf');
      else return name === 'up' || name === 'right';
      return true;
    }
    if (z === 'tabs') {
      // the stops along the tab row: every tab, and on a friend's tab with movies and series one stop per chip
      const stops = [];
      cats.forEach((c) => { if (c.id === activeCat.id && shareSections.length > 1) shareSections.forEach((x, i) => stops.push([c.id, i])); else stops.push([c.id, -1]); });
      const si = Math.max(0, stops.findIndex(([id, i]) => id === activeCat.id && (i === -1 || i === secIdx)));
      const go = (st) => { if (st[0] !== activeCat.id) switchCategory(st[0]); else if (st[1] >= 0) setSection(st[1]); };
      if (name === 'left') { if (si > 0) go(stops[si - 1]); }
      else if (name === 'right') { if (si >= stops.length - 1) setZone('gear'); else go(stops[si + 1]); }
      else if (name === 'down' || (name === 'enter' && (items.length || isLive))) { if (items.length || isLive) setZone('shelf'); }
      else if (name === 'enter') load(true);
      else if (name === 'back') { if (items.length && !isLive) setZone('shelf'); else leaveApp(); }
      else return false;
      return true;
    }
    if (isLive && z === 'shelf') return !!liveKeys.current(name, e);   // the channel grid has its own keys
    switch (name) {
      case 'left':
        if (z === 'actions' && buttons.length > 1) setAction((a) => Math.max(0, a - 1)); else move(-1);
        return true;
      case 'right':
        if (z === 'actions' && buttons.length > 1) setAction((a) => Math.min(buttons.length - 1, a + 1)); else move(1);
        return true;
      case 'down':
        if (z === 'shelf' && gridMode) {
          const lastRow = Math.floor((items.length - 1) / cols) * cols;
          if (selected < lastRow) setSelected(Math.min(items.length - 1, selected + cols));
          // last row: nothing below - the choices open with OK
        } else if (z === 'shelf' && buttons.length) setZone('actions');
        return true;
      case 'up':
        if (z === 'actions') { setZone('shelf'); setAction(0); }
        else if (gridMode && z === 'shelf' && selected >= cols) move(-cols);
        else setZone('tabs');
        return true;
      case 'enter':
        if (z === 'shelf' && gridMode) { setAction(0); setActionsOpen(true); }
        else if (z === 'shelf') { if (isTv) setEpisodesOf(current.id); else buttons[0] && buttons[0].run(); }
        else if (buttons[action]) buttons[action].run();
        return true;
      case 'playpause': if (buttons[0]) buttons[0].run(); return true;
      case 'back':
        if (z === 'actions') { setZone('shelf'); setAction(0); } else leaveApp();
        return true;
      default: return false;
    }
  }, { wheel: true });

  // case width drives the corner geometry (same maths as the web prototype). Measured when the shelf appears, when the
  // pose changes and on resize – NOT after every render: reading offsetWidth forced a full style + layout of the 3D shelf
  // on every key press (the biggest single cost per move on the TV).
  const hasShelf = !gridMode && items.length > 0;
  useEffect(() => {
    if (!hasShelf) return undefined;
    const m = () => {
      const el = document.querySelector('.shelf .case');
      if (el && el.offsetWidth) setCaseW((w) => (Math.abs(el.offsetWidth - w) > 0.5 ? el.offsetWidth : w));
    };
    m(); window.addEventListener('resize', m); return () => window.removeEventListener('resize', m);
  }, [hasShelf, settings.pose]);

  const rounding = (settings.round || 0) * (caseW / 300);
  const cornerVars = useMemo(() => {
    const R = rounding, b = caseW * 0.1037 * 0.13;
    if (R < 0.4) return { '--arc-rx': '0px', '--arc-ry': '0px' };
    if (R <= b) {
      const u = ((R / b) * 100).toFixed(2);
      return { '--arc-rx': '0px', '--arc-ry': '0px', '--bev-f': `polygon(0 ${R}px,${u}% 0,100% 0,100% 100%,0 100%)`, '--bev-b': `polygon(0 100%,${(100 - u).toFixed(2)}% 0,100% 0,100% ${R}px,0 100%)` };
    }
    const yb = R - Math.sqrt(R * R - (R - b) * (R - b));
    return { '--arc-rx': `${(R - b).toFixed(3)}px`, '--arc-ry': `${yb.toFixed(3)}px`, '--bev-f': `polygon(0 ${R}px,100% ${yb.toFixed(3)}px,100% 100%,0 100%)`, '--bev-b': `polygon(0 ${yb.toFixed(3)}px,100% ${R}px,100% 100%,0 100%)` };
  }, [rounding, caseW]);

  const cornerStrips = useMemo(() => {
    const R = rounding; if (R < 0.4 || (smooth && R < 6)) return []; // tiny corner arcs are invisible, and each one is an extra layer
    const N = R < 3 ? 3 : R < 7 ? 5 : 7, step = Math.PI / 2 / N, out = [];
    for (const side of ['l', 'r']) {
      for (let i = 0; i < N; i++) {
        const base = side === 'l' ? Math.PI : Math.PI * 1.5, tm = base + (i + 0.5) * step;
        const chord = 2 * R * Math.sin(step / 2) + 0.6;
        const dx = R * Math.cos(tm), dy = R + R * Math.sin(tm);
        const k = side === 'l' ? i / (N - 1 || 1) : 1 - i / (N - 1 || 1);
        const left = side === 'l' ? `${(R + dx - chord / 2).toFixed(3)}px` : `calc(var(--w) - ${(R - dx + chord / 2).toFixed(3)}px)`;
        out.push({ key: side + i, style: {
          left,
          top: side === 'l' ? `calc((var(--d) - 2 * var(--b)) / -2 + ${dy.toFixed(3)}px)` : `calc(var(--d) / -2 + ${dy.toFixed(3)}px)`,
          height: side === 'l' ? 'calc(var(--d) - 2 * var(--b))' : undefined,
          width: `${chord.toFixed(3)}px`, '--k': k.toFixed(3),
          transform: `rotateZ(${(((tm * 180) / Math.PI + 90) % 360).toFixed(3)}deg) rotateX(90deg)`,
        } });
      }
    }
    return out;
  }, [rounding, smooth]);

  /* ------------------------------ screens ------------------------------ */
  if (!movies) {
    return (
      <main className="gate">
        <div className="gate-brand"><span className="brand-mark">S</span><span>STRØM</span></div>
        <section className="gate-card">
          {error ? (
            <>
              <h1>{error.kind === 'old-server' ? 'Server needs an update' : 'Connection lost'}</h1>
              <p className="gate-note">{error.message}</p>
              <div className="gate-actions"><button tabIndex={-1} className="btn is-focus" onClick={() => load(true)}>Try again</button></div>
              <p className="gate-note dim">Press Back for more options.</p>
            </>
          ) : (
            <><h1>Loading library…</h1><div className="bar indeterminate"><i /></div></>
          )}
        </section>
        {dialog && <ExitDialog onCancel={() => setDialog(false)} onChangeServer={onChangeServer} onExit={onExit} demo={isDemo(host)} onDemo={onDemo} onLeaveDemo={onLeaveDemo} />}
      </main>
    );
  }

  const pose = settings.pose === 'shelf' ? 'shelf' : 'fan';
  const typeLabel = current && current.type === 'uhd' ? '4K ULTRA HD' : 'BLU-RAY';
  const seasonsN = current && isTv ? current.seasons.length : 0;
  const showOpen = isTv && episodesOf ? (payload && payload.shows && payload.shows.find((x) => x.id === episodesOf)) : null;

  let emptyMsg = null;
  if (isLive) { /* the channel grid shows its own messages */ }
  else if (!items.length && isShare) {
    if (!payload) emptyMsg = [`Loading ${activeCat.name}…`, ''];
    else if (payload.state !== 'online') emptyMsg = [activeCat.name, `${payload.message || 'This library is not available right now.'} Press OK to try again.`];
    else emptyMsg = ['Nothing shared yet', `${activeCat.name} has not shared any films or series with you yet.`];
  } else if (!items.length) {
    if (!payload) emptyMsg = isTv ? ['TV series are not available', 'The server is too old for TV series, or it did not answer. Install the newest tv-api.cjs and restart it.'] : [`${activeCat.name} is not available`, 'The server did not return this list. Press OK to try again.'];
    else if (!payload.folders) emptyMsg = [`No folders in ${activeCat.name} yet`, isDesktop ? `Press Back, then choose Settings, to add a folder and put it in ${activeCat.name} – or Try the demo to look around first.` : `Open http://${host}/setup on a computer, add a folder and put it in ${activeCat.name}.`];
    else emptyMsg = [`Nothing found in ${activeCat.name}`, 'The folders on the server contain no video files yet. Press OK to scan again.'];
  }

  return (
    <main className="app" style={{ '--round': `${rounding}px`, '--speed': `${1 / (settings.speed || 0.65)}s`, ...cornerVars }}>
      <header className="topbar">
        <div className="brand"><span className="brand-mark">S</span><span>STRØM</span>{isDemo(host) && <span className="pill demo-pill">DEMO</span>}</div>
        <nav className="tabs" aria-label="Category">
          {cats.map((c) => {
            const here = activeCat.id === c.id, chips = here && c.type === 'share' && shareSections.length > 1;
            return (
              <React.Fragment key={c.id}>
                <button tabIndex={-1} className={`tab ${c.type === 'share' ? 'share' : ''} ${here ? 'active' : ''} ${z === 'tabs' && here && !chips ? 'is-focus' : ''}`}
                  onClick={() => switchCategory(c.id)}>{c.name}</button>
                {chips && <span className="tab-secs">{shareSections.map((x, i) => (
                  <button key={x.id || i} type="button" tabIndex={-1} className={`tab-sec ${i === secIdx ? 'active' : ''} ${z === 'tabs' && i === secIdx ? 'is-focus' : ''}`} onClick={() => setSection(i)}>{x.name}</button>
                ))}</span>}
              </React.Fragment>
            );
          })}
        </nav>
        <div className="top-right">
          <time className="clock" aria-label="Current local time">{clockTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}</time>
          {pending > 0 && <span className="pill"><span className="status-dot" />Fetching covers… {pending} left</span>}
          {error && <span className="pill warn">Connection lost – retrying…</span>}
          {items.length > 0 && <span className="count">{Math.min(selected, items.length - 1) + 1} <i>/</i> {items.length}</span>}
          <button type="button" tabIndex={-1} className={`gear ${z === 'gear' ? 'is-focus' : ''}`} aria-label="View settings" onClick={() => setSettingsOpen(true)}>
            <svg viewBox="0 0 24 24" width="1.25em" height="1.25em" aria-hidden="true"><path fill="currentColor" d="M19.4 13a7.7 7.7 0 0 0 0-2l2-1.6a.5.5 0 0 0 .1-.6l-1.9-3.3a.5.5 0 0 0-.6-.2l-2.4 1a7.4 7.4 0 0 0-1.7-1l-.4-2.5a.5.5 0 0 0-.5-.4h-3.8a.5.5 0 0 0-.5.4l-.4 2.5a7.4 7.4 0 0 0-1.7 1l-2.4-1a.5.5 0 0 0-.6.2L2.5 8.8a.5.5 0 0 0 .1.6l2 1.6a7.7 7.7 0 0 0 0 2l-2 1.6a.5.5 0 0 0-.1.6l1.9 3.3c.1.2.4.3.6.2l2.4-1c.5.4 1.1.7 1.7 1l.4 2.5c0 .2.2.4.5.4h3.8c.3 0 .5-.2.5-.4l.4-2.5c.6-.3 1.2-.6 1.7-1l2.4 1c.2.1.5 0 .6-.2l1.9-3.3a.5.5 0 0 0-.1-.6zM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7z" /></svg>
          </button>
        </div>
      </header>
      {isDemo(host) && <p className="demo-credit">{DEMO_CREDIT} · Press Back → {isDesktop ? 'Back to my library' : 'Connect to my server'} to use your own films</p>}

      {isLive ? (
        <LiveTv payload={payload} active={z === 'shelf'} keysRef={liveKeys} canType={false} onTabs={() => setZone('tabs')} onLeave={leaveApp} onPlay={playLiveList} onFavorite={favoriteLive} onReload={() => load()} />
      ) : emptyMsg ? (
        <section className="empty"><h1>{emptyMsg[0]}</h1><p>{emptyMsg[1]}</p></section>
      ) : (
        <>
          {gridMode ? (
            <section className="pgrid-wrap" ref={gridRef}>
              <div className="pgrid" style={{ '--cols': cols }}>
                {items.map((m, i) => {
                  const sel = i === selected;
                  return <GridCard key={m.id} m={m} i={i} sel={sel} focus={sel && z === 'shelf'} u={posterUrl(m.poster)} isTv={isTv} selRef={selRef} onPick={pickCard} dlKind={(verdictFor(m, needsSound) || {}).kind || ''} />;
                })}
              </div>
            </section>
          ) : (
          <section className="stage">
            <i className="edge-fade l" aria-hidden="true" /><i className="edge-fade r" aria-hidden="true" />
            <div className="shelf" data-pose={pose} data-fit={settings.fit || 'fill'} data-quality={smooth ? 'smooth' : 'full'}>
          {items.map((m, i) => {
              const offset = i - selected;
              if (Math.abs(offset) > (smooth ? 5 : 6)) return null; // one extra ring is kept mounted off-screen, hidden by the edge fade, so cases slide in/out instead of popping
              const isCenter = offset === 0;
              const type = m.type === 'uhd' ? 'uhd' : 'bluray';
              const dir = Math.sign(offset);
              const u = posterUrl(m.poster);
              const spineInner = <CaseSpine m={m} type={type} />;
              const frontInner = <CaseFront m={m} type={type} u={u} />;
              const showSpine = pose === 'shelf' || offset < 0; // the side of a case that faces you
              const rOn = smooth ? offset === 0 : Math.abs(offset) <= 2; // smooth: only the centre case is reflected
              const rSpine = !smooth && rOn && offset !== 0 && (pose === 'shelf' || offset < 0);
              const rEdge = !smooth && rOn && pose === 'fan' && offset > 0;
              return (
                <button key={m.id} tabIndex={-1} className={`case ${type} tone-${TONES[i % 7]} ${isCenter ? 'center' : ''} ${isCenter && flipped ? 'flipped' : ''}`}
                  style={{ '--flip': isCenter && flipped ? 1 : 0, '--offset': offset, '--depth': Math.abs(offset), '--dir': dir, '--side': Math.abs(dir) }}
                  onClick={() => (isCenter ? (isTv ? setEpisodesOf(m.id) : buttons[0] && buttons[0].run()) : setSelected(i))} aria-label={m.title}>
                  {(!smooth || isCenter) && <span className="floor" aria-hidden="true" />}
                  {!smooth && <span className="face f-back" aria-hidden="true" />}
                  {(!smooth || isCenter || (pose === 'fan' && offset > 0)) && <span className="face f-edge" aria-hidden="true" />}
                  {(!smooth || isCenter) && <span className="face f-top" aria-hidden="true" />}
                  {(!smooth || isCenter) && cornerStrips.map((c) => <span key={c.key} className="face f-arc" style={c.style} aria-hidden="true" />)}
                  {!smooth && <span className="face f-bottom" aria-hidden="true" />}
                  {(!smooth || isCenter) && <span className="face f-bevel-b" aria-hidden="true" />}
                  {(!smooth || isCenter || showSpine) && <span className="face f-bevel-f" aria-hidden="true" />}
                  {(!smooth || isCenter || showSpine) && <span className="face f-spine" aria-hidden="true">{spineInner}</span>}
                  {isCenter && (
                    <span className="face f-info" aria-hidden="true">
                      <span className="in-card">
                        <span className="in-scroll" ref={infoRef}>
                          <b className="in-title">{m.title}</b>
                          <span className="in-meta">{[m.year, m.runtime > 0 ? fmtRuntime(m.runtime) : '', m.rating > 0 ? `★ ${m.rating.toFixed(1)}` : ''].filter(Boolean).join('  ·  ')}</span>
                          {m.tagline ? <i className="in-tagline">“{m.tagline}”</i> : null}
                          <span className="in-h">SYNOPSIS</span>
                          <span className="in-text">{m.overview || m.tag || 'No synopsis available.'}</span>
                          {m.director && m.director.length ? <><span className="in-h">{isTv ? 'CREATED BY' : 'DIRECTED BY'}</span><span className="in-text">{m.director.join(', ')}</span></> : null}
                          {m.cast && m.cast.length ? <><span className="in-h">STARRING</span><span className="in-text">{m.cast.join(', ')}</span></> : null}
                        </span>
                        {trailersOff ? null : <span className={`in-trailer ${flipped ? 'is-focus' : ''}`}>{!m.trailer || trailerNote ? 'No trailer available' : '▶  Watch trailer'}</span>}
                      </span>
                    </span>
                  )}
                  <span className="face f-front">{frontInner}</span>
                  {rOn && <span className="face f-front f-rfront" aria-hidden="true">{frontInner}</span>}
                  {!smooth && rOn && (offset === 0 || rSpine) && <span className="face f-bevel-f f-rbevel-f" aria-hidden="true" />}
                  {rSpine && <span className="face f-bevel-b f-rbevel-b" aria-hidden="true" />}
                  {rSpine && <span className="face f-spine f-rspine" aria-hidden="true">{spineInner}</span>}
                  {rEdge && <span className="face f-edge f-redge" aria-hidden="true" />}
                </button>
              );
            })}
            </div>
          </section>
          )}

          {gridMode ? (!movies.tmdb && <p className="hint grid-hint">No TMDB key on the server yet, so covers are plain. Add one on the server setup page.</p>) : (
          <section className="details">
            <div className="eyebrow">
              {isTv ? 'TV SERIES' : typeLabel}
              {current.year ? <><span>•</span>{current.year}</> : null}
              {isTv ? <><span>•</span>{seasonsN} {seasonsN === 1 ? 'SEASON' : 'SEASONS'}</> : null}
              {current.runtime > 0 ? <><span>•</span>{fmtRuntime(current.runtime)}</> : null}
              {current.genres && current.genres.length ? <><span>•</span>{current.genres.join(', ').toUpperCase()}</> : null}
              {!isTv && current.watched ? <><span>•</span>WATCHED</> : null}
              {currentDl ? <><span>•</span>{currentDl.label.toUpperCase()}</> : null}
            </div>
            <h1>{current.title}</h1>
            {isTv && <p className="sub">{current.watchedCount} of {current.episodeCount} episodes watched</p>}
            <div className="actions">
              {buttons.map((b, i) => (
                <button key={b.text} tabIndex={-1} className={`btn ${b.primary ? 'btn-play' : ''} ${z === 'actions' && action === i ? 'is-focus' : ''}`} onClick={b.run}>
                  {b.primary && <svg viewBox="0 0 24 24" width="1.3em" height="1.3em" aria-hidden="true"><path d="M7 4.5v15l13-7.5z" fill="currentColor" /></svg>}
                  {b.text}
                </button>
              ))}
            </div>
            {!movies.tmdb && <p className="hint">No TMDB key on the server yet, so covers are plain. Add one on the server setup page.</p>}
          </section>
          )}
        </>
      )}

      {settingsOpen && <LocalSettings server={serverSettings} local={local} onChange={setPref} onReset={resetPrefs} onClose={() => setSettingsOpen(false)} onDebug={() => setDebugOpen(true)} onShared={() => setSharedOpen(true)} />}
      {sharedOpen && <SharedLibraries host={host} onClose={() => setSharedOpen(false)} onChanged={() => load()} />}
      {starting && (
        <div className="picker"><div className="picker-card prep-card">
          <h2>Starting</h2>
          <p>{starting.name}'s Strøm server is preparing the film…</p>
          <div className="bar indeterminate"><i /></div>
          <p className="prep-hint">Back to cancel</p>
        </div></div>
      )}
      {remoteError && (
        <div className="picker" onClick={() => setRemoteError('')}><div className="picker-card prep-card">
          <h2>Could not play</h2>
          <p>{remoteError}</p>
          <p className="prep-hint">OK or Back to close</p>
        </div></div>
      )}
      {debugOpen && <DebugLog onClose={() => setDebugOpen(false)} />}

      {gridMode && actionsOpen && current && (
        <div className="gi-backdrop ga"><div className="gi-card ga-card">
          <span className={`gi-poster ${posterUrl(current.poster) ? 'has-poster' : ''}`} style={posterUrl(current.poster) ? { backgroundImage: `url(${posterUrl(current.poster)})` } : undefined} />
          <span className="gi-main">
            <span className="ga-eyebrow">{[isTv ? 'TV SERIES' : typeLabel, current.year, isTv ? `${seasonsN} ${seasonsN === 1 ? 'SEASON' : 'SEASONS'}` : '', current.runtime > 0 ? fmtRuntime(current.runtime) : '', current.genres && current.genres.length ? current.genres.join(', ').toUpperCase() : ''].filter(Boolean).join('  •  ')}</span>
            <b className="gi-title">{current.title}</b>
            {currentDl && <span className={`gi-meta gi-dl pdl-${currentDl.kind}`}>{currentDl.label} · {currentDl.why}</span>}
            {isTv ? <span className="gi-meta">{current.watchedCount} of {current.episodeCount} episodes watched</span> : (current.rating > 0 ? <span className="gi-meta">★ {current.rating.toFixed(1)}</span> : null)}
            <span className="ga-actions">
              {buttons.map((b, i) => (
                <button key={b.text} tabIndex={-1} className={`btn ${b.primary ? 'btn-play' : ''} ${action === i ? 'is-focus' : ''}`}
                  onClick={() => { if (!b.keep) setActionsOpen(false); b.run(); }}>
                  {b.primary && <svg viewBox="0 0 24 24" width="1.3em" height="1.3em" aria-hidden="true"><path d="M7 4.5v15l13-7.5z" fill="currentColor" /></svg>}
                  {b.text}
                </button>
              ))}
            </span>
          </span>
        </div></div>
      )}

      {gridMode && flipped && current && (
        <div className="gi-backdrop"><div className="gi-card">
          <span className={`gi-poster ${posterUrl(current.poster) ? 'has-poster' : ''}`} style={posterUrl(current.poster) ? { backgroundImage: `url(${posterUrl(current.poster)})` } : undefined} />
          <span className="gi-main">
            <b className="gi-title">{current.title}</b>
            <span className="gi-meta">{[current.year, current.runtime > 0 ? fmtRuntime(current.runtime) : '', current.rating > 0 ? `★ ${current.rating.toFixed(1)}` : '', current.genres && current.genres.length ? current.genres.join(', ') : ''].filter(Boolean).join('  ·  ')}</span>
            {current.tagline ? <i className="gi-tag">“{current.tagline}”</i> : null}
            <span className="gi-scroll" ref={infoRef}>
              <span className="gi-h">SYNOPSIS</span>
              <span className="gi-text">{current.overview || current.tag || 'No synopsis available.'}</span>
              {current.director && current.director.length ? <><span className="gi-h">{isTv ? 'CREATED BY' : 'DIRECTED BY'}</span><span className="gi-text">{current.director.join(', ')}</span></> : null}
              {current.cast && current.cast.length ? <><span className="gi-h">STARRING</span><span className="gi-text">{current.cast.join(', ')}</span></> : null}
            </span>
            {trailersOff ? null : <span className="gi-trailer">{!current.trailer || trailerNote ? 'No trailer available' : '▶  Watch trailer'}</span>}
            <span className="gi-hint">{trailersOff ? '▲▼ scroll · Back close' : 'OK trailer · ▲▼ scroll · Back close'}</span>
          </span>
        </div></div>
      )}

      {trailerOpen && !trailersOff && current && current.trailer && <Trailer videoId={current.trailer} title={current.title} mode={settings.trailers || 'auto'} onClose={() => setTrailerOpen(false)} />}

      {audioAsk && <AudioAsk ask={audioAsk} onChoose={(key) => audioAsk.resolve(key)} />}

      {prep && (
        <div className="picker"><div className="picker-card prep-card">
          <h2>Preparing audio</h2>
          <p>Converting the sound to Dolby Digital for your TV…</p>
          <div className="prep-bar"><i style={{ width: `${Math.round(prep.pct * 100)}%` }} /></div>
          <p className="prep-hint">{Math.round(prep.pct * 100)}% · Back to cancel</p>
        </div></div>
      )}

      {picker === 'audio' && trackData && (
        <TrackPicker title="Audio" current={typeof choice.a === 'number' ? choice.a : 'auto'}
          options={[{ key: 'auto', label: 'Automatic', note: curAudio && typeof choice.a !== 'number' ? audioShort(curAudio) : 'preferred language' }, ...trackData.audio.map((t) => ({ key: t.index, label: t.label, note: t.title && t.title.length < 24 ? t.title : '' }))]}
          onClose={() => setPicker(null)} onPick={(o) => { setChoice({ a: o.key === 'auto' ? null : o.key }); setPicker(null); }} />
      )}
      {picker === 'subs' && trackData && (
        <TrackPicker title="Subtitles"
          current={choice.s === 'off' || (!choice.s && !curSub) ? 'off' : curSub.k === 'emb' ? 'e' + curSub.i : 'x' + (trackData.external.find((x) => x.url === curSub.url) || {}).n}
          options={[{ key: 'off', label: 'Off' },
            ...trackData.subs.map((t) => ({ key: 'e' + t.index, label: t.label, note: t.image ? 'picture' : '' })),
            ...trackData.external.map((t) => ({ key: 'x' + t.n, label: t.label }))]}
          onClose={() => setPicker(null)}
          onPick={(o) => {
            if (o.key === 'off') setChoice({ s: 'off' });
            else if (o.key[0] === 'e') setChoice({ s: { k: 'emb', i: Number(o.key.slice(1)) } });
            else { const t = trackData.external.find((x) => x.n === Number(o.key.slice(1))); setChoice({ s: { k: 'ext', url: t.url, mime: t.mime, lang: t.lang, embCount: trackData.subs.length } }); }
            setPicker(null);
          }} />
      )}
      {showOpen && <Episodes host={host} show={showOpen} poster={posterUrl(showOpen.poster)} busy={playing} onPlay={(ep, fromStart) => playEpisode(showOpen, ep, fromStart)} onClose={() => setEpisodesOf(null)} />}
      {dialog && <ExitDialog onCancel={() => setDialog(false)} onChangeServer={onChangeServer} onExit={onExit} demo={isDemo(host)} onDemo={onDemo} onLeaveDemo={onLeaveDemo} />}
    </main>
  );
}
