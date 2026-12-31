// Fixed ports + UPnP: Strøm asks the home router to open its UDP ports, and tells phones the router's internet address.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('dgram');
const http = require('http');
const { createUpnp, findService, isSharedAddress } = require('../server/upnp.cjs');
const { portRange, withPublicCandidates } = require('../server/p2p.cjs');

const quiet = { log() {}, warn() {} };

/** a pretend home router: answers SSDP, serves its description, handles the SOAP calls */
async function fakeRouter({ externalIp = '203.0.113.42', refuse = false, ppp = false } = {}) {
  const calls = [];
  const type = `urn:schemas-upnp-org:service:WAN${ppp ? 'PPP' : 'IP'}Connection:1`;
  const web = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url === '/desc.xml') {
        res.setHeader('Content-Type', 'text/xml');
        return res.end(`<?xml version="1.0"?><root><device><deviceList><device><serviceList>
          <service><serviceType>urn:schemas-upnp-org:service:Layer3Forwarding:1</serviceType><controlURL>/l3f</controlURL></service>
          <service><serviceType>${type}</serviceType><controlURL>/ctl/wan</controlURL></service>
          </serviceList></device></deviceList></device></root>`);
      }
      const action = /#(\w+)"/.exec(req.headers.soapaction || '')[1];
      const arg = (n) => (new RegExp(`<${n}>([^<]*)</${n}>`).exec(body) || [])[1];
      calls.push({ action, port: arg('NewExternalPort'), client: arg('NewInternalClient'), proto: arg('NewProtocol'), lease: arg('NewLeaseDuration') });
      if (action === 'AddPortMapping' && refuse) { res.statusCode = 500; return res.end('<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>718</errorCode><errorDescription>ConflictInMappingEntry</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>'); }
      res.setHeader('Content-Type', 'text/xml');
      res.end(action === 'GetExternalIPAddress' ? `<s:Envelope><s:Body><u:GetExternalIPAddressResponse><NewExternalIPAddress>${externalIp}</NewExternalIPAddress></u:GetExternalIPAddressResponse></s:Body></s:Envelope>` : '<s:Envelope><s:Body/></s:Envelope>');
    });
  });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  const ssdp = dgram.createSocket('udp4');
  ssdp.on('message', (msg, rinfo) => {
    if (/M-SEARCH/.test(String(msg))) ssdp.send(Buffer.from(`HTTP/1.1 200 OK\r\nLOCATION: http://127.0.0.1:${web.address().port}/desc.xml\r\nST: x\r\n\r\n`), rinfo.port, rinfo.address);
  });
  await new Promise((r) => ssdp.bind(0, '127.0.0.1', r));
  return { calls, target: { host: '127.0.0.1', port: ssdp.address().port }, close: () => { ssdp.close(); web.close(); } };
}

test('opens the ports on the router, learns the internet address, renews and removes them', async () => {
  const router = await fakeRouter();
  const upnp = createUpnp({ log: quiet, discoverOpts: { timeoutMs: 300, target: router.target } });
  try {
    const st = await upnp.open([46100, 46101], 'Strøm');
    assert.equal(st.state, 'open');
    assert.deepEqual(st.ok, [46100, 46101]);
    assert.equal(st.externalIp, '203.0.113.42');
    assert.equal(upnp.externalIp(), '203.0.113.42');
    const adds = router.calls.filter((c) => c.action === 'AddPortMapping');
    assert.deepEqual(adds.map((c) => [c.port, c.proto, c.lease]), [['46100', 'UDP', '3600'], ['46101', 'UDP', '3600']]);
    assert.equal(adds[0].client, '127.0.0.1', 'forwarded to the address this PC uses to reach the router');
    await upnp.close();
    assert.deepEqual(router.calls.filter((c) => c.action === 'DeletePortMapping').map((c) => c.port), ['46100', '46101']);
    assert.equal(upnp.externalIp(), '');
  } finally { router.close(); }
});

