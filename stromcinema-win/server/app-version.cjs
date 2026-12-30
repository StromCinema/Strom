'use strict';
// Strøm's version number: the "version" line in package.json (the same number the installer is named after,
// release\Strom-Setup-<version>.exe). Shown at the bottom of Settings.
let version = '';
try { version = String(require('../package.json').version || ''); } catch { /* not found */ }
module.exports = { APP_VERSION: version || 'unknown' };
