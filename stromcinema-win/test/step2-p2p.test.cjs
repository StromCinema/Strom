// Step 2: direct connections. Handshake through Strøm cloud, then library and film bytes over the direct connection.
// node-datachannel and Strøm cloud are replaced by in-memory fakes (test/p2p-fakes.cjs); the real thing is tested on two PCs.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const tunnel = require('../server/p2p-tunnel.cjs');
const { createP2P, wrapChannel } = require('../server/p2p.cjs');
const { channelPair, fakeNdc, fakeHub, fakeOwnerServer } = require('./p2p-fakes.cjs');

const FILM = crypto.randomBytes(300 * 1024 + 123);
const FILM_PATH = '/api/stream/win-' + 'a'.repeat(24);
const quiet = { log() {}, warn() {} };
const readAll = async (body) => { const parts = []; for await (const c of body) parts.push(c); return Buffer.concat(parts); };

test('only read-only library, poster, film and subtitle addresses can be asked for', () => {
  for (const p of ['/api/tv/library', '/api/tv/shows?cat=tv', '/api/tv/categories', FILM_PATH, '/api/tv/poster/win-' + 'b'.repeat(24), '/api/tv/tracks/win-' + 'b'.repeat(24), '/api/tv/subtitle/win-' + 'b'.repeat(24) + '/2', '/__bench?bytes=1000']) assert.equal(tunnel.isAllowed(p), true, p);
  for (const p of ['/api/setup', '/setup', '/api/stream?path=C:\\x.mkv', '/api/tv/settings', '/api/tv/progress', '/api/stream/../setup', '/api/tv/library/../../setup', '/api/p2p/test', '/api/remote/SC-00000001/api/tv/library']) assert.equal(tunnel.isAllowed(p), false, p);
});

test('addresses in a friend\'s library point at our own /api/remote/<id>/…', () => {
  const out = tunnel.rewriteAddresses({ movies: [{ stream: '/api/stream/x', poster: '/api/tv/poster/x', title: '/not an address', seasons: [{ episodes: [{ stream: '/api/stream/y' }] }] }] }, 'SC-ABCDEF12');
  assert.equal(out.movies[0].stream, '/api/remote/SC-ABCDEF12/api/stream/x');
  assert.equal(out.movies[0].poster, '/api/remote/SC-ABCDEF12/api/tv/poster/x');
  assert.equal(out.movies[0].title, '/not an address');
  assert.equal(out.movies[0].seasons[0].episodes[0].stream, '/api/remote/SC-ABCDEF12/api/stream/y');
});

test('tunnel: whole film, a range (seeking), a refused address, cancel', async () => {
  const owner = await fakeOwnerServer(FILM);
  const ask = async (path, range, filter) => {
    const pair = channelPair('r');
    tunnel.serve(wrapChannel(pair.remote), { port: owner.port, log: quiet, filter });
    const p = tunnel.request(wrapChannel(pair.local), { path, range });
    pair.openBoth();
    return p;
  };
  try {
    const whole = await ask(FILM_PATH);
    assert.equal(whole.status, 200);
    assert.ok((await readAll(whole.body)).equals(FILM), 'every byte arrives, in order');

    const part = await ask(FILM_PATH, 'bytes=100000-100999');
    assert.equal(part.status, 206);
    assert.equal(part.headers['content-range'], `bytes 100000-100999/${FILM.length}`);
    assert.ok((await readAll(part.body)).equals(FILM.subarray(100000, 101000)));

    assert.equal((await ask('/api/setup')).status, 403, 'settings can never be asked for');
    assert.equal((await ask(FILM_PATH, undefined, () => false)).status, 403, 'removed from the allowed list = refused');

    const cancelled = await ask(FILM_PATH);
    cancelled.body.destroy();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(cancelled.body.destroyed);

    const bench = await ask('/__bench?bytes=200000');
    assert.equal((await readAll(bench.body)).length, 200000);
  } finally { await owner.close(); }
});

function server(hub, ndc, id, cfg, port, shareAccess) {
  const cloud = { status: () => ({ enabled: true, id }), authHeaders: () => ({ Authorization: 'Bearer secret-' + id }), reconfigure() {} };
  return createP2P({ getConfig: () => cfg, cloud, getPort: () => port, log: quiet, ndc, WebSocketImpl: hub.FakeWebSocket, shareAccess });
}
// wait until every server given is connected to the (fake) Strøm cloud; a slow PC may need more than a few ms
const settle = async (...servers) => {
  const until = Date.now() + 2000;
  while (Date.now() < until && !servers.every((s) => s.status().signal === 'ready')) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 30));
};

