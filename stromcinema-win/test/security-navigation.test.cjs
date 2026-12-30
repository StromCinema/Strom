'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isAllowedOrigin, guardNavigation } = require('../server/navigation.cjs');

test('only exact allowed HTTP origins, with the correct port, can be navigated', () => {
  const allowed = ['http://127.0.0.1:5000', 'http://192.168.1.20:5000'];
  for (const url of ['http://127.0.0.1:5000/', 'http://127.0.0.1:5000/setup?x=1', 'http://192.168.1.20:5000/#shelf']) {
    assert.equal(isAllowedOrigin(url, allowed), true);
  }
  for (const url of ['http://127.0.0.1:50001/', 'https://127.0.0.1:5000/', 'http://127.0.0.1:5000@untrusted.invalid/', 'http://user@127.0.0.1:5000/', 'blob:http://127.0.0.1:5000/id', 'file:///local', 'not a URL']) {
    assert.equal(isAllowedOrigin(url, allowed), false);
  }
});

test('navigation and main-frame redirects are checked for modern and legacy event arguments', () => {
  const handlers = {};
  guardNavigation({ on: (name, fn) => { handlers[name] = fn; } }, (url) => isAllowedOrigin(url, ['http://127.0.0.1:5000']));
  const dispatch = (name, data, ...legacy) => {
    let prevented = false;
    handlers[name]({ ...data, preventDefault: () => { prevented = true; } }, ...legacy);
    return prevented;
  };
  assert.equal(dispatch('will-navigate', {}, 'http://127.0.0.1:50001/'), true);
  assert.equal(dispatch('will-navigate', { url: 'http://127.0.0.1:5000/setup' }), false);
  assert.equal(dispatch('will-redirect', { url: 'https://untrusted.invalid/', isMainFrame: true }), true);
  assert.equal(dispatch('will-redirect', {}, 'https://untrusted.invalid/', false, true), true);
  assert.equal(dispatch('will-redirect', { url: 'https://media.invalid/', isMainFrame: false }), false, 'embedded media keeps its own redirects');
});
