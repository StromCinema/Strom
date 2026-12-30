// HTTP over a direct (P2P) connection between two Strøm servers.
// One data channel per request: the asking server sends { path, range }, the owner answers with a header, then the bytes.
// Flow control: the asking side sends { ack: bytes } as its player takes the data, and the owner stays at most WINDOW bytes
// ahead. Without it a fast connection would pull a whole film into memory while the player reads it slowly.
// The asking side closes the channel when the end marker has arrived; closing it earlier cancels the request (used when the
// viewer seeks or stops). The owner only closes a channel itself as a safety net after 60 s, so nothing queued is lost. Only a short list of read-only addresses
// can be asked for – never settings, never file paths.
//
// A "channel" here is anything with: send(text|Buffer), onOpen(cb), onMessage(cb), onClose(cb), close(),
// bufferedAmount(), onLow(cb). p2p.cjs wraps node-datachannel's DataChannel in this shape; the tests use an in-memory pair.
'use strict';
const http = require('http');
const { Readable } = require('stream');

const CHUNK = 64 * 1024;            // largest piece sent in one message
const HIGH_WATER = 1024 * 1024;     // pause reading the file when this much is waiting in the channel
const WINDOW = 8 * 1024 * 1024;     // flow control: never more than this many bytes ahead of what the viewer's player has taken
const ACK_EVERY = 1024 * 1024;      // the asking side reports what it has passed on, at least every 1 MB
const ID = 'win-[0-9a-f]{24}';
const SESSION = '[0-9a-f-]{36}';
const ALLOWED = [
  new RegExp('^/api/tv/(library|shows)(\\?[A-Za-z0-9=&%_-]*)?$'),
  new RegExp('^/api/tv/categories$'),
  new RegExp('^/api/share/catalog$'),
  new RegExp('^/api/tv/delivery(\\?hevc=[01])?$'),   // Strøm Web: Direct / Sound converted / Picture converted per film   // Share Your Library: what a friend may see (the owner checks who asks)
  new RegExp(`^/api/tv/poster/${ID}(\\?c=\\d{1,16})?$`),
  new RegExp(`^/api/stream/${ID}$`),
  new RegExp(`^/api/tv/tracks/${ID}$`),
  new RegExp(`^/api/tv/mediainfo/${ID}$`),   // codecs and length (no file name), for the players' time line
  new RegExp(`^/api/tv/subtitle/${ID}/\\d{1,3}$`),
  // live playback (audio made playable, picture copied): the playlist, its pieces and the session status
  new RegExp('^/api/tv/live/info$'),
  new RegExp(`^/api/tv/live/plan/${ID}(\\?hevc=[01](&sub=\\d{1,2})?)?$`),
  // subtitles inside the film, as WebVTT (optionally a few minutes from a point in time)
  new RegExp(`^/api/tv/embedded-sub/${ID}/\\d{1,2}(\\?from=\\d{1,6}(\\.\\d{1,3})?&dur=\\d{1,4})?$`),
  new RegExp(`^/api/tv/live/${SESSION}/(status|(?:index|master)\\.m3u8|init\\.mp4|seg_\\d{6}\\.(ts|m4s))$`),
  // music, for the owner's own Strøm Web browsers (friends never get it: see share-catalog.cjs)
  // the owner's phone (a browser marked "can approve others" on the PC) answers pair requests; the server checks who asks
  new RegExp('^/api/web/approvals$'),
  new RegExp('^/api/web/push$'),   // the phone's notifications: this server's public key and whether they are on
  // Live TV (never for friends: see share-catalog.cjs): channels, and the proxy for channels a browser cannot fetch itself
  new RegExp('^/api/livetv/libraries$'),
  new RegExp('^/api/livetv/channels\\?cat=[a-z0-9-]{1,40}$'),
  new RegExp('^/api/livetv/proxy/ch-[0-9a-f]{16}/(index\\.m3u8|p/[0-9a-f]{16})$'),
  new RegExp('^/api/music/libraries$'),
  new RegExp('^/api/music/albums(\\?cat=[a-z0-9-]{1,40}(&refresh=1)?)?$'),
  new RegExp('^/api/music/(album|cover)/alb-[0-9a-f]{24}$'),
  new RegExp('^/api/music/stream/mus-[0-9a-f]{24}(\\?fmt=aac)?$'),
];
// the only addresses that may be called with another method: start, seek and stop a live playback session
const ALLOWED_OTHER = {
  POST: [new RegExp('^/api/web/push(/test|/off)?$'), new RegExp('^/api/livetv/favorite/ch-[0-9a-f]{16}$'), new RegExp('^/api/livetv/seen/ch-[0-9a-f]{16}/(ok|fail)$'), new RegExp(`^/api/tv/live/${ID}/start$`), new RegExp(`^/api/tv/live/${SESSION}/seek$`), new RegExp(`^/api/play/claim/${ID}$`), new RegExp('^/api/web/approvals/[0-9A-Fa-f]{16}/(always|tonight|deny)$')],
  DELETE: [new RegExp(`^/api/tv/live/${SESSION}(\\?reason=[A-Za-z0-9%_-]{0,60})?$`)],
};
const MAX_BODY = 4096;
const BENCH = /^\/__bench\?bytes=(\d{1,10})$/;   // speed test: the owner sends this many bytes
function isAllowed(p, method = 'GET') {
  if (typeof p !== 'string' || p.length >= 300) return false;
  if (method === 'GET') return ALLOWED.some((r) => r.test(p)) || BENCH.test(p);
  return (ALLOWED_OTHER[method] || []).some((r) => r.test(p));
}
const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'x-sub-complete', 'x-sub-from', 'x-sub-to'];

