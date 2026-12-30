// Share Your Library step 1: asking for access, approving with categories, denying, removing – between two servers.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createShares, cleanCode } = require('../server/shares.cjs');

const CATS = [{ id: 'movies', name: 'Movies' }, { id: 'tv', name: 'TV series' }, { id: 'c-kids', name: 'Kids' }];

/** two (or more) servers and a fake Strøm cloud that sets `from` and can be told a server is offline */
function world() {
  const servers = {}, offline = new Set();
  let clock = 1_000_000, queued = 0;
  const dispatch = (fn) => { queued++; setImmediate(() => { try { fn(); } finally { queued--; } }); };
  function server(id, name) {
    const config = {}, notes = [];
    const me = {
      id, config, notes, saves: 0,
      shares: createShares({
        getConfig: () => config, saveConfig: () => { me.saves++; }, myId: () => id, myName: () => name, categories: () => CATS,
        notify: (title, body) => notes.push({ title, body }), log: { log() {}, warn() {} }, now: () => clock,
        timers: { setInterval: () => 0, clearInterval() {} },
        send: (to, payload) => {
          if (offline.has(to) || !servers[to]) { dispatch(() => me.shares.onUndelivered(payload.session)); return; }
          dispatch(() => servers[to].shares.onMessage(id, JSON.parse(JSON.stringify(payload))));
        },
      }),
    };
    servers[id] = me;
    return me;
  }
  return { server, offline, tick: (ms) => { clock += ms; }, settle: async () => { const end = Date.now() + 5000; while (queued) { assert.ok(Date.now() < end, "mock signal queue did not drain"); await new Promise(setImmediate); } } };
}

test('codes are read the way people type them', () => {
  assert.equal(cleanCode('sc-5041392a'), 'SC-5041392A');
  assert.equal(cleanCode(' 5041 392A '), 'SC-5041392A');
  assert.equal(cleanCode('SC 5041-392a'), 'SC-5041392A');
  for (const bad of ['', 'SC-5041392', 'SC-5041392AB', 'hello', 'SC-5041392G']) assert.equal(cleanCode(bad), '', bad);
});

test('ask, approve with chosen categories: both sides know, and the asker is told', async () => {
  const w = world();
  const you = w.server('SC-0000000A', 'Pappas bio'), kalle = w.server('SC-0000000B', 'Kalles bio');
  const r = you.shares.add('sc-0000000b', '');
  assert.equal(r.ok, true);
  assert.equal(r.library.state, 'waiting');
  await w.settle();
  assert.deepEqual(kalle.shares.requests().map((x) => [x.id, x.name]), [['SC-0000000A', 'Pappas bio']]);
  assert.equal(kalle.notes.length, 1);
  assert.match(kalle.notes[0].body, /Pappas bio \(SC-0000000A\)/);
  assert.equal(you.shares.libraries()[0].name, 'Kalles bio', 'the tab gets the friend\'s server name');
  assert.equal(you.shares.libraries()[0].state, 'waiting');

  assert.equal(kalle.shares.approve('SC-0000000A', []).ok, false, 'at least one category');
  assert.equal(kalle.shares.approve('SC-0000000A', ['movies', 'nope']).ok, true);
  await w.settle();
  assert.deepEqual(kalle.shares.people().map((p) => [p.id, p.cats]), [['SC-0000000A', ['movies']]]);
  assert.deepEqual(kalle.shares.allowedCats('SC-0000000A'), ['movies']);
  assert.deepEqual(kalle.shares.allowedCats('SC-0000000C'), []);
  assert.equal(kalle.shares.requests().length, 0);
  assert.equal(you.shares.libraries()[0].state, 'approved');
  assert.equal(you.notes.length, 1);

  // asking again (for example after a reinstall of the TV app) is answered at once, without a new notification
  you.shares.add('SC-0000000B');
  await w.settle();
  assert.equal(kalle.notes.length, 1);
  assert.equal(you.shares.libraries()[0].state, 'approved');
});

test('your own name on the tab wins over the friend\'s server name', async () => {
  const w = world();
  const you = w.server('SC-0000000A', 'A'), kalle = w.server('SC-0000000B', 'Strøm-server');
  you.shares.add('SC-0000000B', 'Kalle');
  await w.settle();
  assert.equal(you.shares.libraries()[0].name, 'Kalle');
  assert.equal(you.shares.rename('SC-0000000B', 'Kalle <b>x</b>'), true);
  assert.equal(you.shares.libraries()[0].name, 'Kalle bx/b');
  assert.ok(kalle);
});

test('deny: the asker sees it and cannot ask again for a day', async () => {
  const w = world();
  const you = w.server('SC-0000000A', 'A'), kalle = w.server('SC-0000000B', 'B');
  you.shares.add('SC-0000000B');
  await w.settle();
  assert.equal(kalle.shares.deny('SC-0000000A'), true);
  await w.settle();
  assert.equal(you.shares.libraries()[0].state, 'denied');
  you.shares.add('SC-0000000B');
  await w.settle();
  assert.equal(kalle.shares.requests().length, 0);
  assert.equal(you.shares.libraries()[0].state, 'denied');
  w.tick(25 * 3600 * 1000);
  you.shares.add('SC-0000000B');
  await w.settle();
  assert.equal(kalle.shares.requests().length, 1, 'after a day it can ask again');
});

