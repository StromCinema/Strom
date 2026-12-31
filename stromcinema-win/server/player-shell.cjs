// Player only: this PC has no films of its own. It finds a Strøm server on the home network, shows that server's
// shelf and plays the films with mpv here. Nothing of the big server runs on this PC: no library, no Strøm Cloud,
// no P2P, no ports on the router, no announcing on the network.
//
// This module is the small local part, on 127.0.0.1 only:
//   /find          "Find your Strøm server": servers found on the network, or an address typed in
//   /player-setup  this PC's own settings: which server, where mpv is, sound passthrough, how this PC is used
//   /api/player/…  what those two pages use
// The shelf itself is loaded from the chosen server (see player-main.cjs), so it always matches the server's version
// and every call it makes goes to the same address it came from.
//
//   const shell = await require('./player-shell.cjs').start({ dataDir, port, portFallback, findServers, ping, onConnect, onChangeServer, onModeChange });

'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');

const MODES_HERE = ['both', 'server'];          // what this PC can switch to from Player only

/** "192.168.1.20", "http://192.168.1.20:5000/" or "nas.local" -> "host:port" (port 5000 if none), or '' */
function normalizeHost(input) {
  let s = String(input || '').trim();
  if (!s) return '';
  s = s.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  const m = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(s);
  if (!m || m[1].startsWith('.') || m[1].endsWith('.') || m[1].includes('..')) return '';
  const port = m[2] ? Number(m[2]) : 5000;
  if (!(port > 0 && port < 65536)) return '';
  return `${m[1].toLowerCase()}:${port}`;
}

