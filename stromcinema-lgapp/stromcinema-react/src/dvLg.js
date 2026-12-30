// Dolby Vision on LG (work in progress): when to ask the Strøm server for a Dolby Vision stream, and what to remember
// when this TV could not play one.
//
// LG TVs show Dolby Vision profile 5 and 8, but not every model from an .mkv file, and never profile 7. The server
// copies the picture into MP4 pieces marked as Dolby Vision (profile 7 is made into 8.1 on the way; nothing is re-encoded). If the TV fails on such a stream, the player goes
// back to the original file (HDR10) and remembers it:
//  - that film is played as HDR10 from then on (on this TV);
//  - after two different films have failed, this TV is taken as one that cannot do it, and every film plays as HDR10
//    for 30 days. Turning the setting off and on again on the Strøm server does not clear this; the list is per TV.
const KEY = 'strom_dv_fail';
const DAY = 24 * 3600 * 1000;
const BLOCK_DAYS = 30;

function read(store) {
  try { const v = JSON.parse(store.getItem(KEY) || 'null'); return v && Array.isArray(v.films) ? v : { films: [], until: 0 }; } catch (e) { return { films: [], until: 0 }; }
}
function write(store, v) { try { store.setItem(KEY, JSON.stringify(v)); } catch (e) { /* no storage: nothing is remembered */ } }
const defaultStore = () => { try { return window.localStorage; } catch (e) { return null; } };

/** true when this TV or this film has failed on Dolby Vision before */
export function dvBlocked(movieId, store = defaultStore(), now = Date.now()) {
  if (!store) return false;
  const v = read(store);
  return v.until > now || v.films.indexOf(String(movieId || '')) !== -1;
}

/** the TV could not play a Dolby Vision stream of this film */
export function rememberDvFailure(movieId, store = defaultStore(), now = Date.now()) {
  if (!store) return;
  const v = read(store);
  const id = String(movieId || '');
  if (id && v.films.indexOf(id) === -1) v.films.push(id);
  v.films = v.films.slice(-50);
  if (v.films.length >= 2 && !(v.until > now)) v.until = now + BLOCK_DAYS * DAY;
  write(store, v);
}

/**
 * Should the player ask for Dolby Vision?  setting: the server's TV setting ('on' | 'off');
 * info: /api/tv/mediainfo (info.video.codec, info.video.dvProfile); forceLive: a friend's film (never: their server decides).
 */
export function wantsDolbyVision({ setting, info, movieId, forceLive, store = defaultStore(), now = Date.now() }) {
  if (forceLive || setting === 'off' || !movieId) return false;
  const v = info && info.video;
  // 5 and 8 are packed differently, 7 (4K Blu-ray) is made into 8.1 by the server (if it has dovi_tool)
  if (!v || !/hevc/i.test(String(v.codec || '')) || (v.dvProfile !== 5 && v.dvProfile !== 7 && v.dvProfile !== 8)) return false;
  return !dvBlocked(movieId, store, now);
}
