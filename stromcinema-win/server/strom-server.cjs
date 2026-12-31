// Strøm server (slim): serves your movie files and the TV/desktop app's API. No torrents.
// Run it on its own:   node strom-server.cjs
// Or start it from another program (the desktop app):   require('./strom-server.cjs').start({ dataDir, webDir })
// Settings live in strom-config.json inside dataDir (an existing plexus-config.json is picked up automatically).
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const os = require('os');
const path = require('path');
const axios = require('axios');
const categories = require('./categories.cjs');
const access = require('./access.cjs');
const cloudMod = require('./cloud.cjs');
const welcome = require('./welcome.cjs');
const p2pMod = require('./p2p.cjs');
const tunnel = require('./p2p-tunnel.cjs');
const webDevicesMod = require('./web-devices.cjs');
const sharesMod = require('./shares.cjs');
const shareCatalog = require('./share-catalog.cjs');
const musicMod = require('./music.cjs');
const storageMod = require('./storage.cjs');
const livetvMod = require('./livetv.cjs');
const activityMod = require('./activity.cjs');
const uploadMod = require('./upload-limit.cjs');
const streamQuality = require('./stream-quality.cjs');
const upnpMod = require('./upnp.cjs');

const MIME = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.avi': 'video/x-msvideo', '.mov': 'video/quicktime', '.ts': 'video/mp2t' };
const norm = (p) => path.resolve(p).toLowerCase();

