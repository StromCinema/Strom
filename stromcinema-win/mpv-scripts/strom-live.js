/*
 * Strøm Live TV controls for mpv. Used instead of strom-osc.js when a channel is played from the shelf.
 * Draws the channel name, a LIVE mark, the channel number and a short hint; Up / Down (also Page Up / Page Down and the
 * channel keys of a remote) ask Strøm for the previous / next channel, F makes it a favourite.
 *
 * mpv runs this with its built-in JavaScript engine (MuJS): plain ES5, no arrow functions, no substr(), padStart() ...
 *
 * Talks to Strøm (mpv.cjs) over mpv's IPC pipe:
 *   script -> Strøm : script-message strom-channel <-1 | 1>, strom-favorite, strom-live-ready
 *   Strøm -> script : script-message-to strom_live strom-live <json>   ({name,index,total,fav,status: connecting | live | error})
 */
'use strict';

var opts = { font: 'Segoe UI' };
mp.options.read_options(opts, 'strom_live');

var ov = mp.create_osd_overlay('ass-events');
var st = { name: '', index: 0, total: 0, fav: false, status: 'connecting' };
var showUntil = 0, lastKey = 0, W = 1920, H = 1080;

function esc(t) { return String(t).replace(/[\\{}]/g, ' ').replace(/\r?\n/g, ' '); }
function pos(x, y, an, size, color, t, shadow) {
  return '{\\an' + an + '\\pos(' + Math.round(x) + ',' + Math.round(y) + ')\\fn' + opts.font + '\\fs' + size + '\\b1\\1c' + color + '\\bord0' + (shadow ? '\\shad1.5\\4c&H000000&\\4a&H60&' : '\\shad0') + '}' + esc(t);
}
function block(x1, y1, x2, y2, color, alpha) {
  return '{\\an7\\pos(0,0)\\shad0\\bord0\\1c' + color + '\\1a' + alpha + '\\p1}m ' + x1 + ' ' + y1 + ' l ' + x2 + ' ' + y1 + ' l ' + x2 + ' ' + y2 + ' l ' + x1 + ' ' + y2 + '{\\p0}';
}
function clock() { var d = new Date(), h = d.getHours(), m = d.getMinutes(); return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m; }
function isPaused() { return !!mp.get_property_native('pause'); }

function draw() {
  try {
    var osd = mp.get_osd_size();
    if (!osd || !osd.width || !osd.height) return;
    H = 1080; W = Math.round(1080 * osd.width / osd.height);
    ov.res_x = W; ov.res_y = H;
    var up = st.status !== 'live' || Date.now() < showUntil || isPaused();
    if (!up) { ov.data = ''; ov.update(); return; }
    var pad = Math.round(W * 0.04), L = [];
    L.push(block(-10, -10, W + 10, 190, '&H000000&', '&H50&'));
    L.push(pos(pad, 40, 7, 44, '&HFFFFFF&', (st.total ? (st.index + 1) + '.  ' : '') + st.name + (st.fav ? '  *' : ''), true));
    if (st.status === 'live') L.push(pos(pad, 110, 7, 26, '&H4B57E8&', 'LIVE', true));
    else if (st.status === 'connecting') L.push(pos(pad, 110, 7, 26, '&HD4A8B3&', 'Connecting…', true));
    L.push(pos(W - pad, 40, 9, 32, '&HFFFFFF&', clock(), true));
    if (st.status === 'error') {
      L.push(block(Math.round(W * 0.25), 440, Math.round(W * 0.75), 640, '&H000000&', '&H30&'));
      L.push(pos(W / 2, 500, 8, 40, '&HFFFFFF&', 'This channel is not working right now', false));
      L.push(pos(W / 2, 565, 8, 28, '&HD4A8B3&', 'Press Up or Down for another channel', false));
    }
    L.push(block(-10, H - 90, W + 10, H + 10, '&H000000&', '&H50&'));
    L.push(pos(W / 2, H - 45, 5, 26, '&HD4A8B3&', 'Up / Down: channel     F: favourite     Esc: leave', false));
    ov.data = L.join('\n');
    ov.update();
  } catch (e) { mp.msg.error('draw: ' + e); }
}

function wake(ms) { showUntil = Date.now() + (ms || 4000); draw(); }

function step(dir) {
  var now = Date.now();
  if (now - lastKey < 350) return;          // a held key must not open a channel every few milliseconds
  lastKey = now;
  wake(5000);
  mp.commandv('script-message', 'strom-channel', String(dir));
}
function bind(key, name, fn) {
  mp.add_forced_key_binding(key, name, function (ev) { if (ev && ev.event === 'up') return; fn(); }, { repeatable: true, complex: true });
}
bind('UP', 'live-up', function () { step(-1); });
bind('DOWN', 'live-down', function () { step(1); });
bind('PGUP', 'live-pgup', function () { step(-1); });
bind('PGDWN', 'live-pgdn', function () { step(1); });
bind('CHANNEL_UP', 'live-chup', function () { step(1); });
bind('CHANNEL_DOWN', 'live-chdn', function () { step(-1); });
bind('f', 'live-fav', function () { wake(3000); mp.commandv('script-message', 'strom-favorite'); });
bind('F', 'live-fav2', function () { wake(3000); mp.commandv('script-message', 'strom-favorite'); });

mp.register_script_message('strom-live', function (json) {
  var v; try { v = JSON.parse(json); } catch (e) { return; }
  var changed = v.index !== st.index || v.name !== st.name || v.status !== st.status;
  st = { name: String(v.name || ''), index: v.index | 0, total: v.total | 0, fav: !!v.fav, status: String(v.status || 'connecting') };
  if (changed) showUntil = Date.now() + 4000;
  draw();
});
mp.observe_property('pause', 'bool', function () { draw(); });
mp.observe_property('osd-dimensions', 'native', function () { draw(); });
mp.observe_property('mouse-pos', 'native', function () { if (Date.now() - lastKey > 200) wake(3000); });
mp.register_event('file-loaded', function () { wake(4000); });
setInterval(draw, 500);
mp.commandv('script-message', 'strom-live-ready');
draw();
