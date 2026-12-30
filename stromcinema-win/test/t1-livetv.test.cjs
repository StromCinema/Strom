// Live TV: playlists (M3U), channels, the proxy, the country lists and the rules around them.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const live = require('../server/livetv.cjs');
const categories = require('../server/categories.cjs');
const share = require('../server/share-catalog.cjs');
const tunnel = require('../server/p2p-tunnel.cjs');

const PLAYLIST = [
  '#EXTM3U',
  '#EXTINF:-1 tvg-id="SVT1.se@SD" tvg-logo="https://img.example/svt1.png" group-title="News;General",SVT 1 (1080p) [Not 24/7]',
  'https://a.example/svt1/index.m3u8',
  '#EXTINF:-1 tvg-id="Two.se" group-title="Kids",Channel Two [Geo-blocked]',
  '#EXTVLCOPT:http-referrer=https://ref.example/',
  '#EXTVLCOPT:http-user-agent=Mozilla/5.0 Custom',
  'https://b.example/two.m3u8',
  '#EXTINF:-1,Dash One',
  'https://c.example/one.mpd',
  '#EXTINF:-1,Broken (no address)',
  '#EXTINF:-1,Bad scheme',
  'rtmp://x.example/live',
  '#EXTINF:-1,Same again',
  'https://a.example/svt1/index.m3u8',
  '',
].join('\r\n');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'strom-live-'));
const quiet = { log() {}, warn() {}, error() {} };

test('the parser reads names, flags, logos, groups and the headers a channel needs', () => {
  const ch = live.parseM3u(PLAYLIST);
  assert.equal(ch.length, 3, 'a broken entry, a non-http address and a repeated address are left out');
  assert.deepEqual([ch[0].name, ch[0].res, ch[0].not247, ch[0].geo, ch[0].group, ch[0].tvgId], ['SVT 1', 1080, true, false, 'News;General', 'SVT1.se@SD']);
  assert.equal(ch[0].logo, 'https://img.example/svt1.png');
  assert.equal(ch[0].format, 'hls');
  assert.deepEqual([ch[1].name, ch[1].geo, ch[1].referrer, ch[1].userAgent], ['Channel Two', true, 'https://ref.example/', 'Mozilla/5.0 Custom']);
  assert.equal(ch[2].format, 'dash');
  assert.match(ch[0].id, live.CHANNEL_ID);
  assert.equal(ch[0].id, live.channelId('https://a.example/svt1/index.m3u8'), 'the id follows the address, so favorites survive a refresh');
});

test('names: only known markers are removed', () => {
  assert.deepEqual(live.cleanName('Di TV (1080p) [Not 24/7]'), { name: 'Di TV', res: 1080, not247: true, geo: false });
  assert.deepEqual(live.cleanName('X [Geo-blocked]'), { name: 'X', res: 0, not247: false, geo: true });
  assert.equal(live.cleanName('Foo [HD]').name, 'Foo [HD]');
  assert.equal(live.cleanName('<b>Bad</b>\u0000name').name.includes('<'), false);
  assert.equal(live.parseM3u('not a playlist').length, 0);
  assert.equal(live.parseM3u('').length, 0);
});

test('private addresses are recognised', () => {
  for (const a of ['127.0.0.1', '10.0.0.5', '192.168.1.20', '172.16.0.1', '169.254.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:192.168.0.1', '0.0.0.0']) assert.equal(live.isPrivateAddress(a), true, a);
  for (const a of ['8.8.8.8', '1.1.1.1', '2606:4700::1111']) assert.equal(live.isPrivateAddress(a), false, a);
});

test('a master playlist keeps the variants that fit the limit, and always the lowest', () => {
  const lines = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=800000', 'low.m3u8', '#EXT-X-STREAM-INF:BANDWIDTH=3000000', 'mid.m3u8', '#EXT-X-STREAM-INF:BANDWIDTH=8000000', 'high.m3u8'];
  assert.deepEqual(live.limitVariants(lines, 4_000_000).filter((l) => l.endsWith('.m3u8')), ['low.m3u8', 'mid.m3u8']);
  assert.deepEqual(live.limitVariants(lines, 100_000).filter((l) => l.endsWith('.m3u8')), ['low.m3u8']);
  assert.deepEqual(live.limitVariants(lines, 99e9).filter((l) => l.endsWith('.m3u8')).length, 3);
});

