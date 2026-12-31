// Open Strøm's direct-connection ports on the home router automatically (UPnP IGD), so friends and Strøm Web on a phone
// can reach this server even when their own network (for example a mobile operator) does not allow hole punching.
// No extra packages: SSDP discovery (UDP multicast) + SOAP calls to the router's WANIPConnection / WANPPPConnection service.
// The mapping is renewed every 30 minutes and removed when Strøm stops.
'use strict';
const dgram = require('dgram');
const http = require('http');

const SSDP = { host: '239.255.255.250', port: 1900 };
const TARGETS = ['urn:schemas-upnp-org:device:InternetGatewayDevice:1', 'urn:schemas-upnp-org:device:InternetGatewayDevice:2',
  'urn:schemas-upnp-org:service:WANIPConnection:1', 'urn:schemas-upnp-org:service:WANPPPConnection:1'];
const LEASE_S = 3600;
const RENEW_MS = 30 * 60_000;

/** find routers that answer UPnP: resolves a list of description URLs */
function discover({ timeoutMs = 3000, target = SSDP } = {}) {
  return new Promise((resolve) => {
    const found = new Set();
    let sock;
    try { sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }); } catch { return resolve([]); }
    const done = () => { try { sock.close(); } catch { /* closed */ } resolve([...found]); };
    sock.on('message', (msg) => { const m = /^location:\s*(\S+)/im.exec(String(msg)); if (m && /^http:\/\//i.test(m[1])) found.add(m[1]); });
    sock.on('error', done);
    sock.bind(0, () => {
      for (const st of TARGETS) {
        const q = Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP.host}:${SSDP.port}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`);
        sock.send(q, target.port, target.host, () => {});
      }
      setTimeout(done, timeoutMs);
    });
  });
}

function httpText(url, { method = 'GET', headers = {}, body, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, timeout: timeoutMs }, (res) => {
      let t = ''; res.setEncoding('utf8');
      res.on('data', (c) => { t += c; if (t.length > 512 * 1024) req.destroy(); });
      res.on('end', () => resolve({ status: res.statusCode, text: t }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

const tag = (xml, name) => { const m = new RegExp(`<(?:\\w+:)?${name}>([^<]*)</(?:\\w+:)?${name}>`, 'i').exec(xml); return m ? m[1].trim() : ''; };

/** the router's WAN connection service from its description: { controlUrl, serviceType } or null */
function findService(xml, descUrl) {
  for (const block of String(xml).split(/<service>/i).slice(1)) {
    const type = tag(block, 'serviceType');
    if (/:WAN(IP|PPP)Connection:\d/.test(type)) {
      const base = tag(xml, 'URLBase') || descUrl;
      return { serviceType: type, controlUrl: new URL(tag(block, 'controlURL'), base).toString() };
    }
  }
  return null;
}

async function soap(svc, action, args = {}) {
  const inner = Object.entries(args).map(([k, v]) => `<${k}>${String(v).replace(/[<&]/g, (c) => (c === '<' ? '&lt;' : '&amp;'))}</${k}>`).join('');
  const body = `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${svc.serviceType}">${inner}</u:${action}></s:Body></s:Envelope>`;
  const r = await httpText(svc.controlUrl, { method: 'POST', body, headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${svc.serviceType}#${action}"`, 'Content-Length': Buffer.byteLength(body) } });
  if (r.status !== 200) throw new Error(tag(r.text, 'errorDescription') || `router answered ${r.status}`);
  return r.text;
}

/** which of this PC's addresses is used to reach the router */
function localAddressFor(host) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.connect(9, host, () => { let a = ''; try { a = s.address().address; } catch { /* none */ } s.close(); resolve(a); });
    s.on('error', () => { try { s.close(); } catch { /* closed */ } resolve(''); });
  });
}

/** 100.64/10 or a private range on the router's internet side = the internet provider shares one address (CGNAT) */
function isSharedAddress(ip) {
  const m = /^(\d+)\.(\d+)\./.exec(String(ip || ''));
  if (!m) return false;
  const a = +m[1], b = +m[2];
  return a === 10 || (a === 100 && b >= 64 && b <= 127) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function createUpnp({ log = console, discoverOpts } = {}) {
  let svc = null, mapped = [], renewTimer = null, state = { state: 'off' }, lastArgs = null;
  let pending = Promise.resolve();
  function enqueue(task) { const result = pending.then(task); pending = result.catch(() => {}); return result; }

  async function open(ports, description = 'Strøm') {
    lastArgs = [ports, description];
    state = { state: 'working', ports };
    try {
      if (!svc) {
        for (const loc of await discover(discoverOpts)) {
          try { const d = await httpText(loc); svc = findService(d.text, loc); if (svc) break; } catch { /* try the next */ }
        }
      }
      if (!svc) { state = { state: 'no-upnp', ports }; log.warn('[Strøm UPnP] no router answered (UPnP is off or not supported)'); return state; }
      const routerHost = new URL(svc.controlUrl).hostname;
      const internal = await localAddressFor(routerHost);
      let externalIp = '';
      try { externalIp = tag(await soap(svc, 'GetExternalIPAddress'), 'NewExternalIPAddress'); } catch { /* not given */ }
      const ok = [], failed = [];
      for (const p of ports) {
        try {
          await soap(svc, 'AddPortMapping', { NewRemoteHost: '', NewExternalPort: p, NewProtocol: 'UDP', NewInternalPort: p, NewInternalClient: internal, NewEnabled: 1, NewPortMappingDescription: description, NewLeaseDuration: LEASE_S });
          ok.push(p);
        } catch (e) { failed.push({ port: p, error: e.message }); }
      }
      mapped = [...new Set([...mapped, ...ok])];
      state = { state: ok.length ? 'open' : 'failed', ports, ok, failed: failed.map((f) => f.port), error: failed[0] && failed[0].error, externalIp, internal, shared: isSharedAddress(externalIp) };
      log.log(`[Strøm UPnP] ports ${ok.join(', ') || 'none'} opened on the router${externalIp ? ` (internet address ${externalIp})` : ''}${failed.length ? `; failed: ${failed.map((f) => f.port).join(', ')} (${failed[0].error})` : ''}`);
      if (state.shared) log.warn('[Strøm UPnP] the router\'s internet address is shared by the internet provider (CGNAT): opening ports will not make this PC reachable');
      if (renewTimer) clearInterval(renewTimer);
      renewTimer = setInterval(() => { const args = lastArgs; if (args) enqueue(() => lastArgs === args ? open(...args) : undefined); }, RENEW_MS);
      if (renewTimer.unref) renewTimer.unref();
    } catch (e) {
      state = { state: 'failed', ports, error: e.message };
      log.warn('[Strøm UPnP]', e.message);
    }
    return state;
  }

  async function close() {
    if (renewTimer) clearInterval(renewTimer);
    renewTimer = null; lastArgs = null;
    const was = mapped; mapped = [];
    if (svc) for (const p of was) { try { await soap(svc, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: p, NewProtocol: 'UDP' }); } catch { /* gone */ } }
    state = { state: 'off' };
  }

  return { open: (...args) => enqueue(() => open(...args)), close: () => enqueue(close), status: () => state, externalIp: () => (state.state === 'open' && !state.shared ? state.externalIp : '') };
}

module.exports = { createUpnp, discover, findService, isSharedAddress };