test('two servers: handshake through Strøm cloud, then library and film directly; connection reused', async () => {
  const hub = fakeHub(), ndc = fakeNdc();
  const ownerSrv = await fakeOwnerServer(FILM);
  const ownerCfg = { cloudUrl: 'https://cloud.test', p2pTestPeers: 'SC-0000000A' };
  // The old config deliberately contains a stale developer ID. Only the injected
  // sharing permission is authoritative. Use a transport fixture for raw bytes
  // and bandwidth; the real category filter is covered in the Sharing tests.
  let approved = true;
  const shareAccess = {
    allowed: (id) => approved && id === 'SC-0000000A',
    filter: (_id, p) => p === '/api/tv/library' || p === FILM_PATH || p === '/__bench?bytes=100000',
  };
  const owner = server(hub, ndc, 'SC-0000000B', ownerCfg, ownerSrv.port, shareAccess);
  const viewer = server(hub, ndc, 'SC-0000000A', { cloudUrl: 'https://cloud.test' }, 1);
  owner.start(); viewer.start();
  await settle(owner, viewer);
  try {
    assert.equal(viewer.status().signal, 'ready');
    const lib = await viewer.fetchRemote('SC-0000000B', '/api/tv/library');
    assert.equal(JSON.parse((await readAll(lib.body)).toString()).movies[0].title, 'Testfilm');
    const film = await viewer.fetchRemote('SC-0000000B', FILM_PATH, 'bytes=0-9999');
    assert.ok((await readAll(film.body)).equals(FILM.subarray(0, 10000)));
    assert.equal(viewer.status().peers.length, 1, 'one connection, reused');
    assert.equal(hub.online.size, 2);
    assert.equal((await viewer.fetchRemote('SC-0000000B', '/api/tv/categories')).status, 403, 'legacy test ID cannot bypass the sharing filter');

    const speed = await viewer.speedTest('SC-0000000B', 100000);
    assert.equal(speed.bytes, 100000);
    assert.ok(speed.mbps > 0);
    assert.equal(speed.route, 'host → host');

    approved = false;   // revocation applies even when the obsolete developer ID remains in config
    const refused = await viewer.fetchRemote('SC-0000000B', '/api/tv/library');
    assert.equal(refused.status, 403);
  } finally { owner.stop(); viewer.stop(); await ownerSrv.close(); }
});

test('a legacy developer ID without Sharing approval cannot connect', async () => {
  const hub = fakeHub(), ndc = fakeNdc();
  const owner = server(hub, ndc, 'SC-0000000B', { cloudUrl: 'https://c', p2pTestPeers: 'SC-0000000A' }, 1);
  const viewer = server(hub, ndc, 'SC-0000000A', { cloudUrl: 'https://c' }, 1);
  owner.start(); viewer.start();
  await settle(owner, viewer);
  await assert.rejects(viewer.fetchRemote('SC-0000000B', '/api/tv/library'), /does not allow/);
  owner.stop(); viewer.stop();
});

test('the other server is offline: clear message', async () => {
  const hub = fakeHub(), ndc = fakeNdc();
  const viewer = server(hub, ndc, 'SC-0000000A', { cloudUrl: 'https://c' }, 1);
  viewer.start();
  await settle(viewer);
  await assert.rejects(viewer.fetchRemote('SC-0000000B', '/api/tv/library'), /not online/);
  viewer.stop();
});

test('the networks do not allow a direct connection: clear message (no relay)', async () => {
  const hub = fakeHub(), ndc = fakeNdc({ connectable: false });
  const owner = server(hub, ndc, 'SC-0000000B', { cloudUrl: 'https://c' }, 1, { allowed: (id) => id === 'SC-0000000A', filter: () => false });
  const viewer = server(hub, ndc, 'SC-0000000A', { cloudUrl: 'https://c' }, 1);
  owner.start(); viewer.start();
  await settle(owner, viewer);
  await assert.rejects(viewer.fetchRemote('SC-0000000B', '/api/tv/library'), /could not make a direct connection/);
  owner.stop(); viewer.stop();
});

test('without node-datachannel: direct connections are simply off', async () => {
  const p = createP2P({ getConfig: () => ({ cloudUrl: 'https://c' }), cloud: { status: () => ({ enabled: true, id: 'SC-0000000A' }), authHeaders: () => ({ Authorization: 'Bearer x' }) }, getPort: () => 1, log: quiet, ndc: null, WebSocketImpl: fakeHub().FakeWebSocket });
  p.start();
  assert.equal(p.status().available, false);
  await assert.rejects(p.fetchRemote('SC-0000000B', '/api/tv/library'), /not available/);
  p.stop();
});

test('flow control: a slow player never gets more than the window ahead, and a second request still works', async () => {
  const ask = (path) => {
    const pair = channelPair('r');
    tunnel.serve(wrapChannel(pair.remote), { port: 1, log: quiet });
    const p = tunnel.request(wrapChannel(pair.local), { path });
    pair.openBoth();
    return p;
  };
  const big = 64 * 1024 * 1024;
  const first = await ask(`/__bench?bytes=${big}`);
  await new Promise((r) => setTimeout(r, 300));            // the "player" is not reading
  assert.ok(first.body.readableLength <= tunnel.WINDOW + 2 * tunnel.CHUNK, `buffered ${first.body.readableLength} bytes`);
  const second = await ask('/__bench?bytes=100000');         // like opening the film again in a new tab
  assert.equal((await readAll(second.body)).length, 100000);
  assert.equal((await readAll(first.body)).length, big, 'reading again gets the rest, nothing lost');
});

test('a stale signalling socket cannot send credentials after switching Cloud', () => {
  const cfg = { cloudUrl: 'https://old.invalid' };
  const sockets = [], sent = [];
  const cloud = { status: () => ({ enabled: true, id: 'SC-00000001' }), authHeaders: () => ({ Authorization: 'Bearer test-secret' }) };
  class Socket {
    constructor(url) { this.url = url; sockets.push(this); }
    send(s) { sent.push(s); }
    close() {}
  }
  const p = createP2P({ getConfig: () => cfg, cloud, getPort: () => 1, ndc: {}, log: quiet, WebSocketImpl: Socket });
  try {
    p.start();
    cfg.cloudUrl = 'https://new.invalid';
    p.invalidateCloud();
    p.reconfigure();
    sockets[0].onopen();
    sockets[0].onclose({ code: 1000 });
    assert.equal(sent.length, 0);
    sockets[1].onopen();
    assert.equal(sent.length, 1);
    assert.equal(p.status().signal, 'connecting');
  } finally { p.stop(); }
});
