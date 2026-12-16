#!/usr/bin/env node
// A stand-in for mpv.exe in tests: takes the same arguments, listens on the IPC pipe and acts out a short viewing.
// FAKE_MPV_LOG: a file where every start (arguments) and every command received is written, one JSON per line.
// FAKE_MPV_MODE: "switch" (next channel, favourite, leave) | "refuse" (the first set_property is refused, so Strøm starts mpv again).
const net = require('net'), fs = require('fs');
const args = process.argv.slice(2);
const log = (o) => fs.appendFileSync(process.env.FAKE_MPV_LOG, JSON.stringify(o) + '\n');
const sock = (args.find((a) => a.startsWith('--input-ipc-server=')) || '').split('=')[1];
const mode = process.env.FAKE_MPV_MODE || 'switch';
const starts = fs.existsSync(process.env.FAKE_MPV_LOG) ? fs.readFileSync(process.env.FAKE_MPV_LOG, 'utf8').split('\n').filter((l) => l.includes('"start"')).length : 0;
log({ start: starts + 1, args });
try { fs.unlinkSync(sock); } catch { /* none */ }
const srv = net.createServer((c) => {
  const out = (o) => c.write(JSON.stringify(o) + '\n');
  let buf = '';
  c.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      log({ cmd: m.command });
      if (m.command[0] === 'set_property' && m.request_id) out({ request_id: m.request_id, error: mode === 'refuse' && starts === 0 ? 'property unavailable' : 'success' });
      if (m.command[0] === 'loadfile') setTimeout(() => out({ event: 'file-loaded' }), 30);
      if (m.command[0] === 'quit') { out({ event: 'shutdown' }); setTimeout(() => process.exit(0), 50); }
    }
  });
  setTimeout(() => out({ event: 'file-loaded' }), 100);
  if (mode === 'switch') {
    setTimeout(() => out({ event: 'client-message', args: ['strom-channel', '1'] }), 300);
    setTimeout(() => out({ event: 'client-message', args: ['strom-favorite'] }), 700);
    setTimeout(() => out({ event: 'client-message', args: ['strom-channel', '1'] }), 900);     // wraps around to the first
    setTimeout(() => out({ event: 'end-file', reason: 'error' }), 1100);                       // that channel does not work
    setTimeout(() => process.exit(0), 1500);                                                   // Esc
  } else if (mode === 'refuse' && starts === 0) {
    setTimeout(() => out({ event: 'client-message', args: ['strom-channel', '1'] }), 300);
  } else setTimeout(() => process.exit(0), 600);
});
srv.listen(sock);