/** asks http://host/api/ping; true only when a Strøm server answers */
function pingServer(host, ms = 2500) {
  return new Promise((resolve) => {
    const [hostname, port] = [host.slice(0, host.lastIndexOf(':')), Number(host.slice(host.lastIndexOf(':') + 1))];
    const req = http.get({ hostname, port, path: '/api/ping', timeout: ms }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 2000) body += c; });
      res.on('end', () => { try { resolve(res.statusCode === 200 && JSON.parse(body).service === 'strom'); } catch { resolve(false); } });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

/**
 * Strøm servers on the home network: first those that announce themselves (mDNS, "Strøm-<PC name>"), and when none
 * does, every address of the home network on the usual port. Every server found is asked /api/ping before it is listed.
 *   browse(ms) -> [{ host: 'ip:port', name }]   (mDNS; injected so it can be tested)
 *   lanAddress() -> '192.168.0.20' (this PC)      ping(host) -> boolean
 */
async function findServers({ browse, lanAddress, ping = pingServer, port = 5000, wait = 3000, scan = true }) {
  const found = new Map();
  let announced = [];
  try { announced = await browse(wait); } catch { announced = []; }
  for (const s of announced) {
    const host = normalizeHost(s.host);
    if (host && !found.has(host)) found.set(host, { host, name: String(s.name || '').slice(0, 80) });
  }
  const checked = await Promise.all([...found.values()].map(async (s) => ((await ping(s.host)) ? s : null)));
  const list = checked.filter(Boolean);
  if (list.length || !scan) return list;

  // nobody announced itself (some routers drop mDNS): try every address of this PC's home network
  const me = String(lanAddress() || '');
  const m = /^(\d+\.\d+\.\d+)\.(\d+)$/.exec(me);
  if (!m || me.startsWith('127.')) return [];
  const hosts = [];
  for (let i = 1; i <= 254; i++) if (String(i) !== m[2]) hosts.push(`${m[1]}.${i}:${port}`);
  const hits = [];
  let next = 0;
  const worker = async () => {
    while (next < hosts.length) {
      const h = hosts[next++];
      if (await ping(h, 700)) hits.push({ host: h, name: '' });
    }
  };
  await Promise.all(Array.from({ length: 32 }, worker));
  return hits.sort((a, b) => Number(a.host.split('.')[3].split(':')[0]) - Number(b.host.split('.')[3].split(':')[0]));
}

/** mDNS with bonjour-service: servers that announce "_strom._tcp" (strom-server.cjs publishes it) */
function bonjourBrowse(Bonjour, iface) {
  return (ms) => new Promise((resolve) => {
    let bj;
    try { bj = new Bonjour(iface ? { interface: iface } : undefined); } catch { resolve([]); return; }
    const list = [];
    const browser = bj.find({ type: 'strom' }, (svc) => {
      const ip = (svc.addresses || []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) || (svc.referer && svc.referer.address);
      if (ip && svc.port) list.push({ host: `${ip}:${svc.port}`, name: svc.name || '' });
    });
    setTimeout(() => { try { browser.stop(); bj.destroy(); } catch { /* already gone */ } resolve(list); }, ms);
  });
}

// ─── the pages ─────────────────────────────────────────────────────────────────────────────────────────────────────
const STYLE = `*,*::before,*::after{box-sizing:border-box}
body{margin:0;font:16px system-ui,"Segoe UI",sans-serif;background:#0c0918;color:#f5f0ff;min-height:100vh;display:flex;align-items:center;justify-content:center}
.card{width:min(720px,92vw);padding:34px 38px 30px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;letter-spacing:3px;margin-bottom:26px}
.brand i{font-style:normal;width:32px;height:32px;border-radius:9px;background:#6c48ec;display:grid;place-items:center;letter-spacing:0}
h1{font-size:28px;margin:0 0 8px}h2{font-size:17px;margin:26px 0 10px}.lead{color:#9b91b5;margin:0 0 22px;line-height:1.5}
.list{display:grid;gap:10px;margin-bottom:8px}
.srv{all:unset;box-sizing:border-box;display:flex;justify-content:space-between;gap:16px;align-items:center;padding:16px 20px;border:1px solid #2e2450;border-radius:14px;background:#130e26;cursor:pointer}
.srv:hover,.srv:focus-visible{border-color:#8d6bff;background:#1d1636}.srv b{font-size:17px}.srv span{color:#b3a8d4;font-variant-numeric:tabular-nums}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
input,select{flex:1;min-width:220px;padding:12px 14px;border:1px solid #2e2450;border-radius:10px;background:#130e26;color:#f5f0ff;font:inherit}
input:focus,select:focus{outline:2px solid #8d6bff}
button{padding:12px 22px;border:0;border-radius:10px;background:#2a2050;color:#fff;font:inherit;font-weight:700;cursor:pointer}
button.primary{background:#6c48ec}button:focus-visible{outline:3px solid #b9a8ff;outline-offset:2px}button:disabled{opacity:.5;cursor:default}
.status{color:#9b91b5;min-height:1.5em;margin:4px 2px 14px}.status.err{color:#ff9a9a}.ok{color:#9fe3a0}
.note{color:#7d7399;font-size:14px;margin:18px 2px 0;line-height:1.5}
.links{display:flex;gap:10px;margin-top:26px;flex-wrap:wrap}
label.check{display:flex;gap:10px;align-items:center;color:#d8d0f5;cursor:pointer}label.check input{flex:0 0 auto;min-width:0;width:20px;height:20px;padding:0;margin:0;accent-color:#6c48ec;cursor:pointer}
[hidden]{display:none!important}`;

// arrow keys move between buttons and fields, so a remote or a keyboard on the sofa is enough
const ARROWS = `document.addEventListener('keydown',(e)=>{if(e.key!=='ArrowDown'&&e.key!=='ArrowUp')return;if(e.target.tagName==='SELECT')return;
const all=[...document.querySelectorAll('button:not([disabled]),input,select')].filter((x)=>x.offsetParent);const i=all.indexOf(document.activeElement);
const n=all[Math.max(0,Math.min(all.length-1,i+(e.key==='ArrowDown'?1:-1)))];if(n){n.focus();e.preventDefault();}});`;

const FIND_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Strøm – find your server</title><style>${STYLE}</style></head><body><div class="card">
<div class="brand"><i>S</i>STRØM</div>
<h1>Find your Strøm server</h1>
<p class="lead">This PC plays films from another PC where Strøm runs as a server. Both PCs need to be on the same home network.</p>
<div class="status" id="status">Looking for Strøm servers on your network…</div>
<div class="list" id="list"></div>
<div class="row"><button id="again" disabled>Search again</button></div>
<h2>Or type the server's address</h2>
<div class="row"><input id="addr" placeholder="192.168.0.123:5000" autocomplete="off" spellcheck="false"><button class="primary" id="go">Connect</button></div>
<p class="note">The address is shown on the server PC: in Strøm's settings, or in the tray icon's menu when it runs as Server only.</p>
<div class="links"><button id="settings">Settings for this PC</button><button id="quit">Quit</button></div>
</div><script>
const $=(id)=>document.getElementById(id);const desk=window.stromDesktop||{};
const post=async(u,b)=>(await fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})})).json();
const say=(t,err)=>{$('status').textContent=t;$('status').className='status'+(err?' err':'');};
let busy=false;
async function connect(host,name){if(busy)return;busy=true;say('Connecting to '+(name||host)+'…');
  try{const r=await post('/api/player/connect',{host,name});if(!r.ok){say(r.error||'Could not connect.',true);busy=false;}}catch(e){say('Could not connect: '+e.message,true);busy=false;}}
