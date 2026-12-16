// Who may talk to the Strøm server?
//  - Only devices on the home network (and this PC itself). Requests from the internet are refused.
//    Sharing with friends (Share Your Library) never goes through these HTTP routes, so they never need to be open to the internet.
//  - Settings (folders, mpv location, TMDB key) can only be changed on this PC, in Strøm's own settings window.
//  - A web page open in a browser must not be able to use the server (no foreign Origin, no DNS-rebinding Host names).
'use strict';

/** '::ffff:192.168.1.5' -> '192.168.1.5' */
function plainIp(ip) {
  const s = String(ip || '').trim();
  return s.toLowerCase().startsWith('::ffff:') && s.includes('.') ? s.slice(7) : s;
}

function isLocalIp(ip) {
  const s = plainIp(ip);
  return s === '::1' || /^127\./.test(s);
}

function isLanIp(ip) {
  const s = plainIp(ip).toLowerCase();
  if (isLocalIp(s)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(s);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }
  // IPv6: unique local fc00::/7 and link-local fe80::/10
  return /^f[cd][0-9a-f]{2}:/.test(s) || /^fe[89ab][0-9a-f]:/.test(s);
}

/** Host header: an IP address, localhost, a plain computer name, or a home-network name (.local / .lan / .home / .home.arpa). */
function isHomeHost(host) {
  let h = String(host || '').trim().toLowerCase();
  if (!h) return true; // very old clients send no Host header
  if (h.startsWith('[')) return true; // IPv6 literal
  h = h.replace(/:\d+$/, '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true;
  if (h === 'localhost' || !h.includes('.')) return true;
  return /\.(local|lan|home|home\.arpa|localdomain)$/.test(h);
}

/**
 * Origin header sent by the caller. Allowed:
 *  none (TV players, mpv, curl), 'null' / file:// (LG and Samsung apps), capacitor:// and http(s)://localhost without a port (Android app),
 *  and the server's own pages (the origin's host:port equals the Host header).
 */
function isAllowedOrigin(origin, host) {
  if (origin === undefined || origin === null || origin === '' || origin === 'null') return true;
  let u;
  try { u = new URL(String(origin)); } catch { return false; }
  if (u.protocol === 'file:' || u.protocol === 'capacitor:' || u.protocol === 'ionic:') return true;
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.hostname === 'localhost' && !u.port) return true;
  return !!host && u.host.toLowerCase() === String(host).trim().toLowerCase();
}

/** Express middleware for the whole server. */
function homeNetworkOnly(log = console.warn) {
  return (req, res, next) => {
    const ip = req.socket && req.socket.remoteAddress;
    if (!isLanIp(ip)) { log(`[Strøm] refused ${req.method} ${req.path} from ${ip} (not on the home network)`); return res.status(403).json({ error: 'Strøm only answers devices on your home network.' }); }
    if (!isHomeHost(req.headers.host)) { log(`[Strøm] refused ${req.method} ${req.path}: unknown host name ${req.headers.host}`); return res.status(403).json({ error: 'Unknown host name.' }); }
    if (!isAllowedOrigin(req.headers.origin, req.headers.host)) { log(`[Strøm] refused ${req.method} ${req.path} from web page ${req.headers.origin}`); return res.status(403).json({ error: 'Not allowed from a web page.' }); }
    next();
  };
}

/** Express middleware for routes that only this PC may use (settings). */
function thisPcOnly(log = console.warn) {
  return (req, res, next) => {
    const ip = req.socket && req.socket.remoteAddress;
    if (isLocalIp(ip)) return next();
    log(`[Strøm] refused ${req.method} ${req.path} from ${ip} (settings can only be changed on this PC)`);
    res.status(403).json({ error: 'Settings can only be changed in Strøm on the computer that runs the server.' });
  };
}

module.exports = { plainIp, isLocalIp, isLanIp, isHomeHost, isAllowedOrigin, homeNetworkOnly, thisPcOnly };