function start(opts = {}) {
  const dataDir = opts.dataDir || __dirname;
  const wantedPort = opts.port !== undefined ? opts.port : (Number(process.env.PORT) || 5000);
  fs.mkdirSync(dataDir, { recursive: true });
  const newFile = path.join(dataDir, 'strom-config.json');
  const oldFile = path.join(dataDir, 'plexus-config.json');
  const CONFIG_FILE = fs.existsSync(newFile) || !fs.existsSync(oldFile) ? newFile : oldFile;

  function loadConfig() {
    try { if (fs.existsSync(CONFIG_FILE)) return cloudMod.initialConfig(JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))); }
    catch (e) { console.warn('[Strøm] Could not read', path.basename(CONFIG_FILE), '-', e.message); }
    return cloudMod.initialConfig();
  }
  const config = loadConfig();
  const saveConfig = () => { try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8'); } catch (e) { console.warn('[Strøm] Could not save config:', e.message); } };
  // every media folder gets a stable id (used by Share Your Library; folder paths never leave this PC)
  if (categories.ensureFolderIds(config)) saveConfig();
  console.log(`[Strøm] Settings file: ${CONFIG_FILE}`);
  // temporary files: the folder chosen under Settings → Storage, or next to the data (storage.cjs)
  const temp = storageMod.resolveTempDir(config, dataDir);
  if (temp.custom) console.log(`[Strøm] Temporary files: ${temp.dir}`);
  // the folder was changed last time: what is left in the old one is removed (once, quietly)
  if (config.tempFolderOld && path.resolve(config.tempFolderOld) !== path.resolve(temp.dir)) {
    const old = config.tempFolderOld;
    storageMod.clearTemp(old).then((r) => console.log(`[Strøm] Old temporary files removed from ${old} (${Math.round(r.freed / 1048576)} MB)`)).catch(() => {});
  }
  if (config.tempFolderOld) { delete config.tempFolderOld; saveConfig(); }

  const app = express();
  let port = wantedPort;
  app.disable('x-powered-by');
  app.use(access.homeNetworkOnly());
  // the Origin check above already refused web pages; allowed callers get their origin echoed back
  app.use(cors({ origin: true, exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'], allowedHeaders: ['Range', 'Content-Type'] }));
  app.use(express.json({ limit: '1mb' }));

  // the open-source components that come with Strøm (the same text as licenses\README.txt in the Store package)
  app.get('/licenses', (req, res) => {
    const text = require('./licenses.cjs').LICENSE_README;
    res.type('html').send('<!doctype html><meta charset="utf-8"><title>Strøm – open-source licences</title><meta name="viewport" content="width=device-width,initial-scale=1"><body style="background:#0f0b1d;color:#e8e3ff;font:15px/1.55 system-ui,sans-serif;margin:0;padding:28px"><pre style="white-space:pre-wrap;font:13px/1.6 ui-monospace,Consolas,monospace;max-width:900px">' + text.replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</pre></body>');
  });
  app.get('/api/ping', (req, res) => res.json({ service: 'strom', port, version: require('./app-version.cjs').APP_VERSION }));

  const folders = () => (config.libraryPaths || []).map((e) => (typeof e === 'string' ? { path: e, category: 'Movies' } : e)).filter((e) => e && e.path);
  const categoryList = () => categories.getCategories(config);

  // ---- streaming (HTTP Range, so the player can seek). Films are asked for by id; the file path never leaves this PC. ----
  let fileById = () => null; // set when the TV API is mounted below
  function insideLibrary(file) {
    const f = norm(file);
    return folders().some((e) => { const r = norm(e.path); return f === r || f.startsWith(r.endsWith(path.sep) ? r : r + path.sep); });
  }
  function handleStream(req, res, sendBody) {
    const file = fileById(String(req.params.id || ''));
    if (!file || !insideLibrary(file) || !fs.existsSync(file)) return res.status(404).send('Not found');
    // a film sent unchanged to Strøm Web counts against the limits too (Settings → Watching)
    const away = awayOf(req);
    if (away) {
      const a = activity.admit(away, String(req.params.id), { kind: 'direct', title: tvApi ? tvApi.titleOf(String(req.params.id)) : '', ownerName: cloudMod.cleanName(config.installName) });
      if (!a.ok) return res.status(429).type('text/plain').send(a.error);
      for (const r of a.replaced) if (r.sessionId && tvApi) tvApi.stopLive(r.sessionId, 'the same browser started another film');
    }
    let size; try { size = fs.statSync(file).size; } catch { return res.status(500).send('Stat failed'); }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    let begin = 0, end = size - 1, status = 200;
    if (req.headers.range) {
      const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range);
      if (m) {
        if (m[1] !== '') { begin = parseInt(m[1], 10); end = m[2] !== '' ? Math.min(parseInt(m[2], 10), size - 1) : size - 1; }
        else if (m[2] !== '') { begin = Math.max(0, size - parseInt(m[2], 10)); }
        if (!(begin >= 0 && begin < size && begin <= end)) return res.status(416).set('Content-Range', `bytes */${size}`).end();
        status = 206;
      }
    }
    const headers = { 'Content-Length': end - begin + 1, 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
    if (status === 206) headers['Content-Range'] = `bytes ${begin}-${end}/${size}`;
    res.writeHead(status, headers);
    if (!sendBody || size === 0) return res.end();
    const rs = fs.createReadStream(file, { start: begin, end });
    rs.on('error', () => res.end());
    req.on('close', () => rs.destroy());
    rs.pipe(res);
  }
  app.get('/api/stream/:id', (req, res) => handleStream(req, res, true));
  app.head('/api/stream/:id', (req, res) => handleStream(req, res, false));

  // ---- the app's API (library, covers, progress, shelf settings) ----
  // ---- Strøm cloud identity (Share Your Library). Does nothing until a cloud address is set on the setup page. ----
  const cloud = cloudMod.createCloud({ getConfig: () => config, dataDir, protect: opts.protect, unprotect: opts.unprotect, fetchImpl: opts.cloudFetch });
  // ---- direct connections to friends' Strøm servers (P2P). Strøm cloud is only used for the handshake. ----
  // Strøm Web: browsers the owner has approved (opts.notify shows a Windows notification in the desktop app)
  // push notifications to the owner's phone (web-push.cjs): straight from this PC, never through Strøm cloud
  const webPush = require('./web-push.cjs');
  let vapid = null;
  const getVapid = () => vapid || (vapid = webPush.loadVapid(dataDir));
  const pushFetch = opts.pushFetch || ((...a) => fetch(...a));
  async function pushToPhones(message, topic, only = '') {
    const results = [];
    for (const t of webDevices.pushTargets()) {
      if (only && t.id !== only) continue;
      const r = await webPush.send(t.sub, message, getVapid(), { fetchImpl: pushFetch, topic });
      if (r === 'gone') webDevices.setPush(t.id, null);   // the phone threw the subscription away
      console.log(`[Strøm Web] notification to "${t.name}": ${r}`);
      results.push(r);
    }
    return results;
  }
  const webDevices = webDevicesMod.createWebDevices({ getConfig: () => config, saveConfig, notify: opts.notify,
    onNewRequest: ({ name, code }) => { pushToPhones({ title: 'Someone wants to connect', body: `${name} wants to use your Strøm library. Code ${code}. Tap to answer.`, url: '/app/?approve=1', tag: 'strom-pair' }, 'strom-pair').catch(() => {}); } });
  // the router: open Strøm's fixed UDP ports automatically (UPnP), so phones and friends on other networks can connect
  const upnp = opts.upnp || upnpMod.createUpnp();
  // Serialize changes so disabling forwarding during an in-flight mapping cannot leave it open.
  let portSync = Promise.resolve(), portsStopping = false;
  const syncPorts = () => {
    portSync = portSync.catch(() => {}).then(async () => {
      await upnp.close();
      if (portsStopping || config.upnp !== true || !cloudMod.cleanCloudUrl(config.cloudUrl)) return;
      const { begin, end } = p2pMod.portRange(config);
      await upnp.open(Array.from({ length: end - begin + 1 }, (_, i) => begin + i), 'Strøm direct connections');
    });
    return portSync;
  };
  // Share Your Library: friends' libraries this server has added, and who may see ours (asked and answered through the cloud)
  const shares = sharesMod.createShares({
    // music is never shared with friends (private copies of CDs are for this home), so it is not offered as a category
    // friends' requests are told to the phone too; they are answered on this PC (the owner picks the categories there)
    getConfig: () => config, saveConfig, categories: () => categoryList().filter((c) => c.type !== 'music' && c.type !== 'livetv'),
    notify: (title, body) => {
      try { if (opts.notify) opts.notify(title, body); } catch { /* no notifications */ }
      pushToPhones({ title, body: String(body).replace(/Open Strøm settings → Sharing to approve or deny\./, 'Open Strøm on your PC to answer.'), url: '/app/', tag: 'strom-share' }, 'strom-share').catch(() => {});
    },
    myId: () => cloud.status().id || '', myName: () => cloudMod.cleanName(config.installName),
    send: (to, payload) => p2p.send(to, payload),
  });
  let tvApi = null;   // set below, once the app's API is mounted
  // what each friend may see: built from our own lists, kept for 30 s (pictures are checked against it on every request)
  const friendCatalogs = new Map();   // installation ID -> { at, catalog, ids }
  function friendCatalog(id) {
    const allowed = shares.allowedCats(id);
    if (!allowed.length || !tvApi) return null;
    const key = allowed.join(',');
    const hit = friendCatalogs.get(id);
    if (hit && hit.key === key && Date.now() - hit.at < 30_000) return hit;
    const built = shareCatalog.buildCatalog({ name: cloudMod.cleanName(config.installName), cats: categoryList().filter((c) => c.type !== 'music' && c.type !== 'livetv'), allowed, library: tvApi.library, shows: tvApi.shows, deliveryOf: (mid) => tvApi.deliveryOf(mid, 'friend') });
    const entry = { at: Date.now(), key, ...built };
    friendCatalogs.set(id, entry);
    return entry;
  }
  const shareAccess = shareCatalog.friendAccess({
    allowedCats: (id) => shares.allowedCats(id),
    titleIds: (id) => { const c = friendCatalog(id); return c ? c.ids : null; },
    sessionPeer: (sid) => (tvApi ? tvApi.sessionPeer(sid) : ''),
  });

  /**
   * Who asks from outside the home, through the direct connection: { kind: 'friend' | 'web', id, name } or null (the home
   * network, this PC). Only trusted from 127.0.0.1, where the tunnel sets X-Strom-Peer itself.
   */
  const awayOf = (req) => {
    if (!/^(::ffff:)?127\.0\.0\.1$|^::1$/.test(String((req.socket && req.socket.remoteAddress) || ''))) return null;
    const p = String(req.get('X-Strom-Peer') || '');
    if (/^SC-[0-9A-F]{8}$/.test(p) && shares.allowedCats(p).length) return { kind: 'friend', id: p, name: (shares.people().find((x) => x.id === p) || {}).name || p };
    const w = /^WEB-([\w-]{4,64})$/.exec(p);
    if (w && webDevices.isApproved(w[1])) return { kind: 'web', id: w[1], name: (webDevices.list().approved.find((d) => d.id === w[1]) || {}).name || 'Strøm Web' };
    return null;
  };
  // who is watching from outside, and the limits for it (your own home is never counted)
  const activity = activityMod.createActivity({
    limits: () => ({ away: config.limitAway, perFriend: config.limitPerFriend }),
    isLive: (sid) => !tvApi || tvApi.isLive(sid),
  });
  // the upload limit for everything sent outside (Settings → Watching): fair turns, and a smaller picture when shared
  const upload = uploadMod.createUploadLimit({ getMbps: () => config.uploadLimitMbps || 0 });
  /** this viewer's share of the upload limit in bit/s (0 = no limit): the limit, minus a margin, split between everyone watching */
  const awayCapBps = (req) => {
    const mb = Number(config.uploadLimitMbps) || 0;
    const who = mb > 0 ? awayOf(req) : null;
    if (!who) return 0;
    const others = activity.list().filter((p) => !(p.who.kind === who.kind && p.who.id === who.id)).length;
    return Math.round((mb * 1e6 * 0.85) / (others + 1));
  };
  /** the friend whose server sent this request through the direct connection ('' for everyone else) */
  const friendOf = (req) => {
    if (!/^(::ffff:)?127\.0\.0\.1$|^::1$/.test(String((req.socket && req.socket.remoteAddress) || ''))) return '';
    const id = String(req.get('X-Strom-Peer') || '').toUpperCase();
    return /^SC-[0-9A-F]{8}$/.test(id) && shares.allowedCats(id).length ? id : '';
  };
  const p2p = p2pMod.createP2P({ getConfig: () => config, cloud, getPort: () => port, ndc: opts.ndc, WebSocketImpl: opts.WebSocketImpl, onPairRequest: webDevices.onPairRequest, externalIp: () => upnp.externalIp(),
    onShareMessage: shares.onMessage, onUndelivered: shares.onUndelivered, onReady: shares.onReady, shareAccess, pace: (n) => upload.take(n),
    webAuth: { verify: webDevices.verifyOffer, touch: webDevices.touch, isApproved: webDevices.isApproved } });
  const syncCloud = () => { p2p.invalidateCloud(); syncPorts().catch(() => {}); return cloud.reconfigure().then(() => p2p.reconfigure()); };

  // A friend's library, posters and films, fetched over the direct connection. TV apps and mpv on this home network use
  // these addresses like any other: /api/remote/<friend's installation ID>/api/…
  // Starting, seeking and stopping a live playback on the friend's server use POST and DELETE.
  app.all(/^\/api\/remote\/(SC-[0-9A-Fa-f]{8})(\/api\/.*)$/, async (req, res) => {
    const owner = req.params[0].toUpperCase();
    const q = req.originalUrl.indexOf('?');
    const remotePath = req.params[1] + (q >= 0 ? req.originalUrl.slice(q) : '');
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    if (!tunnel.isAllowed(remotePath, method)) return res.status(404).json({ error: 'unknown address' });
    let r;
    try { r = await p2p.fetchRemote(owner, remotePath, req.headers.range, method === 'GET' ? {} : { method, body: req.body && Object.keys(req.body).length ? req.body : undefined }); }
    catch (e) { return res.status(502).json({ error: e.message }); }
    const type = String(r.headers['content-type'] || '');
    if (/json/.test(type)) {
      const parts = [];
      try { for await (const c of r.body) parts.push(c); res.status(r.status).json(tunnel.rewriteAddresses(JSON.parse(Buffer.concat(parts).toString('utf8')), owner)); }
      catch (e) { res.status(502).json({ error: 'Bad answer from the other Strøm server.' }); }
      return;
    }
    res.status(r.status);
    for (const [k, v] of Object.entries(r.headers)) res.setHeader(k, v);
    if (req.method === 'HEAD') { r.body.destroy(); return res.end(); }
    req.on('close', () => r.body.destroy());
    r.body.on('error', () => res.destroy());
    r.body.pipe(res);
  });

  tvApi = require('./tv-api.cjs')(app, {
    getConfig: () => config, saveConfig, baseDir: dataDir, tempDir: temp.dir, axios, thisPcOnly: access.thisPcOnly(),
    // shared movie info: the Strøm cloud's TMDB key, for a server registered there
    tmdbCloud: () => { const url = cloudMod.cleanCloudUrl(config.cloudUrl), headers = cloud.authHeaders(); return url && headers ? { url, headers } : null; },
    // friends' libraries that are shared with us, as tabs (content: /api/tv/share/<ID>)
    friendOf, awayOf, activity, awayCapBps, ownerName: () => cloudMod.cleanName(config.installName),
    liveTabs: () => liveCats().filter((c) => livetv.count(c.id) > 0).map((c) => ({ id: c.id, name: c.name, type: 'livetv', folders: 0, channels: livetv.count(c.id) })),
    shareTabs: () => shares.libraries().filter((l) => l.state === 'approved').map((l) => ({ id: `share:${l.id}`, name: l.name, type: 'share', share: l.id, folders: 0 })),
  });
  fileById = tvApi.fileById;

  // music: albums from folders of the type "music" (home network and the owner's own Strøm Web browsers)
  const music = musicMod.createMusic({
    getConfig: () => config, baseDir: dataDir, tempDir: temp.dir, findFfmpeg: tvApi.findFfmpeg, axios,
    categories: () => categoryList(),
    foldersOf: (catId) => (Array.isArray(config.libraryPaths) ? config.libraryPaths : [])
      .filter((e) => e && typeof e === 'object' && categories.folderCat(e, categoryList()) === catId).map((e) => e.path),
  });
  music.mount(app);

  // ---- setup page: only on this PC (Strøm's settings window, http://localhost:<port>/setup) ----
  const pcOnly = access.thisPcOnly();

  // ---- Live TV: channels from M3U playlists the owner adds (livetv.cjs). Never shared with friends (the friend whitelist has no such path). ----
  const livetv = livetvMod.createLiveTv({ getConfig: () => config, saveConfig, dataDir, log: console, allowPrivateHosts: !!opts.livetvAllowPrivate });
  livetv.start();
  const liveCats = () => categoryList().filter((c) => c.type === 'livetv');
  const liveCat = (id) => liveCats().find((c) => c.id === String(id || ''));
  app.get('/api/livetv/libraries', (req, res) => res.json({ libraries: liveCats().map((c) => ({ id: c.id, name: c.name, channels: livetv.count(c.id) })), reading: livetv.reading() }));
  app.get('/api/livetv/channels', (req, res) => {
    const c = liveCat(req.query.cat);
    if (!c) return res.status(404).json({ error: 'No such Live TV tab' });
    const away = !!awayOf(req);
    let list = livetv.channels(c.id);
    if (livetv.hideDead()) list = list.filter((x) => x.health !== 'dead');
    // away, the address of the source is only given for channels the browser may fetch itself; the rest go through the proxy
    res.json({ name: c.name, reading: livetv.reading(), channels: list.map((x) => { const o = { ...x }; if (away && !x.direct) { delete o.url; delete o.referrer; delete o.userAgent; } return o; }) });
  });
  app.post('/api/livetv/favorite/:id', (req, res) => { const r = livetv.toggleFavorite(String(req.params.id)); if (r) res.json(r); else res.status(404).json({ error: 'No such channel' }); });
  app.post('/api/livetv/seen/:id/:result', (req, res) => res.json({ ok: livetv.report(String(req.params.id), String(req.params.result)) }));
  const liveProxy = (req, res) => {
    const ch = livetv.channelById(req.params.id);
    if (!ch) return res.status(404).type('text/plain').send('Not found');
    const tok = req.params.tok === undefined ? '' : String(req.params.tok);
    if (tok && !/^[0-9a-f]{16}$/.test(tok)) return res.status(404).type('text/plain').send('Not found');
    const away = awayOf(req);
    if (away) {
      const a = activity.admit(away, ch.id, { kind: 'direct', title: ch.name, ownerName: cloudMod.cleanName(config.installName) });
      if (!a.ok) return res.status(429).type('text/plain').send(a.error);
      for (const r of a.replaced) if (r.sessionId && tvApi) tvApi.stopLive(r.sessionId, 'the same browser started another channel');
    }
    livetv.proxy(res, ch, tok, { capBps: awayCapBps(req) });
  };
  app.get('/api/livetv/proxy/:id/index.m3u8', liveProxy);
  app.get('/api/livetv/proxy/:id/stream', liveProxy);   // the same relay for a channel that is not HLS (a TV's player must not take its name for a playlist)
  app.get('/api/livetv/proxy/:id/p/:tok', liveProxy);
  // the settings page (this PC only)
  app.get('/api/livetv/admin', pcOnly, (req, res) => res.json({ cats: liveCats().map((c) => ({ id: c.id, name: c.name })), ...livetv.adminState() }));
  app.post('/api/livetv/admin/enable', pcOnly, (req, res) => {
    if (!liveCats().length) { config.categories = [...(Array.isArray(config.categories) ? config.categories : []), { id: 'livetv', name: 'Live TV', type: 'livetv' }]; saveConfig(); }
    res.json({ ok: true });
  });
  const liveAdmin = (fn) => (req, res) => { const b = req.body || {}; if (b.cat !== undefined && !liveCat(b.cat)) return res.status(400).json({ ok: false, error: 'No such Live TV tab' }); const r = fn(b) || { ok: true }; res.status(r.ok === false ? 400 : 200).json(r); };
  app.post('/api/livetv/admin/countries', pcOnly, liveAdmin((b) => livetv.setCountries(b.cat, b.codes)));
  app.post('/api/livetv/admin/playlist', pcOnly, liveAdmin((b) => livetv.addPlaylist({ cat: b.cat, url: b.url, name: b.name })));
  app.post('/api/livetv/admin/playlist/remove', pcOnly, liveAdmin((b) => ({ ok: livetv.removePlaylist(String(b.id || '')) })));
  app.post('/api/livetv/admin/refresh', pcOnly, liveAdmin(() => { livetv.refreshDue().catch(() => {}); return { ok: true }; }));
  app.post('/api/livetv/admin/check', pcOnly, liveAdmin((b) => { livetv.check(b.cat, { force: b.force === true }); return { ok: true }; }));
  app.post('/api/livetv/admin/check/cancel', pcOnly, liveAdmin(() => { livetv.cancelCheck(); return { ok: true }; }));
  app.post('/api/livetv/admin/hide-dead', pcOnly, liveAdmin((b) => { livetv.setHideDead(b.on === true); return { ok: true }; }));

  // Look for new films: "Check now" on the settings page (only this PC); answers what came and what went
  app.post('/api/library/check', pcOnly, (req, res) => { tvApi.checkLibrary(); res.json(tvApi.libraryCheckStatus()); });

  // ---- Settings → Storage: where the files are, how much they take, and clearing the temporary ones (this PC only) ----
  const storageInfo = async () => ({
    dataDir, tempInUse: temp.dir, tempFolder: String(config.tempFolder || ''), problem: temp.problem,
    restartNeeded: path.resolve(String(config.tempFolder || '') || dataDir) !== path.resolve(temp.dir),
    network: storageMod.isNetworkPath(temp.dir), ...(await storageMod.usage(temp.dir, dataDir)),
  });
  app.get('/api/storage', pcOnly, async (req, res) => res.json(await storageInfo()));
  app.post('/api/storage', pcOnly, async (req, res) => {
    const c = storageMod.checkFolder((req.body || {}).tempFolder);
    if (!c.ok) return res.status(400).json({ error: c.error });
    const before = path.resolve(String(config.tempFolder || '') || dataDir);
    config.tempFolder = c.dir;
    if (path.resolve(c.dir || dataDir) !== before) config.tempFolderOld = temp.dir;   // cleared at the next start
    if (path.resolve(c.dir || dataDir) === path.resolve(temp.dir)) delete config.tempFolderOld;
    saveConfig();
    res.json(await storageInfo());
  });
  app.post('/api/storage/clear', pcOnly, async (req, res) => {
    const r = await storageMod.clearTemp(temp.dir, { keep: new Set(tvApi.liveSessionIds()) });
    console.log(`[Strøm] Temporary files cleared: ${Math.round(r.freed / 1048576)} MB${r.skipped ? ` (${r.skipped} in use, left)` : ''}`);
    res.json({ ...r, ...(await storageInfo()) });
  });

  // the TMDB key is never sent back, only whether one is saved
  app.get('/api/setup', pcOnly, async (req, res) => res.json({
    webPictureSubs: config.webPictureSubs === 'off' ? 'off' : 'burn', libraryCheck: tvApi.libraryCheckStatus(),
    limitAway: activity.limits().away, limitPerFriend: activity.limits().perFriend, uploadLimitMbps: Number(config.uploadLimitMbps) || 0,
    remoteQuality: streamQuality.qualityOf(config).preset, remoteCustomMbps: Number(config.remoteCustomMbps) || 5,
    encoder: await Promise.race([tvApi.encoderInfo(), new Promise((r) => setTimeout(() => r('checking…'), 4000))]), categories: categoryList(), folders: folders().map((f) => ({ path: f.path, cat: categories.folderCat(f, categoryList()) })), tmdbKeySaved: !!config.tmdbApiKey, tmdbSource: ['cloud', 'own'].includes(config.tmdbSource) ? config.tmdbSource : 'auto', tmdbUsing: tvApi.tmdbInfo(), passthrough: !!config.passthrough, refreshMatch: ['smooth', 'switch'].includes(config.refreshMatch) ? config.refreshMatch : 'off', serverOnly: welcome.modeOf(config) === 'server', mode: welcome.modeOf(config) || 'both', playerReady: welcome.PLAYER_READY, mpvPath: config.mpvPath || '', installName: cloudMod.cleanName(config.installName), cloudUrl: config.cloudUrl || '', defaultCloudUrl: cloudMod.DEFAULT_CLOUD_URL, appUrl: cloudMod.cleanCloudUrl(config.cloudUrl) ? cloudMod.siteUrls(config.cloudUrl).app : '', privacyUrl: cloudMod.siteUrls(config.cloudUrl).privacy, cloud: cloud.status(), p2p: p2p.status(), p2pPort: p2pMod.portRange(config).begin, p2pConnections: p2pMod.connectionLimit(config), upnp: config.upnp === true, upnpStatus: upnp.status() }));
  app.post('/api/setup', pcOnly, (req, res) => {
    const b = req.body || {};
    if (Array.isArray(b.categories)) {
      config.categories = categories.getCategories({ categories: b.categories }).filter((c) => !c.locked).map((c) => ({ id: c.id, name: c.name, type: c.type }));
    }
    if (Array.isArray(b.folders)) {
      config.libraryPaths = categories.cleanFolders(b.folders, categoryList(), config.libraryPaths);
      if (config.libraryPaths.length) delete config.demoUntilConfigured;
    }
    if (typeof b.tmdbApiKey === 'string' && b.tmdbApiKey.trim()) config.tmdbApiKey = b.tmdbApiKey.trim(); // empty = keep the saved key
    if (b.clearTmdbKey === true) config.tmdbApiKey = '';
    if (['auto', 'cloud', 'own'].includes(b.tmdbSource)) config.tmdbSource = b.tmdbSource;
    if (typeof b.passthrough === 'boolean') config.passthrough = b.passthrough;
    if (['off', 'smooth', 'switch'].includes(b.refreshMatch)) config.refreshMatch = b.refreshMatch;   // Match the screen to the film (mpv)
    if (tvApi.LIBRARY_CHECK.includes(b.libraryCheck)) config.libraryCheck = b.libraryCheck;   // Look for new films: off | 15m | 1h | 6h
    if (welcome.MODES.includes(b.mode) && (b.mode !== 'player' || welcome.PLAYER_READY)) { config.mode = b.mode; config.serverOnly = b.mode === 'server'; }
    else if (typeof b.serverOnly === 'boolean') { config.serverOnly = b.serverOnly; config.mode = b.serverOnly ? 'server' : 'both'; }
    if (typeof b.mpvPath === 'string') config.mpvPath = b.mpvPath.trim();
    if (typeof b.installName === 'string') config.installName = cloudMod.cleanName(b.installName);
    if (typeof b.remoteQuality === 'string' && streamQuality.PRESETS[b.remoteQuality]) config.remoteQuality = b.remoteQuality;
    if (b.webPictureSubs === 'burn' || b.webPictureSubs === 'off') config.webPictureSubs = b.webPictureSubs;
    if (Number.isInteger(b.limitAway) && b.limitAway >= 1 && b.limitAway <= 20) config.limitAway = b.limitAway;
    if (Number.isInteger(b.limitPerFriend) && b.limitPerFriend >= 1 && b.limitPerFriend <= 10) config.limitPerFriend = b.limitPerFriend;
    if (Number.isFinite(b.uploadLimitMbps) && b.uploadLimitMbps >= 0 && b.uploadLimitMbps <= 1000) config.uploadLimitMbps = Math.round(b.uploadLimitMbps);
    if (b.remoteCustomMbps !== undefined && Number.isFinite(Number(b.remoteCustomMbps))) config.remoteCustomMbps = Math.min(100, Math.max(0.5, Number(b.remoteCustomMbps)));
    if (b.p2pConnections !== undefined) { const pc = Number(b.p2pConnections); if (Number.isInteger(pc) && pc >= p2pMod.MIN_CONNECTIONS && pc <= p2pMod.MAX_CONNECTIONS) config.p2pConnections = pc; }
    if (b.p2pPort !== undefined) { const pp = Number(b.p2pPort); if (Number.isInteger(pp) && pp >= 1024 && pp <= 65525) config.p2pPort = pp; }
    if (typeof b.upnp === 'boolean') config.upnp = b.upnp;
    let cloudError = '';
    if (typeof b.cloudUrl === 'string') {
      const u = cloudMod.cleanCloudUrl(b.cloudUrl);
      if (b.cloudUrl.trim() && !u) cloudError = 'The Strøm cloud address must start with https://';
      else config.cloudUrl = u;
    }
    if (!cloudMod.cleanCloudUrl(config.cloudUrl)) config.upnp = false;
    saveConfig();
    syncCloud();
    res.json({ ok: true, cloudError });
  });
  app.get('/setup', pcOnly, (req, res) => res.type('html').send(SETUP_HTML));
  // first start (how this PC is used) and the "Watch anywhere with Strøm Web" box
  app.get('/welcome', pcOnly, (req, res) => res.type('html').send(welcome.WELCOME_HTML));
  app.get('/api/welcome', pcOnly, (req, res) => res.json({
    mode: welcome.modeOf(config), playerReady: welcome.PLAYER_READY, id: cloud.status().id || '', name: cloudMod.cleanName(config.installName),
    // Strøm Web lives at /app/ on the Strøm Cloud address (the product page is at /)
    webUrl: cloudMod.cleanCloudUrl(config.cloudUrl) ? cloudMod.siteUrls(config.cloudUrl).app : '', webSeen: !!config.webIntroSeen,
    privacyUrl: cloudMod.siteUrls(config.cloudUrl).privacy,
    remoteAccess: !!cloudMod.cleanCloudUrl(config.cloudUrl), automaticForwarding: config.upnp === true,
  }));
  app.post('/api/mode', pcOnly, (req, res) => {
    const mode = req.body && req.body.mode;
    if (!welcome.MODES.includes(mode) || (mode === 'player' && !welcome.PLAYER_READY)) return res.status(400).json({ error: 'unknown mode' });
    const b = req.body;
    const hasRemoteChoice = b.remoteAccess !== undefined || b.automaticForwarding !== undefined;
    if (b.firstUse !== undefined && (mode === 'player' || !['demo', 'setup'].includes(b.firstUse))) {
      return res.status(400).json({ error: 'Choose demo or setup.' });
    }
    const firstStart = !welcome.modeOf(config);
    if (mode !== 'player' && hasRemoteChoice && !cloudMod.applyRemoteChoice(config, b.remoteAccess, b.automaticForwarding)) {
      return res.status(400).json({ error: 'Choose remote access and automatic port forwarding.' });
    }
    config.mode = mode; config.serverOnly = mode === 'server';
    if (firstStart && b.firstUse === 'demo' && !(config.libraryPaths || []).length) config.demoUntilConfigured = true;
    saveConfig();
    if (mode !== 'player' && hasRemoteChoice) syncCloud();
    res.json({ ok: true, mode });
  });
  app.post('/api/welcome/web-seen', pcOnly, (req, res) => { if (!config.webIntroSeen) { config.webIntroSeen = true; saveConfig(); } res.json({ ok: true }); });
  app.get('/api/cloud/status', pcOnly, (req, res) => res.json({ ...cloud.status(), p2p: p2p.status(), upnp: upnp.status() }));
  // Strøm Web: browsers waiting for approval and approved browsers (this PC only)
  app.get('/api/web/devices', pcOnly, (req, res) => res.json(webDevices.list()));
  app.post('/api/web/devices/:id/:action', pcOnly, (req, res) => {
    const id = String(req.params.id).toUpperCase();
    if (!/^[0-9A-F]{16}$/.test(id)) return res.status(400).json({ error: 'bad id' });
    const action = req.params.action;
    if (action === 'remove') return res.json({ ok: webDevices.remove(id) });
    if (action === 'approver-on' || action === 'approver-off') {
      if (!webDevices.setApprover(id, action === 'approver-on')) return res.status(404).json({ error: 'That browser is not approved (it may have run out).' });
      return res.json({ ok: true, ...webDevices.list() });
    }
    // approve = Always, tonight = For tonight (24 hours), deny
    const r = action === 'approve' ? webDevices.approve(id, { mode: 'always', by: 'this PC' }) : action === 'tonight' ? webDevices.approve(id, { mode: 'tonight', by: 'this PC' }) : action === 'deny' ? webDevices.deny(id, { by: 'this PC' }) : undefined;
    if (r === undefined) return res.status(404).json({ error: 'unknown action' });
    if (!r) return res.status(404).json({ error: 'That request is no longer waiting (it may have expired).' });
    try { p2p.send(r.to, r.payload); } catch { /* the browser is gone; it can ask again and will be told it is approved */ }
    res.json({ ok: true, ...webDevices.list() });
  });
  // Strøm Web on the owner's phone: browsers waiting for an answer, and the answer. Only through the direct connection, and only
  // for a browser that the owner marked as "can approve others" on this PC (checked on every call).
  const approverOf = (req) => {
    if (!/^(::ffff:)?127\.0\.0\.1$|^::1$/.test(String((req.socket && req.socket.remoteAddress) || ''))) return '';
    const w = /^WEB-([\w-]{4,64})$/.exec(String(req.get('X-Strom-Peer') || ''));
    return w && webDevices.isApprover(w[1]) ? w[1] : '';
  };
  app.get('/api/web/approvals', (req, res) => {
    if (!approverOf(req)) return res.status(403).json({ error: 'This browser cannot approve others.' });
    res.json({ waiting: webDevices.waitingFor() });
  });
  app.post('/api/web/approvals/:id/:action', (req, res) => {
    const me = approverOf(req);
    if (!me) return res.status(403).json({ error: 'This browser cannot approve others.' });
    const id = String(req.params.id).toUpperCase();
    if (!/^[0-9A-F]{16}$/.test(id) || id === me) return res.status(400).json({ error: 'bad id' });
    const by = webDevices.nameOf(me) || 'a phone';
    const a = req.params.action;
    const r = a === 'always' ? webDevices.approve(id, { mode: 'always', by }) : a === 'tonight' ? webDevices.approve(id, { mode: 'tonight', by }) : a === 'deny' ? webDevices.deny(id, { by }) : undefined;
    if (r === undefined) return res.status(404).json({ error: 'unknown action' });
    if (!r) return res.status(404).json({ error: 'That request is no longer waiting (it may have expired).' });
    try { p2p.send(r.to, r.payload); } catch { /* the browser is gone */ }
    res.json({ ok: true, waiting: webDevices.waitingFor() });
  });

  // Notifications on the owner's phone (only an approver, only through the direct connection): turn on / off, and a test
  app.get('/api/web/push', (req, res) => {
    const me = approverOf(req);
    if (!me) return res.status(403).json({ error: 'Only a browser that can approve others gets notifications.' });
    res.json({ key: getVapid().publicKey, on: webDevices.hasPush(me) });
  });
  app.post('/api/web/push', (req, res) => {
    const me = approverOf(req);
    if (!me) return res.status(403).json({ error: 'Only a browser that can approve others gets notifications.' });
    const sub = webPush.checkSubscription(req.body);
    if (!sub) return res.status(400).json({ error: 'This browser gave a notification address that Strøm does not accept.' });
    webDevices.setPush(me, sub);
    res.json({ on: true });
  });
  app.post('/api/web/push/off', (req, res) => {
    const me = approverOf(req);
    if (!me) return res.status(403).json({ error: 'Only a browser that can approve others gets notifications.' });
    webDevices.setPush(me, null);
    res.json({ on: false });
  });
  app.post('/api/web/push/test', async (req, res) => {
    const me = approverOf(req);
    if (!me) return res.status(403).json({ error: 'Only a browser that can approve others gets notifications.' });
    if (!webDevices.hasPush(me)) return res.status(409).json({ error: 'Notifications are off.' });
    const [r] = await pushToPhones({ title: 'Strøm', body: 'Notifications work. You will be told when someone asks to connect.', url: '/app/', tag: 'strom-test' }, 'strom-test', me);
    res.json({ result: r || 'failed', on: webDevices.hasPush(me) });
  });

  // Share Your Library – for the TV apps on this home network: the friends' libraries this server has added
  const shareId = (raw) => { const id = String(raw || '').toUpperCase(); return /^SC-[0-9A-F]{8}$/.test(id) ? id : ''; };
  app.get('/api/shares', (req, res) => res.json({ myId: cloud.status().id || '', libraries: shares.libraries() }));
  app.post('/api/shares', (req, res) => {
    const r = shares.add((req.body || {}).code, (req.body || {}).label);
    if (!r.ok) return res.status(400).json({ error: r.error });
    res.json({ ok: true, library: r.library, libraries: shares.libraries() });
  });
  app.post('/api/shares/:id/rename', (req, res) => {
    const id = shareId(req.params.id);
    if (!id || !shares.rename(id, (req.body || {}).label)) return res.status(404).json({ error: 'Not found.' });
    res.json({ ok: true, libraries: shares.libraries() });
  });
  app.delete('/api/shares/:id', (req, res) => {
    const id = shareId(req.params.id);
    if (!id || !shares.removeLibrary(id)) return res.status(404).json({ error: 'Not found.' });
    res.json({ ok: true, libraries: shares.libraries() });
  });
  // Share Your Library – owner side: the catalog for the friend's server that asks. Only reachable through the direct
  // connection: the tunnel sets X-Strom-Peer itself and calls from this PC (127.0.0.1).
  app.get('/api/share/catalog', (req, res) => {
    const peer = friendOf(req);   // only 127.0.0.1 (the tunnel) with the friend it names
    const c = peer ? friendCatalog(peer) : null;
    if (!c) return res.status(403).json({ error: 'not shared' });
    res.json(c.catalog);
  });
  // Share Your Library – viewer side: a friend's library as one tab (their shared movie and series categories).
  // Pictures go through /api/remote/<ID>/…; the answer is kept for 2 minutes so moving between tabs is quick.
  const remoteCatalogs = new Map();   // installation ID -> { at, sections, name }
  // where you stopped in a friend's films is kept here, on your own server (the friend never sees it)
  function withProgress(sections) {
    const mark = (x) => ({ ...x, ...tvApi.progressOf(x.id) });
    return sections.map((sec) => (sec.type === 'tv'
      ? { ...sec, shows: (sec.shows || []).map((sh) => {
          const seasons = (sh.seasons || []).map((se) => ({ ...se, episodes: (se.episodes || []).map(mark) }));
          const eps = seasons.flatMap((se) => se.episodes);
          const touched = eps.filter((e) => e.updatedAt).sort((a, b) => b.updatedAt - a.updatedAt)[0];
          const cont = !touched ? eps[0] : touched.resumeMs > 0 || !touched.watched ? touched : eps[eps.indexOf(touched) + 1] || touched;
          return { ...sh, seasons, watchedCount: eps.filter((e) => e.watched).length, continueId: cont ? cont.id : '' };
        }) }
      : { ...sec, movies: (sec.movies || []).map(mark) }));
  }
  // play a friend's film: their server converts it (their Remote quality) and sends it here; the TV plays the address
  // that comes back like any HLS stream. Seek: POST <url without index.m3u8>seek, stop: DELETE /api/remote/<ID>/api/tv/live/<session>
  app.post('/api/tv/share/:id/play/:media', async (req, res) => {
    const id = shareId(req.params.id), media = String(req.params.media || '');
    const lib = id && shares.libraries().find((l) => l.id === id && l.state === 'approved');
    if (!lib || !/^win-[0-9a-f]{24}$/.test(media)) return res.status(404).json({ error: 'You have not added this library.' });
    const b = req.body || {};
    try {
      let audioTrack = Number.isInteger(b.audioTrack) ? b.audioTrack : null;
      if (audioTrack === null) {
        const t = await p2p.fetchRemote(id, `/api/tv/tracks/${media}`);
        const parts = []; for await (const c of t.body) parts.push(c);
        const info = t.status === 200 ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {};
        const audio = Array.isArray(info.audio) ? info.audio : [];
        const pick = audio.find((a) => a.default) || audio[0];
        if (!pick) return res.status(502).json({ error: 'Could not read the sound tracks of this film.' });
        audioTrack = pick.index;
      }
      const body = { audioTrack, startAt: Number(b.startAt) > 0 ? Number(b.startAt) : 0 };
      if (Number.isInteger(b.burnSub)) body.burnSub = b.burnSub;
      const r = await p2p.fetchRemote(id, `/api/tv/live/${media}/start`, undefined, { method: 'POST', body });
      const parts = []; for await (const c of r.body) parts.push(c);
      const status = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
      if (r.status >= 400) return res.status(502).json({ error: status.error || `answer ${r.status}` });
      res.status(202).json(tunnel.rewriteAddresses(status, id));
    } catch (e) {
      res.status(502).json({ error: `${lib.name} is not reachable right now. (${e.message})` });
    }
  });
  app.get('/api/tv/share/:id', async (req, res) => {
    const id = shareId(req.params.id);
    const lib = id && shares.libraries().find((l) => l.id === id);
    if (!lib) return res.status(404).json({ error: 'You have not added this library.' });
    const base = { id, name: lib.name, state: lib.state, sections: [] };
    if (lib.state !== 'approved') return res.json({ ...base, message: lib.state === 'waiting' ? 'Waiting for your friend to approve.' : 'This library is no longer shared with you.' });
    const hit = remoteCatalogs.get(id);
    if (hit && req.query.refresh !== '1' && Date.now() - hit.at < 120_000) return res.json({ ...base, state: 'online', sections: withProgress(hit.sections) });
    try {
      const r = await p2p.fetchRemote(id, '/api/share/catalog');
      const parts = [];
      for await (const c of r.body) parts.push(c);
      if (r.status === 403) return res.json({ ...base, state: 'removed', message: 'This library is no longer shared with you.' });
      if (r.status !== 200) throw new Error(`answer ${r.status}`);
      const cat = tunnel.rewriteAddresses(JSON.parse(Buffer.concat(parts).toString('utf8')), id);
      const sections = (Array.isArray(cat.sections) ? cat.sections : []).filter((x) => x && (x.type === 'movie' || x.type === 'tv'));
      remoteCatalogs.set(id, { at: Date.now(), sections });
      res.json({ ...base, state: 'online', sections: withProgress(sections) });
    } catch (e) {
      res.json({ ...base, state: 'offline', message: `${lib.name} is not reachable right now. Their Strøm server may be off.`, detail: e.message });
    }
  });

  // Strøm Web asks before it plays a film unchanged, so a full server gives a clear message instead of a broken video
  app.post('/api/play/claim/:id', (req, res) => {
    const away = awayOf(req), id = String(req.params.id || '');
    if (!away) return res.json({ ok: true });
    const a = activity.admit(away, id, { kind: 'direct', title: tvApi ? tvApi.titleOf(id) : '', ownerName: cloudMod.cleanName(config.installName) });
    if (!a.ok) return res.status(429).json({ error: a.error });
    for (const r of a.replaced) if (r.sessionId && tvApi) tvApi.stopLive(r.sessionId, 'the same browser started another film');
    res.json({ ok: true });
  });
  // Settings → Watching (this PC only): who is watching from outside right now, and Stop
  app.get('/api/activity', pcOnly, (req, res) => res.json({ plays: activity.list(), timeLimited: webDevices.list().approved.filter((d) => d.expiresAt).map((d) => ({ id: d.id, name: d.name, expiresAt: d.expiresAt })), limits: activity.limits(), upload: { mbps: upload.rateMbps(), limitMbps: upload.limitMbps() } }));
  app.post('/api/activity/:id/stop', pcOnly, (req, res) => {
    const p = activity.stop(String(req.params.id || ''));
    if (!p) return res.status(404).json({ error: 'It has already ended.' });
    if (p.sessionId && tvApi) tvApi.stopLive(p.sessionId, 'stopped in the settings');
    console.log(`[Strøm] stopped "${p.title || p.mediaId}" for ${p.who.name}`);
    res.json({ ok: true, plays: activity.list() });
  });

  // Share Your Library – settings page (this PC only): who asks, who may see what
  const sharingState = () => ({ myId: cloud.status().id || '', requests: shares.requests(), people: shares.people(), libraries: shares.libraries(), categories: categoryList().filter((c) => c.type !== 'music' && c.type !== 'livetv').map((c) => ({ id: c.id, name: c.name })) });
  app.get('/api/sharing', pcOnly, (req, res) => res.json(sharingState()));
  app.post('/api/sharing/requests/:id/:action', pcOnly, (req, res) => {
    const id = shareId(req.params.id);
    if (!id) return res.status(400).json({ error: 'bad id' });
    if (req.params.action === 'approve') { const r = shares.approve(id, (req.body || {}).cats); if (!r.ok) return res.status(400).json({ error: r.error }); }
    else if (req.params.action === 'deny') { if (!shares.deny(id)) return res.status(404).json({ error: 'That request is gone.' }); }
    else return res.status(404).json({ error: 'unknown action' });
    res.json({ ok: true, ...sharingState() });
  });
  app.post('/api/sharing/people/:id', pcOnly, (req, res) => {
    const r = shares.setCats(shareId(req.params.id), (req.body || {}).cats);
    if (!r.ok) return res.status(400).json({ error: r.error });
    res.json({ ok: true, ...sharingState() });
  });
  app.delete('/api/sharing/people/:id', pcOnly, (req, res) => {
    if (!shares.removePerson(shareId(req.params.id))) return res.status(404).json({ error: 'Not found.' });
    res.json({ ok: true, ...sharingState() });
  });

  // ---- the web app itself (desktop mode) ----
  if (opts.webDir) {
    app.use(express.static(opts.webDir));
    app.get('*', (req, res, next) => (req.path.startsWith('/api/') ? next() : res.sendFile(path.join(opts.webDir, 'index.html'))));
  }

  return new Promise((resolve, reject) => {
    let bonjour = null;
    const server = app.listen(wantedPort, '0.0.0.0');
    server.once('error', (e) => {
      if (e.code === 'EADDRINUSE' && opts.portFallback) { console.warn(`[Strøm] port ${wantedPort} is busy, using another one`); server.listen(0, '0.0.0.0'); }
      else reject(e);
    });
    server.on('listening', () => {
      port = server.address().port;
      const { lanAddresses, bestLanAddress } = require('./lan.cjs');
      const ips = lanAddresses();
      console.log(`\n[Strøm] Server running on port ${port}`);
      if (ips.length) console.log(`[Strøm]   TV address:  ${ips[0].address}:${port}   (${ips[0].name})`);
      ips.slice(1).forEach((i) => console.log(`[Strøm]   also:        ${i.address}:${port}   (${i.name})`));
      console.log(`[Strøm]   Setup page:  http://localhost:${port}/setup\n`);
      // let the TV find the server automatically (mDNS)
      if (process.env.DISABLE_MDNS !== '1' && opts.mdns !== false) {
        try {
          const { Bonjour } = require('bonjour-service');
          // announce on the home-network adapter, not on a VirtualBox / VPN one the TVs can not see
          bonjour = new Bonjour({ interface: bestLanAddress() });
          bonjour.publish({ name: `Strøm-${os.hostname()}`, type: 'strom', port });
        } catch (e) { console.warn('[Strøm] mDNS not available:', e.message); }
      }
      cloud.start().then(() => p2p.start());
      syncPorts().catch(() => {});
      const close = () => new Promise((done) => {
        cloud.stop(); p2p.stop(); shares.stop(); livetv.stop(); tvApi.stopLibraryCheck();
        portsStopping = true; const portsClosed = syncPorts().catch(() => {});
        const fin = () => server.close(() => portsClosed.then(done));
        if (bonjour) bonjour.unpublishAll(() => { bonjour.destroy(); fin(); }); else fin();
        if (server.closeAllConnections) server.closeAllConnections();
      });
      resolve({ port, close, getConfig: () => config, fileById: (id) => fileById(id), findFfmpeg: () => (tvApi ? tvApi.findFfmpeg() : Promise.resolve(null)), cloud, p2p, webDevices });
    });
  });
}

module.exports = { start };

if (require.main === module) {
  start().then((s) => {
    const bye = () => s.close().then(() => process.exit(0));
    process.on('SIGINT', bye); process.on('SIGTERM', bye);
  }).catch((e) => { console.error('[Strøm] Could not start:', e.message); process.exit(1); });
}

const { APP_VERSION } = require('./app-version.cjs');
const SETUP_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Strøm settings</title>
<style>body{font:16px system-ui,sans-serif;background:#0c0918;color:#f5f0ff;margin:0}label{display:block;margin:22px 0 6px;font-weight:600}
textarea,input,select{width:100%;padding:10px;border-radius:8px;border:1px solid #4a3d7a;background:#171129;color:inherit;font:inherit}textarea{height:110px}
small{color:#9b91b5}button{margin-top:24px;padding:12px 26px;border:0;border-radius:8px;background:#6c48ec;color:#fff;font:inherit;font-weight:700;cursor:pointer}
.frow{display:grid;grid-template-columns:1fr 190px 44px;gap:8px;margin-bottom:8px}.crow{display:grid;grid-template-columns:1fr 210px 44px;gap:8px;margin-bottom:8px}.frow button,.crow button{margin:0;padding:0;background:#3a2a5a}.row{display:grid;grid-template-columns:1fr 1fr;gap:14px}#msg{margin-left:14px;color:#9fe3a0}.qlist{display:grid;gap:8px}.q{display:flex;gap:12px;align-items:flex-start;padding:10px 12px;border:1px solid #2e2450;border-radius:10px;margin:0;font-weight:400;cursor:pointer}.q:has(input:checked){border-color:#8d6bff;background:#1d1636}.q input[type=radio]{width:auto;margin-top:4px}.q em{font-style:normal;color:#b9a8ff;font-size:13px;margin-left:6px}
*,*::before,*::after{box-sizing:border-box}
.layout{display:grid;grid-template-columns:250px minmax(0,1fr);min-height:100vh}
.side{position:sticky;top:0;height:100vh;box-sizing:border-box;padding:26px 14px;background:#100c1f;border-right:1px solid #251d42;display:flex;flex-direction:column;gap:4px}
.brand{display:flex;align-items:center;gap:10px;padding:0 10px 22px;font-weight:700;letter-spacing:3px}.brand i{font-style:normal;width:30px;height:30px;border-radius:8px;background:#6c48ec;display:grid;place-items:center;letter-spacing:0}
.nav{all:unset;box-sizing:border-box;display:flex;align-items:center;gap:10px;width:100%;padding:11px 12px;border-radius:10px;color:#c9bfe6;cursor:pointer;font-weight:500}
.nav:hover{background:#1b1534;color:#fff}.nav.active{background:#2a1f52;color:#fff}.nav .ic{width:20px;height:20px;display:grid;place-items:center;opacity:.85}.nav .ic svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.nav .st{margin-left:auto;width:9px;height:9px;border-radius:50%;background:#4a3d7a}.nav .st.ok{background:#55d38a}.nav .st.warn{background:#e8b04b}
.nav .badge{margin-left:auto;min-width:20px;height:20px;border-radius:10px;background:#e8574b;color:#fff;font-size:12px;font-weight:700;display:none;place-items:center;padding:0 6px}
.side .nav:last-of-type{margin-bottom:auto}.side a.privacy{color:#8a80a8;padding:6px 12px;font-size:13px;text-decoration:none}.side a.privacy:hover{color:#d8d0f5}.side a.backlink{color:#b9a8ff;padding:10px 12px;font-size:14px;text-decoration:none}
.main{padding:34px 40px 0;max-width:820px;box-sizing:border-box;width:100%}
.page h1{font-size:26px;margin:0 0 6px}.page .lead{color:#9b91b5;margin:0 0 18px;max-width:640px;line-height:1.5}.page h2{font-size:18px;margin:34px 0 0}
.savebar{position:sticky;bottom:0;margin-top:36px;padding:16px 0 20px;background:linear-gradient(transparent,#0c0918 30%);display:flex;align-items:center}.savebar button{margin:0}
.lead a{color:#b9a8ff}
@media (max-width:860px){.layout{grid-template-columns:1fr}.side{position:sticky;height:auto;flex-direction:row;overflow-x:auto;padding:10px;gap:6px;z-index:5;border-right:0;border-bottom:1px solid #251d42}.brand,.side a.backlink{display:none}.nav{width:auto;white-space:nowrap;padding:9px 12px}.side .nav:last-of-type{margin-bottom:0}.main{padding:22px 18px 0}.row{grid-template-columns:1fr}}
</style></head><body><div class="layout"><aside class="side"><div class="brand"><i>S</i>STRØM</div><button class="nav" type="button" data-page="library"><span class="ic"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="5" height="16" rx="1"/><rect x="10" y="4" width="5" height="16" rx="1"/><path d="M17.5 5.5l3 .8-3.6 13.5-3-.8"/></svg></span>Library</button><button class="nav" type="button" data-page="appearance"><span class="ic"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 0 0 17z" fill="currentColor"/></svg></span>Appearance</button><button class="nav" type="button" data-page="playback"><span class="ic"><svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9.5l5 2.5-5 2.5z" fill="currentColor"/></svg></span>Playback</button><button class="nav" type="button" data-page="cloud"><span class="ic"><svg viewBox="0 0 24 24"><path d="M7 18h10.5a4 4 0 0 0 .4-8 6 6 0 0 0-11.6 1.6A3.3 3.3 0 0 0 7 18z"/></svg></span>Strøm Cloud<span class="st" id="cloudDot"></span></button><button class="nav" type="button" data-page="remote"><span class="ic"><svg viewBox="0 0 24 24"><path d="M5 18l4-5 3 3 6-8"/><path d="M15 8h3v3"/></svg></span>Remote quality</button><button class="nav" type="button" data-page="web"><span class="ic"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.6 3.6 5.4 3.6 8.5s-1.1 5.9-3.6 8.5c-2.5-2.6-3.6-5.4-3.6-8.5S9.5 6.1 12 3.5z"/></svg></span>Strøm Web<span class="badge" id="webBadge"></span></button><button class="nav" type="button" data-page="livetv"><span class="ic"><svg viewBox="0 0 24 24"><rect x="3" y="6" width="18" height="12" rx="2"/><path d="M8 3l4 3 4-3"/></svg></span>Live TV</button><button class="nav" type="button" data-page="sharing"><span class="ic"><svg viewBox="0 0 24 24"><circle cx="8" cy="9" r="3"/><circle cx="17" cy="10" r="2.5"/><path d="M2.5 19c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5M14 15.2c.9-.8 1.9-1.2 3-1.2 2.2 0 3.9 1.5 4.5 4.5"/></svg></span>Sharing<span class="badge" id="shareBadge"></span></button><button class="nav" type="button" data-page="watching"><span class="ic"><svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M12 17v4"/><path d="M10 9l4 2-4 2z"/></svg></span>Watching<span class="badge" id="watchBadge"></span></button><button class="nav" type="button" data-page="posters"><span class="ic"><svg viewBox="0 0 24 24"><rect x="5" y="3" width="14" height="18" rx="1.5"/><path d="M5 16l4-4 3 3 3-3 4 4"/><circle cx="14.5" cy="8" r="1.5"/></svg></span>Posters</button><button class="nav" type="button" data-page="storage"><span class="ic"><svg viewBox="0 0 24 24"><ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></svg></span>Storage</button><a id="back" class="backlink" href="/" style="display:none">← Back to library</a><a id="privacyLink" class="privacy" href="#" target="_blank" rel="noopener">Privacy policy</a><a class="privacy" href="/licenses" target="_blank" rel="noopener">Open-source licences</a><small id="appVersion" style="display:block;padding:4px 12px 0;opacity:.55;font-size:12px">Strøm ${APP_VERSION}</small></aside><main class="main"><section class="page" data-page="library"><h1>Library</h1><p class="lead">Where your films and series are, and how they are sorted into the tabs of the app. Covers and descriptions come from TMDB.</p>
<label>Categories <small>(the tabs at the top of the app; Movies and TV series are always there)</small></label><div id="cats"></div><button id="addcat" type="button" style="margin-top:10px;background:#2a2050">+ Add category</button>
<label>Media folders <small>(pick a category for each folder)</small></label><div id="folders"></div><button id="add" type="button" style="margin-top:10px;background:#2a2050">+ Add folder</button>
<label>Look for new films <small>(Strøm reads the folder lists now and then, so new films and episodes get their covers before you open the shelf)</small></label><div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><select id="libraryCheck" style="max-width:260px"><option value="off">Off</option><option value="15m">Every 15 minutes</option><option value="1h">Every hour</option><option value="6h">Every 6 hours</option></select><button id="libraryCheckNow" type="button" style="margin:0;background:#2a2050">Check now</button></div><small id="libraryCheckState" style="display:block;margin-top:6px;opacity:.75"></small>
<label>Movie info and covers <small>(from TMDB)</small></label><select id="tmdbSource"><option value="auto">Auto (recommended): my own key if I add one, otherwise Strøm Cloud</option><option value="cloud">Strøm Cloud: always use the shared key</option><option value="own">My own key only: never ask Strøm Cloud</option></select><small style="display:block;margin-top:6px;opacity:.7">Strøm Cloud has a shared TMDB key, so you do not need one of your own. Your server only asks it for titles and descriptions; the key itself never leaves the cloud. With your own key, your server asks TMDB directly.</small><small id="tmdbUsing" style="display:block;margin-top:6px"></small><label>Own TMDB API key or token <small>(optional)</small></label><input id="tmdb" type="password" autocomplete="off" placeholder="Paste a key or token"><small id="tmdbsaved" style="display:none">A key is saved. Leave the field empty to keep it, or paste a new one. <a href="#" id="tmdbclear" style="color:#b9a8ff">Remove saved key</a></small><small style="display:block;margin-top:6px;opacity:.6">Movie data and pictures from <a href="https://www.themoviedb.org" target="_blank" style="color:#b9a8ff">TMDB</a>. This product uses the TMDB API but is not endorsed or certified by TMDB.</small>
<div class="row"><div><label>Cover language</label><select id="language"><option value="sv-SE">Svenska (sv-SE)</option><option value="en-US">English (US) (en-US)</option><option value="en-GB">English (UK) (en-GB)</option><option value="nb-NO">Norsk (nb-NO)</option><option value="da-DK">Dansk (da-DK)</option><option value="fi-FI">Suomi (fi-FI)</option><option value="de-DE">Deutsch (de-DE)</option><option value="fr-FR">Français (fr-FR)</option><option value="es-ES">Español (es-ES)</option><option value="it-IT">Italiano (it-IT)</option><option value="nl-NL">Nederlands (nl-NL)</option><option value="pt-PT">Português (pt-PT)</option><option value="pl-PL">Polski (pl-PL)</option><option value="ru-RU">Русский (ru-RU)</option><option value="ja-JP">日本語 (ja-JP)</option><option value="ko-KR">한국어 (ko-KR)</option><option value="zh-CN">中文 (zh-CN)</option></select></div></div></section>
<section class="page" data-page="appearance" hidden><h1>Appearance</h1><p class="lead">How the shelf looks in the TV apps and on this PC. Each TV can still change its own view in its menu.</p>
<div class="row"><div><label>Layout</label><select id="pose"><option value="fan">Fan</option><option value="shelf">Shelf</option><option value="grid">Grid (posters)</option></select></div><div><label>Grid: posters per row</label><select id="gridColumns"><option value="auto">Auto (fits the screen)</option><option value="6">6</option><option value="8">8</option><option value="10">10</option><option value="12">12</option><option value="14">14</option><option value="16">16</option><option value="18">18</option><option value="20">20</option></select><small style="display:block;margin-top:6px;opacity:.7">The default. Each TV and the Windows app can choose its own under the gear → View settings.</small></div><div><label>Cover fit</label><select id="fit"><option value="fill">Fill</option><option value="fit">Fit</option><option value="stretch">Stretch</option></select></div><div><label>Sort</label><select id="sort"><option value="title">Title</option><option value="added">Recently added</option></select></div><div><label>Background colour</label><select id="background"><option value="purple">Purple (default)</option><option value="blue">Blue</option><option value="teal">Teal</option><option value="green">Green</option><option value="wine">Wine red</option><option value="charcoal">Charcoal</option><option value="black">Black</option><option value="custom">Custom…</option></select><input id="bgcustom" type="color" value="#25134e" style="display:none;margin-top:8px;height:44px;padding:2px"></div><div><label>Corner rounding (0–12)</label><input id="round" type="number" min="0" max="12" step="0.1"></div><div><label>Animation speed (0.35–1.2)</label><input id="speed" type="number" min="0.35" max="1.2" step="0.05"></div><div><label>Animation quality</label><select id="quality"><option value="smooth">Smooth (recommended)</option><option value="full">Full (all reflections)</option></select></div><div><label>Start-up intro</label><select id="intro"><option value="on">On (with sound)</option><option value="silent">On, silent</option><option value="off">Off</option></select></div></div></section>
<section class="page" data-page="playback" hidden><h1>Playback</h1><p class="lead">Sound, subtitles, trailers and previews when you watch.</p>
<div class="row"><div><label>Preferred audio language</label><select id="preferredAudio"><option value="any">No preference</option><option value="eng">English</option><option value="swe">Swedish</option><option value="nor">Norwegian</option><option value="dan">Danish</option><option value="fin">Finnish</option><option value="ger">German</option><option value="fre">French</option><option value="spa">Spanish</option><option value="ita">Italian</option><option value="dut">Dutch</option><option value="por">Portuguese</option><option value="pol">Polish</option><option value="rus">Russian</option><option value="jpn">Japanese</option><option value="kor">Korean</option><option value="chi">Chinese</option></select></div><div><label>Subtitles by default</label><select id="preferredSubtitle"><option value="off">Off (viewer picks)</option><option value="eng">English</option><option value="swe">Swedish</option><option value="nor">Norwegian</option><option value="dan">Danish</option><option value="fin">Finnish</option><option value="ger">German</option><option value="fre">French</option><option value="spa">Spanish</option><option value="ita">Italian</option><option value="dut">Dutch</option><option value="por">Portuguese</option><option value="pol">Polish</option><option value="rus">Russian</option><option value="jpn">Japanese</option><option value="kor">Korean</option><option value="chi">Chinese</option></select></div><div><label>Convert TrueHD/DTS audio for Android TV</label><select id="audioConvert"><option value="auto">Auto (only if the TV cannot play it)</option><option value="on">Always</option><option value="off">Off</option></select></div><div><label>Match the TV to the film <small>(Android TV)</small></label><select id="refreshRate"><option value="off">Off</option><option value="switch">Switch refresh rate</option></select><small style="display:block;margin-top:6px;opacity:.7">The TV gets the refresh rate that fits each film (23.976 fps → 23.976 Hz) and goes back when the film ends. Samsung and LG TVs decide this themselves: on LG turn on <b>Real Cinema</b> (Picture → Picture Mode Settings), on Samsung look under <b>Picture Clarity</b>.</small></div><div><label>Seek preview thumbnails</label><select id="trickplay"><option value="on">On</option><option value="off">Off</option></select><small style="display:block;margin-top:6px;opacity:.7">Shows a small picture when you skip around in a film. Needs ffmpeg; pictures are made in the background and use some disk space and CPU. Off: no previews are shown and no new ones are made (pictures already made stay on disk).</small></div></div><div class="row"><div><label>Dolby Vision on LG <small style="color:#ffcf6b">(work in progress)</small></label><select id="dolbyVision"><option value="on">On</option><option value="off">Off (HDR10)</option></select><small style="display:block;margin-top:6px;opacity:.7">Films with Dolby Vision are sent to LG TVs as Dolby Vision. Profile 5 and 8 are only packed differently while the film plays. Profile 7 (most 4K Blu-ray copies) is turned into profile 8.1 while it plays, with the enhancement layer left out (LG TVs cannot use it anyway); the picture itself is not re-encoded. <b>Work in progress:</b> not every LG TV may support this. If yours cannot play it, Strøm goes back to the original file (HDR10) by itself. Samsung TVs have no Dolby Vision: profile 5 films are converted to normal colours for them.</small></div><div></div></div>
<div class="row"><div><label>Trailers <small>(YouTube)</small></label><select id="trailers"><option value="auto">Auto (play inside Strøm where the TV can)</option><option value="youtube">YouTube app (open the TV's YouTube app)</option><option value="off">Off (hide the trailer button)</option></select><small style="display:block;margin-top:6px;opacity:.7">Older TVs (e.g. Samsung from 2019) cannot play YouTube inside an app. Auto then shows a short message; choose YouTube app to open the trailer in the TV's own YouTube app, or Off to hide the button.</small></div></div><div class="row"><div><label>Picture subtitles in Strøm Web <small>(PGS / VobSub, common on Blu-ray remuxes)</small></label><select id="webPictureSubs"><option value="burn">Burn into the picture (recommended)</option><option value="off">Don't show</option></select>
<small style="display:block;margin-top:6px;opacity:.8"><b>Burn into the picture:</b> the subtitle is drawn into the film while your server converts it. Works in every browser and on every phone. The film is then always converted (on the graphics card when there is one), and changing subtitle restarts the film for a few seconds.<br><b>Don't show:</b> picture subtitles are listed but cannot be chosen, and films are never converted just for subtitles.<br>Text subtitles (SRT, ASS, text tracks) always work. TV apps at home are not affected.</small></div><div></div></div>
<div id="desk" style="display:none"><h2>Player on this PC (mpv)</h2>
<div class="row"><div><label>Sound passthrough <small>(DTS / Dolby to a receiver)</small></label><select id="passthrough"><option value="off">Off (decode on this PC)</option><option value="on">On (send to receiver)</option></select></div>
<div><label>mpv location <small>(optional)</small></label><input id="mpvPath" placeholder="auto: the mpv folder next to Strom.exe"></div></div>
<div class="row"><div><label>Match the screen to the film <small>(home cinema PC)</small></label><select id="refreshMatch"><option value="off">Off</option><option value="smooth">Smooth motion (no switching)</option><option value="switch">Switch refresh rate</option></select><small style="display:block;margin-top:6px;opacity:.7"><b>Switch refresh rate:</b> before a film starts, the screen gets the rate that fits it – 23.976 fps films at 23.976 Hz, 25 fps at 50 Hz – and goes back afterwards. The TV is black for a moment. When no rate fits, the motion is smoothed instead.<br><b>Smooth motion:</b> mpv evens out the motion on the screen's own rate, without any switching.</small></div><div></div></div>
<div class="row"><div><label>How this PC is used <small>(takes effect when Strøm is started again)</small></label><select id="mode"><option value="both">Server and player (the shelf opens on this PC)</option><option value="server">Server only (tray icon, no window)</option><option value="player">Player only (watch from another Strøm server)</option></select></div><div></div></div></div>
</section>
<section class="page" data-page="cloud" hidden><h1>Strøm Cloud</h1><p class="lead">Enjoy your movie library wherever you are and share it with friends and family. Films stream directly from your PC over an encrypted connection.</p>
<div class="row"><div><label>Your installation ID <small>(give it to friends who want to invite you)</small></label><div style="display:flex;gap:8px"><input id="instId" readonly placeholder="Not registered yet"><button id="copyId" type="button" style="margin:0;padding:0 16px;background:#3a2a5a">Copy</button></div></div>
<div><label>Server name <small>(shown to people you invite)</small></label><input id="installName" maxlength="40" placeholder="Strøm-server"></div></div>
<label>Strøm cloud address <small>(leave empty to turn Strøm Cloud off: no shared movie info, Strøm Web or sharing)</small></label><div style="display:flex;gap:8px;align-items:center"><input id="cloudUrl" placeholder="Off — local network only"><button id="enableCloud" type="button" disabled style="margin:0;white-space:nowrap;background:#3a2a5a">Use Strøm Cloud</button></div>
<small style="display:block;margin-top:6px;opacity:.85">Cloud is optional. Enable it and press Save for Strøm Web, sharing and shared movie info.</small><p class="lead" style="margin-top:14px"><b>You're always in control.</b> You choose who can access your library remotely. Your movies are not stored in the cloud. Change these options at any time. <a href="https://github.com/StromCinema/Strom#str%C3%B8m-cloud--security--privacy" target="_blank" rel="noopener noreferrer" style="color:#b9a8ff">Learn more about security and privacy</a>.</p>
<small id="cloudState" style="display:block;margin-top:6px"></small>
<label>Connections at the same time <small>(from outside the home)</small></label>
<div style="display:flex;gap:14px;align-items:center"><select id="p2pConnections" style="width:100px"><option value="2">2</option><option value="3">3</option><option value="4">4</option><option value="5">5</option><option value="6">6</option><option value="7">7</option><option value="8">8</option><option value="9">9</option><option value="10">10</option><option value="11">11</option><option value="12">12</option><option value="13">13</option><option value="14">14</option><option value="15">15</option><option value="16">16</option><option value="17">17</option><option value="18">18</option><option value="19">19</option><option value="20">20</option></select><small id="p2pRange"></small></div>
<small style="display:block;margin-top:6px;opacity:.7">Every open Strøm Web page and every friend who is watching uses one connection, even when no film is playing. Each connection has its own UDP port, so this also decides how many ports are opened on your router. 10 is enough for most homes.</small>
<label>First port <small>(UDP)</small></label>
<div style="display:flex;gap:14px;align-items:center"><input id="p2pPort" type="number" min="1024" max="65525" style="width:130px"><label style="margin:0;font-weight:400;display:flex;gap:8px;align-items:center"><input id="upnp" type="checkbox" style="width:auto"> Automatic port forwarding (UPnP)</label></div>
<small style="display:block;margin-top:6px;opacity:.8">Let Strøm configure compatible routers automatically by opening the UDP ports for direct connections. You can leave this off if you prefer manual network setup.</small>
<small id="upnpState" style="display:block;margin-top:6px"></small>
</section>
<section class="page" data-page="remote" hidden><h1>Remote quality</h1><p class="lead">Picture quality when you watch outside your home: in Strøm Web now, and later when friends watch your shared library. TV apps at home always get the original file.</p>
<div id="remoteQualityList" class="qlist">
<label class="q"><input type="radio" name="rq" value="original"><span><b>Original</b> <em>no limit</em><br><small>The film is sent as it is. Best picture, but needs a fast upload at home (4K films often need 40–80 Mbit/s). Films the browser cannot show are still converted.</small></span></label>
<label class="q"><input type="radio" name="rq" value="uhd"><span><b>4K Ultra HD</b> <em>15 Mbit/s</em><br><small>About what streaming services use for 4K. Needs a fast connection at both ends.</small></span></label>
<label class="q"><input type="radio" name="rq" value="fhdHigh"><span><b>1080p Full HD High</b> <em>8 Mbit/s</em><br><small>Sharper 1080p for fast connections.</small></span></label>
<label class="q"><input type="radio" name="rq" value="fhd"><span><b>1080p Full HD</b> <em>5 Mbit/s · recommended</em><br><small>About what streaming services use for Full HD. Works on most home connections.</small></span></label>
<label class="q"><input type="radio" name="rq" value="hd"><span><b>720p HD</b> <em>3 Mbit/s</em><br><small>Good for mobile networks and slower connections.</small></span></label>
<label class="q"><input type="radio" name="rq" value="custom"><span><b>Custom</b> <input id="rqMbps" type="number" min="0.5" max="100" step="0.5" style="width:90px;display:inline-block;padding:4px 8px;margin:0 6px"> Mbit/s<br><small>Your own limit. Strøm picks 720p, 1080p or 4K to fit it.</small></span></label>
</div>
<small id="encoderInfo" style="display:block;margin-top:6px"></small>
</section>
<section class="page" data-page="web" hidden><h1>Strøm Web</h1><p class="lead">Watch your library in any web browser, anywhere. <span id="webHow">Set up Strøm Cloud first.</span></p><p id="webIntroRow" hidden><button type="button" id="webIntroBtn" style="margin-top:0;background:#2a2050">Show how to connect…</button></p>
<div id="webPending"></div>
<label>Browsers that can use your library</label><div id="webApproved"><small>None yet.</small></div>
</section>
<section class="page" data-page="livetv" hidden><h1>Live TV</h1><p class="lead">Watch TV channels from playlists (M3U) that you add yourself. Strøm does not come with any channels, and you should only add playlists you have the right to use. Live TV is never shared with friends.</p>
<div id="ltOff"><button type="button" id="ltEnable" style="margin-top:0">Turn on Live TV</button></div>
<div id="ltMain" hidden>
<label>Tab</label><select id="ltCat" style="max-width:260px"></select>
<label>Add a playlist <small>(an address that starts with http:// or https://)</small></label><div style="display:flex;gap:8px;max-width:640px"><input id="ltUrl" placeholder="https://example.com/channels.m3u"><button type="button" id="ltAdd" style="margin:0;padding:0 18px">Add</button></div><small id="ltMsg"></small>
<label>Your playlists</label><div id="ltLists"><small>No playlists yet.</small></div>
<div id="ltCountriesBox" hidden><label>Ready-made lists for testing <small>(public lists, one per country. Tick the countries you want; only those are added.)</small></label><input id="ltFilter" placeholder="Search for a country" style="max-width:300px"><div id="ltCountries" style="max-height:280px;overflow:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:2px 12px;margin-top:8px"></div></div>
<label>Which channels work</label><div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><button type="button" id="ltCheck" style="margin:0">Check which channels work</button><span id="ltCheckState"></span></div><small>Many free channels are old or blocked in your country. The check tries a few at a time, and a channel is also marked when someone plays it.</small>
<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="ltHide" style="width:auto"> Hide channels that did not work</label>
</div></section>
<section class="page" data-page="sharing" hidden><h1>Sharing</h1><p class="lead">Share your library with friends who also run Strøm, and watch theirs. Nothing is shared until you approve, and you choose which categories each person sees. They never see file names, folders or what you have watched.</p><label>Your Strøm ID <small>(give it to a friend: they add it in their TV app under Settings → Shared libraries)</small></label><div style="display:flex;gap:8px;max-width:420px"><input id="shareMyId" readonly placeholder="Set up Strøm Cloud first"><button id="shareCopy" type="button" style="margin:0;padding:0 16px;background:#3a2a5a">Copy</button></div><div id="sharePending"></div><label>People who can see your library</label><div id="sharePeople"><small>Nobody yet.</small></div><label>Libraries you have added <small>(normally done on the TV; you can also add one here)</small></label><div id="shareLibs"><small>None yet.</small></div><div id="shareTest" hidden style="border:1px solid #2c2350;border-radius:10px;padding:12px;margin:10px 0;background:#15102a"><b>Test playback</b> <small>(until the TV apps can do it: the film is converted on your friend's PC, by their Remote quality, and comes here)</small><div style="display:flex;gap:8px;margin-top:8px"><select id="shareTestPick" style="flex:1"></select><button id="shareTestStart" type="button" style="margin:0;padding:0 16px">Start</button><button id="shareTestStop" type="button" style="margin:0;padding:0 16px;background:#3a2a5a">Stop</button></div><small id="shareTestOut" style="display:block;margin-top:8px;word-break:break-all"></small></div><div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap"><input id="shareCode" placeholder="Friend's Strøm ID, for example SC-5041392A" style="flex:2;min-width:220px"><input id="shareLabel" maxlength="40" placeholder="Name on the tab (optional)" style="flex:1;min-width:160px"><button id="shareAdd" type="button" style="margin:0;padding:0 18px;white-space:nowrap">Add library</button></div><small id="shareMsg" style="display:block;margin-top:6px"></small></section><section class="page" data-page="watching" hidden><h1>Watching</h1><p class="lead">Who is watching your films from outside the home right now: in Strøm Web and through Sharing. Your own TVs at home are never counted or limited, and always go first when your PC has a lot to convert.</p><label>Watching now</label><small id="watchRate" style="display:block;margin:-4px 0 6px;opacity:.75"></small><div id="watchList"><small>Nobody is watching from outside right now.</small></div><div id="watchLimited"></div><div class="row"><div><label>Films at the same time from outside</label><select id="limitAway"><option value="1">1</option><option value="2">2</option><option value="3">3</option><option value="4">4</option><option value="5">5</option><option value="6">6</option><option value="7">7</option><option value="8">8</option><option value="9">9</option><option value="10">10</option></select><small style="display:block;margin-top:6px;opacity:.7">Strøm Web and friends together. When it is full, the next person gets a message to try again later. Every film converted for someone takes a share of your PC and your upload.</small></div><div><label>Films at the same time per friend</label><select id="limitPerFriend"><option value="1">1</option><option value="2">2</option><option value="3">3</option><option value="4">4</option><option value="5">5</option></select><small style="display:block;margin-top:6px;opacity:.7">So one friend cannot take every place. Each Strøm Web browser plays one film at a time: starting another one replaces the first.</small></div></div><label>Upload for Strøm</label><select id="uploadLimitMbps" style="max-width:320px"><option value="0">No limit</option><option value="5">5 Mbit/s</option><option value="10">10 Mbit/s</option><option value="20">20 Mbit/s</option><option value="30">30 Mbit/s</option><option value="50">50 Mbit/s</option><option value="100">100 Mbit/s</option><option value="250">250 Mbit/s</option></select><small style="display:block;margin-top:6px;opacity:.7">The most Strøm may send outside the home in total. Set it a little below your internet's upload speed (a speed test shows it). Everyone watching then takes turns fairly, and new films are converted to a smaller picture when the upload is shared. Your TVs at home are not affected.</small></section><section class="page" data-page="posters" hidden><h1>Posters</h1><p class="lead">Use your own poster for a film or series. It is shown everywhere: in the TV apps, in Strøm Web and for friends you share with. TMDB will not change it until you go back to the TMDB poster.</p><div style="display:flex;gap:8px;flex-wrap:wrap;margin:10px 0"><input id="posterSearch" placeholder="Search for a title" style="flex:1;min-width:200px;margin:0"><select id="posterKind" style="max-width:220px;margin:0"><option value="">Films and series</option><option value="movie">Films</option><option value="tv">Series</option><option value="custom">Only your own posters</option></select></div><small id="posterMsg" style="display:block;margin:4px 0 10px;min-height:1.2em"></small><div id="posterGrid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:14px"><small>Loading…</small></div><input type="file" id="posterFile" accept="image/jpeg,image/png,image/webp" hidden><small style="display:block;margin-top:12px;opacity:.7">JPEG, PNG or WebP. A tall picture (2:3, for example 1000 × 1500) looks best. It is made smaller automatically.</small></section><section class="page" data-page="storage" hidden><h1>Storage</h1><p class="lead">Where Strøm keeps its files on this PC, and how much they take.</p><label>Your data <small>(settings, your Strøm ID, friends, where you stopped watching, covers and your own posters)</small></label><input id="stData" readonly style="max-width:640px"><small style="display:block;margin-top:6px;opacity:.7">Always in Windows' own folder for app data, so nothing is lost when Strøm is updated. The button below never touches it.</small><label>Temporary files folder</label><div style="display:flex;gap:8px;max-width:640px"><input id="stTemp" placeholder="Standard: the same folder as your data" style="margin:0"><button id="stTempSave" type="button" style="margin:0;padding:0 16px">Save</button></div><small style="display:block;margin-top:6px;opacity:.7">Film pieces while a film plays (a Dolby Vision film can use several GB), seek-bar thumbnails, subtitles taken out of films and music converted for web browsers. Strøm makes them again by itself when needed. If drive C: is getting full, choose a folder on a big local disk, for example D:\\StromTemp. Leave the box empty for the standard folder. A NAS or network folder works, but a film can stop if the network is slow or the NAS goes to sleep. A new folder is used the next time Strøm starts, and what is left in the old one is then removed.</small><small id="stTempMsg" style="display:block;margin-top:6px"></small><label>What it takes</label><div id="stParts"><small>Reading…</small></div><button id="stClear" type="button" style="background:#3a2a5a">Clear temporary files</button><small id="stClearMsg" style="display:block;margin-top:6px"></small></section><div class="savebar"><button id="save">Save</button><span id="msg"></span></div></main></div>
<script>
const $=i=>document.getElementById(i);
let cats=[{id:'movies',name:'Movies',type:'movie',locked:true},{id:'tv',name:'TV series',type:'tv',locked:true}];
const catOpts=sel=>{const v=sel.dataset.cat||'movies';sel.innerHTML='';cats.filter(c=>c.type!=='livetv').forEach(c=>{const o=document.createElement('option');o.value=c.id;o.textContent=c.name||'(unnamed)';sel.appendChild(o);});sel.value=cats.some(c=>c.id===v)?v:'movies';sel.dataset.cat=sel.value;};
const refreshFolderCats=()=>document.querySelectorAll('.frow select').forEach(catOpts);
const renderCats=()=>{const box=$('cats');box.innerHTML='';cats.forEach((c,i)=>{const d=document.createElement('div');d.className='crow';const n=document.createElement('input');n.value=c.name;n.placeholder='Category name, for example Documentaries';n.disabled=!!c.locked;n.oninput=()=>{c.name=n.value;refreshFolderCats();};const t=document.createElement('select');t.innerHTML='<option value="movie">Movies (one file each)</option><option value="tv">TV series (seasons)</option><option value="music">Music (albums)</option><option value="livetv">Live TV (channels from playlists)</option>';t.value=c.type;t.disabled=!!c.locked;t.onchange=()=>{c.type=t.value;};d.appendChild(n);d.appendChild(t);if(!c.locked){const x=document.createElement('button');x.type='button';x.textContent='✕';x.onclick=()=>{cats.splice(i,1);renderCats();refreshFolderCats();};d.appendChild(x);}else d.appendChild(document.createElement('span'));box.appendChild(d);});};
const addRow=(p,c)=>{const d=document.createElement('div');d.className='frow';d.innerHTML='<input placeholder="Folder path"><select></select><button type="button">✕</button>'+(window.stromDesktop?'<button type="button" class="br">Browse…</button>':'');d.children[0].value=p||'';const sel=d.children[1];sel.dataset.cat=c||'movies';sel.onchange=()=>{sel.dataset.cat=sel.value;};catOpts(sel);d.children[2].onclick=()=>d.remove();if(d.children[3]){d.style.gridTemplateColumns='1fr 190px 44px 100px';d.children[3].onclick=async()=>{const p=await window.stromDesktop.pickFolder();if(p)d.children[0].value=p;};}$('folders').appendChild(d);};
renderCats();
$('addcat').onclick=()=>{cats.push({id:'c-'+Date.now().toString(36),name:'',type:'movie'});renderCats();refreshFolderCats();const rows=$('cats').children;rows[rows.length-1].firstChild.focus();};
$('add').onclick=()=>addRow('','movies');
const CLOUD_TXT={off:'Strøm Cloud is off — local network only.',connecting:'Connecting to Strøm cloud…',ok:'Connected.',offline:'Strøm cloud could not be reached. Strøm keeps trying.',error:'Strøm cloud answered with an error'};
function showCloud(s){const c=s.cloud||s;cloudDot(c.state);$('instId').value=c.id||'';const t=CLOUD_TXT[c.state]||'';$('cloudState').textContent=t+(c.state==='error'&&c.error?': '+c.error:'')+(c.state==='ok'&&c.expiresAt?' Valid until '+new Date(c.expiresAt).toLocaleDateString()+' (renewed automatically while Strøm runs).':'');}
$('copyId').onclick=async()=>{const v=$('instId').value;if(!v)return;try{await navigator.clipboard.writeText(v);}catch(e){$('instId').select();document.execCommand('copy');}$('copyId').textContent='Copied';setTimeout(()=>{$('copyId').textContent='Copy';},1500);};
function esc(t){return String(t).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
const left=t=>{const m=Math.max(1,Math.round((t-Date.now())/60000));return m<60?m+' min':Math.floor(m/60)+' h '+(m%60)+' min';};
async function webAction(id,action){const r=await (await fetch('/api/web/devices/'+id+'/'+action,{method:'POST'})).json();if(r.error)alert(r.error);loadWeb();}
async function loadWeb(){let w;try{w=await (await fetch('/api/web/devices')).json();}catch(e){return;}
$('webPending').innerHTML=w.pending.map(p=>'<div style="border:1px solid #6b4bd8;border-radius:10px;padding:12px;margin:10px 0;background:#1d1636"><b>'+esc(p.name)+'</b> wants to use your library.<br>Code: <b style="font-size:20px;letter-spacing:3px">'+esc(p.code)+'</b> <small>Approve only if the browser shows the same code.</small><div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap"><button type="button" style="margin:0;padding:8px 16px" data-id="'+p.id+'" data-act="tonight">For tonight</button><button type="button" style="margin:0;padding:8px 16px" data-id="'+p.id+'" data-act="approve">Always</button><button type="button" style="margin:0;padding:8px 16px;background:#3a2a5a" data-id="'+p.id+'" data-act="deny">Deny</button></div><small style="display:block;margin-top:6px;opacity:.7">For tonight stops by itself after 24 hours.</small></div>').join('');
const bd=$('webBadge');bd.textContent=w.pending.length;bd.style.display=w.pending.length?'grid':'none';
$('webApproved').innerHTML=w.approved.length?w.approved.map(d=>'<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0;flex-wrap:wrap"><span>'+esc(d.name)+' <small>added '+new Date(d.addedAt).toLocaleDateString()+(d.lastSeen?' · last used '+new Date(d.lastSeen).toLocaleString():'')+(d.expiresAt?' · runs out in '+left(d.expiresAt):'')+(d.approver?' · can approve others'+(d.notifications?' · gets notifications':' · notifications off (turn them on in Strøm Web on that phone)'):'')+'</small></span><span style="display:flex;gap:6px"><button type="button" style="margin:0;padding:4px 12px;background:'+(d.approver?'#6b4bd8':'#3a2a5a')+'" data-id="'+d.id+'" data-act="'+(d.approver?'approver-off':'approver-on')+'" title="Use this for your own phone. It can then approve new browsers, so only mark a device you keep safe.">'+(d.approver?'Can approve others ✓':'My device – can approve others')+'</button><button type="button" style="margin:0;padding:4px 12px;background:#3a2a5a" data-id="'+d.id+'" data-act="remove">Remove</button></span></div>').join(''):'<small>None yet.</small>';}
for(const c of ['webPending','webApproved'])$(c).addEventListener('click',e=>{const b=e.target.closest('button[data-act]');if(b)webAction(b.dataset.id,b.dataset.act);});
loadWeb();setInterval(loadWeb,4000);

let ltBuilt=false,ltTimer=null,ltCat='';
const ltJ=(url,body)=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})}).then(r=>r.json());
function ltBuild(codes){const dn=window.Intl&&Intl.DisplayNames?new Intl.DisplayNames(['en'],{type:'region'}):null;const rows=codes.map(c=>{let n=c.toUpperCase();try{if(dn)n=dn.of(c.toUpperCase())||n;}catch(e){}return{c:c,n:n};}).sort((a,b)=>a.n.localeCompare(b.n));
$('ltCountries').innerHTML=rows.map(r=>'<label style="display:flex;gap:6px;align-items:center;margin:0;font-weight:400" data-n="'+esc(r.n.toLowerCase())+'"><input type="checkbox" style="width:auto" value="'+r.c+'"> '+esc(r.n)+'</label>').join('');ltBuilt=true;}
function ltSave(){clearTimeout(ltTimer);ltTimer=setTimeout(async()=>{ltTimer=null;const codes=[].slice.call($('ltCountries').querySelectorAll('input:checked')).map(i=>i.value);const r=await ltJ('/api/livetv/admin/countries',{cat:ltCat,codes:codes});if(r.error)$('ltMsg').textContent=r.error;loadLive();},900);}
async function loadLive(){let d;try{d=await (await fetch('/api/livetv/admin')).json();}catch(e){return;}
$('ltOff').hidden=d.cats.length>0;$('ltMain').hidden=!d.cats.length;if(!d.cats.length)return;
const sel=$('ltCat');if(document.activeElement!==sel){const keep=sel.value;sel.innerHTML=d.cats.map(c=>'<option value="'+esc(c.id)+'">'+esc(c.name)+'</option>').join('');sel.value=d.cats.some(c=>c.id===keep)?keep:d.cats[0].id;}
ltCat=sel.value;const mine=d.lists.filter(l=>l.cat===ltCat);
$('ltLists').innerHTML=mine.length?mine.map(l=>'<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:5px 0;flex-wrap:wrap"><span>'+esc(l.name)+' <small>'+(l.reading?'reading…':l.error?esc(l.error):l.channels+' channels')+'</small></span><button type="button" style="margin:0;padding:4px 12px;background:#3a2a5a" data-rm="'+l.id+'">Remove</button></div>').join(''):'<small>No playlists yet.</small>';
$('ltCountriesBox').hidden=!d.countries.length;
if(d.countries.length){if(!ltBuilt)ltBuild(d.countries);if(!ltTimer){const on=mine.filter(l=>l.country).map(l=>l.country);for(const i of $('ltCountries').querySelectorAll('input'))i.checked=on.indexOf(i.value)>=0;}}
const ck=d.check;$('ltCheck').textContent=ck&&ck.running?'Stop checking':'Check which channels work';$('ltCheck').dataset.run=ck&&ck.running?'1':'';
$('ltCheckState').textContent=ck?(ck.running?'Checking… '+ck.done+' of '+ck.total:'Last check: '+ck.ok+' work, '+ck.dead+' did not'):'';
if(document.activeElement!==$('ltHide'))$('ltHide').checked=!!d.hideDead;}
$('ltEnable').onclick=async()=>{await ltJ('/api/livetv/admin/enable');loadLive();};
$('ltCat').onchange=()=>{ltCat=$('ltCat').value;loadLive();};
$('ltAdd').onclick=async()=>{const u=$('ltUrl').value.trim();if(!u)return;const r=await ltJ('/api/livetv/admin/playlist',{cat:ltCat,url:u});$('ltMsg').textContent=r.ok?'Added. Reading the channels…':(r.error||'Could not add it.');if(r.ok)$('ltUrl').value='';loadLive();};
$('ltLists').addEventListener('click',async e=>{const b=e.target.closest('button[data-rm]');if(!b)return;await ltJ('/api/livetv/admin/playlist/remove',{id:b.dataset.rm});loadLive();});
$('ltCountries').addEventListener('change',ltSave);
$('ltFilter').oninput=()=>{const q=$('ltFilter').value.trim().toLowerCase();for(const l of $('ltCountries').children)l.style.display=!q||l.dataset.n.indexOf(q)>=0?'':'none';};
$('ltCheck').onclick=async()=>{if($('ltCheck').dataset.run)await ltJ('/api/livetv/admin/check/cancel');else await ltJ('/api/livetv/admin/check',{cat:ltCat,force:true});loadLive();};
$('ltHide').onchange=async()=>{await ltJ('/api/livetv/admin/hide-dead',{on:$('ltHide').checked});};
loadLive();setInterval(loadLive,3000);
let shareCats=[];
const STATE_TEXT={waiting:'Waiting for approval',approved:'Shared with you',denied:'Declined',removed:'No longer shared'};
const catBoxes=(id,chosen)=>shareCats.map(c=>'<label style="display:inline-flex;gap:6px;align-items:center;margin:6px 14px 0 0;font-weight:400"><input type="checkbox" style="width:auto" data-share="'+id+'" value="'+esc(c.id)+'"'+(chosen.includes(c.id)?' checked':'')+'>'+esc(c.name)+'</label>').join('');
const pickedCats=id=>[...document.querySelectorAll('input[data-share="'+id+'"]')].filter(x=>x.checked).map(x=>x.value);
async function shareCall(method,url,body){let r;try{r=await (await fetch(url,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined})).json();}catch(e){r={error:'Strøm did not answer.'};}if(r.error)alert(r.error);loadShares();return r;}
let shareBusy=false;
async function loadShares(){if(shareBusy)return;let s;try{s=await (await fetch('/api/sharing')).json();}catch(e){return;}
if(document.activeElement&&document.activeElement.dataset&&document.activeElement.dataset.share)return;
shareCats=s.categories;$('shareMyId').value=s.myId||'';
$('sharePending').innerHTML=s.requests.map(p=>'<div style="border:1px solid #6b4bd8;border-radius:10px;padding:12px;margin:10px 0;background:#1d1636"><b>'+esc(p.name)+'</b> <small>'+p.id+'</small> asks to see your library.<div><small>Share these categories:</small></div>'+catBoxes(p.id,shareCats.map(c=>c.id))+'<div style="display:flex;gap:8px;margin-top:10px"><button type="button" style="margin:0;padding:8px 16px" data-id="'+p.id+'" data-act="approve">Approve</button><button type="button" style="margin:0;padding:8px 16px;background:#3a2a5a" data-id="'+p.id+'" data-act="deny">Deny</button></div></div>').join('');
const bd=$('shareBadge');bd.textContent=s.requests.length;bd.style.display=s.requests.length?'grid':'none';
$('sharePeople').innerHTML=s.people.length?s.people.map(p=>'<div style="border:1px solid #2c2350;border-radius:10px;padding:12px;margin:10px 0;background:#15102a"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><span><b>'+esc(p.name)+'</b> <small>'+p.id+' · since '+new Date(p.addedAt).toLocaleDateString()+'</small></span><button type="button" style="margin:0;padding:4px 12px;background:#3a2a5a" data-id="'+p.id+'" data-act="unshare">Remove</button></div>'+catBoxes(p.id,p.cats)+'</div>').join(''):'<small>Nobody yet.</small>';
$('shareLibs').innerHTML=s.libraries.length?s.libraries.map(l=>'<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0"><span><b>'+esc(l.name)+'</b> <small>'+l.id+' · '+(STATE_TEXT[l.state]||l.state)+(l.note==='offline'?' (their server is offline; Strøm keeps asking)':'')+'</small>'+(l.state==='approved'?' <a href="/api/tv/share/'+l.id+'?refresh=1" target="_blank" style="color:#b9a8ff;font-size:13px">Show what you see (test)</a> · <a href="#" data-test="'+l.id+'" style="color:#b9a8ff;font-size:13px">Test playback</a>':'')+'</span><button type="button" style="margin:0;padding:4px 12px;background:#3a2a5a" data-id="'+l.id+'" data-act="leave">Remove</button></div>').join(''):'<small>None yet.</small>';}
$('sharePending').addEventListener('click',e=>{const b=e.target.closest('button[data-act]');if(!b)return;const id=b.dataset.id;
if(b.dataset.act==='approve'){const c=pickedCats(id);if(!c.length)return alert('Pick at least one category to share.');shareCall('POST','/api/sharing/requests/'+id+'/approve',{cats:c});}
else if(confirm('Deny this request? That server cannot ask again for a day.'))shareCall('POST','/api/sharing/requests/'+id+'/deny');});
$('sharePeople').addEventListener('click',e=>{const b=e.target.closest('button[data-act]');if(b&&confirm('Stop sharing your library with this person?'))shareCall('DELETE','/api/sharing/people/'+b.dataset.id);});
$('sharePeople').addEventListener('change',e=>{const id=e.target.dataset.share;if(!id)return;const c=pickedCats(id);if(!c.length){e.target.checked=true;return alert('Keep at least one category, or remove the person.');}shareCall('POST','/api/sharing/people/'+id,{cats:c});});
$('shareLibs').addEventListener('click',e=>{const b=e.target.closest('button[data-act]');if(b&&confirm('Remove this library?'))shareCall('DELETE','/api/shares/'+b.dataset.id);});
$('shareAdd').onclick=async()=>{$('shareMsg').textContent='Asking…';let r;try{r=await (await fetch('/api/shares',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:$('shareCode').value,label:$('shareLabel').value})})).json();}catch(e){r={error:'Strøm did not answer.'};}
$('shareMsg').textContent=r.error||'Asked. It shows up when your friend approves.';if(!r.error){$('shareCode').value='';$('shareLabel').value='';}loadShares();};
let testLib='',testSession=null;
$('shareLibs').addEventListener('click',async e=>{const a=e.target.closest('a[data-test]');if(!a)return;e.preventDefault();testLib=a.dataset.test;$('shareTest').hidden=false;$('shareTestOut').textContent='Loading the library…';
let c;try{c=await (await fetch('/api/tv/share/'+testLib)).json();}catch(x){c={message:'Strøm did not answer.'};}
const opts=[];(c.sections||[]).forEach(sec=>{(sec.movies||[]).forEach(m=>opts.push([m.id,m.title+(m.year?' ('+m.year+')':'')]));(sec.shows||[]).forEach(sh=>(sh.seasons||[]).forEach(se=>se.episodes.forEach(ep=>opts.push([ep.id,sh.title+' S'+se.season+'E'+ep.episode+(ep.title?' '+ep.title:'')]))));});
$('shareTestPick').innerHTML=opts.map(o=>'<option value="'+o[0]+'">'+esc(o[1])+'</option>').join('');$('shareTestOut').textContent=opts.length?'Pick a film and press Start.':(c.message||'Nothing shared.');});
$('shareTestStart').onclick=async()=>{const id=$('shareTestPick').value;if(!id)return;$('shareTestOut').textContent='Asking your friend’s server to start…';
let r;try{r=await (await fetch('/api/tv/share/'+testLib+'/play/'+id,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).json();}catch(x){r={error:'Strøm did not answer.'};}
if(r.error||!r.url){$('shareTestOut').textContent=r.error||'No address came back.';return;}testSession=r;const u=location.origin+r.url;
$('shareTestOut').innerHTML='Started ('+esc(r.video||'original picture')+'). Open this address in VLC (Media → Open Network Stream), give it 10–20 seconds:<br><b>'+esc(u)+'</b>';};
$('shareTestStop').onclick=async()=>{if(!testSession)return;await fetch(testSession.url.replace(/index[.]m3u8$/,'').replace(/[/]$/,''),{method:'DELETE'}).catch(()=>{});testSession=null;$('shareTestOut').textContent='Stopped.';};
$('shareCopy').onclick=()=>{const v=$('shareMyId').value;if(v&&navigator.clipboard)navigator.clipboard.writeText(v);};
loadShares();setInterval(loadShares,4000);
const ago=t=>{const m=Math.round((Date.now()-t)/60000);return m<1?'just now':m<60?m+' min':Math.floor(m/60)+' h '+(m%60)+' min';};
async function loadWatching(){let s;try{s=await (await fetch('/api/activity')).json();}catch(e){return;}
const u=s.upload||{};$('watchRate').textContent=u.mbps>0||u.limitMbps>0?'Sending now: '+(u.mbps||0)+' Mbit/s'+(u.limitMbps?' of '+u.limitMbps:''):'';const n=s.plays.length,bd=$('watchBadge');bd.textContent=n;bd.style.display=n?'grid':'none';bd.style.background=n?'#3a8f5c':'';
$('watchList').innerHTML=n?s.plays.map(p=>'<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;border:1px solid #2c2350;border-radius:10px;padding:10px 12px;margin:8px 0;background:#15102a"><span><b>'+esc(p.title||'A film')+'</b><br><small>'+esc(p.who.name)+' · '+(p.who.kind==='friend'?'friend':'Strøm Web')+' · '+(p.kind==='live'?(p.why?esc(p.why):'converted'):'sent unchanged')+' · '+ago(p.startedAt)+'</small></span><button type="button" style="margin:0;padding:6px 14px;background:#3a2a5a" data-stop="'+p.id+'">Stop</button></div>').join('')+'<small>'+n+' of '+s.limits.away+' places in use.</small>':'<small>Nobody is watching from outside right now.</small>';
$('watchLimited').innerHTML=(s.timeLimited||[]).length?'<label>Browsers with time-limited access</label>'+s.timeLimited.map(d=>'<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;border:1px solid #2c2350;border-radius:10px;padding:10px 12px;margin:8px 0;background:#15102a"><span><b>'+esc(d.name)+'</b><br><small>Strøm Web · runs out in '+left(d.expiresAt)+'</small></span><button type="button" style="margin:0;padding:6px 14px;background:#3a2a5a" data-endweb="'+d.id+'">End now</button></div>').join(''):'';}
$('watchLimited').addEventListener('click',async e=>{const b=e.target.closest('button[data-endweb]');if(!b||!confirm('End access for this browser now? It has to ask again.'))return;await fetch('/api/web/devices/'+b.dataset.endweb+'/remove',{method:'POST'}).catch(()=>{});loadWatching();loadWeb();});
$('watchList').addEventListener('click',async e=>{const b=e.target.closest('button[data-stop]');if(!b||!confirm('Stop this film for them?'))return;await fetch('/api/activity/'+b.dataset.stop+'/stop',{method:'POST'}).catch(()=>{});loadWatching();});
loadWatching();setInterval(loadWatching,4000);
let defaultCloudUrl='';
function syncForwardingChoice(){const enabled=!!$('cloudUrl').value.trim();$('upnp').disabled=!enabled;if(!enabled)$('upnp').checked=false;}
$('cloudUrl').oninput=syncForwardingChoice;
$('enableCloud').onclick=()=>{if(!$('cloudUrl').value.trim())$('cloudUrl').value=defaultCloudUrl;syncForwardingChoice();$('cloudUrl').focus();};
function showRange(s){const n=+$('p2pConnections').value||10,p=+$('p2pPort').value||46100,c=s&&s.p2p&&s.p2p.connections;$('p2pRange').textContent='UDP ports '+p+'–'+(p+n-1)+(c?' · '+c.used+' of '+c.max+' in use now':'');}
$('p2pConnections').onchange=()=>showRange();$('p2pPort').oninput=()=>showRange();
function showUpnp(u,port,n){n=n||10;const r=port+'–'+(port+n-1);const t={off:'Automatic port forwarding is off or has not started yet.',working:'Opening the ports on your router…',
open:'UDP ports '+r+' are open on your router'+(u.externalIp?' (internet address '+u.externalIp+')':'')+'. Phones and friends on other networks can connect.',
'no-upnp':'Your router did not answer (UPnP is off). Open UDP ports '+r+' to this PC'+(u.internal?' ('+u.internal+')':'')+' in your router, or turn on UPnP there.',
failed:'Your router refused to open the ports'+(u.error?' ('+u.error+')':'')+'. Open UDP ports '+r+' to this PC'+(u.internal?' ('+u.internal+')':'')+' in your router.'}[u.state]||'';
$('upnpState').textContent=t+(u.shared?' Note: your internet provider shares one internet address between customers (CGNAT), so opened ports cannot be reached from outside. Ask your provider for a public IP address.':'');}
function showLibraryCheck(c){const t=(ms)=>new Date(ms).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});let x='';if(c.error)x='The last check failed: '+c.error;else if(c.lastAt)x='Last checked '+t(c.lastAt)+' · '+(c.first?c.total+' titles in the folders':c.added?c.added+' new: '+c.addedNames.join(', ')+(c.added>c.addedNames.length?', …':''):'nothing new')+(c.removed?' · '+c.removed+' gone':'');else x=c.every==='off'?'Not checked yet.':'Not checked yet: the first check runs about a minute after Strøm starts.';if(x.slice(-1)!=='.')x+='.';if(c.every==='off')x+=' Automatic checks are off.';else if(c.nextAt)x+=' Next check about '+t(c.nextAt)+'.';$('libraryCheckState').textContent=x;}
$('libraryCheckNow').onclick=async()=>{const b=$('libraryCheckNow');b.disabled=true;$('libraryCheckState').textContent='Checking the folders…';try{showLibraryCheck(await (await fetch('/api/library/check',{method:'POST'})).json());}catch(e){$('libraryCheckState').textContent='Could not check: '+e.message;}b.disabled=false;};
function fmtBytes(n){n=Number(n)||0;return n>=1073741824?(n/1073741824).toFixed(1)+' GB':n>=1048576?Math.round(n/1048576)+' MB':n>=1024?Math.round(n/1024)+' KB':n+' B';}
let stLoaded=false;
async function loadStorage(){try{showStorage(await (await fetch('/api/storage')).json());}catch(e){$('stParts').innerHTML='<small>Could not be read.</small>';}}
function showStorage(s){$('stData').value=s.dataDir||'';if(!stLoaded){$('stTemp').value=s.tempFolder||'';stLoaded=true;}
$('stTempMsg').innerHTML=s.problem?'<span style="color:#ff8a8a">'+esc(s.problem)+'</span>':s.restartNeeded?'<span style="color:#ffcf6b">Saved. Restart Strøm to start using it. In use until then: '+esc(s.tempInUse)+'</span>':'In use: '+esc(s.tempInUse)+(s.network?' <span style="color:#ffcf6b">(a network folder)</span>':'');
const row=(a,b,st)=>'<tr><td style="padding:4px 0;'+(st||'')+'">'+a+'</td><td style="text-align:right;white-space:nowrap;'+(st||'')+'">'+b+'</td></tr>';
$('stParts').innerHTML='<table style="width:100%;max-width:640px;border-collapse:collapse">'+(s.parts||[]).map(p=>row(esc(p.label),fmtBytes(p.bytes))).join('')+row('<b>Temporary files in total</b>','<b>'+fmtBytes(s.tempBytes)+'</b>','border-top:1px solid #2c2350')+row('Covers from TMDB <small>(kept)</small>',fmtBytes(s.covers&&s.covers.bytes),'opacity:.7;padding-top:10px')+row('Your own posters <small>(kept)</small>',fmtBytes(s.customPosters&&s.customPosters.bytes),'opacity:.7')+'</table>';}
$('stTempSave').onclick=async()=>{const r=await fetch('/api/storage',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({tempFolder:$('stTemp').value})});const j=await r.json().catch(()=>({}));if(!r.ok){$('stTempMsg').innerHTML='<span style="color:#ff8a8a">'+esc(j.error||'Could not be saved.')+'</span>';return;}showStorage(j);};
$('stClear').onclick=async()=>{if(!confirm('Clear the temporary files?\\n\\nA film that is playing now is not interrupted. Your settings, your Strøm ID and your posters are kept.'))return;$('stClear').disabled=true;$('stClearMsg').textContent='Clearing…';try{const j=await (await fetch('/api/storage/clear',{method:'POST'})).json();$('stClearMsg').textContent=fmtBytes(j.freed)+' cleared'+(j.skipped?' ('+j.skipped+' in use, left alone)':'')+'.';showStorage(j);}catch(e){$('stClearMsg').textContent='Could not be cleared.';}$('stClear').disabled=false;};
let posters=null,posterTarget='';
async function loadPosters(){if(posters)return renderPosters();try{posters=(await (await fetch('/api/posters')).json()).titles||[];renderPosters();}catch(e){$('posterGrid').innerHTML='<small>The library could not be read.</small>';}}
function renderPosters(){const q=$('posterSearch').value.trim().toLowerCase(),k=$('posterKind').value;const list=posters.filter(t=>(!q||String(t.title).toLowerCase().includes(q))&&(!k||(k==='custom'?t.custom:t.kind===k)));
$('posterGrid').innerHTML=list.length?list.slice(0,300).map(t=>'<div style="background:#15102a;border:1px solid #2c2350;border-radius:10px;padding:8px;display:flex;flex-direction:column"><div style="aspect-ratio:2/3;background:#0d0a1c;border-radius:6px;overflow:hidden;display:flex;align-items:center;justify-content:center">'+(t.poster?'<img loading="lazy" src="'+esc(t.poster)+'" alt="" style="width:100%;height:100%;object-fit:cover">':'<small style="opacity:.6">No poster</small>')+'</div><b style="display:block;font-size:13px;margin-top:6px;line-height:1.25">'+esc(t.title||'')+'</b><small style="opacity:.75">'+esc([t.year,t.kind==='tv'?'Series':'Film'].filter(Boolean).join(' · '))+(t.custom?' · <span style="color:#ffcf6b">your poster</span>':'')+'</small><button type="button" data-edit="'+t.id+'" style="margin:8px 0 0;padding:6px;width:100%">Change poster</button>'+(t.custom?'<button type="button" data-reset="'+t.id+'" style="margin:6px 0 0;padding:6px;width:100%;background:#3a2a5a">Use TMDB poster</button>':'')+'</div>').join('')+(list.length>300?'<small style="grid-column:1/-1">Showing 300 of '+list.length+'. Search to find the rest.</small>':''):'<small>'+(posters.length?'No titles match.':'No films or series in the library yet.')+'</small>';}
$('posterSearch').oninput=()=>posters&&renderPosters();$('posterKind').onchange=()=>posters&&renderPosters();
$('posterGrid').onclick=async(e)=>{const b=e.target.closest('button');if(!b)return;if(b.dataset.edit){posterTarget=b.dataset.edit;$('posterFile').value='';$('posterFile').click();return;}if(b.dataset.reset){const id=b.dataset.reset;try{const j=await (await fetch('/api/posters/'+id,{method:'DELETE'})).json();const t=posters.find(x=>x.id===id);if(t){t.custom=false;t.poster=j.poster||'';}renderPosters();$('posterMsg').textContent='Back to the TMDB poster.';}catch(err){$('posterMsg').textContent='That did not work.';}}};
$('posterFile').onchange=async()=>{const f=$('posterFile').files[0];if(!f||!posterTarget)return;$('posterMsg').textContent='Saving…';try{const r=await fetch('/api/posters/'+posterTarget,{method:'POST',headers:{'Content-Type':f.type||'application/octet-stream'},body:f});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||'The poster could not be saved.');const t=posters.find(x=>x.id===posterTarget);if(t){t.custom=true;t.poster=j.poster;}renderPosters();$('posterMsg').textContent='Saved. The TVs show it the next time they load the shelf.';}catch(err){$('posterMsg').textContent=err.message;}};
function showPage(k){if(!document.querySelector('.page[data-page="'+k+'"]'))k='library';for(const sct of document.querySelectorAll('.page'))sct.hidden=sct.dataset.page!==k;for(const b of document.querySelectorAll('.nav')){b.classList.toggle('active',b.dataset.page===k);if(b.dataset.page===k&&b.scrollIntoView)b.scrollIntoView({block:'nearest',inline:'center'});}try{history.replaceState(null,'','#'+k);}catch(e){}window.scrollTo(0,0);if($('save'))$('save').style.display=k==='posters'||k==='storage'?'none':'';if(k==='posters')loadPosters();if(k==='storage')loadStorage();}
for(const b of document.querySelectorAll('.nav'))b.onclick=()=>showPage(b.dataset.page);
showPage(location.hash.slice(1)||'library');window.addEventListener('hashchange',()=>{const k=location.hash.slice(1);if(!document.querySelector('.nav.active[data-page="'+k+'"]'))showPage(k);});
function cloudDot(st){const d=$('cloudDot');d.className='st'+(st==='ok'?' ok':st&&st!=='off'?' warn':'');}
let clearKey=false;$('tmdbclear').onclick=(e)=>{e.preventDefault();clearKey=true;$('tmdbsaved').textContent='The saved key will be removed when you press Save.';$('tmdb').placeholder='Paste a key or token';};
$('background').onchange=()=>{$('bgcustom').style.display=$('background').value==='custom'?'block':'none';};
if(window.stromDesktop){$('desk').style.display='block';$('back').style.display='inline';}
(async()=>{const s=await (await fetch('/api/setup')).json();$('passthrough').value=s.passthrough?'on':'off';$('refreshMatch').value=s.refreshMatch||'off';$('mode').value=s.mode||'both';if(!s.playerReady)$('mode').querySelector('[value=player]').disabled=true;$('mpvPath').value=s.mpvPath||'';if(s.categories&&s.categories.length){cats=s.categories;renderCats();}s.folders.forEach(f=>addRow(f.path,f.cat));if(!s.folders.length)addRow('','movies');for(const r of document.querySelectorAll('input[name=rq]'))r.checked=r.value===s.remoteQuality;$('rqMbps').value=s.remoteCustomMbps;$('encoderInfo').textContent='Picture conversion on this PC: '+s.encoder;
$('webPictureSubs').value=s.webPictureSubs||'burn';if(s.libraryCheck){$('libraryCheck').value=s.libraryCheck.every;showLibraryCheck(s.libraryCheck);}$('limitAway').value=String(s.limitAway||3);$('limitPerFriend').value=String(s.limitPerFriend||1);$('uploadLimitMbps').value=String(s.uploadLimitMbps||0);$('p2pPort').value=s.p2pPort;$('upnp').checked=s.upnp;$('p2pConnections').value=String(s.p2pConnections||10);showUpnp(s.upnpStatus||{},s.p2pPort,s.p2pConnections);showRange(s);
showCloud(s);if(window.stromDesktop&&window.stromDesktop.openWebIntro){$('webIntroRow').hidden=false;$('webIntroBtn').onclick=()=>window.stromDesktop.openWebIntro();}if(s.appUrl){$('webHow').innerHTML='Open <a href="'+esc(s.appUrl)+'" target="_blank">'+esc(s.appUrl.replace('https://','').replace('http://',''))+'</a> on any device, enter your installation ID and approve the browser here.';}if(s.privacyUrl)$('privacyLink').href=s.privacyUrl;
$('installName').value=s.installName||'';$('cloudUrl').value=s.cloudUrl||'';defaultCloudUrl=s.defaultCloudUrl||'';$('enableCloud').disabled=!defaultCloudUrl;syncForwardingChoice();if(s.tmdbKeySaved){$('tmdbsaved').style.display='block';$('tmdb').placeholder='Saved (hidden)';}$('tmdbSource').value=s.tmdbSource||'auto';$('tmdbUsing').textContent={own:'In use now: your own key.',cloud:'In use now: Strøm Cloud (shared key).',none:s.tmdbSource==='own'?'No key yet: paste your TMDB key below.':'Not available yet: waiting for Strøm Cloud. Check the address under Strøm Cloud, or add your own key.'}[s.tmdbUsing]||'';
const t=(await (await fetch('/api/tv/settings')).json());const v=t.settings||t;if(/^#/.test(v.background||'')){$('background').value='custom';$('bgcustom').value=v.background;$('bgcustom').style.display='block';v.background=undefined;}if(v.language&&![...$('language').options].some(o=>o.value===v.language))$('language').add(new Option(v.language,v.language));for(const k of ['pose','gridColumns','fit','sort','language','round','speed','quality','background','intro','audioConvert','refreshRate','dolbyVision','trailers','trickplay','preferredAudio','preferredSubtitle'])if(v[k]!==undefined)$(k).value=v[k];})();
$('save').onclick=async()=>{const J={method:'POST',headers:{'Content-Type':'application/json'}};
const sr=await (await fetch('/api/setup',{...J,body:JSON.stringify({libraryCheck:$('libraryCheck').value,limitAway:+$('limitAway').value,limitPerFriend:+$('limitPerFriend').value,uploadLimitMbps:+$('uploadLimitMbps').value,categories:cats.filter(c=>!c.locked&&c.name.trim()).map(c=>({id:c.id,name:c.name.trim(),type:c.type})),folders:[...document.querySelectorAll('.frow')].map(d=>({path:d.children[0].value,cat:d.children[1].value})),installName:$('installName').value,webPictureSubs:$('webPictureSubs').value,p2pPort:Number($('p2pPort').value)||46100,p2pConnections:+$('p2pConnections').value||10,upnp:$('upnp').checked,remoteQuality:(document.querySelector('input[name=rq]:checked')||{}).value,remoteCustomMbps:Number($('rqMbps').value)||5,cloudUrl:$('cloudUrl').value,tmdbApiKey:$('tmdb').value,tmdbSource:$('tmdbSource').value,clearTmdbKey:clearKey&&!$('tmdb').value.trim(),passthrough:$('passthrough').value==='on',refreshMatch:$('refreshMatch').value,mode:$('mode').value,mpvPath:$('mpvPath').value})})).json();
await fetch('/api/tv/settings',{...J,body:JSON.stringify({pose:$('pose').value,gridColumns:$('gridColumns').value,fit:$('fit').value,sort:$('sort').value,language:$('language').value,quality:$('quality').value,intro:$('intro').value,audioConvert:$('audioConvert').value,refreshRate:$('refreshRate').value,dolbyVision:$('dolbyVision').value,trailers:$('trailers').value,trickplay:$('trickplay').value,preferredAudio:$('preferredAudio').value,preferredSubtitle:$('preferredSubtitle').value,background:$('background').value==='custom'?$('bgcustom').value:$('background').value,round:Number($('round').value),speed:Number($('speed').value)})});
await fetch('/api/tv/refresh',{method:'POST'});if(sr.cloudError)$('cloudState').textContent=sr.cloudError;else setTimeout(async()=>{try{const status=await (await fetch('/api/cloud/status')).json();showCloud(status);showUpnp(status.upnp||{},Number($('p2pPort').value)||46100,+$('p2pConnections').value||10);}catch(e){}},1500);$('msg').textContent=window.stromDesktop?'Saved.':'Saved. Restart the TV app or press OK to refresh.';};
</script></body></html>`;
