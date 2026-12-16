// Step 1 (server side): register once, keep the key encrypted, heartbeat, re-register when expired, stay quiet when sharing is off.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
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

test('without a cloud address in the config the default (test) address is used; an empty one turns the cloud off', () => {
  const cloudMod = require('../server/cloud.cjs');
  assert.match(cloudMod.DEFAULT_CLOUD_URL, /^https:\/\/[^/]+$/);
  assert.equal(cloudMod.cleanCloudUrl(cloudMod.DEFAULT_CLOUD_URL), cloudMod.DEFAULT_CLOUD_URL);
  const src = fs.readFileSync(path.join(__dirname, '../server/strom-server.cjs'), 'utf8');
  // the default comes first, so a saved address (also an empty one) wins over it
  assert.match(src, /cloudUrl: cloudMod\.DEFAULT_CLOUD_URL, \.\.\.JSON\.parse/);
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
  } finally { await srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
