// Audio conversion for TVs that cannot play TrueHD / DTS: asks the server for a copy of the film whose
// audio track is Dolby Digital, and waits for it. (Server: /api/tv/convert/:id)
import { baseUrl } from './api.js';
import { getAudioSupport } from './native.js';

const FAMILY = (codec) => {
  const c = String(codec || '');
  if (/truehd|mlp/i.test(c)) return 'truehd';
  if (/dts-?hd|dts.*ma/i.test(c)) return 'dtshd';
  if (/dts/i.test(c)) return 'dts';
  return null;
};

/** 'truehd' | 'dtshd' | 'dts' | null: the sound family that a TV may not play */
export const familyOf = FAMILY;

/** true for the formats Samsung TVs generally cannot decode (TrueHD, DTS, DTS-HD) */
export const unfriendly = (codec) => !!FAMILY(codec);

/** can the server convert audio at all (is ffmpeg found)? */
export async function hasFfmpeg(host) {
  // live sessions (current server) first, the old whole-file converter as a fallback
  try { const info = await jget(`${baseUrl(host)}/api/tv/live/info`); if (info && info.ffmpeg) return true; } catch { /* older server */ }
  try { const info = await jget(`${baseUrl(host)}/api/tv/convert/info`); return !!(info && info.ffmpeg); } catch { return false; }
}

/** true when this audio track should be converted. mode: 'auto' | 'on' | 'off' */
export async function needsConvert(track, mode) {
  const fam = track && FAMILY(track.codec);
  if (!fam || mode === 'off') return false;
  if (mode === 'on') return true;
  const sup = await getAudioSupport();            // what the TV / Shield can pass through; null = unknown -> convert
  return !(sup && sup[fam]);
}

async function jget(url, init) {
  const r = await fetch(url, init);
  return r.json();
}

/**
 * Converts one audio track and resolves with the stream url of the converted copy, or null if that is not
 * possible (no ffmpeg, error, cancelled) – the caller then plays the original file.
 */
export async function prepareAudio(args) {
  const r = await prepareAudioEx(args);
  return r.url || null;
}

/** Same, but says why it failed: { url } or { error: 'noffmpeg' | 'cancelled' | 'failed', message } */
export async function prepareAudioEx({ host, id, track, onProgress, cancelled }) {
  const b = baseUrl(host);
  try {
    const info = await jget(`${b}/api/tv/convert/info`);
    if (!info.ffmpeg) return { error: 'noffmpeg', message: 'ffmpeg not found on the server' };
    let st = await jget(`${b}/api/tv/convert/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ track }) });
    while (st.state === 'working') {
      if (cancelled()) { fetch(`${b}/api/tv/convert/${id}?track=${track}`, { method: 'DELETE' }).catch(() => {}); return { error: 'cancelled' }; }
      onProgress(st.progress || 0);
      await new Promise((r) => setTimeout(r, 700));
      st = await jget(`${b}/api/tv/convert/${id}?track=${track}`);
    }
    if (st.state === 'ready' && st.url) return { url: st.url };
    return { error: st.error === 'ffmpeg not found' ? 'noffmpeg' : 'failed', message: st.error || 'the conversion did not finish' };
  } catch (e) { return { error: 'failed', message: 'the server did not answer' }; }
}
