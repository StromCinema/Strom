// Direct connections (P2P) between Strøm servers – step 2 prototype.
//
//  1. This server keeps one WebSocket to Strøm cloud (its SignalHub) while sharing is on. It is idle almost all the time.
//  2. To watch a friend's film, this server sends a WebRTC offer through Strøm cloud; the friend's server answers.
//     That is the whole handshake. From then on the two servers talk directly (encrypted, DTLS) – Strøm cloud is not involved.
//  3. The connection is kept while it is used, so seeking or the next film needs no new handshake. Idle for 10 min: closed.
//  No TURN relay: if the two networks do not allow a direct connection, the viewer gets a clear message.
//
// Who may connect: browsers approved for Strøm Web, friends this server shares with (Share Your Library; every request is
// checked against what was shared), and – temporarily – installation IDs listed in config.p2pTestPeers.
'use strict';
const tunnel = require('./p2p-tunnel.cjs');
const { cleanCloudUrl } = require('./cloud.cjs');

const STUN = ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'];
const ID_RE = /^SC-[0-9A-F]{8}$/;
const FROM_RE = /^(SC-[0-9A-F]{8}|WB-[0-9A-F]{16})$/;   // WB-… = a browser (Strøm Web)
const HANDSHAKE_MS = 20_000;
const CONNECT_MS = 15_000;
const GATHER_MS = 5_000;
const IDLE_MS = 10 * 60_000;
const KEEPALIVE_MS = 60_000;
const NO_ROUTE = 'Strøm could not make a direct connection between the two networks. One of the routers does not allow it (Strøm has no relay server).';

function loadNdc(log) {
  try { return require('node-datachannel'); } catch (e) { log.warn('[Strøm P2P] node-datachannel is not installed: direct connections are off.', e.message); return null; }
}

const DEFAULT_PORT = 46100;
const DEFAULT_CONNECTIONS = 10;
const MIN_CONNECTIONS = 2;
const MAX_CONNECTIONS = 20;
const FREE_IDLE_MS = 2 * 60_000;    // when every place is taken, a connection nobody has used for this long makes room
/** how many direct connections may be open at the same time (Settings → Strøm Cloud). Every connection has its own UDP port. */
function connectionLimit(cfg) {
  const n = Number(cfg && cfg.p2pConnections);
  return Number.isInteger(n) && n >= MIN_CONNECTIONS && n <= MAX_CONNECTIONS ? n : DEFAULT_CONNECTIONS;
}
/** the UDP ports Strøm uses for direct connections, one per connection (opened on the router by UPnP, or by hand) */
function portRange(cfg) {
  const count = connectionLimit(cfg);
  const p = Number(cfg && cfg.p2pPort);
  const begin = Number.isInteger(p) && p >= 1024 && p <= 65535 - count ? p : DEFAULT_PORT;
  return { begin, end: begin + count - 1 };
}

/**
 * Add this server's internet address (from the router, UPnP) as an extra candidate for every local candidate on one of
 * our fixed ports. A phone behind a mobile operator can then connect straight to the opened port.
 */
function withPublicCandidates(cands, externalIp, range) {
  if (!externalIp) return cands;
  const extra = [];
  const seen = new Set(cands.map((c) => `${(/ (\d{1,3}(?:\.\d{1,3}){3}) (\d+) typ /.exec(c.candidate) || [])[1]}:${(/ (\d{1,3}(?:\.\d{1,3}){3}) (\d+) typ /.exec(c.candidate) || [])[2]}`));
  let n = 0;
  for (const c of cands) {
    const m = /candidate:\S+ (\d+) udp \d+ (\d{1,3}(?:\.\d{1,3}){3}) (\d+) typ host/i.exec(c.candidate || '');
    if (!m) continue;
    const port = Number(m[3]);
    if (port < range.begin || port > range.end || seen.has(`${externalIp}:${port}`)) continue;
    seen.add(`${externalIp}:${port}`);
    extra.push({ candidate: `a=candidate:upnp${++n} ${m[1]} UDP 1686052607 ${externalIp} ${port} typ srflx raddr ${m[2]} rport ${port}`, mid: c.mid });
  }
  return cands.concat(extra);
}
const candidateTypes = (cands) => [...new Set((cands || []).map((c) => (/ typ (\w+)/.exec(c.candidate || '') || [])[1]).filter(Boolean))];