test('the friend is offline: the request waits and is sent again when the cloud reconnects', async () => {
  const w = world();
  const you = w.server('SC-0000000A', 'A'), kalle = w.server('SC-0000000B', 'B');
  w.offline.add('SC-0000000B');
  you.shares.add('SC-0000000B');
  await w.settle();
  assert.deepEqual([you.shares.libraries()[0].state, you.shares.libraries()[0].note], ['waiting', 'offline']);
  assert.equal(kalle.shares.requests().length, 0);
  w.offline.delete('SC-0000000B');
  you.shares.onReady();
  await w.settle();
  assert.equal(kalle.shares.requests().length, 1);
  assert.equal(you.shares.libraries()[0].note, '');
});

test('the owner removes you, or you remove the library: both lists follow', async () => {
  const w = world();
  const you = w.server('SC-0000000A', 'A'), kalle = w.server('SC-0000000B', 'B');
  you.shares.add('SC-0000000B'); await w.settle();
  kalle.shares.approve('SC-0000000A', ['movies', 'tv']); await w.settle();
  assert.equal(kalle.shares.setCats('SC-0000000A', ['tv']).ok, true);
  assert.deepEqual(kalle.shares.allowedCats('SC-0000000A'), ['tv']);
  assert.equal(kalle.shares.setCats('SC-0000000A', []).ok, false);
  assert.equal(kalle.shares.removePerson('SC-0000000A'), true); await w.settle();
  assert.equal(you.shares.libraries()[0].state, 'removed');
  assert.deepEqual(kalle.shares.allowedCats('SC-0000000A'), []);
  // ask again, approved, then you leave
  you.shares.add('SC-0000000B'); await w.settle();
  kalle.shares.approve('SC-0000000A', ['movies']); await w.settle();
  assert.equal(you.shares.removeLibrary('SC-0000000B'), true); await w.settle();
  assert.deepEqual(you.shares.libraries(), []);
  assert.deepEqual(kalle.shares.people(), []);
});

test('strangers cannot fake answers, your own ID is refused, and a category that is deleted stops being shared', async () => {
  const w = world();
  const you = w.server('SC-0000000A', 'A'), kalle = w.server('SC-0000000B', 'B');
  // an answer from a server you never asked does nothing
  you.shares.onMessage('SC-0000000C', { kind: 'share-result', status: 'approved', name: 'Evil' });
  assert.deepEqual(you.shares.libraries(), []);
  // messages that do not come from a Strøm server, or claim to be ourselves, are ignored
  kalle.shares.onMessage('WB-0123456789ABCDEF', { kind: 'share-request', name: 'x' });
  kalle.shares.onMessage('SC-0000000B', { kind: 'share-request', name: 'x' });
  assert.equal(kalle.shares.requests().length, 0);
  assert.equal(you.shares.add('SC-0000000A').ok, false);
  assert.match(you.shares.add('nonsense').error, /SC-5041392A/);
  you.shares.add('SC-0000000B'); await w.settle();
  kalle.shares.approve('SC-0000000A', ['movies', 'c-kids']); await w.settle();
  CATS.pop();
  assert.deepEqual(kalle.shares.allowedCats('SC-0000000A'), ['movies']);
  CATS.push({ id: 'c-kids', name: 'Kids' });
});

test('not on Strøm Cloud yet: adding explains what is missing', () => {
  const config = {};
  const s = createShares({ getConfig: () => config, saveConfig() {}, myId: () => '', myName: () => 'A', categories: () => CATS, send() {}, timers: { setInterval: () => 0, clearInterval() {} }, log: { log() {}, warn() {} } });
  assert.match(s.add('SC-0000000B').error, /Strøm Cloud/);
});

test('the P2P layer passes share messages from Strøm servers on, and nothing from browsers', async () => {
  const { createP2P } = require('../server/p2p.cjs');
  const got = [];
  const p2p = createP2P({ getConfig: () => ({}), cloud: { status: () => ({}), authHeaders: () => null }, getPort: () => 1, ndc: null, log: { log() {}, warn() {} },
    onShareMessage: (from, payload) => got.push([from, payload.kind]) });
  await p2p._onSignal('SC-0000000B', { kind: 'share-request', name: 'x' });
  await p2p._onSignal('WB-0123456789ABCDEF', { kind: 'share-request', name: 'x' });
  await p2p._onSignal('SC-0000000B', { kind: 'share-result', status: 'approved' });
  assert.deepEqual(got, [['SC-0000000B', 'share-request'], ['SC-0000000B', 'share-result']]);
  p2p.stop();
});
