'use strict';

const { rm } = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');

// Processes and antivirus scanners can retain handles briefly on Windows even
// after close()/kill(). Do not block the event loop or swallow a genuine error.
const RETRYABLE = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES', 'EMFILE', 'ENFILE']);

/**
 * Remove an isolated test directory asynchronously, allowing up to 15 seconds
 * of retry delays. Real permission failures still fail the test. The injected
 * operations allow deterministic regression tests without Windows file locks.
 */
async function removeTempDir(dir, { remove = rm, wait = delay, retries = 60, retryDelay = 250 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      await remove(dir, { recursive: true, force: true, maxRetries: 0 });
      return;
    } catch (error) {
      if (!RETRYABLE.has(error.code) || attempt >= retries) throw error;
      await wait(retryDelay);
    }
  }
}

module.exports = { removeTempDir };