// a small web server that plays the part of a TV station and a playlist host
function station() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, referer: req.headers.referer || '', ua: req.headers['user-agent'] || '' });
    const send = (code, type, body) => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
    if (req.url === '/list.m3u') {
      const base = `http://127.0.0.1:${srv.address().port}`;
      return send(200, 'audio/x-mpegurl', `#EXTM3U\n#EXTINF:-1 group-title="Test",Local One\n${base}/one/master.m3u8\n#EXTINF:-1,Needs Referrer\n#EXTVLCOPT:http-referrer=https://ref.example/\n${base}/ref/index.m3u8\n#EXTINF:-1,Dead One\n${base}/dead/index.m3u8\n`);
    }
    if (req.url === '/one/master.m3u8') return send(200, 'application/vnd.apple.mpegurl', '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nlow/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=9000000\nhigh/index.m3u8\n');
    if (req.url === '/one/low/index.m3u8') return send(200, 'application/x-mpegURL', '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:4,\nseg1.ts\n#EXTINF:4,\n/abs/seg2.ts\n#EXTINF:4,\nhttp://127.0.0.1:1/private.ts\n');
    if (req.url === '/one/low/key.bin') return send(200, 'application/octet-stream', Buffer.from('0123456789abcdef'));
    if (req.url === '/one/low/seg1.ts') return send(200, 'video/mp2t', Buffer.alloc(5000, 7));
    if (req.url === '/abs/seg2.ts') return send(200, 'video/mp2t', Buffer.alloc(3000, 9));
    if (req.url === '/redir/index.m3u8') { res.writeHead(302, { Location: '/one/low/index.m3u8' }); return res.end(); }
    if (req.url === '/ref/index.m3u8') return req.headers.referer === 'https://ref.example/' ? send(200, 'application/vnd.apple.mpegurl', '#EXTM3U\n#EXTINF:4,\nseg.ts\n') : send(403, 'text/plain', 'no');
    if (req.url === '/dead/index.m3u8') return send(404, 'text/plain', 'gone');
    if (req.url === '/html') return send(200, 'text/html', '<html>hello</html>');
    send(404, 'text/plain', 'no');
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, seen, port: srv.address().port, base: `http://127.0.0.1:${srv.address().port}` })));
}
// the part of an Express response that the proxy uses
function fakeRes() {
  const chunks = []; const h = {};
  let resolve; const done = new Promise((r) => { resolve = r; });
  const res = {
    statusCode: 200, headersSent: false, listeners: {},
    status(c) { this.statusCode = c; return this; }, type(t) { h['content-type'] = t; return this; },
    set(k, v) { if (typeof k === 'object') for (const x in k) h[x.toLowerCase()] = String(k[x]); else h[k.toLowerCase()] = String(v); return this; },
    write(c) { this.headersSent = true; chunks.push(Buffer.from(c)); return true; },
    send(t) { this.headersSent = true; chunks.push(Buffer.from(String(t))); resolve(); return this; },
    end(c) { this.headersSent = true; if (c) chunks.push(Buffer.from(c)); resolve(); },
    destroy() { resolve(); },
    on(ev, fn) { this.listeners[ev] = fn; return this; }, once() { return this; },
    get body() { return Buffer.concat(chunks); }, get text() { return Buffer.concat(chunks).toString('utf8'); }, headers: h, done,
  };
  return res;
}
function setup(extra = {}) {
  const config = { livetv: {}, categories: [{ id: 'livetv', name: 'Live TV', type: 'livetv' }] };
  const dir = tmp();
  const lt = live.createLiveTv({ getConfig: () => config, saveConfig() {}, dataDir: dir, log: quiet, allowPrivateHosts: true, ...extra });
  return { lt, config, dir };
}
const fetchProxy = async (lt, ch, tok, opts) => { const r = fakeRes(); await lt.proxy(r, ch, tok, opts); await Promise.race([r.done, new Promise((x) => setTimeout(x, 3000))]); return r; };

