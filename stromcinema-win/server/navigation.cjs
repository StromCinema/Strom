// Navigation is allowed only on exact HTTP(S) origins, including the port.
'use strict';
function isAllowedOrigin(input, origins) {
  try {
    const u = new URL(input);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return false;
    return origins.some((base) => {
      if (!base) return false;
      const b = new URL(base);
      return !b.username && !b.password && u.origin === b.origin;
    });
  } catch { return false; }
}

// Electron supplies the URL in the event details; keep compatibility with older positional arguments.
// Only main-frame redirects are restricted: embedded media (e.g. trailers) may have their own redirects.
function guardNavigation(contents, allowed) {
  const check = (event, url) => { if (!allowed(event.url ?? url)) event.preventDefault(); };
  contents.on('will-navigate', check);
  contents.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
    if ((event.isMainFrame ?? isMainFrame) !== false) check(event, url);
  });
}
module.exports = { isAllowedOrigin, guardNavigation };
