// Which address of this PC can the TVs reach?
// Windows lists every adapter: Wi-Fi and Ethernet, but also VirtualBox / VMware / Hyper-V / WSL / VPN adapters that
// exist only inside the PC (e.g. VirtualBox's 192.168.56.1). Taking the first one showed a TV address the TVs can
// never reach. Here the adapters are ranked: real home-network adapters first, virtual ones last.
const os = require('os');

const VIRTUAL = /virtualbox|vbox|vmware|hyper-?v|vethernet|wsl|docker|loopback|bluetooth|tailscale|zerotier|hamachi|npcap|wintun|tap-|tun\d|vpn|parallels|utun/i;
const REAL = /wi-?fi|wlan|wireless|ethernet|^eth\d|^en\d|^wl/i;

function isPrivate(ip) {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/** All IPv4 addresses, best first: [{ address, name }] */
function lanAddresses() {
  const list = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const i of addrs || []) {
      if (i.family !== 'IPv4' && i.family !== 4) continue;
      if (i.internal || i.address.startsWith('169.254.')) continue;   // loopback / no DHCP answer
      let score = 0;
      if (isPrivate(i.address)) score += 4;
      if (REAL.test(name)) score += 2;
      if (VIRTUAL.test(name)) score -= 10;
      if (i.address.startsWith('192.168.56.')) score -= 5;               // VirtualBox's default host-only network
      list.push({ address: i.address, name, score });
    }
  }
  return list.sort((x, y) => y.score - x.score).map(({ address, name }) => ({ address, name }));
}

/** The address to show the viewer and to announce to the TVs. */
function bestLanAddress() {
  const best = lanAddresses()[0];
  return best ? best.address : '127.0.0.1';
}

module.exports = { lanAddresses, bestLanAddress };
