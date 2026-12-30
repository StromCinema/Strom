import { parseSubtitles } from './subtitleParser.js';
import { startLive, stopLive, needsLiveAudio } from './liveHls.js';
import { createSubChunks, mergeCues } from './subChunks.js';
import { wantsDolbyVision, rememberDvFailure } from './dvLg.js';

export function playLGVideo(options) {
  return new Promise((resolve, reject) => {
    const playerOptions = options;
    const video = document.createElement('video');

    Object.assign(video.style, {
      position: 'fixed',
      inset: '0',
      width: '100%',
      height: '100%',
      background: '#000',
      objectFit: 'contain',
      zIndex: '99999',
    });

    video.controls = false;
    video.autoplay = true;
    video.preload = 'auto';

    // Samma server som filmen kommer från (t.ex. http://192.168.56.1:PORT)
    // A friend's film (Share Your Library): tracks and the live session come from their server through ours
    // (options.apiBase); where you stopped is still saved on your own server (options.progressUrl).
    const getApi = () => {
      try {
        if (options.apiBase) return { origin: new URL(options.apiBase).origin, base: String(options.apiBase).replace(/\/$/, '') };
        const origin = new URL(options.progressUrl || options.url).origin;
        return { origin, base: origin + '/api/tv' };
      } catch (e) {
        return null;
      }
    };

    // Ljudspår som webOS själv exponerar (finns inte i simulatorn)
    const getAudioTracks = () => {
      try {
        return Array.from(video.audioTracks || []).map((track, index) => ({
          index,
          label: track.label || `Audio track ${index + 1}`,
          language: track.language || '',
          enabled: track.enabled,
        }));
      } catch (e) {
        return [];
      }
    };

    video.addEventListener('loadedmetadata', () => {
      console.log('LG audioTracks:', getAudioTracks());
      console.log('LG textTracks:', video.textTracks ? video.textTracks.length : null);
    });

    document.body.appendChild(video);

    // LG player controls: same look and keys as the Tizen player and Strøm's mpv controls.
    // The controls ("chrome": fades, title, buttons, seek bar) hide after a few seconds of playback; subtitles,
    // panels and messages are outside the chrome and stay.
    const ACCENT = '#9d8aff', DEEP = '#6c48ec', DARK = '#1a1033', KNOB = '#e9e4ff';
    const FONT = "'Instrument Sans', Arial, sans-serif";
    const overlay = document.createElement('div');

    Object.assign(overlay.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '100000',
      pointerEvents: 'none',
      color: '#fff',
      fontFamily: FONT,
    });

    let chromeOn = true;                 // controls on screen
    let chromeTimer = null;
    let updateSubsButton = () => {};     // set once the Subtitles button exists
    const chrome = document.createElement('div');
    Object.assign(chrome.style, { position: 'absolute', inset: '0', transition: 'opacity 0.25s', opacity: '1' });
    overlay.appendChild(chrome);
    const fade = (css) => { const d = document.createElement('div'); Object.assign(d.style, { position: 'absolute', left: '0', right: '0', pointerEvents: 'none' }, css); chrome.appendChild(d); return d; };
    fade({ top: '0', height: '22%', background: 'linear-gradient(to bottom, rgba(0,0,0,0.7), rgba(0,0,0,0))' });
    fade({ bottom: '0', height: '40%', background: 'linear-gradient(to top, rgba(0,0,0,0.85), rgba(0,0,0,0.45) 45%, rgba(0,0,0,0))' });

    // Top bar
    const topBar = document.createElement('div');

    Object.assign(topBar.style, {
      position: 'absolute',
      top: '38px',
      left: '4vw',
      right: '4vw',
      display: 'flex',
      justifyContent: 'space-between',
      alignItems: 'center',
    });

    const title = document.createElement('div');
    title.textContent = options.title || 'Strøm Cinema';

    Object.assign(title.style, {
      fontSize: '37px',
      fontWeight: '700',
      textShadow: '0 2px 8px rgba(0,0,0,0.6)',
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      maxWidth: '80%',
    });

    const clock = document.createElement('div');

    Object.assign(clock.style, {
      fontSize: '32px',
      fontWeight: '700',
      textShadow: '0 2px 8px rgba(0,0,0,0.6)',
    });

    const updateClock = () => {
      clock.textContent = new Date().toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
    };

    updateClock();
    const clockTimer = setInterval(updateClock, 30000);

    topBar.appendChild(title);
    topBar.appendChild(clock);
    chrome.appendChild(topBar);

    // Bottom control area: the button row, and under it the seek row (time | bar | length), like the TV player
    const bottom = document.createElement('div');

    Object.assign(bottom.style, {
      position: 'absolute',
      left: '4vw',
      right: '4vw',
      bottom: '43px',
      pointerEvents: 'auto',
    });

    // Timeline
    const timelineInfo = document.createElement('div');

    Object.assign(timelineInfo.style, {
      display: 'flex',
      alignItems: 'center',
      gap: '22px',
      marginTop: '26px',
      fontSize: '28px',
      fontWeight: '700',
      textShadow: '0 2px 6px rgba(0,0,0,0.6)',
    });

    const currentTime = document.createElement('span');
    currentTime.textContent = '00:00';

    const totalTime = document.createElement('span');
    totalTime.textContent = '00:00';

    // the bar sits in a 48 px tall area that is easy to hit with the Magic Remote pointer
    const seekTrack = document.createElement('div');
    Object.assign(seekTrack.style, { position: 'relative', flex: '1', height: '48px', cursor: 'pointer' });
    const seekBar = document.createElement('div');
    Object.assign(seekBar.style, {
      position: 'absolute', left: '0', right: '0', top: '50%', height: '11px', transform: 'translateY(-50%)',
      borderRadius: '8px', background: 'rgba(255,255,255,0.28)', overflow: 'hidden', transition: 'height 0.15s',
    });
    seekTrack.appendChild(seekBar);
    const seekKnob = document.createElement('div');
    Object.assign(seekKnob.style, {
      position: 'absolute', top: '50%', left: '0%', width: '24px', height: '24px', borderRadius: '50%',
      background: KNOB, transform: 'translate(-50%, -50%)', boxShadow: '0 0 0 0 rgba(157,138,255,0.45)', transition: 'box-shadow 0.15s',
    });
    seekTrack.appendChild(seekKnob);
    timelineInfo.appendChild(currentTime);
    timelineInfo.appendChild(seekTrack);
    timelineInfo.appendChild(totalTime);
    totalTime.style.minWidth = currentTime.style.minWidth = '110px';
    totalTime.style.textAlign = 'right';

    // seek bar "focused" (Down from the buttons): Left/Right seek; drawn thicker with a halo, like the TV
    let seekFocused = false;
    const paintSeek = () => {
      seekBar.style.height = seekFocused ? '16px' : '11px';
      seekKnob.style.background = seekFocused ? '#ffffff' : KNOB;
      seekKnob.style.boxShadow = seekFocused ? '0 0 0 9px rgba(157,138,255,0.45)' : '0 0 0 0 rgba(157,138,255,0.45)';
    };

    const seekFill = document.createElement('div');
    // click on the timeline: jump there (Magic Remote pointer / mouse)
    seekTrack.addEventListener('click', (e) => {
      const r = seekTrack.getBoundingClientRect();
      const duration = playbackDuration();
      if (!duration || !r.width) return;
      seekFilm(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * duration);
    });

    Object.assign(seekFill.style, {
      width: '0%',
      height: '100%',
      background: ACCENT,
      borderRadius: '8px',
    });

    seekBar.appendChild(seekFill);

    const formatTime = (seconds) => {
      if (!Number.isFinite(seconds)) return '00:00';
      const s = Math.max(0, Math.floor(seconds));
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const sec = s % 60;

      return h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
        : `${m}:${String(sec).padStart(2, '0')}`;
    };

    video.addEventListener('timeupdate', () => {
      const now = filmNow();
      currentTime.textContent = formatTime(now);
      const duration = playbackDuration();
      totalTime.textContent = formatTime(duration);

      const percent = duration
        ? (now / duration) * 100
        : 0;

      seekFill.style.width = `${percent}%`;
      seekKnob.style.left = `${Math.max(0, Math.min(100, percent))}%`;
    });

    // Control buttons
    let focusedButtonIndex = 0;
    const playerButtons = [];
    const controls = document.createElement('div');

    Object.assign(controls.style, {
      display: 'flex',
      justifyContent: 'flex-start',
      alignItems: 'center',
      gap: '17px',
      flexWrap: 'nowrap',
    });

    // vector icons (same shapes as the TV player and the mpv controls)
    const ICONS = {
      play: '<svg width="30" height="32" viewBox="0 0 30 32"><path d="M3 1 L29 16 L3 31 Z" fill="currentColor"/></svg>',
      pause: '<svg width="28" height="30" viewBox="0 0 28 30"><rect x="2" y="0" width="9" height="30" rx="1.5" fill="currentColor"/><rect x="17" y="0" width="9" height="30" rx="1.5" fill="currentColor"/></svg>',
      rew: '<svg width="34" height="24" viewBox="0 0 34 24"><path d="M16 1 V23 L0 12 Z M33 1 V23 L17 12 Z" fill="currentColor"/></svg>',
      fwd: '<svg width="34" height="24" viewBox="0 0 34 24"><path d="M18 1 V23 L34 12 Z M1 1 V23 L17 12 Z" fill="currentColor"/></svg>',
      info: '<svg width="30" height="30" viewBox="0 0 30 30"><circle cx="15" cy="15" r="14" fill="currentColor"/><rect x="13" y="12" width="4" height="11" rx="1" fill="var(--chip-bg)"/><circle cx="15" cy="8" r="2.3" fill="var(--chip-bg)"/></svg>',
    };
    const setChip = (button, html) => { button.innerHTML = html; };

    const makeButton = (label, action, primary = false) => {
      const button = document.createElement('button');
      button.textContent = label;

      const paint = (on) => {
        button.style.background = on ? '#ffffff' : 'rgba(255,255,255,0.16)';
        button.style.color = on ? DARK : '#ffffff';
        button.style.boxShadow = on ? `0 0 0 3px ${DEEP}` : 'none';
        button.style.setProperty('--chip-bg', on ? '#ffffff' : '#3b3450');
      };
      Object.assign(button.style, {
        minWidth: '69px',
        height: '69px',
        padding: '0 26px',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '12px',
        border: 'none',
        borderRadius: '35px',
        fontFamily: FONT,
        fontSize: '26px',
        fontWeight: '700',
        cursor: 'pointer',
        outline: 'none',
        whiteSpace: 'nowrap',
      });
      paint(false);
      void primary;

      button.addEventListener('focus', () => {
        focusedButtonIndex = playerButtons.indexOf(button);
        seekFocused = false; paintSeek();
        paint(true);
      });

      button.addEventListener('blur', () => paint(false));

      button.addEventListener('click', action);
      button.addEventListener('mouseenter', () => button.focus());   // Magic Remote pointer: same highlight as the arrow keys
      button.tabIndex = 0;

      controls.appendChild(button);
      playerButtons.push(button);

      return button;
    };

    const rewButton = makeButton('', () => {
      seekFilm(filmNow() - 10);
    });
    setChip(rewButton, `${ICONS.rew}<span>10</span>`);

    const playButton = makeButton('', () => {
      if (video.paused) video.play().catch(() => {});
      else video.pause();
    }, true);
    playButton.style.padding = '0';
    setChip(playButton, ICONS.pause);

    video.addEventListener('play', () => {
      setChip(playButton, ICONS.pause);
      showChrome();
    });

    video.addEventListener('pause', () => {
      setChip(playButton, ICONS.play);
      showChrome(true);
    });

    const fwdButton = makeButton('', () => {
      seekFilm(filmNow() + 10);
    });
    setChip(fwdButton, `<span>10</span>${ICONS.fwd}`);

    const audioButton = makeButton('Audio', () => {
      showAudioPanel();
    });

    // ─── Ljudspår ───────────────────────────────────────────────────────────
    // 1. Finns video.audioTracks (riktig TV) används den direkt.
    // 2. Annars hämtas spårlistan från servern (/api/tv/tracks/:id) och ett
    //    byte görs genom en separat live HLS-session (/api/tv/live/:id/start).
    //    Servern stream-copyar videon och transkodar endast valt ljudspår.

    let panel = null;
    let panelKind = null; // 'audio' | 'subs'
    let panelBody = null;
    let stylePreview = false;
    let serverData = null;
    let mediaInfo = null;
    let mediaInfoPromise = null;
    // Live HLS: the stream starts at liveOffset (film seconds), so film time = liveOffset + video.currentTime.
    // Its own duration only covers what the server has made so far, so the film's length comes from mediainfo.
    let switchedToLive = false;
    let liveSessionId = null;
    let liveOffset = 0;
    let liveToken = 0;                // bumped to cancel a session that is still starting
    const filmNow = () => {
      // nothing loaded yet (a live session is still starting): the film is still at its start / resume point
      if (!switchedToLive && !video.getAttribute('src')) return Math.max(0, Number(options.startTimeMs || 0) / 1000);
      return (switchedToLive ? liveOffset : 0) + (Number(video.currentTime) || 0);
    };
    const playbackDuration = () => {
      const fromServer = Number(mediaInfo && mediaInfo.durationSec) || 0;
      if (switchedToLive && fromServer) return fromServer;
      return Number.isFinite(video.duration) && video.duration > 0 ? video.duration : fromServer;
    };
    // Dolby Vision (work in progress, see dvLg.js): dvActive while the TV plays a Dolby Vision stream from the server.
    // If the TV fails on it (a video error, or no picture within DV_WAIT_MS) the film goes on from the same place as
    // the original file (HDR10), and the film is remembered so it is not tried again on this TV.
    let dvActive = false;
    let dvWatch = null;
    const DV_WAIT_MS = 25000;
    let restartingForSeek = false;
    let seekGuardTimer = null;
    let panelButtons = [];
    let progressTextEl = null;
    let progressFillEl = null;

    let serverTracksPromise = null;
    let currentServerAudio = null;
    let convertingTrack = null;
    let convertTimer = null;

    const movieKey = () => encodeURIComponent(options.movieId || '');

    const loadServerTracks = () => {
      if (serverTracksPromise) return serverTracksPromise;
      const api = getApi();
      if (!api || !options.movieId) return Promise.resolve(null);

      serverTracksPromise = fetch(`${api.base}/tracks/${movieKey()}`)
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.json();
        })
        .then((data) => {
          serverData = data;
          return data;
        })
        .catch((error) => {
          console.warn('LG could not fetch audio tracks from the server:', error);
          serverTracksPromise = null;
          return null;
        });

      return serverTracksPromise;
    };

    // Hämta listan i förväg så att menyn öppnas direkt
    loadServerTracks();

    // Teknisk info (codec, bitrate, HDR ...) från servern, för Info-panelen
    const loadMediaInfo = () => {
      if (mediaInfoPromise) return mediaInfoPromise;
      const api = getApi();
      if (!api || !options.movieId) return Promise.resolve(null);

      mediaInfoPromise = fetch(`${api.base}/mediainfo/${movieKey()}`)
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.json();
        })
        .then((data) => {
          mediaInfo = data;
          return data;
        })
        .catch((error) => {
          console.warn('LG could not fetch media info from the server:', error);
          mediaInfoPromise = null;
          return null;
        });

      return mediaInfoPromise;
    };
    loadMediaInfo();

    const defaultServerIndex = (audio) => {
      if (Number.isInteger(options.audioIndex) && audio.some(t => t.index === options.audioIndex)) return options.audioIndex;
      const preferred = String(options.preferredAudio || 'any').toLowerCase();
      if (preferred !== 'any') {
        const match = audio.find(t => String(t.lang || '').toLowerCase() === preferred);
        if (match) return match.index;
      }
      for (let i = 0; i < audio.length; i += 1) if (audio[i].default) return audio[i].index;
      return audio.length ? audio[0].index : 0;
    };

    const stopConvertPolling = () => {
      clearInterval(convertTimer);
      convertTimer = null;
    };

    const stopLiveSession = (reason = 'player') => {
      stopConvertPolling();
      if (seekGuardTimer) clearTimeout(seekGuardTimer);
      seekGuardTimer = null;
      liveToken += 1;
      const id = liveSessionId;
      liveSessionId = null;
      convertingTrack = null;
      const api = getApi();
      console.log('LG live: stop', id, reason);
      if (api && id) stopLive(api.base, id, reason);
    };

    // Only an audio change started from the panel can be cancelled here; the session that is playing stays.
    const cancelConversion = () => {
      stopConvertPolling();
      if (convertingTrack === null) return;
      convertingTrack = null;
      liveToken += 1;
    };

    const clearPanelButtons = () => {
      panelButtons.forEach((button) => {
        const index = playerButtons.indexOf(button);
        if (index !== -1) playerButtons.splice(index, 1);
      });
      panelButtons = [];
    };

    const closePanel = () => {
      if (!panel) return;
      cancelConversion();
      panel.remove();
      panel = null;
      panelKind = null;
      panelBody = null;
      if (stylePreview) {
        stylePreview = false;
        applySubStyle();
        renderSubtitle();
      }
      progressTextEl = null;
      progressFillEl = null;
      clearPanelButtons();
      bottom.style.visibility = 'visible';
      audioButton.focus();
      showChrome();
    };

    const resetPanelBody = () => {
      clearPanelButtons();
      progressTextEl = null;
      progressFillEl = null;
      while (panelBody.firstChild) panelBody.removeChild(panelBody.firstChild);
    };

    const addPanelText = (text, color, fontSize) => {
      const element = document.createElement('div');
      element.textContent = text;
      Object.assign(element.style, {
        fontSize: fontSize || '22px',
        lineHeight: '1.4',
        padding: '4px 8px 14px',
        color: color || '#d8d0f5',
      });
      panelBody.appendChild(element);
      return element;
    };

    const addPanelButton = (label, onClick, primary) => {
      const button = document.createElement('button');
      button.textContent = label;
      const paint = (on) => {
        button.style.background = on ? '#ffffff' : (primary ? 'rgba(157,138,255,0.22)' : 'rgba(255,255,255,0.08)');
        button.style.color = on ? DARK : '#ffffff';
        button.style.boxShadow = on ? `0 0 0 3px ${DEEP}` : 'none';
      };
      Object.assign(button.style, {
        display: 'block',
        width: '100%',
        minHeight: '60px',
        marginBottom: '6px',
        padding: '12px 22px',
        textAlign: 'left',
        border: 'none',
        borderRadius: '13px',
        fontFamily: FONT,
        fontSize: '24px',
        fontWeight: '700',
        outline: 'none',
      });
      paint(false);
      button.tabIndex = 0;
      button.addEventListener('click', onClick);
      button.addEventListener('mouseenter', () => button.focus());
      button.addEventListener('focus', () => paint(true));
      button.addEventListener('blur', () => paint(false));
      panelBody.appendChild(button);
      panelButtons.push(button);
      playerButtons.push(button);
      return button;
    };

    const focusPanelButton = (index) => {
      const target = panelButtons[index] || panelButtons[0];
      if (target) target.focus();
    };

    const renderInfo = (text) => {
      if (!panel) return;
      resetPanelBody();
      addPanelText(text);
      addPanelButton('Close', closePanel, true);
      focusPanelButton(0);
    };

    const renderError = (text, onBack) => {
      if (!panel) return;
      resetPanelBody();
      addPanelText(text, '#ffb3b3');
      addPanelButton('Back', () => (onBack || showTrackList)());
      addPanelButton('Close', closePanel, true);
      focusPanelButton(0);
    };

    const renderNativeTracks = (tracks) => {
      resetPanelBody();
      tracks.forEach((track) => {
        const language = track.language ? ` (${track.language})` : '';
        addPanelButton(`${track.enabled ? '✓ ' : ''}${track.label}${language}`, () => {
          try {
            Array.from(video.audioTracks || []).forEach((item, index) => {
              item.enabled = index === track.index;
            });
            closePanel();
          } catch (error) {
            console.warn('LG could not switch audio track:', error);
          }
        });
      });
      addPanelButton('Close', closePanel, true);
      focusPanelButton(0);
    };

    const renderProgress = (label) => {
      if (!panel) return;
      resetPanelBody();
      addPanelText(`Converting: ${label}`, '#fff');

      progressTextEl = addPanelText('Starting…', '#d8d0f5', '16px');

      const bar = document.createElement('div');
      Object.assign(bar.style, {
        width: '100%',
        height: '8px',
        borderRadius: '8px',
        background: 'rgba(255,255,255,0.25)',
        overflow: 'hidden',
        marginBottom: '18px',
      });
      progressFillEl = document.createElement('div');
      Object.assign(progressFillEl.style, {
        width: '0%',
        height: '100%',
        background: '#9d8aff',
      });
      bar.appendChild(progressFillEl);
      panelBody.appendChild(bar);

      addPanelButton('Cancel', () => {
        cancelConversion();
        showTrackList();
      }, true);
      focusPanelButton(0);
    };

    const updateProgress = (fraction) => {
      if (!progressTextEl || !progressFillEl) return;
      const percent = Math.round(Math.max(0, Math.min(1, fraction || 0)) * 100);
      progressTextEl.textContent = percent > 0 ? `${percent} %` : 'Starting…';
      progressFillEl.style.width = `${percent}%`;
    };

    // Starta en fristående HLS-session. Servern kopierar videon och kodar endast ljudet.
    const switchToLive = (status, trackIndex, position, wasPaused) => {
      const api = getApi();
      if (!api || !status || !status.url) throw new Error('Invalid HLS session from the server');
      stopConvertPolling();
      convertingTrack = null; // closePanel must not cancel the newly-started playback session
      liveSessionId = status.sessionId;
      liveOffset = Number(status.filmStart) || 0;
      currentServerAudio = trackIndex;
      switchedToLive = true;
      hideStatus();
      if (panel) closePanel();
      if (seekGuardTimer) clearTimeout(seekGuardTimer);
      seekGuardTimer = null;
      restartingForSeek = true;
      const onMeta = () => {
        video.removeEventListener('loadedmetadata', onMeta);
        const releaseSeekGuard = () => {
          restartingForSeek = false;
          if (seekGuardTimer) clearTimeout(seekGuardTimer);
          seekGuardTimer = null;
        };
        // the stream already starts at `position` (the server cut it there), so no seek here; but a player that
        // starts an EVENT playlist at its newest segment is moved back to the top
        if ((Number(video.currentTime) || 0) > 15) { try { video.currentTime = 0; } catch (e) { /* ignore */ } }
        releaseSeekGuard();
        if (wasPaused) video.pause(); else video.play().catch(() => {});
      };
      video.addEventListener('loadedmetadata', onMeta);
      video.src = status.url;
      video.load();
      loadMediaInfo();
    };

    const startLiveTranscode = async (track, position = 0, options = {}) => {
      const api = getApi();
      if (!api) throw new Error('No server address found.');
      const wasPaused = options.initial ? false : video.paused;
      const token = ++liveToken;
      // a seek or an audio change during Dolby Vision asks for Dolby Vision again
      const dv = options.dv !== undefined ? options.dv : (dvActive ? 'lg' : undefined);
      const waitText = dv === 'lg' ? 'Preparing Dolby Vision…' : options.initial ? 'Preparing Dolby Digital audio…' : 'Loading…';
      if (options.showProgress) { convertingTrack = track.index; renderProgress(track.label); }
      else showStatus(waitText);
      const old = options.replaceSessionId || liveSessionId;
      const ready = await startLive({
        base: api.base, id: playerOptions.movieId, audioTrack: track.index, startAt: position, dv,
        cancelled: () => finished || token !== liveToken,
        onWait: (ms) => { if (!options.showProgress && ms > 4000) showStatus(`${waitText} ${Math.round(ms / 1000)} s`); },
      });
      if (finished || token !== liveToken) { stopLive(api.base, ready.sessionId, 'superseded'); throw new Error('cancelled'); }
      // the server makes Dolby Vision only when its setting is on and the film fits (profile 5 / 8); otherwise a normal stream
      if (dv === 'lg') dvActive = !!ready.dv;
      console.log('LG live: session', ready.sessionId, 'film time of stream 0 =', ready.filmStart, ready.dv ? `(Dolby Vision profile ${ready.dv})` : '');
      switchToLive(ready, track.index, position, wasPaused);
      // the old session keeps playing until the new one is ready (an audio change can still be cancelled meanwhile)
      if (old && old !== ready.sessionId) stopLive(api.base, old, 'replaced');
    };

    // Seek in film time. Inside what the live session has made: a normal seek; otherwise a new session there.
    const seekFilm = (target) => {
      const duration = playbackDuration();
      const t = Math.max(0, duration ? Math.min(target, duration - 1) : target);
      if (!switchedToLive || !liveSessionId) { video.currentTime = t; return; }
      const rel = t - liveOffset;
      let from = 0, to = 0;
      try { if (video.seekable && video.seekable.length) { from = video.seekable.start(0); to = video.seekable.end(video.seekable.length - 1); } } catch (e) { /* none */ }
      if (rel >= from && rel <= to - 3) { video.currentTime = rel; return; }
      const track = (serverData && serverData.audio || []).find(x => x.index === currentServerAudio);
      if (!track || restartingForSeek) return;
      restartingForSeek = true;
      const paused = video.paused;
      startLiveTranscode(track, t, { seek: true })
        .then(() => { restartingForSeek = false; if (paused) video.pause(); })
        .catch(error => { restartingForSeek = false; if (error.message !== 'cancelled') { console.warn('Live seek failed:', error); showStatus(`Could not seek: ${error.message}`, 4000); } });
    };

    const startConversion = (track) => {
      startLiveTranscode(track, filmNow(), { showProgress: true })
        .catch(error => {
          convertingTrack = null;
          if (error.message === 'cancelled') return;
          console.warn('LG live transcode failed:', error);
          renderError(`Live transcoding failed: ${error.message || 'unknown error'}`);
        });
    };

    const renderServerTracks = (audio) => {
      resetPanelBody();
      addPanelText(
        'Changing the audio track starts a new live stream. The video is passed through as it is and the server converts the audio.',
        '#b9b0dd',
        '14px'
      );

      let focusIndex = 0;
      audio.forEach((track, position) => {
        const isCurrent = track.index === currentServerAudio;
        if (isCurrent) focusIndex = position;
        addPanelButton(`${isCurrent ? '✓ ' : ''}${track.label || `Audio track ${track.index + 1}`}`, () => {
          if (isCurrent) {
            closePanel();
            return;
          }
          const native = getAudioTracks();
          const codec = String(track.codec || '').toLowerCase();
          const needsTranscode = /dts|truehd|flac|pcm|opus|vorbis/.test(codec);
          if (native.length && !needsTranscode && native[track.index]) {
            try {
              native.forEach((item, index) => {
                const target = video.audioTracks && video.audioTracks[index];
                if (target) target.enabled = index === track.index;
              });
              currentServerAudio = track.index;
              closePanel();
            } catch (error) { console.warn('LG native audio switch failed:', error); }
            return;
          }
          startConversion(track);
        });
      });
      addPanelButton('Close', closePanel, true);
      focusPanelButton(focusIndex);
    };

    const showTrackList = () => {
      if (!panel || panelKind !== 'audio') return;

      if (serverData && Array.isArray(serverData.audio) && serverData.audio.length) {
        if (currentServerAudio === null) currentServerAudio = defaultServerIndex(serverData.audio);
        renderServerTracks(serverData.audio);
        return;
      }

      const nativeTracks = getAudioTracks();
      if (nativeTracks.length > 0) {
        renderNativeTracks(nativeTracks);
        return;
      }

      renderInfo('Fetching audio tracks from the server…');
      loadServerTracks().then((data) => {
        if (!panel || panelKind !== 'audio' || convertingTrack !== null) return;

        const audio = data && Array.isArray(data.audio) ? data.audio : [];
        if (audio.length === 0) {
          renderInfo('No selectable audio tracks found.');
          return;
        }
        if (currentServerAudio === null) currentServerAudio = defaultServerIndex(audio);
        renderServerTracks(audio);
      });
    };

    const openPanel = (kind, titleText) => {
      if (panel) {
        const sameKind = panelKind === kind;
        closePanel();
        if (sameKind) return;
      }

      panelKind = kind;
      panel = document.createElement('div');
      Object.assign(panel.style, {
        position: 'absolute',
        right: '4vw',
        top: '11vh',
        width: '40vw',
        maxHeight: '72vh',
        overflowY: 'auto',
        padding: '24px 24px 18px',
        borderRadius: '22px',
        background: 'rgba(20, 12, 45, 0.95)',
        border: '2px solid #5b4aa8',
        boxShadow: '0 8px 32px rgba(0,0,0,0.5)',
        pointerEvents: 'auto',
        zIndex: '2',
        boxSizing: 'border-box',
      });

      const heading = document.createElement('div');
      heading.textContent = titleText;
      Object.assign(heading.style, {
        fontSize: '30px',
        fontWeight: '700',
        color: ACCENT,
        margin: '0 8px 18px',
      });
      panel.appendChild(heading);

      panelBody = document.createElement('div');
      panel.appendChild(panelBody);

      overlay.appendChild(panel);
      showChrome(true);
      // choosing a subtitle style: the buttons step aside so the sample line can be seen where it will be
      bottom.style.visibility = kind === 'style' ? 'hidden' : 'visible';
      if (kind === 'audio') showTrackList();
      else if (kind === 'subs') showSubtitleList();
      else if (kind === 'style') showStylePanel();
      else showInfoPanel();
    };

    const showAudioPanel = () => openPanel('audio', 'Audio');

    // ─── Undertexter ────────────────────────────────────────────────────────
    // Text-undertexter hämtas från servern (externa filer och inbyggda textspår, som servern
    // plockar ut som WebVTT) och ritas av spelaren själv. Bildundertexter (PGS m.fl.) kan inte visas.

    const subtitleEl = document.createElement('div');
    Object.assign(subtitleEl.style, {
      position: 'absolute',
      left: '10%',
      right: '10%',
      bottom: '9%',
      transition: 'bottom 0.25s',
      textAlign: 'center',
      whiteSpace: 'pre-line',
      fontFamily: "'Instrument Sans', Arial, sans-serif",
      fontSize: '36px',
      lineHeight: '1.25',
      fontWeight: 'bold',
      color: '#fff',
      textShadow: '0 0 4px #000, 0 0 4px #000, 2px 2px 4px #000, -2px -2px 4px #000',
      pointerEvents: 'none',
    });
    overlay.appendChild(subtitleEl);

    // Stil: samma val och samma lagringsnyckel som i Tizen-versionen
    const SUB_COLORS = [
      { name: 'White', css: '#ffffff' },
      { name: 'Yellow', css: '#ffeb3b' },
      { name: 'Green', css: '#00e676' },
      { name: 'Cyan', css: '#00e5ff' },
      { name: 'Light grey', css: '#bdbdbd' },
    ];
    const SUB_WEIGHTS = [
      { name: 'Normal', w: 400 },
      { name: 'Medium', w: 600 },
      { name: 'Bold', w: 700 },
    ];
    const SUB_SIZE_MIN = 10;
    const SUB_SIZE_MAX = 60;
    const SUB_SIZE_STEP = 2;
    const SUB_STYLE_KEY = 'strom_sub_style';

    const SUB_POS_MIN = 0, SUB_POS_MAX = 25, SUB_POS_DEFAULT = 9;   // % above the bottom edge (same key and meaning as Tizen)
    const SUB_LIFT = 27;   // while the controls show, text sits above them (same as Tizen)
    const subStyle = { color: 0, size: 20, font: 1, pos: SUB_POS_DEFAULT };
    try {
      const saved = JSON.parse(localStorage.getItem(SUB_STYLE_KEY) || '{}');
      if (saved && typeof saved === 'object') {
        if (saved.color >= 0 && saved.color < SUB_COLORS.length) subStyle.color = saved.color | 0;
        if (saved.size >= SUB_SIZE_MIN && saved.size <= SUB_SIZE_MAX) subStyle.size = saved.size | 0;
        if (saved.font >= 0 && saved.font < SUB_WEIGHTS.length) subStyle.font = saved.font | 0;
        if (saved.pos >= SUB_POS_MIN && saved.pos <= SUB_POS_MAX) subStyle.pos = saved.pos | 0;
      }
    } catch (e) {}

    const applySubStyle = () => {
      const px = Math.round(subStyle.size * 2 * (window.innerHeight || 1080) / 1080);
      subtitleEl.style.fontSize = `${px}px`;
      subtitleEl.style.fontWeight = String(SUB_WEIGHTS[subStyle.font].w);
      subtitleEl.style.color = SUB_COLORS[subStyle.color].css;
      // at the chosen height; above the controls while they show (not while choosing a style: then the real spot)
      subtitleEl.style.bottom = `${stylePreview || !chromeOn ? subStyle.pos : Math.max(subStyle.pos, SUB_LIFT)}%`;
    };

    const saveSubStyle = () => {
      try {
        localStorage.setItem(SUB_STYLE_KEY, JSON.stringify(subStyle));
      } catch (e) {}
    };

    applySubStyle();

    const styleRows = [
      {
        label: 'Colour',
        value: () => SUB_COLORS[subStyle.color].name,
        change: (step) => {
          subStyle.color = (subStyle.color + step + SUB_COLORS.length) % SUB_COLORS.length;
        },
      },
      {
        label: 'Size',
        value: () => `${subStyle.size} sp`,
        change: (step) => {
          subStyle.size = Math.max(SUB_SIZE_MIN, Math.min(SUB_SIZE_MAX, subStyle.size + step * SUB_SIZE_STEP));
        },
      },
      {
        label: 'Weight',
        value: () => SUB_WEIGHTS[subStyle.font].name,
        change: (step) => {
          subStyle.font = (subStyle.font + step + SUB_WEIGHTS.length) % SUB_WEIGHTS.length;
        },
      },
      {
        label: 'Position',
        value: () => `${subStyle.pos} %`,
        change: (step) => {
          subStyle.pos = Math.max(SUB_POS_MIN, Math.min(SUB_POS_MAX, subStyle.pos + step));
        },
      },
    ];

    const styleRowText = (row) => `${row.label}:   ◀   ${row.value()}   ▶`;

    // Vänster/höger i stilmenyn ändrar värdet på raden som har fokus
    const changeStyleRow = (step) => {
      const index = panelButtons.indexOf(document.activeElement);
      if (index < 0 || index >= styleRows.length) return;
      styleRows[index].change(step);
      panelButtons[index].textContent = styleRowText(styleRows[index]);
      applySubStyle();
      saveSubStyle();
    };

    let subCues = [];
    let activeSubKey = null;
    let activeSubInfo = null;
    let subLoadToken = 0;

    let subChunks = null;            // piece-by-piece loader for an embedded subtitle (subChunks.js)
    const renderSubtitle = () => {
      if (subChunks) subChunks.need(filmNow());
      let text = '';
      if (subCues.length) {
        const time = filmNow();
        for (let i = 0; i < subCues.length; i += 1) {
          const cue = subCues[i];
          if (cue.start > time) break;
          if (time < cue.end) text += (text ? '\n' : '') + cue.text;
        }
      }
      if (stylePreview && !text) text = 'This is how the subtitles will look.';
      if (subtitleEl.textContent !== text) subtitleEl.textContent = text;
    };

    video.addEventListener('timeupdate', renderSubtitle);
    video.addEventListener('seeked', renderSubtitle);

    const clearSubtitle = () => {
      if (subChunks) { subChunks.stop(); subChunks = null; }
      subLoadToken += 1;
      subCues = [];
      activeSubKey = null;
      activeSubInfo = null;
      subtitleEl.textContent = '';
      updateSubsButton();
    };

    const selectSubtitle = (choice) => {
      if (activeSubKey === choice.key) {
        closePanel();
        return;
      }

      if (subChunks) { subChunks.stop(); subChunks = null; }
      subLoadToken += 1;
      const token = subLoadToken;
      if (choice.chunked) {
        // embedded subtitle: the minutes around the play position first (seconds), the rest while the film plays
        renderInfo('Loading subtitles…');
        let first = true;
        subCues = [];
        const loader = createSubChunks({
          url: choice.url,
          onText: (text) => {
            if (token !== subLoadToken) return;
            mergeCues(subCues, parseSubtitles(text));
            if (first) {
              first = false;
              activeSubKey = choice.key;
              activeSubInfo = { label: choice.label, source: choice.source };
              updateSubsButton();
              if (panel && panelKind === 'subs') closePanel();
            }
            renderSubtitle();
          },
          onError: (error) => {
            if (token !== subLoadToken) return;
            console.warn('LG subtitle:', error);
            if (first) renderError(`Could not load the subtitles: ${error.message}`, showSubtitleList);
          },
        });
        subChunks = loader;
        loader.need(filmNow());
        return;
      }
      renderInfo(choice.slow
        ? 'Loading subtitles… The first time can take a while.'
        : 'Loading subtitles…');

      fetch(choice.url)
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.text();
        })
        .then((text) => {
          if (token !== subLoadToken) return;
          const cues = parseSubtitles(text);
          if (cues.length === 0) throw new Error('no subtitle lines found');
          subCues = cues;
          activeSubKey = choice.key;
          activeSubInfo = { label: choice.label, source: choice.source };
          updateSubsButton();
          renderSubtitle();
          if (panel && panelKind === 'subs') closePanel();
        })
        .catch((error) => {
          if (token !== subLoadToken) return;
          console.warn('LG subtitle:', error);
          renderError(`Could not load the subtitles: ${error.message}`, showSubtitleList);
        });
    };

    const renderSubtitleOptions = (data) => {
      const api = getApi();
      const external = Array.isArray(data.external) ? data.external : [];
      const embedded = Array.isArray(data.subs) ? data.subs : [];
      const textEmbedded = embedded.filter((track) => !track.image);
      const pictureCount = embedded.length - textEmbedded.length;

      resetPanelBody();

      let focusIndex = 0;
      const addChoice = (key, label, onPick) => {
        const isActive = activeSubKey === key;
        if (isActive) focusIndex = panelButtons.length;
        addPanelButton(`${isActive ? '✓ ' : ''}${label}`, onPick);
      };

      addChoice(null, 'Off', () => {
        clearSubtitle();
        closePanel();
      });

      external.forEach((track) => {
        addChoice(`ext-${track.n}`, track.label || `File ${track.n + 1}`, () => selectSubtitle({
          key: `ext-${track.n}`,
          label: track.label || `File ${track.n + 1}`,
          source: 'External file',
          url: (api ? api.origin : '') + track.url,
          slow: false,
        }));
      });

      textEmbedded.forEach((track) => {
        addChoice(`emb-${track.index}`, track.label || `Subtitle ${track.index + 1}`, () => selectSubtitle({
          key: `emb-${track.index}`,
          label: track.label || `Subtitle ${track.index + 1}`,
          source: 'Embedded in the file',
          url: `${api ? api.base : ''}/embedded-sub/${movieKey()}/${track.index}`,
          slow: true,
          chunked: true,
        }));
      });

      if (external.length === 0 && textEmbedded.length === 0) {
        addPanelText('No text subtitles found.');
      }
      if (pictureCount > 0) {
        addPanelText(
          `${pictureCount} picture subtitles (PGS, VobSub) cannot be shown on LG yet.`,
          '#b9b0dd',
          '14px'
        );
      }

      addPanelButton('Close', closePanel, true);
      focusPanelButton(focusIndex);
    };

    const showSubtitleList = () => {
      if (!panel || panelKind !== 'subs') return;

      renderInfo('Fetching subtitles from the server…');
      loadServerTracks().then((data) => {
        if (!panel || panelKind !== 'subs') return;
        if (!data) {
          renderInfo('Could not fetch subtitles from the server.');
          return;
        }
        renderSubtitleOptions(data);
      });
    };

    const showStylePanel = () => {
      if (!panel || panelKind !== 'style') return;

      resetPanelBody();
      stylePreview = true;
      applySubStyle();
      renderSubtitle();

      addPanelText('Up/down: choose a row.  Left/right: change.  OK: done.', '#b9b0dd', '14px');
      styleRows.forEach((row) => addPanelButton(styleRowText(row), closePanel));
      addPanelButton('Close', closePanel, true);
      focusPanelButton(0);
    };

    const fileNameFromUrl = () => {
      try {
        const path = new URL(options.url).searchParams.get('path');
        if (path) return path.split(/[\\/]/).pop();
      } catch (e) {}
      try {
        return decodeURIComponent(String(options.url || '').split('?')[0].split('/').pop());
      } catch (e) {
        return '';
      }
    };

    const formatBitrate = (kbps) => (kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbps` : `${kbps} kbps`);
    const formatSize = (bytes) => (bytes >= 1073741824
      ? `${(bytes / 1073741824).toFixed(1)} GB`
      : `${Math.round(bytes / 1048576)} MB`);
    const containerName = (name) => {
      if (/matroska/i.test(name)) return 'Matroska (MKV)';
      if (/mp4|mov/i.test(name)) return 'MP4';
      return name;
    };

    const buildInfoLines = () => {
      const lines = [];
      const head = (text) => lines.push({ head: text });
      const row = (key, value) => {
        if (value !== '' && value !== null && value !== undefined) lines.push({ key, value: String(value) });
      };
      const mv = mediaInfo && mediaInfo.video ? mediaInfo.video : null;

      head('Video');
      const width = video.videoWidth || (mv && mv.width);
      const height = video.videoHeight || (mv && mv.height);
      if (width && height) {
        const label = width >= 3200 ? '4K' : width >= 1800 ? '1080p' : width >= 1200 ? '720p' : 'SD';
        row('Resolution', `${width} × ${height}  (${label})`);
      } else {
        row('Details', 'Not reported by the TV');
      }
      if (mv) {
        row('Codec', (mv.codec ? mv.codec.toUpperCase() : '') + (mv.profile ? ` (${mv.profile})` : ''));
        if (mv.fps) row('Frame rate', `${mv.fps} fps`);
        if (mv.bitrateKbps) row('Bitrate', formatBitrate(mv.bitrateKbps));
        if (mv.bitDepth) row('Bit depth', `${mv.bitDepth} bit`);
        row('HDR', mv.hdr && mv.hdr.length ? mv.hdr.join(' + ') : 'No (SDR)');
      } else {
        row('Codec/bitrate', mediaInfoPromise ? 'Fetching from the server…' : 'Not available (the server did not answer)');
      }

      head('Audio');
      const audio = serverData && Array.isArray(serverData.audio) ? serverData.audio : [];
      let wanted = currentServerAudio === null ? 0 : currentServerAudio;
      if (audio.length && currentServerAudio === null) wanted = defaultServerIndex(audio);
      const current = audio.find((track) => track.index === wanted) || null;
      if (current) {
        row('Track', current.label);
      } else {
        const enabled = getAudioTracks().filter((track) => track.enabled)[0];
        if (enabled) row('Track', enabled.label);
      }
      const ma = mediaInfo && Array.isArray(mediaInfo.audio) ? mediaInfo.audio[wanted] : null;
      if (ma) {
        row('Format', ma.desc || (ma.codec ? ma.codec.toUpperCase() : ''));
        row('Channels', ma.channels);
        if (ma.sampleRate) row('Sample rate', `${(ma.sampleRate / 1000).toFixed(ma.sampleRate % 1000 ? 1 : 0)} kHz`);
        if (ma.bitrateKbps) row('Bitrate', `${ma.bitrateKbps} kbps`);
        row('Language', ma.language);
      }
      if (switchedToLive) row('Note', 'Live HLS: video passed through, audio converted to Dolby Digital');

      head('Subtitles');
      if (activeSubInfo) {
        row('Selected', activeSubInfo.label);
        row('Source', activeSubInfo.source);
      } else {
        row('Selected', 'Off');
      }

      head('File');
      row('Name', fileNameFromUrl());
      row('Duration', formatTime(playbackDuration()));
      row('Position', formatTime(filmNow()));
      if (mediaInfo) {
        if (mediaInfo.size) row('Size', formatSize(mediaInfo.size));
        if (mediaInfo.container) row('Container', containerName(mediaInfo.container));
        if (mediaInfo.bitrateKbps) row('Total bitrate', formatBitrate(mediaInfo.bitrateKbps));
      }
      return lines;
    };

    const showInfoPanel = () => {
      if (!panel || panelKind !== 'info') return;

      const needsInfo = !mediaInfo;
      resetPanelBody();
      buildInfoLines().forEach((line) => {
        const element = document.createElement('div');
        if (line.head) {
          element.textContent = line.head;
          Object.assign(element.style, {
            fontSize: '17px',
            fontWeight: 'bold',
            color: '#9d8aff',
            textTransform: 'uppercase',
            letterSpacing: '1px',
            margin: '14px 0 4px',
          });
        } else {
          const key = document.createElement('span');
          key.textContent = line.key;
          Object.assign(key.style, { display: 'inline-block', width: '160px', color: '#b3a8d4' });
          const value = document.createElement('span');
          value.textContent = line.value;
          Object.assign(value.style, { fontWeight: 'bold', wordBreak: 'break-word' });
          element.appendChild(key);
          element.appendChild(value);
          Object.assign(element.style, { fontSize: '18px', lineHeight: '28px' });
        }
        panelBody.appendChild(element);
      });

      const spacer = document.createElement('div');
      spacer.style.height = '12px';
      panelBody.appendChild(spacer);
      addPanelButton('Close', closePanel, true);
      focusPanelButton(0);

      if (needsInfo) {
        loadMediaInfo().then((data) => {
          if (data && panel && panelKind === 'info') showInfoPanel();
        });
      }
    };

    const subsButton = makeButton('Subtitles Off', () => {
      openPanel('subs', 'Subtitles');
    });
    updateSubsButton = () => { subsButton.textContent = activeSubKey === null ? 'Subtitles Off' : 'Subtitles On'; };

    makeButton('Aa', () => {
      openPanel('style', 'Subtitle style');
    });

    const infoButton = makeButton('', () => {
      openPanel('info', 'Info');
    });
    infoButton.style.padding = '0';
    setChip(infoButton, ICONS.info);

    bottom.appendChild(controls);
    bottom.appendChild(timelineInfo);

    chrome.appendChild(bottom);
    document.body.appendChild(overlay);
    if (playerButtons[1]) playerButtons[1].focus();   // Play/Pause first, like the TV player

    // centred message while a live session starts (and for errors that have no panel)
    const statusEl = document.createElement('div');
    Object.assign(statusEl.style, {
      position: 'absolute', left: '50%', top: '45%', transform: 'translate(-50%, -50%)', display: 'none',
      padding: '18px 30px', borderRadius: '14px', background: 'rgba(0,0,0,0.75)', color: '#fff',
      fontSize: '28px', fontWeight: 'bold', textAlign: 'center', whiteSpace: 'pre-line', maxWidth: '70vw', zIndex: '3',
    });
    overlay.appendChild(statusEl);
    let statusTimer = null;
    function showStatus(text, hideAfterMs) {
      clearTimeout(statusTimer);
      statusEl.textContent = text;
      statusEl.style.display = 'block';
      if (hideAfterMs) statusTimer = setTimeout(hideStatus, hideAfterMs);
    }
    function hideStatus() { clearTimeout(statusTimer); statusEl.style.display = 'none'; }

    let finished = false;
    let reportTimer = null;

    const reportProgress = () => {
      if (!options.progressUrl || !options.movieId) return;

      fetch(options.progressUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: options.movieId,
          positionMs: Math.round(filmNow() * 1000),
          durationMs: Math.round(playbackDuration() * 1000),
        }),
      }).catch(() => {});
    };

    const finish = () => {
      if (finished) return;
      finished = true;

      // progress first (it reads the film time from the live offset), then end the session
      clearInterval(reportTimer);
      clearInterval(clockTimer);
      reportProgress();
      stopLiveSession('player closed');

      const result = {
        positionMs: Math.round(filmNow() * 1000),
        durationMs: Math.round(playbackDuration() * 1000),
      };

      video.pause();
      video.removeAttribute('src');
      video.load();
      video.remove();
      overlay.remove();
      clearTimeout(chromeTimer);
      document.removeEventListener('mousemove', onPointer);

      document.removeEventListener('keydown', handleRemoteKey);
      resolve(result);
    };

    // ─── controls on / off (same rules as the Tizen player) ───
    // On: any key or pointer movement. Off: 4 s after the last one while the film plays and no panel is open.
    function showChrome(stay) {
      clearTimeout(chromeTimer);
      if (!chromeOn) {
        chromeOn = true;
        chrome.style.opacity = '1';
        bottom.style.pointerEvents = 'auto';
        applySubStyle();
      }
      if (!stay && !panel && !video.paused) chromeTimer = setTimeout(hideChrome, 4000);
    }
    function hideChrome() {
      clearTimeout(chromeTimer);
      if (panel || video.paused || !chromeOn) return;
      chromeOn = false;
      chrome.style.opacity = '0';
      bottom.style.pointerEvents = 'none';
      seekFocused = false; paintSeek();
      if (playerButtons.includes(document.activeElement)) document.activeElement.blur();
      applySubStyle();
    }
    const onPointer = () => showChrome();
    document.addEventListener('mousemove', onPointer);
    const isBack = (event) => event.key === 'Escape' || event.key === 'GoBack' || event.keyCode === 461 || event.keyCode === 10009;
    const isPlayPause = (event) => event.key === ' ' || event.key === 'MediaPlayPause' || event.keyCode === 10252 || event.keyCode === 415 || event.keyCode === 19;
    const focusChip = () => { const b = playerButtons[focusedButtonIndex] || playerButtons[1]; if (b) b.focus(); };

    const handleRemoteKey = (event) => {
      // Controls hidden: Back leaves, Left/Right seek, Play/Pause works; any other key only brings the controls back.
      if (!chromeOn && !panel) {
        event.preventDefault();
        if (isBack(event)) { finish(); return; }
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          seekFilm(filmNow() + (event.key === 'ArrowRight' ? 10 : -10));
          seekFocused = true; paintSeek();
          showChrome();
          return;
        }
        if (isPlayPause(event)) { if (video.paused) video.play().catch(() => {}); else video.pause(); showChrome(); return; }
        showChrome();
        focusChip();
        return;
      }
      showChrome(!!panel);

      // När ljudmenyn är öppen styr den fjärrkontrollen
      if (panel) {
        if (event.key === 'Escape' || event.keyCode === 461) {
          event.preventDefault();
          closePanel();
          return;
        }

        if (panelKind === 'info' && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          event.preventDefault();
          panel.scrollTop += event.key === 'ArrowDown' ? 90 : -90;
          return;
        }

        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault();
          if (panelButtons.length === 0) return;
          const current = panelButtons.indexOf(document.activeElement);
          if (current === -1) {
            panelButtons[0].focus();
          } else if (event.key === 'ArrowDown') {
            panelButtons[Math.min(panelButtons.length - 1, current + 1)].focus();
          } else {
            panelButtons[Math.max(0, current - 1)].focus();
          }
          return;
        }

        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          if (panelKind === 'style') changeStyleRow(event.key === 'ArrowRight' ? 1 : -1);
          return;
        }
      }

      if (isBack(event)) {
        // controls showing: Back hides them; Back again (with them hidden) leaves the film
        event.preventDefault();
        if (video.paused) finish();
        else { clearTimeout(chromeTimer); chromeOn = true; hideChrome(); }

      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (playerButtons.includes(document.activeElement)) document.activeElement.blur();
        seekFocused = true; paintSeek();

      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        focusChip();

      } else if (
        event.key === 'Enter' ||
        event.key === 'Accept' ||
        event.keyCode === 13 ||
        event.keyCode === 23
      ) {
        event.preventDefault();

        const activeIndex = playerButtons.indexOf(document.activeElement);

        if (activeIndex !== -1) {
          playerButtons[activeIndex].click();
        } else if (seekFocused) {
          if (video.paused) video.play().catch(() => {}); else video.pause();
        }

      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();

        if (playerButtons.includes(document.activeElement)) {
          focusedButtonIndex = Math.max(0, focusedButtonIndex - 1);
          playerButtons[focusedButtonIndex].focus();
        } else {
          seekFilm(filmNow() - 10);
          seekFocused = true; paintSeek();
        }

      } else if (event.key === 'ArrowRight') {
        event.preventDefault();

        if (playerButtons.includes(document.activeElement)) {
          focusedButtonIndex = Math.min(
            playerButtons.length - 1,
            focusedButtonIndex + 1
          );
          playerButtons[focusedButtonIndex].focus();
        } else {
          seekFilm(filmNow() + 10);
          seekFocused = true; paintSeek();
        }

      } else if (isPlayPause(event)) {
        event.preventDefault();
        if (video.paused) video.play().catch(() => {});
        else video.pause();
      }
    };

    video.addEventListener('ended', finish);

    video.addEventListener('error', () => {
      if (finished) return;
      if (dvActive) { dvFallback(`video error ${video.error && video.error.code}`); return; }
      finished = true;

      console.warn('LG video error', video.error && video.error.code, video.error && video.error.message);
      stopLiveSession('video error');
      clearInterval(reportTimer);
      clearInterval(clockTimer);

      document.removeEventListener('keydown', handleRemoteKey);

      video.remove();
      overlay.remove();
      clearTimeout(chromeTimer);
      document.removeEventListener('mousemove', onPointer);

      reject(new Error('LG could not play the video file.'));
    });

    video.addEventListener('playing', () => {
      if (dvWatch) { clearTimeout(dvWatch); dvWatch = null; console.log('LG: Dolby Vision stream is playing'); }
      if (!reportTimer) {
        reportTimer = setInterval(reportProgress, 10000);
      }
    });

    document.addEventListener('keydown', handleRemoteKey);

    console.log('LG VIDEO URL:', options.url);
    console.log('LG VIDEO OPTIONS:', options);

    // The normal way: the original file (the TV plays it itself), or a live stream when the TV cannot play the sound.
    // startSec: where to begin (film time).
    const playNormally = async (selected, startSec) => {
      const needsAudioTranscode = !!selected && (!!options.forceLive || needsLiveAudio(selected.codec));
      try {
        if (selected && needsAudioTranscode && apiAvailable()) {
          await startLiveTranscode(selected, startSec, { initial: true, dv: null });
        } else {
          if (selected) currentServerAudio = selected.index;
          video.addEventListener('loadedmetadata', () => {
            try {
              if (startSec > 0) video.currentTime = startSec;
              const tracks = video.audioTracks;
              if (selected && tracks && tracks.length) Array.from(tracks).forEach((item, index) => { item.enabled = index === selected.index; });
            } catch (e) {}
          }, { once: true });
          video.src = options.url;
          video.play().catch(error => { if (!finished) reject(error); });
        }
      } catch (error) {
        // The viewer left (Back) or a newer start replaced this one: nothing more to do.
        if (finished || error.message === 'cancelled') return;
        console.warn('Live audio conversion failed:', error);
        if (options.forceLive) {
          showStatus(`Your friend's Strøm server could not start the film:\n${error.message || error}\n\nTheir PC may be off. Press Back to go back.`);
          return;
        }
        if (needsAudioTranscode) {
          // Direct Play would give a picture without sound (the TV cannot decode this audio), so say why instead.
          showStatus(`The audio (${String(selected && selected.codec || '').toUpperCase()}) cannot be played by the TV,\nand the server could not convert it:\n${error.message || error}\n\nPress Back to go back.`);
          return;
        }
        video.src = options.url;
        video.play().catch(playError => { if (!finished) reject(playError); });
      }
    };

    let selectedAtStart = null;
    // The TV could not play the Dolby Vision stream: same place, original file (HDR10), and remember the film.
    const dvFallback = (reason) => {
      if (!dvActive || finished) return;
      console.warn('LG: Dolby Vision failed (' + reason + '), going back to HDR10');
      dvActive = false;
      if (dvWatch) { clearTimeout(dvWatch); dvWatch = null; }
      rememberDvFailure(options.movieId);
      const at = filmNow();
      const track = (serverData && serverData.audio || []).find(x => x.index === currentServerAudio) || selectedAtStart;
      stopLiveSession('dolby vision failed: ' + reason);
      switchedToLive = false;
      liveOffset = 0;
      try { video.removeAttribute('src'); video.load(); } catch (e) { /* ignore */ }
      showStatus('Dolby Vision did not work on this TV.\nPlaying the film in HDR10 instead…', 6000);
      playNormally(track, at);
    };

    const beginPlayback = async () => {
      let selected = null;
      const startSec = Math.max(0, Number(options.startTimeMs || 0) / 1000);
      let tracksData = null, info = null;
      try { [tracksData, info] = await Promise.all([loadServerTracks(), options.forceLive ? null : loadMediaInfo()]); } catch (e) { /* none */ }
      if (finished) return;
      const audio = tracksData && Array.isArray(tracksData.audio) ? tracksData.audio : [];
      selected = audio.find(t => t.index === defaultServerIndex(audio));
      selectedAtStart = selected || null;
      // Dolby Vision profile 5 / 8 (work in progress): ask the server for a Dolby Vision stream; the original file if it fails
      if (selected && apiAvailable() && wantsDolbyVision({ setting: options.dolbyVision, info, movieId: options.movieId, forceLive: options.forceLive })) {
        try {
          dvActive = true;
          await startLiveTranscode(selected, startSec, { initial: true, dv: 'lg' });
          if (dvActive) {
            dvWatch = setTimeout(() => { dvWatch = null; if (!finished && dvActive) dvFallback(`no picture after ${DV_WAIT_MS / 1000} s`); }, DV_WAIT_MS);
            video.focus();
            return;
          }
          // the server sent a normal stream (its setting is off, or the film did not fit): that plays as before
          video.focus();
          return;
        } catch (error) {
          dvActive = false;
          if (finished || error.message === 'cancelled') return;
          console.warn('LG: the server could not make a Dolby Vision stream:', error);
          stopLiveSession('dolby vision start failed');
          switchedToLive = false;
        }
      }
      await playNormally(selected, startSec);
      video.focus();
    };
    const apiAvailable = () => !!getApi() && !!options.movieId;
    beginPlayback();
  });
}