test('a playlist address is read, kept on disk and shows up as channels', async () => {
  const st = await station();
  const { lt, dir } = setup();
  try {
    assert.equal(lt.addPlaylist({ cat: 'livetv', url: 'ftp://nope' }).ok, false);
    assert.equal(lt.addPlaylist({ cat: 'livetv', url: st.base + '/list.m3u' }).ok, true);
    await lt.refreshDue();
    const list = lt.channels('livetv');
    assert.deepEqual(list.map((c) => c.name).sort(), ['Dead One', 'Local One', 'Needs Referrer']);
    assert.equal(lt.count('livetv'), 3);
    const local = list.find((c) => c.name === 'Local One');
    assert.equal(local.group, 'Test');
    assert.equal(local.direct, false, 'plain http cannot be played straight from an https page');
    assert.equal(lt.addPlaylist({ cat: 'livetv', url: st.base + '/list.m3u' }).already, true, 'the same playlist twice is one playlist');
    lt.flush();
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'livetv-index.json'), 'utf8'));
    assert.equal(Object.keys(saved.lists).length, 1);
    // a new instance reads the same file
    const again = live.createLiveTv({ getConfig: () => ({ livetv: { playlists: lt.adminState().lists.map((l) => ({ id: l.id, cat: 'livetv', url: st.base + '/list.m3u' })) } }), saveConfig() {}, dataDir: dir, log: quiet });
    assert.equal(again.count('livetv'), 3);
    // not a playlist
    assert.equal(lt.addPlaylist({ cat: 'livetv', url: st.base + '/html' }).ok, true);
    await lt.refreshDue();
    assert.match(lt.adminState().lists.find((l) => l.url.endsWith('/html')).error, /not an M3U/);
  } finally { lt.stop(); st.srv.close(); }
});

test('favorites and what players report', async () => {
  const st = await station();
  const { lt } = setup();
  try {
    lt.addPlaylist({ cat: 'livetv', url: st.base + '/list.m3u' }); await lt.refreshDue();
    const one = lt.channels('livetv').find((c) => c.name === 'Local One');
    assert.deepEqual(lt.toggleFavorite(one.id), { fav: true });
    assert.equal(lt.channels('livetv').find((c) => c.id === one.id).fav, true);
    assert.deepEqual(lt.toggleFavorite(one.id), { fav: false });
    assert.equal(lt.toggleFavorite('ch-0000000000000000'), null);
    assert.equal(lt.report(one.id, 'fail'), true);
    assert.equal(lt.channels('livetv').find((c) => c.id === one.id).health, 'dead');
    assert.equal(lt.report(one.id, 'ok'), true);
    assert.equal(lt.channels('livetv').find((c) => c.id === one.id).health, 'ok');
    assert.equal(lt.report(one.id, 'maybe'), false);
    assert.equal(lt.report('nonsense', 'ok'), false);
  } finally { lt.stop(); st.srv.close(); }
});

test('"check which channels work" marks channels and can be run again', async () => {
  const st = await station();
  const { lt } = setup();
  try {
    lt.addPlaylist({ cat: 'livetv', url: st.base + '/list.m3u' }); await lt.refreshDue();
    const job = lt.check('livetv'); await job.promise;
    const by = Object.fromEntries(lt.channels('livetv').map((c) => [c.name, c.health]));
    assert.deepEqual(by, { 'Local One': 'ok', 'Needs Referrer': 'ok', 'Dead One': 'dead' }, 'the referrer from the playlist is sent');
    assert.deepEqual(lt.checkStatus(), { cat: 'livetv', done: 3, total: 3, running: false, ok: 2, dead: 1 });
    const before = st.seen.length;
    await lt.check('livetv').promise;
    assert.equal(st.seen.length, before, 'fresh results are not checked again');
  } finally { lt.stop(); st.srv.close(); }
});