function show(list){const box=$('list');box.textContent='';
  for(const s of list){const b=document.createElement('button');b.className='srv';const n=document.createElement('b');n.textContent=s.name||'Strøm server';const a=document.createElement('span');a.textContent=s.host;b.append(n,a);b.onclick=()=>connect(s.host,s.name);box.append(b);}}
async function search(auto){$('again').disabled=true;show([]);say('Looking for Strøm servers on your network…');
  let r;try{r=await post('/api/player/search');}catch(e){r={servers:[]};}
  const list=r.servers||[];show(list);$('again').disabled=false;
  if(!list.length){say('No Strøm server was found. Is Strøm running on the server PC? You can also type its address below.',true);$('addr').focus();return;}
  if(list.length===1&&auto){connect(list[0].host,list[0].name);return;}
  say(list.length===1?'Found one Strøm server. Choose it to connect.':'Found '+list.length+' Strøm servers. Choose the one with your films.');
  document.querySelector('.srv').focus();}
$('again').onclick=()=>search(false);
$('go').onclick=()=>{const v=$('addr').value.trim();if(!v){$('addr').focus();return;}connect(v,'');};
$('addr').onkeydown=(e)=>{if(e.key==='Enter')$('go').click();};
$('settings').onclick=()=>desk.openSettings&&desk.openSettings();
$('quit').onclick=()=>desk.quit?desk.quit():window.close();
${ARROWS}
(async()=>{const s=await (await fetch('/api/player')).json();
  if(s.problem){say(s.problem,true);if(s.server)$('addr').value=s.server;await search(false);if(s.server)say(s.problem,true);}
  else search(true);})();
