// Step 1 (server side): register once, keep the key encrypted, heartbeat, re-register when expired, stay quiet when sharing is off.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { removeTempDir } = require('./temp-cleanup.cjs');
const os = require('os');
const path = require('path');
const { createCloud, cleanCloudUrl, cleanName } = require('../server/cloud.cjs');

const URL_OK = 'https://strom-cloud.example.workers.dev';
const quiet = { log() {}, warn() {} };

/** an in-memory stand-in for the Worker's /install routes */
function fakeWorker() {
  const db = new Map();
  let n = 0;
  const calls = [];
  let down = false;
  const fetchImpl = async (url, init) => {
    calls.push(`${init.method} ${new URL(url).pathname}`);
    if (down) throw new TypeError('fetch failed');
    const body = init.body ? JSON.parse(init.body) : {};
    const reply = (status, j) => ({ status, json: async () => j });
    const route = `${init.method} ${new URL(url).pathname}`;
    if (route === 'POST /install/register') {
      const id = 'SC-' + String(++n).padStart(8, '0');
      const secret = 'secret-' + id + '-' + 'x'.repeat(30);
      db.set(id, { secret, name: body.name, expired: false });
      return reply(201, { id, secret, name: body.name, status: 'active', expiresAt: 1000 });
    }
    const id = init.headers['X-Strom-Installation'];
    const row = db.get(id);
    if (!row || init.headers.Authorization !== `Bearer ${row.secret}`) return reply(401, { error: 'unauthorized' });
    if (row.expired) return reply(401, { error: 'expired' });
    if (route === 'POST /install/heartbeat') { row.name = body.name; return reply(200, { id, name: row.name, status: 'active', expiresAt: 2000 }); }
    return reply(404, {});
  };
  return { db, calls, fetchImpl, setDown: (v) => { down = v; } };
}

const fakeCrypt = {
  protect: (t) => Buffer.from('ENC:' + [...t].reverse().join('')),
  unprotect: (b) => [...b.toString().slice(4)].reverse().join(''),
};
const fakeTimers = () => { const t = { last: null, setTimeout: (fn, ms) => { t.last = ms; return { unref() {} }; }, clearTimeout() {} }; return t; };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'strom-step1-'));

