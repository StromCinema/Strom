// Upload limit for everything sent outside the home (Strøm Web and friends), and fair turns between them.
//
// Every piece the tunnel sends asks for its turn here first. With a limit set, pieces are let through in the order they
// asked, at most `Mbit/s` in total: a film in original quality or a music download cannot take the whole upload while
// someone else's picture stutters. Without a limit nothing waits. The rate actually sent is measured either way, for
// Settings → Watching.
'use strict';

const BURST_SEC = 0.25;          // how much may go out at once after a quiet moment (keeps the turns short and fair)

function createUploadLimit({ getMbps, now = () => Date.now(), timers = { setTimeout, clearTimeout } }) {
  const waiters = [];            // { bytes, resolve } in the order they asked
  let tokens = 0, last = now(), timer = null;
  // measured rate: bytes in the last few one-second buckets
  const buckets = new Map();

  const limitBps = () => { const m = Number(getMbps()); return m > 0 ? (m * 1e6) / 8 : 0; };   // bytes per second
  function count(bytes) {
    const s = Math.floor(now() / 1000);
    buckets.set(s, (buckets.get(s) || 0) + bytes);
    for (const k of buckets.keys()) if (k < s - 5) buckets.delete(k);
  }
  function refill(rate) {
    const t = now();
    tokens = Math.min(rate * BURST_SEC + (waiters[0] ? waiters[0].bytes : 0), tokens + ((t - last) / 1000) * rate);
    last = t;
  }
  function drain() {
    timer = null;
    const rate = limitBps();
    if (!rate) { while (waiters.length) waiters.shift().resolve(); return; }
    refill(rate);
    while (waiters.length && tokens >= waiters[0].bytes) { const w = waiters.shift(); tokens -= w.bytes; w.resolve(); }
    if (waiters.length && !timer) {
      const wait = Math.max(5, Math.ceil(((waiters[0].bytes - tokens) / rate) * 1000));
      timer = timers.setTimeout(drain, wait);
      if (timer && timer.unref) timer.unref();
    }
  }

  /** wait for the turn to send `bytes` (resolves at once without a limit) */
  function take(bytes) {
    count(bytes);
    if (!limitBps()) return Promise.resolve();
    return new Promise((resolve) => { waiters.push({ bytes, resolve }); if (!timer) drain(); });
  }

  /** what has gone out lately, in Mbit/s (average of the last 3 whole seconds) */
  function rateMbps() {
    const s = Math.floor(now() / 1000);
    let sum = 0;
    for (let k = s - 3; k < s; k++) sum += buckets.get(k) || 0;
    return Math.round(((sum * 8) / 3 / 1e6) * 10) / 10;
  }

  return { take, rateMbps, waiting: () => waiters.length, limitMbps: () => Number(getMbps()) || 0 };
}

module.exports = { createUploadLimit };