</script></body></html>`;

const { APP_VERSION } = require('./app-version.cjs');
const SETUP_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Strøm settings</title><style>${STYLE}body{align-items:flex-start}</style></head><body><div class="card">
<div class="brand"><i>S</i>STRØM</div>
<h1>Settings for this PC</h1>
<p class="lead">This PC is a <b>player</b>: it plays films from a Strøm server on your home network. Library, covers and the look of the shelf are set on the server PC.</p>
<h2>Server</h2>
<div class="row"><div style="flex:1" id="server">…</div><button id="change">Change server</button></div>
<h2>Playback on this PC</h2>
<div class="row"><input id="mpvPath" placeholder="mpv.exe (found by itself when it is next to Strøm)" spellcheck="false"></div>
<p class="note" style="margin-top:8px">Strøm plays films with mpv. Leave this empty when mpv is in a folder named "mpv" next to Strom.exe.</p>
<label class="check" style="margin-top:14px"><input type="checkbox" id="passthrough"> Sound passthrough: send DTS / Dolby untouched to a receiver</label>
<div class="row" style="margin-top:16px"><select id="refreshMatch"><option value="off">Match the screen to the film: Off</option><option value="smooth">Match the screen to the film: Smooth motion</option><option value="switch">Match the screen to the film: Switch refresh rate</option></select></div>
<p class="note" style="margin-top:8px">Switch refresh rate: a 23.976 fps film is shown at 23.976 Hz, 25 fps at 50 Hz, and the screen goes back afterwards. The TV is black for a moment.</p>

<p class="note" style="margin-top:8px">When the server's layout is Grid: how many posters fit on a row on this PC. A wide or ultrawide screen can show more at a time.</p>
<div class="row" style="margin-top:18px"><button class="primary" id="save">Save</button><span id="msg" class="ok"></span></div>
<h2>How this PC is used</h2>
<div class="row"><select id="mode"><option value="player">Player only (watch from another Strøm server)</option><option value="both">Server and player (my films are on this PC)</option><option value="server">Server only (tray icon, no window)</option></select><button id="modeGo">Change and restart</button></div>
<p class="note">Strøm starts again in the new way. As a server, this PC gets its own library, and you add its folders in Settings.</p>
<p class="note"><a id="privacyLink" href="#" target="_blank" rel="noopener" style="color:#b3a8d4">Privacy policy</a> · Strøm ${APP_VERSION} (player only)</p>
</div><script>
const $=(id)=>document.getElementById(id);
const post=async(u,b)=>(await fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})})).json();
(async()=>{const s=await (await fetch('/api/player')).json();
  $('server').textContent=s.server?((s.serverName?s.serverName+' · ':'')+s.server):'No server chosen yet';
  $('mpvPath').value=s.mpvPath||'';$('passthrough').checked=!!s.passthrough;$('refreshMatch').value=s.refreshMatch||'off';if(s.privacyUrl)$('privacyLink').href=s.privacyUrl;$('save').focus();})();
$('save').onclick=async()=>{const r=await post('/api/player/settings',{mpvPath:$('mpvPath').value.trim(),passthrough:$('passthrough').checked,refreshMatch:$('refreshMatch').value});$('msg').textContent=r.ok?'Saved.':(r.error||'Not saved.');};
$('change').onclick=()=>post('/api/player/change');
$('modeGo').onclick=async()=>{const mode=$('mode').value;if(mode==='player')return;await post('/api/player/mode',{mode});};
${ARROWS}
</script></body></html>`;