test('cloud address: https only (http only for a Worker on this PC)', () => {
  assert.equal(cleanCloudUrl('https://strom-cloud.a.workers.dev/'), 'https://strom-cloud.a.workers.dev');
  assert.equal(cleanCloudUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(cleanCloudUrl('http://strom-cloud.a.workers.dev'), '');
  assert.equal(cleanCloudUrl('https://user:pw@x.dev'), '');
  assert.equal(cleanCloudUrl('ftp://x.dev'), '');
  assert.equal(cleanCloudUrl(''), '');
});

test('default server name is neutral', () => {
  assert.equal(cleanName(''), 'Strøm-server');
  assert.equal(cleanName(undefined), 'Strøm-server');
  assert.equal(cleanName('  Vardagsrum  '), 'Vardagsrum');
});

test('sharing off: nothing is sent anywhere', async () => {
  const w = fakeWorker();
  const c = createCloud({ getConfig: () => ({}), dataDir: tmp(), fetchImpl: w.fetchImpl, log: quiet, timers: fakeTimers() });
  await c.start();
  assert.equal(w.calls.length, 0);
  assert.equal(c.status().state, 'off');
  assert.equal(c.authHeaders(), null);
});

test('registers once, stores the key encrypted, then only heartbeats', async () => {
  const w = fakeWorker(), dir = tmp(), timers = fakeTimers();
  const cfg = { cloudUrl: URL_OK };
  const c = createCloud({ getConfig: () => cfg, dataDir: dir, fetchImpl: w.fetchImpl, ...fakeCrypt, log: quiet, timers });
  await c.start();
  const st = c.status();
  assert.equal(st.state, 'ok');
  assert.equal(st.id, 'SC-00000001');
  assert.equal(st.name, 'Strøm-server');
  assert.equal(st.keyProtected, true);
  assert.equal(timers.last, 6 * 60 * 60 * 1000, 'next heartbeat in 6 hours');
  const secret = w.db.get('SC-00000001').secret;
  assert.ok(!JSON.stringify(st).includes(secret), 'status never shows the key');
  const file = fs.readFileSync(path.join(dir, 'strom-identity.json'), 'utf8');
  assert.ok(!file.includes(secret), 'key not stored in plain text');

  // restart: same identity, heartbeat only
  const c2 = createCloud({ getConfig: () => cfg, dataDir: dir, fetchImpl: w.fetchImpl, ...fakeCrypt, log: quiet, timers });
  await c2.start();
  assert.equal(c2.status().id, 'SC-00000001');
  assert.deepEqual(w.calls, ['POST /install/register', 'POST /install/heartbeat']);
  assert.equal(c2.authHeaders().Authorization, `Bearer ${secret}`);
});

test('a new server name is sent with the next heartbeat', async () => {
  const w = fakeWorker(), cfg = { cloudUrl: URL_OK };
  const c = createCloud({ getConfig: () => cfg, dataDir: tmp(), fetchImpl: w.fetchImpl, log: quiet, timers: fakeTimers() });
  await c.start();
  cfg.installName = 'Vardagsrum';
  await c.reconfigure();
  assert.equal(c.status().name, 'Vardagsrum');
  assert.equal(w.db.get(c.status().id).name, 'Vardagsrum');
});

test('expired installation: registers again and gets a new ID', async () => {
  const w = fakeWorker(), cfg = { cloudUrl: URL_OK };
  const c = createCloud({ getConfig: () => cfg, dataDir: tmp(), fetchImpl: w.fetchImpl, log: quiet, timers: fakeTimers() });
  await c.start();
  const first = c.status().id;
  w.db.get(first).expired = true;
  await c.reconfigure();
  assert.notEqual(c.status().id, first);
  assert.equal(c.status().state, 'ok');
});

test('cloud not reachable: keeps working offline and tries again in 1 minute', async () => {
  const w = fakeWorker(), timers = fakeTimers();
  w.setDown(true);
  const c = createCloud({ getConfig: () => ({ cloudUrl: URL_OK }), dataDir: tmp(), fetchImpl: w.fetchImpl, log: quiet, timers });
  await c.start();
  assert.equal(c.status().state, 'offline');
  assert.equal(timers.last, 60e3);
  w.setDown(false);
  await c.reconfigure();
  assert.equal(c.status().state, 'ok');
});

test('another cloud address means a new identity there', async () => {
  const a = fakeWorker(), b = fakeWorker(), cfg = { cloudUrl: URL_OK };
  let impl = a.fetchImpl;
  const dir = tmp();
  const c = createCloud({ getConfig: () => cfg, dataDir: dir, fetchImpl: (...x) => impl(...x), log: quiet, timers: fakeTimers() });
  await c.start();
  cfg.cloudUrl = 'https://other.example.workers.dev'; impl = b.fetchImpl;
  await c.reconfigure();
  assert.deepEqual(b.calls, ['POST /install/register']);
});

test('without system encryption the key is stored readable (plain Node only) and that is reported', async () => {
  const w = fakeWorker(), dir = tmp();
  const c = createCloud({ getConfig: () => ({ cloudUrl: URL_OK }), dataDir: dir, fetchImpl: w.fetchImpl, log: quiet, timers: fakeTimers() });
  await c.start();
  assert.equal(c.status().keyProtected, false);
});

const hasDeps = ['express', 'axios', 'cors'].every((m) => { try { require.resolve(m); return true; } catch { return false; } });

test('new servers are local-only; legacy configurations keep their effective settings', () => {
  const { initialConfig, DEFAULT_CLOUD_URL, applyRemoteChoice } = require('../server/cloud.cjs');
  const fresh = initialConfig();
  assert.equal(fresh.cloudUrl, '');
  assert.equal(fresh.upnp, false);
  assert.deepEqual(initialConfig(null), fresh);
  assert.deepEqual(initialConfig([]), fresh);
  const old = initialConfig({ libraryPaths: ['movies'] });
  assert.equal(old.cloudUrl, DEFAULT_CLOUD_URL);
  assert.equal(old.upnp, true);
  assert.deepEqual(initialConfig({ cloudUrl: '', upnp: false }), fresh);
  const custom = initialConfig({ cloudUrl: 'https://other.example.com', upnp: false });
  assert.equal(custom.cloudUrl, 'https://other.example.com');
  assert.equal(custom.upnp, false);
  assert.equal(applyRemoteChoice(fresh, 'true', true), false);
  assert.deepEqual(fresh, initialConfig());
  assert.equal(applyRemoteChoice(fresh, true, false), true);
  assert.equal(fresh.cloudUrl, DEFAULT_CLOUD_URL);
  assert.equal(fresh.upnp, false);
  assert.equal(applyRemoteChoice(fresh, true, true), true);
  assert.equal(fresh.upnp, true);
  assert.equal(applyRemoteChoice(fresh, false, true), true);
  assert.deepEqual(fresh, initialConfig());
  assert.equal(applyRemoteChoice(custom, true, true), true);
  assert.equal(custom.cloudUrl, 'https://other.example.com');
});

test('fresh server stays offline until consent and opens router ports only after separate consent', { skip: !hasDeps && 'run npm install first' }, async () => {
  const dir = tmp(), w = fakeWorker(), opened = [];
  const upnp = { close: async () => {}, open: async ports => { opened.push(ports); }, status: () => ({}), externalIp: () => '' };
  const srv = await require('../server/strom-server.cjs').start({ dataDir: dir, port: 0, mdns: false, ndc: null, upnp, cloudFetch: w.fetchImpl });
  const base = 'http://127.0.0.1:' + srv.port;
  const post = (remoteAccess, automaticForwarding) => fetch(base+'/api/mode', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({mode:'both',remoteAccess,automaticForwarding}) });
  const tick = () => new Promise(resolve => setTimeout(resolve, 20));
  try {
    assert.equal(srv.getConfig().cloudUrl, '');
    assert.equal(srv.getConfig().upnp, false);
    await tick();
    assert.equal(w.calls.length, 0);
    assert.equal(opened.length, 0);
    assert.equal((await post(true, false)).status, 200);
    await tick();
    assert.ok(w.calls.includes('POST /install/register'));
    assert.equal(opened.length, 0);
    assert.equal((await post(true, true)).status, 200);
    await tick();
    assert.equal(opened.length, 1);
    assert.equal((await post(false, true)).status, 200);
    await tick();
    assert.equal(srv.getConfig().cloudUrl, '');
    assert.equal(srv.getConfig().upnp, false);
    assert.equal(srv.cloud.authHeaders(), null);
    assert.equal(opened.length, 1);
  } finally { await srv.close(); await removeTempDir(dir); }
});

