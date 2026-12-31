'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('server setup has no Developer page or dangling controls, and retains Sharing and Cloud', () => {
  const src = fs.readFileSync(path.join(__dirname, '../server/strom-server.cjs'), 'utf8');
  const template = src.match(/const SETUP_HTML = (`[\s\S]*`);\s*$/);
  assert.ok(template, 'settings HTML template exists');
  const html = vm.runInNewContext(template[1], { APP_VERSION: 'test' });
  assert.doesNotMatch(html, /data-page="developer"|>Developer<|p2pTest(?:Peers|Id)?|p2pResult|\/api\/p2p\/test/);
  assert.doesNotMatch(src, /p2pTestPeers|\/api\/p2p\/test/);
  const pages = [...html.matchAll(/<section class="page" data-page="([^"]+)"/g)].map(m => m[1]);
  const nav = [...html.matchAll(/<button class="nav" type="button" data-page="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(nav, pages);
  for (const id of ['shareMyId', 'shareAdd', 'cloudUrl', 'instId', 'p2pPort', 'p2pConnections', 'upnp', 'save']) {
    assert.match(html, new RegExp('id="' + id + '"'));
  }
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new vm.Script(script));
});
