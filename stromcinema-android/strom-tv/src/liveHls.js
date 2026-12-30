// Live HLS sessions on the Strøm server: the video is copied as it is, only the chosen audio track is encoded to
// Dolby Digital (AC-3). Shared by the Samsung (tizenPlayer.js) and LG (lgPlayer.js) players.
//
//   const s = await startLive({ base, id, audioTrack, startAt, replaceSessionId, dv, cancelled, onWait })
//   dv: 'lg' = keep Dolby Vision for an LG TV, 'sdr' = Dolby Vision profile 5 to normal colours (Samsung); s.dv = the
//   Dolby Vision profile when the server made a Dolby Vision stream
//   s = { sessionId, url (absolute), filmStart (s), availableFrom, availableTo, ... }
//   film time = s.filmStart + player time
//   stopLive(base, s.sessionId, 'reason')
//
// base = 'http://host:port/api/tv'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Audio the TVs cannot decode themselves (Samsung + LG): needs a live session. */
export const needsLiveAudio = (codec) => /dts|truehd|mlp|flac|pcm|opus|vorbis/i.test(String(codec || ''));

/** true when the server has FFmpeg for live sessions */
export async function liveAvailable(base) {
  try {
    const r = await fetch(base + '/live/info');
    if (!r.ok) return false;
    const j = await r.json();
    return !!(j && j.ffmpeg);
  } catch (e) { return false; }
}

/**
 * Starts a session and waits until the server has enough segments.
 * Throws Error('cancelled') when cancelled() turns true, otherwise an Error with the server's reason.
 */
export async function startLive({ base, id, audioTrack, startAt = 0, replaceSessionId, dv, cancelled = () => false, onWait, timeoutMs = 60000 }) {
  const body = { audioTrack, startAt: Math.max(0, Number(startAt) || 0) };
  if (dv === 'lg' || dv === 'sdr') body.dv = dv;
  if (replaceSessionId) body.replaceSessionId = replaceSessionId;
  const r = await fetch(base + '/live/' + encodeURIComponent(id) + '/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  let started = null;
  try { started = await r.json(); } catch (e) { /* not json */ }
  if (!r.ok || !started || !started.sessionId) throw new Error((started && started.error) || ('The server did not start the stream (HTTP ' + r.status + ')'));
  const sid = started.sessionId;
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (cancelled()) { stopLive(base, sid, 'cancelled while starting'); throw new Error('cancelled'); }
    let st = null, code = 0;
    try { const q = await fetch(base + '/live/' + sid + '/status'); code = q.status; st = await q.json(); } catch (e) { /* retry */ }
    if (code === 404) throw new Error('The server ended the stream before it was ready');
    if (st && st.state === 'error') throw new Error(st.error || 'FFmpeg could not make the stream');
    if (st && st.ready) {
      // a friend's film (Share Your Library) comes through our server: its address already starts with /api/remote/<ID>
      const origin = /^\/api\/remote\//.test(String(st.url)) ? (/^https?:\/\/[^/]+/.exec(base) || [''])[0] : base.replace(/\/api\/tv\/?$/, '');
      return Object.assign({}, st, { url: origin + st.url, filmStart: Number(st.filmStart) || 0 });
    }
    if (onWait) onWait(Date.now() - t0);
    await sleep(400);
  }
  stopLive(base, sid, 'start timeout');
  throw new Error('Timeout: the server did not make the stream in time');
}

/** Current status (availableFrom / availableTo in stream seconds), or null when the session is gone. */
export async function liveStatus(base, sessionId) {
  try {
    const r = await fetch(base + '/live/' + sessionId + '/status');
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; }
}

export function stopLive(base, sessionId, reason) {
  if (!base || !sessionId) return;
  try { fetch(base + '/live/' + sessionId + '?reason=' + encodeURIComponent(reason || 'player'), { method: 'DELETE' }).catch(() => {}); } catch (e) { /* ignore */ }
}

/** Embedded text subtitle as WebVTT (the live stream carries no subtitles). */
export const embeddedSubUrl = (base, id, n) => base + '/embedded-sub/' + encodeURIComponent(id) + '/' + n;
