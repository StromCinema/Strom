// In-memory stand-ins for node-datachannel and the Strøm cloud handshake socket, so the P2P logic can be tested anywhere.
// (The real WebRTC part is tested on two PCs with the speed test on the setup page.)
'use strict';
const http = require('http');

const later = (fn) => setImmediate(fn);

function channelPair(label) {
  const make = () => ({ label, open: false, closed: false, h: {}, peer: null });
  const a = make(), b = make();
  a.peer = b; b.peer = a;
  const api = (me) => ({
    getLabel: () => label,
    isOpen: () => me.open && !me.closed,
    onOpen: (cb) => { me.h.open = cb; },
    onMessage: (cb) => { me.h.message = cb; (me.queue || []).forEach((m) => later(() => cb(m))); me.queue = []; },
    onClosed: (cb) => { me.h.closed = cb; },
    sendMessage: (s) => deliver(me, String(s)),
    sendMessageBinary: (buf) => deliver(me, Buffer.from(buf)),
    close: () => { for (const x of [me, me.peer]) if (!x.closed) { x.closed = true; later(() => x.h.closed && x.h.closed()); } },
    bufferedAmount: () => 0,
    setBufferedAmountLowThreshold: () => {},
    onBufferedAmountLow: () => {},
  });
  function deliver(me, m) {
    if (me.closed) throw new Error('channel closed');
    const to = me.peer;
    later(() => { if (to.h.message) to.h.message(m); else (to.queue = to.queue || []).push(m); }); // reliable + ordered, like SCTP
  }
  const openBoth = () => { for (const x of [a, b]) { x.open = true; later(() => x.h.open && x.h.open()); } };
  return { local: api(a), remote: api(b), openBoth };
}

/** fake node-datachannel: two PeerConnections pair up through the fake SDP text */
function fakeNdc({ connectable = true } = {}) {
  const registry = new Map();
  const created = [];   // the options every PeerConnection was made with
  let n = 0;
  class PeerConnection {
    constructor(name, options) {
      this.id = `pc${++n}`; this.name = name; this.options = options; created.push({ name, options }); this.h = {}; this.other = null; this.state = 'new'; this.pendingChannels = [];
      registry.set(this.id, this);
    }
    onLocalDescription(cb) { this.h.desc = cb; }
    onLocalCandidate(cb) { this.h.cand = cb; }
    onGatheringStateChange(cb) { this.h.gather = cb; }
    onStateChange(cb) { this.h.state = cb; }
    onDataChannel(cb) { this.h.dc = cb; }
    localDescription() { return this.desc || null; }
    emitLocal(type) {
      this.desc = { sdp: `fake-${type}:${this.id}`, type };
      later(() => { this.h.desc && this.h.desc(this.desc.sdp, type); this.h.cand && this.h.cand(`candidate:${this.id}`, '0'); this.h.gather && this.h.gather('complete'); });
    }
    createDataChannel(label) {
      const pair = channelPair(label);
      if (!this.desc) this.emitLocal('offer');
      if (this.state === 'connected') this.link(pair); else this.pendingChannels.push(pair);
      return pair.local;
    }
    link(pair) { later(() => { this.other.h.dc && this.other.h.dc(pair.remote); pair.openBoth(); }); }
    setRemoteDescription(sdp, type) {
      const other = registry.get((/fake-\w+:(pc\d+)/.exec(String(sdp)) || [])[1]);
      if (!other) throw new Error('bad sdp');
      this.other = other;
      if (type === 'offer') this.emitLocal('answer');
      else if (connectable) {
        for (const pc of [this, other]) later(() => { pc.state = 'connected'; pc.h.state && pc.h.state('connected'); });
        later(() => later(() => { this.pendingChannels.forEach((p) => this.link(p)); this.pendingChannels = []; }));
      } else for (const pc of [this, other]) later(() => { pc.state = 'failed'; pc.h.state && pc.h.state('failed'); });
    }
    addRemoteCandidate() {}
    getSelectedCandidatePair() { return { local: { type: 'host' }, remote: { type: 'host' } }; }
    close() { this.state = 'closed'; }
  }
  return { PeerConnection, cleanup() {}, created };
}

/** fake Strøm cloud handshake hub + WebSocket class */
function fakeHub() {
  const online = new Map();
  class FakeWebSocket {
    constructor(url) {
      this.id = new URL(url).searchParams.get('id');
      later(() => this.onopen && this.onopen());
    }
    send(s) {
      if (s === 'ping') return;
      const m = JSON.parse(s);
      const reply = (x) => later(() => this.onmessage && this.onmessage({ data: JSON.stringify(x) }));
      if (m.type === 'auth') { online.set(this.id, this); return reply({ type: 'ready', id: this.id }); }
      if (m.type === 'signal') {
        const to = online.get(m.to);
        if (!to) return reply({ type: 'offline', to: m.to, ref: m.ref });
        later(() => to.onmessage && to.onmessage({ data: JSON.stringify({ type: 'signal', from: this.id, payload: m.payload }) }));
        return reply({ type: 'sent', to: m.to, ref: m.ref });
      }
    }
    close() { online.delete(this.id); later(() => this.onclose && this.onclose({ code: 1000 })); }
  }
  return { FakeWebSocket, online };
}

/** a tiny stand-in for the owner's own Strøm server (library JSON + a film with Range support) */
function fakeOwnerServer(film) {
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/tv/library') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ movies: [{ id: 'win-' + 'a'.repeat(24), title: 'Testfilm', stream: '/api/stream/win-' + 'a'.repeat(24), poster: '/api/tv/poster/win-' + 'a'.repeat(24) }] }));
    }
    if (req.url === '/api/stream/win-' + 'a'.repeat(24)) {
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      const start = m ? Number(m[1]) : 0, end = m && m[2] ? Number(m[2]) : film.length - 1;
      res.writeHead(m ? 206 : 200, { 'Content-Type': 'video/x-matroska', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', ...(m ? { 'Content-Range': `bytes ${start}-${end}/${film.length}` } : {}) });
      return res.end(film.subarray(start, end + 1));
    }
    if (req.url === '/api/setup') { res.setHeader('Content-Type', 'application/json'); return res.end('{"secret":"must never leave"}'); }
    res.statusCode = 404; res.end();
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, close: () => new Promise((r) => srv.close(r)) })));
}

// Wait for the observable handshake, not a fixed sleep that can fire before
// setImmediate callbacks when the test runner is under load.
async function waitSignals(...peers) {
  const end = performance.now() + 5000;
  while (!peers.every((p) => p.status().signal === 'ready')) {
    if (performance.now() >= end) throw new Error('test signalling handshake timed out');
    await new Promise(setImmediate);
  }
}
module.exports = { channelPair, fakeNdc, fakeHub, fakeOwnerServer, waitSignals };
