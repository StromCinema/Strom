// Loads an embedded text subtitle from the Strøm server in pieces, so it shows within seconds even for a big film:
// first a short piece around the play position, then the next piece ahead while the film plays, and a new piece
// after a jump. Once the server has extracted the whole track (it does that in the background) it sends all of it.
//
//   const subs = createSubChunks({ url, onText: (vttText, complete) => ..., onError })
//   subs.need(filmSeconds)   // call on every time update; loads only when needed
//   subs.stop()
//
// Shared by the LG (lgPlayer.js) and Samsung (tizenPlayer.js) players. Needs the server's ?from=&dur= support
// on /api/tv/embedded-sub; an older server just sends the whole track (marked complete).

export function createSubChunks({ url, onText, onError, first = 90, ahead = 360 }) {
  const ranges = [];             // [from, to] film seconds already loaded
  let complete = false, busy = false, stopped = false, errorAt = 0;

  const rangeAt = (t) => ranges.find(([a, b]) => t >= a && t < b);

  function load(from, dur) {
    busy = true;
    const sep = url.indexOf('?') >= 0 ? '&' : '?';
    return fetch(url + sep + 'from=' + Math.max(0, Math.floor(from)) + '&dur=' + dur)
      .then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const head = (name) => r.headers.get(name);
        // an old server has no ?from support and no exposed headers: then the answer is the whole track
        const full = head('X-Sub-Complete') === '1' || head('X-Sub-From') === null;
        const a = Number(head('X-Sub-From')), b = Number(head('X-Sub-To'));
        return r.text().then((text) => ({ text, full, a, b }));
      })
      .then(({ text, full, a, b }) => {
        busy = false;
        if (stopped) return;
        if (full) complete = true;
        else ranges.push([Number.isFinite(a) ? a : from, Number.isFinite(b) ? b : from + dur]);
        onText(text, complete);
      })
      .catch((e) => {
        busy = false;
        errorAt = Date.now();
        if (!stopped && onError) onError(e);
      });
  }

  return {
    need(t) {
      if (complete || busy || stopped || Date.now() - errorAt < 10000) return null;
      const time = Math.max(0, Number(t) || 0);
      const r = rangeAt(time);
      if (!r) return load(time - 10, first);                         // start, or a jump outside what is loaded
      if (r[1] - time < 90 && !rangeAt(r[1] + 1)) return load(r[1] - 5, ahead);   // next piece, ahead of time
      return null;
    },
    get complete() { return complete; },
    stop() { stopped = true; },
  };
}

/** Adds new cues to a sorted list without duplicates (pieces overlap a little). cue = { start, end, text } */
export function mergeCues(list, add, startOf = (c) => c.start) {
  const seen = new Set(list.map((c) => startOf(c) + '|' + c.text));
  add.forEach((c) => { const k = startOf(c) + '|' + c.text; if (!seen.has(k)) { seen.add(k); list.push(c); } });
  list.sort((x, y) => startOf(x) - startOf(y));
  return list;
}