// cloudUrl '' in the config: the cloud is off, so this test never talks to the real (test) worker
test('setup page shows the installation, never the key; sharing off by default', { skip: !hasDeps && 'run npm install first' }, async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'strom-config.json'), JSON.stringify({ libraryPaths: [], cloudUrl: '', tv: { trickplay: 'off' } }));
  const srv = await require('../server/strom-server.cjs').start({ dataDir: dir, port: 0, mdns: false });
  const base = `http://127.0.0.1:${srv.port}`;
  try {
    const s = await (await fetch(`${base}/api/setup`)).json();
    assert.equal(s.installName, 'Strøm-server');
    assert.equal(s.cloudUrl, '');
    assert.equal(s.cloud.state, 'off');
    const bad = await (await fetch(`${base}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cloudUrl: 'http://evil.example.com' }) })).json();
    assert.match(bad.cloudError, /https/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'strom-config.json'), 'utf8')).cloudUrl, '');
  } finally { await srv.close(); await removeTempDir(dir); }
});

test('credentials are hidden immediately when the address changes or sharing is disabled', async () => {
  const cfg = { cloudUrl: URL_OK }, w = fakeWorker(), dir = tmp();
  const c = createCloud({ getConfig: () => cfg, dataDir: dir, fetchImpl: w.fetchImpl, log: quiet, timers: fakeTimers() });
  try {
    await c.start();
    const id = c.status().id;
    cfg.cloudUrl = 'https://other.example.workers.dev';
    assert.equal(c.authHeaders(), null);
    assert.equal(c.status().id, '');
    cfg.cloudUrl = '';
    await c.reconfigure();
    assert.equal(c.authHeaders(), null);
    assert.equal(c.status().id, '');
    assert.equal(c.status().state, 'off');
    cfg.cloudUrl = URL_OK;
    await c.reconfigure();
    assert.equal(c.status().id, id, 'turning Cloud back on at the same address retains the installation');
    c.stop();
    assert.equal(c.authHeaders(), null);
  } finally { c.stop(); await removeTempDir(dir); }
});

test('registration response from a previous Cloud cannot become the identity of a new Cloud', async () => {
  const cfg = { cloudUrl: URL_OK }, dir = tmp(), calls = [];
  let release, started;
  const begun = new Promise((resolve) => { started = resolve; });
  const reply = (id, secret) => ({ status: 201, json: async () => ({ id, secret, name: 'Test', expiresAt: 1000 }) });
  const c = createCloud({ getConfig: () => cfg, dataDir: dir, log: quiet, timers: fakeTimers(),
    fetchImpl: async (url, init) => {
      calls.push({ url, auth: init.headers.Authorization, redirect: init.redirect });
      if (url.startsWith(URL_OK)) { started(); return new Promise((resolve) => { release = () => resolve(reply('SC-0000000A', 'fake-old-secret')); }); }
      return reply('SC-0000000B', 'fake-new-secret');
    } });
  try {
    const first = c.start(); await begun;
    cfg.cloudUrl = 'https://other.example.workers.dev';
    const changed = c.reconfigure();
    assert.equal(c.authHeaders(), null);
    release(); await Promise.all([first, changed]);
    assert.deepEqual(calls, [
      { url: URL_OK + '/install/register', auth: undefined, redirect: 'error' },
      { url: cfg.cloudUrl + '/install/register', auth: undefined, redirect: 'error' },
    ]);
    assert.equal(c.status().id, 'SC-0000000B');
    assert.equal(c.authHeaders().Authorization, 'Bearer fake-new-secret');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'strom-identity.json'), 'utf8'));
    assert.equal(saved.cloudUrl, cfg.cloudUrl);
    assert.equal(saved.secret, 'fake-new-secret');
  } finally { c.stop(); await removeTempDir(dir); }
});

test('a late expired heartbeat cannot re-register when Cloud has been turned off', async () => {
  const cfg = { cloudUrl: URL_OK }, w = fakeWorker(), dir = tmp(), requests = [];
  let started, release;
  const begun = new Promise((resolve) => { started = resolve; });
  const c = createCloud({ getConfig: () => cfg, dataDir: dir, log: quiet, timers: fakeTimers(),
    fetchImpl: async (url, init) => {
      requests.push(new URL(url).pathname);
      if (requests.length === 1) return w.fetchImpl(url, init);
      started();
      return new Promise((resolve) => { release = () => resolve({ status: 401, json: async () => ({ error: 'expired' }) }); });
    } });
  try {
    await c.start();
    const heartbeat = c.reconfigure(); await begun;
    cfg.cloudUrl = '';
    const off = c.reconfigure();
    release(); await Promise.all([heartbeat, off]);
    assert.deepEqual(requests, ['/install/register', '/install/heartbeat']);
    assert.equal(c.authHeaders(), null);
    assert.equal(c.status().state, 'off');
  } finally { c.stop(); await removeTempDir(dir); }
});

test('stopping during a registration discards the response and hides credentials', async () => {
  const cfg = { cloudUrl: URL_OK }, dir = tmp();
  let started, release;
  const begun = new Promise((resolve) => { started = resolve; });
  const c = createCloud({ getConfig: () => cfg, dataDir: dir, log: quiet, timers: fakeTimers(),
    fetchImpl: async () => {
      started();
      return new Promise((resolve) => { release = () => resolve({ status: 201, json: async () => ({ id: 'SC-0000000A', secret: 'fake-secret', name: 'Test' }) }); });
    } });
  try {
    const first = c.start(); await begun;
    c.stop();
    release(); await first;
    assert.equal(c.status().state, 'off');
    assert.equal(c.authHeaders(), null);
    assert.equal(fs.existsSync(path.join(dir, 'strom-identity.json')), false);
  } finally { c.stop(); await removeTempDir(dir); }
});