// ─── the local server ──────────────────────────────────────────────────────────────────────────────────────────────
function start(opts) {
  const express = require('express');
  const dataDir = opts.dataDir;
  const file = path.join(dataDir, 'strom-config.json');
  const log = opts.log || console.log;
  const ping = opts.ping || pingServer;
  let problem = '';                                  // shown on /find: why the saved server was not used

  // the same settings file as the server modes; only the fields of this module are changed here
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; } };
  let config = read();
  const save = (patch) => {
    config = { ...read(), ...patch };
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
    fs.renameSync(tmp, file);
  };

  const app = express();
  app.disable('x-powered-by');
  let port = 0;
  // only this PC, only our own pages: the shelf from the server (another origin) or any web page can not use this
  app.use((req, res, next) => {
    const ip = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
    const host = String(req.headers.host || '').toLowerCase();
    const okHost = host === `127.0.0.1:${port}` || host === `localhost:${port}`;
    const origin = req.headers.origin;
    const okOrigin = !origin || origin === `http://${host}`;
    if ((ip === '127.0.0.1' || ip === '::1') && okHost && okOrigin) return next();
    log(`[Strøm player] refused ${req.method} ${req.path}`);
    res.status(403).json({ error: 'Not allowed.' });
  });
  app.use(express.json({ limit: '20kb' }));

  app.get('/', (req, res) => res.redirect('/find'));
  app.get('/find', (req, res) => res.type('html').send(FIND_HTML));
  app.get('/player-setup', (req, res) => res.type('html').send(SETUP_HTML));

  app.get('/api/player', (req, res) => res.json({
    mode: 'player', server: config.playerServer || '', serverName: config.playerServerName || '',
    mpvPath: config.mpvPath || '', passthrough: !!config.passthrough, problem,
    refreshMatch: ['smooth', 'switch'].includes(config.refreshMatch) ? config.refreshMatch : 'off',
    privacyUrl: require('./cloud.cjs').siteUrls(config.cloudUrl).privacy,
  }));
  app.post('/api/player/search', async (req, res) => {
    try { res.json({ servers: await opts.findServers() }); } catch (e) { res.json({ servers: [], error: e.message }); }
  });
  app.post('/api/player/connect', async (req, res) => {
    const host = normalizeHost(req.body && req.body.host);
    if (!host) return res.json({ ok: false, error: 'That is not an address. Type it like 192.168.0.123:5000.' });
    if (!(await ping(host))) return res.json({ ok: false, error: `No Strøm server answers at ${host}. Is Strøm running on that PC, and are both PCs on the same network?` });
    const name = String((req.body && req.body.name) || '').slice(0, 80);
    save({ playerServer: host, playerServerName: name });
    problem = '';
    log(`[Strøm player] using the server at ${host}${name ? ` (${name})` : ''}`);
    res.json({ ok: true, host });
    if (opts.onConnect) setImmediate(() => opts.onConnect(host));
  });
  app.post('/api/player/settings', (req, res) => {
    const b = req.body || {};
    const patch = {};
    if (typeof b.mpvPath === 'string') patch.mpvPath = b.mpvPath.trim().slice(0, 500);
    if (typeof b.passthrough === 'boolean') patch.passthrough = b.passthrough;
    if (['off', 'smooth', 'switch'].includes(b.refreshMatch)) patch.refreshMatch = b.refreshMatch;
    save(patch);
    res.json({ ok: true });
  });
  app.post('/api/player/change', (req, res) => { res.json({ ok: true }); if (opts.onChangeServer) setImmediate(() => opts.onChangeServer()); });
  app.post('/api/player/mode', (req, res) => {
    const mode = req.body && req.body.mode;
    if (!MODES_HERE.includes(mode)) return res.status(400).json({ error: 'unknown mode' });
    // A former player-only install must not silently enable Cloud when it becomes a server.
    save({ ...(config.cloudUrl === undefined ? { cloudUrl: '', upnp: false } : {}), mode, serverOnly: mode === 'server' });
    res.json({ ok: true, mode });
    if (opts.onModeChange) setImmediate(() => opts.onModeChange(mode));
  });

  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.once('error', (e) => {
      if (e.code === 'EADDRINUSE' && opts.portFallback) server.listen(0, '127.0.0.1');
      else reject(e);
    });
    server.on('listening', () => {
      port = server.address().port;
      const origin = `http://127.0.0.1:${port}`;
      resolve({
        port, origin,
        getConfig: () => config,
        server: () => config.playerServer || '',
        serverUrl: () => (config.playerServer ? `http://${config.playerServer}` : ''),
        setProblem: (t) => { problem = String(t || ''); },
        ping,
        close: () => new Promise((done) => { if (server.closeAllConnections) server.closeAllConnections(); server.close(() => done()); }),
      });
    });
    server.listen(opts.port || 0, '127.0.0.1');
  });
}

module.exports = { start, normalizeHost, pingServer, findServers, bonjourBrowse, FIND_HTML, SETUP_HTML };