test('the proxy: playlists point back to this server, keys and pieces pass, the limit leaves out big variants', async () => {
  const st = await station();
  const { lt } = setup();
  try {
    lt.addPlaylist({ cat: 'livetv', url: st.base + '/list.m3u' }); await lt.refreshDue();
    const ch = lt.channelById(lt.channels('livetv').find((c) => c.name === 'Local One').id);
    const master = await fetchProxy(lt, ch, '', { capBps: 1_000_000 });
    assert.equal(master.statusCode, 200);
    assert.match(master.headers['content-type'], /mpegurl/);
    assert.equal((master.text.match(/#EXT-X-STREAM-INF/g) || []).length, 1, 'only the variant under the limit');
    assert.equal(master.text.includes('127.0.0.1'), false, 'the real address is never handed out');
    const lowTok = /^p\/([0-9a-f]{16})$/m.exec(master.text)[1];
    assert.ok(lowTok, 'the channel playlist points into the folder p/, relative');
    const media = await fetchProxy(lt, ch, lowTok);
    assert.equal(media.statusCode, 200);
    const toks = [...media.text.matchAll(/(?:^|URI=")([0-9a-f]{16})(?=$|")/gm)].map((m) => m[1]);
    assert.equal(toks.length, 4, 'key, two relative/absolute pieces and a third address; relative to the folder they are in');
    assert.match(media.text, /URI="[0-9a-f]{16}"/, 'the key address is rewritten too');
    assert.equal(media.text.includes('/api/'), false, 'no absolute path: it must work under /p2p/ in the browser as well');
    const key = await fetchProxy(lt, ch, toks[0]); assert.equal(key.body.toString(), '0123456789abcdef');
    const s1 = await fetchProxy(lt, ch, toks[1]); assert.equal(s1.body.length, 5000); assert.equal(s1.headers['content-type'], 'video/mp2t');
    const s2 = await fetchProxy(lt, ch, toks[2]); assert.equal(s2.body.length, 3000);
    // an address that is not in a playlist of this channel cannot be asked for
    assert.equal((await fetchProxy(lt, ch, '0123456789abcdef')).statusCode, 404);
    const other = lt.channelById(lt.channels('livetv').find((c) => c.name === 'Dead One').id);
    assert.equal((await fetchProxy(lt, other, toks[1])).statusCode, 404, 'a token belongs to its channel');
    // without a limit both variants stay
    const open = await fetchProxy(lt, ch, '', {});
    assert.equal((open.text.match(/#EXT-X-STREAM-INF/g) || []).length, 2);
  } finally { lt.stop(); st.srv.close(); }
});

test('the proxy sends the referrer and user-agent from the playlist, follows redirects and fails cleanly', async () => {
  const st = await station();
  const { lt } = setup();
  try {
    lt.addPlaylist({ cat: 'livetv', url: st.base + '/list.m3u' }); await lt.refreshDue();
    const ref = lt.channelById(lt.channels('livetv').find((c) => c.name === 'Needs Referrer').id);
    const r = await fetchProxy(lt, ref, ''); assert.equal(r.statusCode, 200);
    assert.equal(st.seen.filter((s) => s.url === '/ref/index.m3u8').pop().referer, 'https://ref.example/');
    const dead = lt.channelById(lt.channels('livetv').find((c) => c.name === 'Dead One').id);
    const d = await fetchProxy(lt, dead, ''); assert.equal(d.statusCode, 502);
    // a channel whose address redirects
    const { lt: lt2 } = setup();
    lt2.addPlaylist({ cat: 'livetv', url: st.base + '/list.m3u' });
    const hit = live.parseM3u(`#EXTM3U\n#EXTINF:-1,R\n${st.base}/redir/index.m3u8\n`)[0];
    const rr = await fetchProxy(lt, hit, ''); assert.equal(rr.statusCode, 200); assert.match(rr.text, /#EXTM3U/);
    lt2.stop();
  } finally { lt.stop(); st.srv.close(); }
});

test('by default nothing inside this network can be fetched through the proxy', async () => {
  const st = await station();
  const { lt } = setup({ allowPrivateHosts: false });
  try {
    const hit = live.parseM3u(`#EXTM3U\n#EXTINF:-1,Local\n${st.base}/one/low/index.m3u8\n`)[0];
    const r = await fetchProxy(lt, hit, '');
    assert.equal(r.statusCode, 502);
    assert.equal(st.seen.length, 0, 'no request reached the local server');
    await assert.rejects(live.httpGet('http://localhost:' + st.port + '/'), /not allowed/);
    await assert.rejects(live.httpGet('http://[::1]:80/'), /not allowed/);
  } finally { lt.stop(); st.srv.close(); }
});

// the ready-made lists (testing only)
function fakeExamples(base) { return { COUNTRIES: ['se', 'no', 'dk'], playlistUrl: (c) => `${base}/${c}.m3u`, codeOfUrl: () => '' }; }
test('country lists: only the ticked countries are added, unticking removes them, no "all"', async () => {
  const st = await station();
  const { lt, config } = setup({ examples: fakeExamples(st.base) });
  try {
    assert.deepEqual(lt.adminState().countries, ['se', 'no', 'dk']);
    assert.equal(lt.adminState().storeBuild, false);
    assert.deepEqual(lt.setCountries('livetv', ['se', 'no', 'xx', 'ALL']).countries, ['se', 'no'], 'unknown codes and "all" are ignored');
    assert.equal(config.livetv.playlists.length, 2);
    assert.deepEqual(lt.setCountries('livetv', ['no']).countries, ['no']);
    assert.equal(config.livetv.playlists.length, 1);
    assert.equal(config.livetv.playlists[0].country, 'no');
    assert.deepEqual(lt.setCountries('livetv', []).countries, []);
    assert.equal(config.livetv.playlists.length, 0);
    assert.equal(lt.setCountries('livetv', 'se,no').countries.length, 0, 'a string is not a list');
  } finally { lt.stop(); st.srv.close(); }
});

test('the store version has no ready-made lists and says nothing about them', () => {
  const { lt } = setup({ storeBuild: true, examples: fakeExamples('https://iptv-org.github.io/iptv/countries') });
  const st = lt.adminState();
  assert.equal(st.storeBuild, true);
  assert.deepEqual(st.countries, []);
  assert.equal(lt.setCountries('livetv', ['se']).ok, false);
  assert.equal(JSON.stringify(st).includes('iptv'), false);
  // even when a list is there, its address is not given for a country list; a playlist the owner typed in is theirs
  lt.addPlaylist({ cat: 'livetv', url: 'https://example.com/mine.m3u' });
  assert.equal(lt.adminState().lists[0].url, 'https://example.com/mine.m3u');
  lt.stop();
});

test('with the store flag on, the module does not load the examples at all', () => {
  const src = fs.readFileSync(path.join(__dirname, '../server/livetv.cjs'), 'utf8');
  assert.match(src, /if \(!storeBuild\) \{ try \{ ex = require\('\.\/livetv-examples\.cjs'\)/);
  assert.equal(/iptv-org/.test(src.replace(/\/\/.*$/gm, '')), false, 'no address of the lists in code that is always loaded');
  const page = fs.readFileSync(path.join(__dirname, '../server/strom-server.cjs'), 'utf8');
  assert.equal(/iptv/i.test(page), false, 'nothing about the lists in the server or the settings page');
  const ex = require('../server/livetv-examples.cjs');
  assert.equal(ex.COUNTRIES.length > 150, true);
  assert.equal(ex.playlistUrl('SE'), 'https://iptv-org.github.io/iptv/countries/se.m3u');
  assert.equal(ex.codeOfUrl('https://iptv-org.github.io/iptv/countries/se.m3u'), 'se');
  assert.equal(ex.codeOfUrl('https://evil.example/iptv/countries/se.m3u'), '');
});

test('friends get nothing of Live TV, web browsers may use the channels through the tunnel, nobody the settings', () => {
  const f = share.friendAccess({ allowedCats: () => ['movies'], titleIds: () => new Set(), sessionPeer: () => '' });
  const id = 'ch-' + 'a'.repeat(16);
  for (const p of ['/api/livetv/libraries', '/api/livetv/channels?cat=livetv', `/api/livetv/proxy/${id}/index.m3u8`, `/api/livetv/proxy/${id}/p/${'b'.repeat(16)}`]) assert.equal(f.filter('SC-0000000A', p), false, p);
  for (const p of ['/api/livetv/libraries', '/api/livetv/channels?cat=livetv', `/api/livetv/proxy/${id}/index.m3u8`, `/api/livetv/proxy/${id}/p/${'b'.repeat(16)}`]) assert.equal(tunnel.isAllowed(p, 'GET'), true, p);
  assert.equal(tunnel.isAllowed(`/api/livetv/favorite/${id}`, 'POST'), true);
  assert.equal(tunnel.isAllowed(`/api/livetv/seen/${id}/ok`, 'POST'), true);
  for (const p of ['/api/livetv/admin', '/api/livetv/admin/countries', '/api/livetv/proxy/ch-zz/index.m3u8', `/api/livetv/proxy/${id}/p/../../x`, '/api/livetv/channels?cat=../x']) assert.equal(tunnel.isAllowed(p, 'GET'), false, p);
  for (const p of ['/api/livetv/admin/countries', '/api/livetv/admin/playlist', '/api/livetv/admin/check', '/api/livetv/admin/enable']) assert.equal(tunnel.isAllowed(p, 'POST'), false, p);
});

test('a Live TV tab is its own category type, left out of the TV apps until they learn it', () => {
  const cats = categories.getCategories({ categories: [{ id: 'livetv', name: 'Live TV', type: 'livetv' }] });
  assert.equal(cats.find((c) => c.id === 'livetv').type, 'livetv');
  const src = fs.readFileSync(path.join(__dirname, '../server/tv-api.cjs'), 'utf8');
  assert.match(src, /c\.type !== 'music' && c\.type !== 'livetv'/);
});

const iptvTestDir = process.env.STROM_IPTV_TEST_DIR;
const iptvTestCountries = ['se', 'no', 'us', 'uk', 'de'];

test('the real country lists parse (when local fixtures are available)', {
  skip: (!iptvTestDir || !iptvTestCountries.every(
    c => fs.existsSync(path.join(iptvTestDir, `${c}.m3u`))
  )) && 'no local copy of the lists'
}, () => {
  let total = 0;
  for (const c of iptvTestCountries) {
    const ch = live.parseM3u(
      fs.readFileSync(path.join(iptvTestDir, `${c}.m3u`), 'utf8')
    );
    assert.ok(ch.length > 5, c);
    for (const x of ch) {
      assert.ok(x.name && /^https?:/.test(x.url), x.name);
      assert.ok(!/[<>]/.test(x.name));
    }
    total += ch.length;
  }
  assert.ok(total > 500);
});

test('the apps ask for Live TV tabs with ?live=1 only; older apps never see them', () => {
  const src = fs.readFileSync(path.join(__dirname, '../server/tv-api.cjs'), 'utf8');
  assert.match(src, /req\.query\.live === '1' && ctx\.liveTabs/);
  const srv = fs.readFileSync(path.join(__dirname, '../server/strom-server.cjs'), 'utf8');
  assert.match(srv, /liveTabs: \(\) => liveCats\(\)\.filter\(\(c\) => livetv\.count\(c\.id\) > 0\)/, 'a Live TV tab shows only when it has channels');
});

test('the TV apps get a relay address that does not end in .m3u8 (for channels that are not HLS)', () => {
  const srv = fs.readFileSync(path.join(__dirname, '../server/strom-server.cjs'), 'utf8');
  assert.match(srv, /app\.get\('\/api\/livetv\/proxy\/:id\/stream', liveProxy\)/);
});

test('IPTV proxy rejects private IPv6 aliases and keeps public mapped addresses usable', async () => {
  for (const ip of ['0:0:0:0:0:0:0:1', '::ffff:7f00:1', '0:0:0:0:0:ffff:c0a8:101', '::ffff:a00:1', '::ffff:169.254.1.1', '::127.0.0.1', '64:ff9b::a00:1', '2002:c0a8:101::1', 'fe80::1%1']) {
    assert.equal(live.isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['::ffff:808:808', '::ffff:8.8.8.8', '2606:4700::1111']) {
    assert.equal(live.isPrivateAddress(ip), false, ip);
  }
  // No network access: the proxy must reject the normalized literal before trying a connection.
  await assert.rejects(live.httpGet('http://[::ffff:127.0.0.1]:1/'), /address not allowed/);
});