const peersList = (cfg) => String((cfg && cfg.p2pTestPeers) || '').toUpperCase().split(/[\s,;]+/).filter((x) => ID_RE.test(x));

/** wrap a node-datachannel DataChannel in the small interface p2p-tunnel.cjs uses */
function wrapChannel(dc) {
  return {
    send: (m) => (typeof m === 'string' ? dc.sendMessage(m) : dc.sendMessageBinary(m)),
    onOpen: (cb) => { if (dc.isOpen && dc.isOpen()) setImmediate(cb); else dc.onOpen(cb); },
    onMessage: (cb) => dc.onMessage(cb),
    onClose: (cb) => dc.onClosed(cb),
    close: () => dc.close(),
    bufferedAmount: () => dc.bufferedAmount(),
    onLow: (cb) => { dc.setBufferedAmountLowThreshold(256 * 1024); dc.onBufferedAmountLow(cb); },
  };
}

function createP2P({ getConfig, cloud, getPort, log = console, ndc, WebSocketImpl, onPairRequest, onShareMessage, onUndelivered, onReady, shareAccess, pace, webAuth, signOffer, externalIp = () => '', timers = { setTimeout, clearTimeout, setInterval, clearInterval } }) {
  const NDC = ndc === undefined ? loadNdc(log) : ndc;
  const WS = WebSocketImpl || globalThis.WebSocket;
  let ws = null, wsState = 'off', wsError = '', retryMs = 2000, retryTimer = null, keepalive = null, stopped = true;
  const peers = new Map();          // installation ID -> { pc, role, state, lastUsed, ready: Promise, route }
  const pending = new Map();        // session -> { resolve, reject, timer }
  let seq = 0, peerNamespace = '';

  // ─── signalling (the handshake goes through Strøm cloud) ───────────────────
  function wsUrl() {
    const st = cloud.status();
    const base = cleanCloudUrl(getConfig().cloudUrl);
    if (!st.enabled || !st.id || !base) return '';
    return base.replace(/^http/, 'ws') + `/p2p/connect?id=${encodeURIComponent(st.id)}`;
  }
  function disconnectSignal() {
    const old = ws; ws = null;
    stopKeepalive();
    if (retryTimer) timers.clearTimeout(retryTimer); retryTimer = null;
    wsState = 'off'; wsError = '';
    if (old) try { old.close(); } catch { /* closed */ }
  }
  // Existing sessions belong to one Cloud and installation. Do not retain them across an address/ID change.
  function invalidateCloud() {
    const next = wsUrl();
    if (peerNamespace && next !== peerNamespace) {
      disconnectSignal();
      for (const id of [...peers.keys()]) dropPeer(id);
      for (const session of [...pending.keys()]) failSession(session, 'Strøm cloud configuration changed.');
      peerNamespace = '';
    }
  }
  function connectSignal() {
    if (stopped) return;
    invalidateCloud();
    if (ws || !NDC || !WS) return;
    const url = wsUrl(), auth = cloud.authHeaders();
    if (!url || !auth) { wsState = 'off'; return; }
    wsState = 'connecting';
    try { ws = new WS(url); } catch (e) { wsState = 'offline'; wsError = 'Could not open the handshake connection: ' + e.message; log.warn('[Strøm P2P]', wsError); return retrySignal(); }
    const sock = ws;
    peerNamespace = url;
    const validSocket = () => !stopped && ws === sock && wsUrl() === url && cloud.authHeaders()?.Authorization === auth.Authorization;
    sock.onopen = () => {
      if (!validSocket()) { if (ws === sock) disconnectSignal(); return; }
      log.log('[Strøm P2P] handshake connection open, logging in');
      sock.send(JSON.stringify({ type: 'auth', secret: auth.Authorization.replace(/^Bearer /, '') }));
    };
    sock.onmessage = (ev) => {
      if (!validSocket()) return;
      let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.type === 'ready') { wsState = 'ready'; wsError = ''; retryMs = 2000; startKeepalive(sock); log.log(`[Strøm P2P] ready for direct connections as ${m.id}`); if (onReady) try { onReady(); } catch { /* fine */ } }
      else if (m.type === 'signal') onSignal(m.from, m.payload);
      else if (m.type === 'offline' || m.type === 'refused') { if (onUndelivered) try { onUndelivered(m.ref, m.type); } catch { /* fine */ } failSession(m.ref, m.type === 'offline' ? 'The other Strøm server is not online right now.' : 'Strøm cloud refused the request. Try again in a minute.'); }
    };
    sock.onclose = (ev) => {
      if (ws !== sock) return;
      ws = null;
      const why = `code ${ev && ev.code}${ev && ev.reason ? ', ' + ev.reason : ''}`;
      if (wsState === 'ready' || wsState === 'connecting') log.warn(`[Strøm P2P] handshake connection closed (${why}); trying again in ${Math.round(retryMs / 1000)} s`);
      if (!(ev && ev.code === 4001) && ev && ev.code !== 1000) wsError = `Handshake connection closed (${why}).`;
      stopKeepalive();
      if (ev && ev.code === 4001) { wsState = 'error'; wsError = 'Strøm cloud did not accept this installation.'; cloud.reconfigure && cloud.reconfigure(); }
      else if (wsState !== 'error') wsState = 'offline';
      retrySignal();
    };
    sock.onerror = (ev) => { if (!validSocket()) return; const m = (ev && (ev.message || (ev.error && ev.error.message))) || ''; if (m) { wsError = m; log.warn('[Strøm P2P] handshake connection error:', m); } };
  }
  function retrySignal() {
    if (stopped || retryTimer) return;
    retryTimer = timers.setTimeout(() => { retryTimer = null; connectSignal(); }, retryMs);
    if (retryTimer && retryTimer.unref) retryTimer.unref();
    retryMs = Math.min(retryMs * 2, 60_000);
  }
  function startKeepalive(sock) {
    stopKeepalive();
    keepalive = timers.setInterval(() => { try { sock.send('ping'); } catch { /* closed */ } }, KEEPALIVE_MS);
    if (keepalive && keepalive.unref) keepalive.unref();
  }
  function stopKeepalive() { if (keepalive) timers.clearInterval(keepalive); keepalive = null; }
  function signal(to, payload) {
    invalidateCloud();
    if (!ws || wsState !== 'ready') throw new Error('Not connected to Strøm cloud.');
    ws.send(JSON.stringify({ type: 'signal', to, ref: payload.session, payload }));
  }
  function failSession(session, message) {
    const p = pending.get(session);
    if (p) { pending.delete(session); timers.clearTimeout(p.timer); p.reject(new Error(message)); }
  }

  // ─── WebRTC ────────────────────────────────────────────────────────────────
  // fixed ports, so they can be opened on the router; all connections share the first port where the library allows it
  function newPc(name) {
    const { begin, end } = portRange(getConfig());
    // every connection takes its own port from the range (a shared port gave the second connection no internet address)
    return new NDC.PeerConnection(name, { iceServers: STUN, portRangeBegin: begin, portRangeEnd: end });
  }
  /** wait until all network candidates are known, then return the description with them (one message, no trickle) */
  function gathered(pc) {
    return new Promise((resolve) => {
      const cands = [];
      let desc = null, done = false;
      const finish = () => { if (done) return; done = true; resolve({ ...(desc || pc.localDescription() || {}), candidates: withPublicCandidates(cands, externalIp(), portRange(getConfig())) }); };
      pc.onLocalDescription((sdp, type) => { desc = { sdp, type }; });
      pc.onLocalCandidate((candidate, mid) => cands.push({ candidate, mid }));
      pc.onGatheringStateChange((s) => { if (s === 'complete') finish(); });
      const t = timers.setTimeout(finish, GATHER_MS);
      if (t && t.unref) t.unref();
    });
  }
  function applyRemote(pc, d) {
    pc.setRemoteDescription(d.sdp, d.type);
    for (const c of d.candidates || []) try { pc.addRemoteCandidate(c.candidate, c.mid); } catch { /* skip a bad candidate */ }
  }
  function routeOf(pc) {
    try { const p = pc.getSelectedCandidatePair(); return p ? `${p.local.type} → ${p.remote.type}` : ''; } catch { return ''; }
  }
  function dropPeer(id) {
    const p = peers.get(id);
    if (!p) return;
    peers.delete(id);
    try { p.pc.close(); } catch { /* closed */ }
  }
  function watchState(id, peer) {
    peer.pc.onStateChange((s) => {
      peer.state = s;
      if (s === 'connected') {
        peer.route = routeOf(peer.pc); peer.connectedAt = Date.now();
        log.log(`[Strøm P2P] ${id}: connected${peer.route ? ` (${peer.route})` : ''} · ${peers.size} of ${connectionLimit(getConfig())} connections in use`);
        if (peer.onConnected) peer.onConnected();
      }
      if (s === 'failed' || s === 'closed' || s === 'disconnected') {
        if (!peer.ended) {
          peer.ended = true;
          if (peer.connectedAt) log.log(`[Strøm P2P] ${id}: connection ended after ${Math.round((Date.now() - peer.connectedAt) / 1000)} s (${s})`);
        }
        if (peer.onFailed) peer.onFailed();
        if (peers.get(id) === peer) dropPeer(id);
      }
    });
  }

  /** a free place for a new connection? When all are taken, one that nobody has used for 2 minutes is closed to make room. */
  function makeRoom(from) {
    const max = connectionLimit(getConfig());
    while (!peers.has(from) && peers.size >= max) {
      let oldest = null;
      for (const [id, p] of peers) if (Date.now() - p.lastUsed > FREE_IDLE_MS && (!oldest || p.lastUsed < oldest[1].lastUsed)) oldest = [id, p];
      if (!oldest) return false;
      log.log(`[Strøm P2P] ${oldest[0]}: closed (nobody used it for a while) to make room`);
      dropPeer(oldest[0]);
    }
    return true;
  }

  // owner side: someone wants to connect to us
  async function onSignal(from, payload) {
    if (!payload || typeof payload !== 'object' || !FROM_RE.test(String(from))) return;
    if (payload.kind === 'pair-request') { // Strøm Web: a browser asks to be approved
      if (/^WB-/.test(from) && onPairRequest) onPairRequest(from, payload, (p) => { try { signal(from, p); } catch { /* lost */ } });
      return;
    }
    if (/^share-/.test(String(payload.kind))) { // Share Your Library: requests and answers between two Strøm servers
      if (ID_RE.test(from) && onShareMessage) onShareMessage(from, payload);
      return;
    }
    if (payload.kind === 'answer' || payload.kind === 'error') {
      const p = pending.get(payload.session);
      if (!p) return;
      pending.delete(payload.session); timers.clearTimeout(p.timer);
      if (payload.kind === 'error') p.reject(new Error(payload.code === 'not_allowed' ? 'The other Strøm server does not allow this installation to connect.' : payload.code === 'busy' ? 'The other Strøm server has no free connection right now. Try again in a minute.' : 'The other Strøm server could not answer.'));
      else p.resolve(payload);
      return;
    }
    if (payload.kind !== 'offer') return;
    const reply = (p) => { try { signal(from, { ...p, session: payload.session }); } catch { /* lost */ } };
    // who may connect: a browser approved for Strøm Web (signed offer), or a server on the temporary test list
    let mayUse, deviceId = '';
    if (/^WB-/.test(from)) {
      deviceId = webAuth ? webAuth.verify(cloud.status().id, payload) : null;
      if (!deviceId) return reply({ kind: 'error', code: 'not_allowed' });
      webAuth.touch(deviceId);
      mayUse = () => webAuth.isApproved(deviceId);
      log.log(`[Strøm Web] browser ${deviceId} connecting`);
    } else {
      // a friend you share with (only what you shared, checked per request), or a server on the temporary test list
      const testPeer = () => peersList(getConfig()).includes(from);
      const friend = () => !!(shareAccess && shareAccess.allowed(from));
      if (!testPeer() && !friend()) { log.warn(`[Strøm P2P] refused a connection from ${from} (not shared with)`); return reply({ kind: 'error', code: 'not_allowed' }); }
      mayUse = (p, method) => testPeer() || (friend() && shareAccess.filter(from, p, method || 'GET'));
    }
    if (!makeRoom(from)) { log.warn(`[Strøm P2P] ${from}: all ${connectionLimit(getConfig())} connections are in use; asked to try again later`); return reply({ kind: 'error', code: 'busy' }); }
    dropPeer(from); // a new offer replaces an old connection with the same server
    const pc = newPc(`owner-${from}`);
    const peer = { pc, role: 'owner', state: 'new', lastUsed: Date.now() };
    peers.set(from, peer);
    watchState(from, peer);
    pc.onDataChannel((dc) => {
      peer.lastUsed = Date.now();
      if (dc.getLabel && dc.getLabel() === 'ctl') return; // only there to start the connection
      // re-check on every request: removing an ID from the list stops further access right away
      // the owner's server learns who asks: a friend's server (SC-…) or an approved browser (WEB-<its key id>)
      tunnel.serve(wrapChannel(dc), { port: getPort(), log, filter: mayUse, peer: /^SC-/.test(from) ? from : deviceId ? `WEB-${deviceId}` : '', pace });
    });
    const answerReady = gathered(pc);
    try { applyRemote(pc, payload); } catch (e) { dropPeer(from); return reply({ kind: 'error', code: 'bad_offer' }); }
    const answer = await answerReady;
    const theirs = /^WB-/.test(from) ? [...new Set([...String(payload.sdp || '').matchAll(/a=candidate:\S+ \d+ \w+ \d+ \S+ \d+ typ (\w+)/g)].map((m) => m[1]))] : candidateTypes(payload.candidates);
    log.log(`[Strøm P2P] ${from}: their routes ${theirs.join(', ') || 'none'} · ours ${candidateTypes(answer.candidates).join(', ') || 'none'}`);
    peer.onFailed = () => { if (!peer.connectedAt) log.warn(`[Strøm P2P] ${from}: no direct route worked (their routes ${theirs.join(', ') || 'none'})`); };
    reply({ kind: 'answer', ...answer });
  }

  // viewer side: connect to a friend's server (or reuse the connection we have)
  function connect(ownerId) {
    invalidateCloud();
    const existing = peers.get(ownerId);
    if (existing && existing.role === 'viewer' && existing.ready) { existing.lastUsed = Date.now(); return existing.ready; }
    if (!NDC) return Promise.reject(new Error('Direct connections are not available (node-datachannel is missing).'));
    if (wsState !== 'ready') return Promise.reject(new Error('Not connected to Strøm cloud.'));
    const pc = newPc(`viewer-${ownerId}`);
    const peer = { pc, role: 'viewer', state: 'new', lastUsed: Date.now() };
    peers.set(ownerId, peer);
    watchState(ownerId, peer);
    peer.ready = (async () => {
      const offerReady = gathered(pc);
      peer.ctl = pc.createDataChannel('ctl'); // a data channel is needed for the offer to include one
      const offer = await offerReady;
      const session = `${Date.now().toString(36)}-${++seq}`;
      const answer = await new Promise((resolve, reject) => {
        const timer = timers.setTimeout(() => { pending.delete(session); reject(new Error('The other Strøm server did not answer the handshake.')); }, HANDSHAKE_MS);
        pending.set(session, { resolve, reject, timer });
        // signOffer (tests, and a browser-like client): adds proof fields such as { device, ts, sig } to the offer
        const extra = signOffer ? signOffer(ownerId, { session, ...offer }) : {};
        try { signal(ownerId, { kind: 'offer', session, ...offer, ...extra }); } catch (e) { pending.delete(session); timers.clearTimeout(timer); reject(e); }
      });
      applyRemote(pc, answer);
      if (peer.state !== 'connected') {
        await new Promise((resolve, reject) => {
          const t = timers.setTimeout(() => reject(new Error(NO_ROUTE)), CONNECT_MS);
          peer.onConnected = () => { timers.clearTimeout(t); resolve(); };
          peer.onFailed = () => { timers.clearTimeout(t); reject(new Error(NO_ROUTE)); };
        });
      }
      return peer;
    })();
    peer.ready.catch(() => { if (peers.get(ownerId) === peer) dropPeer(ownerId); });
    return peer.ready;
  }

  /** GET a path from a friend's server over the direct connection */
  /** one request to a friend's server; opts.method / opts.body for starting, seeking and stopping a live playback */
  async function fetchRemote(ownerId, path, range, opts = {}) {
    const peer = await connect(ownerId);
    peer.lastUsed = Date.now();
    const dc = peer.pc.createDataChannel(`r${++seq}`);
    return tunnel.request(wrapChannel(dc), { path, range, method: opts.method, body: opts.body });
  }

  /** speed test: how fast can a friend's server send to us? */
  async function speedTest(ownerId, bytes = 25 * 1024 * 1024) {
    const t0 = Date.now();
    const peer = await connect(ownerId);
    const handshakeMs = Date.now() - t0;
    const t1 = Date.now();
    const r = await fetchRemote(ownerId, `/__bench?bytes=${bytes}`);
    if (r.status !== 200) throw new Error(r.status === 403 ? 'The other Strøm server does not allow this installation to connect.' : `The other Strøm server answered ${r.status}.`);
    let got = 0;
    for await (const chunk of r.body) got += chunk.length;
    const ms = Math.max(1, Date.now() - t1);
    return { bytes: got, ms, mbps: Math.round((got * 8) / ms / 100) / 10, handshakeMs, route: peer.route || routeOf(peer.pc) };
  }

  const idleTimer = timers.setInterval(() => {
    const now = Date.now();
    for (const [id, p] of peers) if (now - p.lastUsed > IDLE_MS) dropPeer(id);
  }, 60_000);
  if (idleTimer && idleTimer.unref) idleTimer.unref();

  return {
    start() { stopped = false; connectSignal(); },
    stop() {
      stopped = true;
      if (retryTimer) timers.clearTimeout(retryTimer); retryTimer = null;
      disconnectSignal(); timers.clearInterval(idleTimer);
      for (const id of [...peers.keys()]) dropPeer(id);
      if (NDC && NDC.cleanup) try { NDC.cleanup(); } catch { /* fine */ }
    },
    /** after settings changed or the cloud identity changed */
    invalidateCloud,
    reconfigure() { invalidateCloud(); disconnectSignal(); retryMs = 2000; connectSignal(); },
    status: () => ({ available: !!NDC, signal: wsState, error: wsError, connections: { used: peers.size, max: connectionLimit(getConfig()) }, peers: [...peers].map(([id, p]) => ({ id, role: p.role, state: p.state, route: p.route || '' })), allowed: peersList(getConfig()) }),
    connect, fetchRemote, speedTest,
    /** send a handshake message (used to answer a browser's pair request) */
    send: (to, payload) => signal(to, payload),
    _onSignal: onSignal, // for tests
  };
}

module.exports = { createP2P, wrapChannel, peersList, portRange, connectionLimit, DEFAULT_CONNECTIONS, MIN_CONNECTIONS, MAX_CONNECTIONS, FREE_IDLE_MS, withPublicCandidates, NO_ROUTE };