/** Owner side: answer one request that arrives on this channel, by asking our own server (127.0.0.1) for it. */
function serve(channel, { port, log = console, filter, peer = '', pace = null } = {}) {
  let upstream = null, done = false, closed = false, safety = null;
  const END = JSON.stringify({ end: true });
  // answer complete: the asking side closes the channel when it has read everything; close it ourselves only if it does not
  const finish = () => {
    if (done) return; done = true;
    safety = setTimeout(() => { try { channel.close(); } catch { /* closed */ } }, 60_000);
    if (safety.unref) safety.unref();
  };
  channel.onClose(() => { closed = true; done = true; if (safety) clearTimeout(safety); if (upstream) upstream.destroy(); });
  const sendHeader = (status, headers = {}) => channel.send(JSON.stringify({ status, headers }));
  const refuse = (status) => { try { sendHeader(status); channel.send(END); } catch { /* closed */ } finish(); };

  const flow = { sent: 0, acked: 0, readable: null };
  channel.onMessage((msg) => {
    if (upstream || flow.readable || done) {  // after the request only acknowledgements arrive
      try { const a = JSON.parse(String(msg)); if (Number.isFinite(a.ack) && a.ack > flow.acked) { flow.acked = a.ack; if (flow.readable && flow.sent - flow.acked < WINDOW / 2) flow.readable.resume(); } } catch { /* ignore */ }
      return;
    }
    let req;
    try { req = JSON.parse(String(msg)); } catch { return refuse(400); }
    const p = req && req.path;
    const method = (req && req.method) || 'GET';
    const body = req && req.body !== undefined ? JSON.stringify(req.body) : '';
    if (!isAllowed(p, method) || body.length > MAX_BODY || (filter && !filter(p, method))) { log.warn('[Strøm P2P] refused request for', String(p).slice(0, 80)); return refuse(403); }

    const bench = method === 'GET' && BENCH.exec(p);
    if (bench) return sendZeros(channel, Math.min(Number(bench[1]), 1024 * 1024 * 1024), sendHeader, finish, flow);

    const headers = { Host: `127.0.0.1:${port}` };
    if (peer) headers['X-Strom-Peer'] = peer;   // which friend's server asks (set here only; never taken from the request)
    if (typeof req.range === 'string' && /^bytes=\d*-\d*$/.test(req.range)) headers.Range = req.range;
    if (body) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(body); }
    upstream = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      const out = {};
      for (const h of PASS_HEADERS) if (res.headers[h]) out[h] = res.headers[h];
      if (closed) return res.destroy();
      sendHeader(res.statusCode, out);
      pump(channel, res, finish, flow, pace);
    });
    upstream.on('error', () => { if (!done && !closed) refuse(502); });
    upstream.end(body || undefined);
  });
}

