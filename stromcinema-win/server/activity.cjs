// Who is watching from outside the home right now, and the limits for it.
//
//  - Your own home always comes first: TVs on the home network are never counted or refused here (and a live session
//    for them may take the place of one from outside, see live-transcode.cjs).
//  - From outside (Strøm Web and friends together): at most `away` films at the same time (default 3).
//  - Per friend's server: at most `perFriend` at the same time (default 1).
//  - Per Strøm Web browser: one at a time; starting another film replaces the first.
// A play is a live session (converted on this PC) or a film sent unchanged (direct); a direct play ends when its
// browser has not asked for more of the film for a while. Music is not counted (it is light, and only for this home).
'use strict';

const DIRECT_IDLE_MS = 45_000;     // a film sent unchanged that nobody asks more of for this long has ended
const STOP_BLOCK_MS = 60_000;      // after Stop in the settings, the same film from the same viewer is refused this long

function createActivity({ limits, isLive = () => true, now = () => Date.now() }) {
  const plays = new Map();         // play id -> { id, who: { kind: 'web' | 'friend', id, name }, mediaId, title, kind, sessionId, why, startedAt, lastSeen }
  const blocked = new Map();       // `${who.kind}:${who.id}:${mediaId}` -> until
  let seq = 0;
  const key = (who, mediaId) => `${who.kind}:${who.id}:${mediaId}`;

  function prune() {
    for (const [id, p] of plays) {
      if (p.kind === 'direct' && now() - p.lastSeen > DIRECT_IDLE_MS) plays.delete(id);
      else if (p.kind === 'live' && p.sessionId && !isLive(p.sessionId)) plays.delete(id);
      else if (p.kind === 'live' && !p.sessionId && now() - p.startedAt > 60_000) plays.delete(id);   // a start that never got going
    }
    for (const [k, t] of blocked) if (t < now()) blocked.delete(k);
  }
  const lim = () => {
    const l = limits() || {};
    const n = (v, d, max) => (Number.isInteger(v) && v >= 1 && v <= max ? v : d);
    return { away: n(l.away, 3, 20), perFriend: n(l.perFriend, 1, 10) };
  };

  /**
   * May this viewer start (or go on with) this film? { ok, play, replaced: [plays that make room] } or { ok: false, error }.
   * ownerName: this server's name, for the message a friend sees.
   */
  function admit(who, mediaId, { kind = 'direct', title = '', ownerName = 'This Strøm server' } = {}) {
    prune();
    if (blocked.has(key(who, mediaId))) return { ok: false, error: `${ownerName} stopped this film. Try again in a minute.` };
    const same = [...plays.values()].find((p) => p.who.kind === who.kind && p.who.id === who.id && p.mediaId === mediaId);
    if (same) { same.lastSeen = now(); if (kind === 'live') same.kind = 'live'; return { ok: true, play: same, replaced: [] }; }
    const replaced = [];
    if (who.kind === 'web') {
      // one film per browser: the new one takes the place of the old
      for (const p of plays.values()) if (p.who.kind === 'web' && p.who.id === who.id) replaced.push(p);
    } else {
      const theirs = [...plays.values()].filter((p) => p.who.kind === 'friend' && p.who.id === who.id);
      const l = lim();
      if (theirs.length >= l.perFriend) {
        return { ok: false, error: `${ownerName} lets you watch ${l.perFriend === 1 ? 'one film' : `${l.perFriend} films`} at a time. Stop the other one first.` };
      }
    }
    const others = [...plays.values()].filter((p) => !replaced.includes(p)).length;
    if (others >= lim().away) {
      return { ok: false, error: `${ownerName} is busy right now: ${others} ${others === 1 ? 'person is' : 'people are'} watching. Try again later.` };
    }
    for (const p of replaced) plays.delete(p.id);
    const play = { id: `p${++seq}`, who: { kind: who.kind, id: who.id, name: who.name || who.id }, mediaId, title, kind, sessionId: '', why: '', startedAt: now(), lastSeen: now() };
    plays.set(play.id, play);
    return { ok: true, play, replaced };
  }

  /** a live session started for a play (or replaced it when the viewer seeked) */
  function attach(playId, sessionId, why = '') {
    const p = plays.get(playId);
    if (p) { p.sessionId = sessionId || ''; p.kind = 'live'; if (why) p.why = why; p.lastSeen = now(); }
  }
  function renameSession(oldId, newId, why) {
    for (const p of plays.values()) if (p.sessionId === oldId) { p.sessionId = newId; if (why) p.why = why; p.lastSeen = now(); }
  }
  /** a live session ended (stopped by the viewer, or gone) */
  function end(sessionId) { for (const [id, p] of plays) if (p.sessionId === sessionId) plays.delete(id); }

  /** Stop in the settings: { play } (its live session is stopped by the caller), and the viewer cannot just carry on */
  function stop(playId) {
    const p = plays.get(playId);
    if (!p) return null;
    plays.delete(playId);
    blocked.set(key(p.who, p.mediaId), now() + STOP_BLOCK_MS);
    return p;
  }

  function list() {
    prune();
    return [...plays.values()].sort((a, b) => a.startedAt - b.startedAt).map((p) => ({ id: p.id, who: p.who, title: p.title, kind: p.kind, why: p.why, startedAt: p.startedAt }));
  }

  return { admit, attach, renameSession, end, stop, list, limits: lim };
}

module.exports = { createActivity, DIRECT_IDLE_MS };