test('router refuses, no router, shared internet address (CGNAT)', async () => {
  const refusing = await fakeRouter({ refuse: true });
  const u1 = createUpnp({ log: quiet, discoverOpts: { timeoutMs: 300, target: refusing.target } });
  const st1 = await u1.open([46100]);
  assert.deepEqual([st1.state, st1.error], ['failed', 'ConflictInMappingEntry']);
  refusing.close();

  const nobody = dgram.createSocket('udp4');
  await new Promise((r) => nobody.bind(0, '127.0.0.1', r));
  const u2 = createUpnp({ log: quiet, discoverOpts: { timeoutMs: 200, target: { host: '127.0.0.1', port: nobody.address().port } } });
  assert.equal((await u2.open([46100])).state, 'no-upnp');
  nobody.close();

  const cgnat = await fakeRouter({ externalIp: '100.72.5.9', ppp: true });
  const u3 = createUpnp({ log: quiet, discoverOpts: { timeoutMs: 300, target: cgnat.target } });
  const st3 = await u3.open([46100]);
  assert.equal(st3.state, 'open');
  assert.equal(st3.shared, true);
  assert.equal(u3.externalIp(), '', 'a shared address is not offered to phones');
  await u3.close(); cgnat.close();
});

test('shared address ranges', () => {
  for (const ip of ['100.64.0.1', '100.127.255.1', '10.1.2.3', '192.168.1.1', '172.20.0.1']) assert.equal(isSharedAddress(ip), true, ip);
  for (const ip of ['203.0.113.42', '100.63.0.1', '100.128.0.1', '']) assert.equal(isSharedAddress(ip), false, ip);
});

test('router description: the WAN service and its control address (relative or with URLBase)', () => {
  const xml = '<root><URLBase>http://192.168.0.1:5000/</URLBase><service><serviceType>urn:schemas-upnp-org:service:WANPPPConnection:1</serviceType><controlURL>ctl/ppp</controlURL></service></root>';
  assert.deepEqual(findService(xml, 'http://192.168.0.1:1900/d.xml'), { serviceType: 'urn:schemas-upnp-org:service:WANPPPConnection:1', controlUrl: 'http://192.168.0.1:5000/ctl/ppp' });
  assert.equal(findService('<root><service><serviceType>x</serviceType></service></root>', 'http://a/'), null);
});

test('fixed ports and the opened port offered to the other side', () => {
  assert.deepEqual(portRange({}), { begin: 46100, end: 46109 });
  assert.deepEqual(portRange({ p2pPort: 50000 }), { begin: 50000, end: 50009 });
  assert.deepEqual(portRange({ p2pPort: 80 }), { begin: 46100, end: 46109 }, 'below 1024: default');
  const host = { candidate: 'a=candidate:1 1 UDP 2122317823 192.168.0.123 46100 typ host', mid: '0' };
  const other = { candidate: 'a=candidate:2 1 UDP 2122317823 192.168.0.123 51234 typ host', mid: '0' };
  const out = withPublicCandidates([host, other], '203.0.113.42', portRange({}));
  assert.equal(out.length, 3, 'only candidates on our fixed ports get a public twin');
  assert.equal(out[2].candidate, 'a=candidate:upnp1 1 UDP 1686052607 203.0.113.42 46100 typ srflx raddr 192.168.0.123 rport 46100');
  assert.equal(withPublicCandidates([host], '', portRange({})).length, 1, 'no opened port: nothing added');
});

test('disabling UPnP during an in-flight map removes the mappings after the open completes', async () => {
  const router = await fakeRouter();
  const upnp = createUpnp({ log: quiet, discoverOpts: { timeoutMs: 300, target: router.target } });
  try {
    const opening = upnp.open([46100, 46101]);
    const closing = upnp.close();
    await Promise.all([opening, closing]);
    assert.deepEqual(router.calls.filter(c => c.action === 'DeletePortMapping').map(c => c.port), ['46100', '46101']);
    assert.equal(upnp.status().state, 'off');
    assert.equal(upnp.externalIp(), '');
  } finally { router.close(); }
});