/** send a readable stream as binary messages, respecting the channel's buffer */
// pace(bytes): wait for the turn to send (the upload limit, upload-limit.cjs); without it pieces go at once
function pump(channel, readable, finish, flow, pace) {
  flow.readable = readable;
  let busy = false;
  const canSend = () => channel.bufferedAmount() <= HIGH_WATER && flow.sent - flow.acked < WINDOW;
  channel.onLow(() => { if (canSend() && !busy) readable.resume(); });
  readable.on('data', async (buf) => {
    if (pace) { busy = true; readable.pause(); }
    for (let i = 0; i < buf.length; i += CHUNK) {
      const piece = buf.subarray(i, i + CHUNK);
      if (pace) await pace(piece.length);
      try { channel.send(piece); } catch { readable.destroy(); return; }
      flow.sent += piece.length;
    }
    busy = false;
    if (ended) return sendEnd();        // the end came while the last pieces waited for their turn
    if (!canSend()) readable.pause();
    else if (pace) readable.resume();
  });
  let ended = false;
  const sendEnd = () => { try { channel.send(JSON.stringify({ end: true })); } catch { /* closed */ } finish(); };
  readable.on('end', () => { if (busy) ended = true; else sendEnd(); });
  readable.on('error', () => { try { channel.close(); } catch { /* closed */ } finish(); }); // incomplete: tell the other side at once
}

function sendZeros(channel, total, sendHeader, finish, flow) {
  sendHeader(200, { 'content-type': 'application/octet-stream', 'content-length': String(total) });
  const zero = Buffer.alloc(CHUNK);
  let left = total;
  const readable = new Readable({ read() { if (left <= 0) return this.push(null); const n = Math.min(CHUNK, left); left -= n; this.push(n === CHUNK ? zero : zero.subarray(0, n)); } });
  pump(channel, readable, finish, flow);
}

/**
 * Asking side: send one request on a fresh channel. Resolves { status, headers, body } where body is a Readable of the
 * bytes; destroying body closes the channel (cancels the request on the owner's side).
 */
function request(channel, { path, range, method, body: reqBody, timeoutMs = 20000 }) {
  return new Promise((resolve, reject) => {
    let headerSeen = false, ended = false, received = 0, reported = 0, waiting = false;
    // tell the owner how much the player has taken (flow control); while the player is not reading, report nothing
    const report = () => { if (received > reported && !ended) { reported = received; try { channel.send(JSON.stringify({ ack: received })); } catch { /* closed */ } } };
    const body = new Readable({ highWaterMark: 1024 * 1024, read() { if (waiting) { waiting = false; report(); } } });
    body._destroy = (err, cb) => { if (!ended) try { channel.close(); } catch { /* closed */ } cb(err); };
    const timer = setTimeout(() => { if (!headerSeen) { try { channel.close(); } catch { /* closed */ } reject(new Error('The other Strøm server did not answer.')); } }, timeoutMs);
    channel.onOpen(() => channel.send(JSON.stringify({ path, range, method, body: reqBody })));
    channel.onMessage((msg) => {
      if (!headerSeen) {
        let h;
        try { h = JSON.parse(String(msg)); } catch { clearTimeout(timer); reject(new Error('Bad answer from the other Strøm server.')); return; }
        headerSeen = true; clearTimeout(timer);
        resolve({ status: h.status, headers: h.headers || {}, body });
        return;
      }
      if (typeof msg === 'string') {   // the only text after the header is the end marker
        ended = true; body.push(null); try { channel.close(); } catch { /* closed */ }
        return;
      }
      const buf = Buffer.isBuffer(msg) ? msg : Buffer.from(msg);
      received += buf.length;
      if (!body.push(buf)) waiting = true;              // the player is behind: hold the acknowledgement until it reads
      else if (received - reported >= ACK_EVERY) report();
    });
    channel.onClose(() => {
      clearTimeout(timer);
      if (!headerSeen) reject(new Error('The connection to the other Strøm server closed.'));
      else if (!ended) body.destroy(new Error('The connection to the other Strøm server closed.'));
    });
  });
}

/** JSON from the other server: point every "/api/…" address at our own /api/remote/<owner>/… so TV apps can use it as-is */
function rewriteAddresses(value, ownerId) {
  if (typeof value === 'string') return value.startsWith('/api/') ? `/api/remote/${ownerId}${value}` : value;
  if (Array.isArray(value)) return value.map((v) => rewriteAddresses(v, ownerId));
  if (value && typeof value === 'object') { const o = {}; for (const [k, v] of Object.entries(value)) o[k] = rewriteAddresses(v, ownerId); return o; }
  return value;
}

module.exports = { serve, request, isAllowed, rewriteAddresses, CHUNK, WINDOW };
