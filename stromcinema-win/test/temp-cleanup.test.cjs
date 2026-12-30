'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { removeTempDir } = require('./temp-cleanup.cjs');

const failure = (code) => Object.assign(new Error(code), { code });

test('temporary cleanup retries transient Windows file locks asynchronously', async () => {
  const calls = [], waits = [];
  const failures = ['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES'];
  await removeTempDir('test-directory', {
    remove: async (target, options) => {
      calls.push({ target, options });
      if (failures.length) throw failure(failures.shift());
    },
    wait: async (ms) => { waits.push(ms); },
    retries: 5,
    retryDelay: 3,
  });
  assert.equal(calls.length, 5);
  assert.deepEqual(waits, [3, 3, 3, 3]);
  for (const call of calls) assert.deepEqual(call, { target: 'test-directory', options: { recursive: true, force: true, maxRetries: 0 } });
});

test('temporary cleanup reports persistent EPERM instead of silently passing', async () => {
  const error = failure('EPERM');
  let calls = 0, waits = 0;
  await assert.rejects(removeTempDir('test-directory', {
    remove: async () => { calls++; throw error; },
    wait: async () => { waits++; },
    retries: 2,
  }), (actual) => actual === error);
  assert.equal(calls, 3);
  assert.equal(waits, 2);
});

test('temporary cleanup fails immediately on unexpected errors', async () => {
  const error = failure('EINVAL');
  let waits = 0;
  await assert.rejects(removeTempDir('test-directory', {
    remove: async () => { throw error; },
    wait: async () => { waits++; },
  }), (actual) => actual === error);
  assert.equal(waits, 0);
});

test('temporary cleanup removes real nested fixtures and accepts an already removed directory', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strom-cleanup-'));
  try {
    await fs.mkdir(path.join(dir, 'nested'));
    await fs.writeFile(path.join(dir, 'nested', 'example.txt'), 'fixture');
    await removeTempDir(dir);
    await assert.rejects(fs.stat(dir), { code: 'ENOENT' });
    await removeTempDir(dir);
  } finally { await removeTempDir(dir); }
});
