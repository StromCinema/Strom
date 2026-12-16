// Live TV on the TV apps (Android TV, Samsung, LG): which addresses a TV tries for a channel, and the small calls back to the
// Strøm server while watching. The Windows app does not use this: mpv plays the channel's own address and sets the headers itself.
//
//   liveStreams(host, ch) -> [address, ...]  tried in this order; the next one is used when a TV's player cannot open the one before.
//     A channel that needs no special headers is tried straight from its source first (the PC then carries no video at all);
//     the last address is always the Strøm server's own relay, which sends the referrer / user agent the channel wants.

import { baseUrl } from './api.js';

// a channel that is not HLS (.ts, .mp4 ...) goes through the relay as /stream: a name ending in .m3u8 makes some players expect a playlist
export const liveProxyUrl = (host, id, format) => `${baseUrl(host)}/api/livetv/proxy/${encodeURIComponent(id)}/${format === 'other' ? 'stream' : 'index.m3u8'}`;

export function liveStreams(host, ch) {
  const proxy = liveProxyUrl(host, ch.id, ch.format);
  const plain = !ch.referrer && !ch.userAgent && /^https?:\/\//i.test(String(ch.url || ''));
  return plain ? [ch.url, proxy] : [proxy];
}

/** What the player is given: the channels in the shelf's order, each with its addresses */
export function livePayload(host, list, index) {
  return {
    base: host,
    apiBase: baseUrl(host),
    index,
    channels: list.map((c) => ({
      id: c.id, name: c.name, url: c.url || '', referrer: c.referrer || '', userAgent: c.userAgent || '',
      fav: !!c.fav, format: c.format || 'hls', streams: liveStreams(host, c),
    })),
  };
}

const post = (url) => { try { fetch(url, { method: 'POST' }).catch(() => {}); } catch (e) { /* ignore */ } };
/** Tell the server whether a channel played (it learns which channels work) */
export const liveSeen = (apiBase, id, ok) => post(`${apiBase}/api/livetv/seen/${encodeURIComponent(id)}/${ok ? 'ok' : 'fail'}`);
/** Toggle a favourite; resolves { fav } or null */
export function liveFavorite(apiBase, id) {
  try {
    return fetch(`${apiBase}/api/livetv/favorite/${encodeURIComponent(id)}`, { method: 'POST' })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  } catch (e) { return Promise.resolve(null); }
}

/** Samsung only delivers the colour keys to an app that asks for them */
export function registerLiveKeys() {
  try {
    const dev = window.tizen && window.tizen.tvinputdevice;
    if (!dev) return;
    ['ColorF2Yellow', 'ChannelUp', 'ChannelDown'].forEach((k) => { try { dev.registerKey(k); } catch (e) { /* not on this model */ } });
  } catch (e) { /* ignore */ }
}
