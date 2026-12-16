/*
 * Strøm on-screen controls for mpv (replaces mpv's own small OSC).
 * Same look and keys as the Strøm TV player (Tizen): title and clock at the top, a row of buttons and a seek bar at
 * the bottom, side panels for Audio, Subtitles, Subtitle style (Aa) and Info, seek preview thumbnails.
 *
 * mpv runs this file with its built-in JavaScript engine (MuJS), so it is plain ES5: var, function, no arrows.
 * Strøm starts mpv with --script=<this file>; the script switches mpv's own controls off itself. If this mpv build has
 * no JavaScript, the script does not load and mpv's usual controls stay.
 *
 * Talks to Strøm (mpv.cjs) over mpv's IPC pipe:
 *   script -> Strøm : script-message strom-osc-ready <osd height px>      (Strøm then prepares the thumbnails)
 *   Strøm -> script : script-message-to strom_osc strom-trick <json>      ({interval,count,cols,rows,tw,th,sheets:[{file,w,h}|null]})
 * Options (--script-opts=strom_osc-stylefile=<path>): where the subtitle style is kept.
 */
'use strict';

var opts = { stylefile: '', font: 'Segoe UI' };
mp.options.read_options(opts, 'strom_osc');

/* NB: mpv's JavaScript (MuJS) is strict ES5: no substr(), padStart() and the like. An error inside an event stops the
 * whole script, so drawing is guarded (see draw). */

/* ------------------------------------------------------------ colours (same as the TV player) */
// ASS colours are &HBBGGRR&
function assColor(hex) { hex = hex.replace('#', ''); return '&H' + hex.slice(4, 6) + hex.slice(2, 4) + hex.slice(0, 2) + '&'; }
var ACCENT = '#9d8aff', DEEP = '#6c48ec', MUTED = '#b3a8d4', DARK = '#1a1033', PANEL = '#140c2d', KNOB = '#e9e4ff';

/* ------------------------------------------------------------ subtitle style (same choices as the TV apps) */
var COLORS = [
  { name: 'White', hex: '#ffffff' }, { name: 'Yellow', hex: '#ffeb3b' }, { name: 'Green', hex: '#00e676' },
  { name: 'Cyan', hex: '#00e5ff' }, { name: 'Light gray', hex: '#bdbdbd' }
];
var FONTS = [{ name: 'Regular' }, { name: 'Medium' }, { name: 'Bold' }];
var SIZE_MIN = 10, SIZE_MAX = 60, SIZE_STEP = 2, POS_MIN = 0, POS_MAX = 25, POS_DEFAULT = 9, LIFT_PCT = 27;
var style = { color: 0, size: 20, font: 1, pos: POS_DEFAULT };

function loadStyle() {
  if (!opts.stylefile) return;
  try {
    var v = JSON.parse(mp.utils.read_file(opts.stylefile));
    if (v.color >= 0 && v.color < COLORS.length) style.color = v.color | 0;
    if (v.size >= SIZE_MIN && v.size <= SIZE_MAX) style.size = v.size | 0;
    if (v.font >= 0 && v.font < FONTS.length) style.font = v.font | 0;
    if (v.pos >= POS_MIN && v.pos <= POS_MAX) style.pos = v.pos | 0;
  } catch (e) { /* first time: defaults */ }
}
function saveStyle() {
  if (!opts.stylefile) return;
  try { mp.utils.write_file('file://' + opts.stylefile, JSON.stringify(style)); } catch (e) { mp.msg.warn('could not save the subtitle style: ' + e); }
}
// size: "sp" like the TV apps = size*2 px on a 1080-high screen; mpv's sub-font-size is in px of a 720-high screen
function applySubStyle() {
  mp.set_property_native('sub-font-size', Math.round(style.size * 2 * 720 / 1080 * 10) / 10);
  mp.set_property('sub-color', COLORS[style.color].hex);
  mp.set_property_native('sub-bold', style.font === 2);
  mp.set_property('sub-font', style.font === 1 ? opts.font + ' Semibold' : opts.font);
  placeSubs();
}
// height above the bottom edge in % of the picture; above the controls while they are up (not while choosing a style)
function placeSubs() {
  var pct = style.pos;
  if (visible && !(panel && panel.type === 'style')) pct = Math.max(pct, LIFT_PCT);
  mp.set_property_native('sub-pos', 100);
  mp.set_property_native('sub-margin-y', Math.round(pct / 100 * 720));
}

/* ------------------------------------------------------------ state */
var ov = mp.create_osd_overlay('ass-events');
var W = 1920, H = 1080, K = 1;            // virtual canvas (height 1080), K = screen px per canvas px
var visible = false, hideTimer = null, tickTimer = null;
var zone = 'ctrl', focus = 1;             // 'ctrl' = button row, 'seek' = seek bar
var panel = null;                         // { type, title, items, idx, off, row, lines }
var scrubMs = null, scrubTimer = null;    // keyboard seeking: target position, committed after a short pause
var hover = null;                         // what the mouse is over: { kind:'chip'|'bar'|'row', i, ms }
var mouse = { x: -1, y: -1 };
var trick = null;                         // thumbnails from Strøm
var thumbShown = '';                      // overlay-add arguments now on screen
var THUMB_ID = 7;
var lastChipBoxes = [], lastBar = null, lastRows = [];

function prop(name, def) { var v = mp.get_property_native(name); return v === undefined || v === null ? def : v; }
function posMs() { return Math.round(prop('time-pos', 0) * 1000); }
function durMs() { return Math.round(prop('duration', 0) * 1000); }
function paused() { return !!prop('pause', false); }

/* ------------------------------------------------------------ ASS drawing helpers */
function esc(t) { return String(t).replace(/\\/g, '\\​').replace(/\{/g, '\\{').replace(/\}/g, '\\}').replace(/\n/g, '\\N'); }
function alpha(a) { var v = Math.round((1 - a) * 255); return '&H' + (v < 16 ? '0' : '') + v.toString(16).toUpperCase() + '&'; }
function n(x) { return Math.round(x * 10) / 10; }
function rr(x, y, w, h, r) {   // rounded rectangle path
  r = Math.min(r, w / 2, h / 2);
  var c = r * 0.45;
  return 'm ' + n(x + r) + ' ' + n(y) + ' l ' + n(x + w - r) + ' ' + n(y) +
    ' b ' + n(x + w - c) + ' ' + n(y) + ' ' + n(x + w) + ' ' + n(y + c) + ' ' + n(x + w) + ' ' + n(y + r) +
    ' l ' + n(x + w) + ' ' + n(y + h - r) +
    ' b ' + n(x + w) + ' ' + n(y + h - c) + ' ' + n(x + w - c) + ' ' + n(y + h) + ' ' + n(x + w - r) + ' ' + n(y + h) +
    ' l ' + n(x + r) + ' ' + n(y + h) +
    ' b ' + n(x + c) + ' ' + n(y + h) + ' ' + n(x) + ' ' + n(y + h - c) + ' ' + n(x) + ' ' + n(y + h - r) +
    ' l ' + n(x) + ' ' + n(y + r) +
    ' b ' + n(x) + ' ' + n(y + c) + ' ' + n(x + c) + ' ' + n(y) + ' ' + n(x + r) + ' ' + n(y);
}
function circle(cx, cy, r) { return rr(cx - r, cy - r, r * 2, r * 2, r); }
function shape(path, color, a, border) {   // border: { color, size }
  var b = border ? '\\bord' + border.size + '\\3c' + assColor(border.color) + '\\3a&H00&' : '\\bord0';
  return '{\\an7\\pos(0,0)\\shad0' + b + '\\1c' + assColor(color) + '\\1a' + alpha(a) + '\\p1}' + path + '{\\p0}';
}
function text(x, y, an, size, color, t, o) {
  o = o || {};
  return '{\\an' + an + '\\pos(' + n(x) + ',' + n(y) + ')\\fn' + opts.font + '\\fs' + size + '\\b' + (o.bold === false ? 0 : 1) +
    '\\1c' + assColor(color) + '\\1a' + alpha(o.a === undefined ? 1 : o.a) + '\\bord0' + (o.shadow ? '\\shad1.5\\4c&H000000&\\4a&H60&' : '\\shad0') +
    (o.clipW ? '\\clip(' + n(x - (an % 3 === 0 ? o.clipW : an % 3 === 2 ? o.clipW / 2 : 0)) + ',0,' + n(x + (an % 3 === 1 ? o.clipW : an % 3 === 2 ? o.clipW / 2 : 0)) + ',' + H + ')' : '') +
    '}' + esc(t);
}
function gradient(y0, y1, fromA, toA, bands) {   // vertical black fade from opacity fromA at y0 to toA at y1
  // Bands that only touch each other leave thin light lines where their soft edges meet once mpv scales the picture.
  // So the bands are stacked instead: each one reaches all the way to the dark edge and adds a little opacity, every
  // y has exactly one band edge, and a slight blur hides the steps.
  var out = [], darkAtEnd = toA > fromA, prev = 0;
  for (var i = 0; i < bands; i++) {
    var t = (i + 1) / bands;                                   // 0 = light side, 1 = dark side
    var want = Math.min(fromA, toA) + Math.abs(toA - fromA) * t;
    var add = prev >= 1 ? 0 : 1 - (1 - want) / (1 - prev);    // opacity this layer adds on top of the ones below
    prev = want;
    if (add <= 0.002) continue;
    var edge = darkAtEnd ? y0 + (y1 - y0) * i / bands : y1 - (y1 - y0) * i / bands;
    var top = darkAtEnd ? edge : y0 - 12, bot = darkAtEnd ? y1 + 12 : edge;   // past the screen edge, so the blur does not lighten it
    out.push('{\\an7\\pos(0,0)\\shad0\\bord0\\blur3\\1c&H000000&\\1a' + alpha(add) + '\\p1}m -12 ' + n(top) + ' l ' + (W + 12) + ' ' + n(top) + ' l ' + (W + 12) + ' ' + n(bot) + ' l -12 ' + n(bot) + '{\\p0}');
  }
  return out;
}
function textWidth(t, size) { return String(t).length * size * 0.56; }   // good enough for sizing buttons

function fmt(ms) {
  var s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = s % 60;
  return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (sec < 10 ? '0' : '') + sec;
}
function clock() { var d = new Date(), h = d.getHours(), m = d.getMinutes(); return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m; }

/* ------------------------------------------------------------ tracks */
var LANGS = { eng: 'English', swe: 'Swedish', nor: 'Norwegian', nob: 'Norwegian', dan: 'Danish', fin: 'Finnish', ger: 'German', deu: 'German',
  fre: 'French', fra: 'French', spa: 'Spanish', ita: 'Italian', dut: 'Dutch', nld: 'Dutch', por: 'Portuguese', pol: 'Polish', rus: 'Russian',
  jpn: 'Japanese', kor: 'Korean', chi: 'Chinese', zho: 'Chinese', ara: 'Arabic', tur: 'Turkish', hin: 'Hindi', ice: 'Icelandic', isl: 'Icelandic',
  cze: 'Czech', ces: 'Czech', hun: 'Hungarian', gre: 'Greek', ell: 'Greek', heb: 'Hebrew', tha: 'Thai', ukr: 'Ukrainian', en: 'English', sv: 'Swedish' };
var ACODEC = { dts: 'DTS', truehd: 'TrueHD', eac3: 'Dolby Digital Plus', ac3: 'Dolby Digital', aac: 'AAC', flac: 'FLAC', opus: 'Opus', mp3: 'MP3',
  vorbis: 'Vorbis', pcm_s16le: 'PCM', pcm_s24le: 'PCM' };
var SCODEC = { subrip: 'SRT', ass: 'ASS', ssa: 'SSA', webvtt: 'WebVTT', mov_text: 'Text', hdmv_pgs_subtitle: 'PGS', dvd_subtitle: 'VobSub', dvb_subtitle: 'DVB' };
function langName(l) { return l ? (LANGS[String(l).toLowerCase()] || String(l).toUpperCase()) : ''; }
function channels(c) { return c === 1 ? 'Mono' : c === 2 ? 'Stereo' : c === 6 ? '5.1' : c === 8 ? '7.1' : c ? c + ' ch' : ''; }
function tracks(type) {
  var all = prop('track-list', []), out = [];
  for (var i = 0; i < all.length; i++) if (all[i].type === type) out.push(all[i]);
  return out;
}
function audioLabel(t) {
  var codec = t['codec-profile'] && /dts|truehd|atmos/i.test(t['codec-profile']) ? t['codec-profile'] : (ACODEC[t.codec] || String(t.codec || '').toUpperCase());
  var parts = [langName(t.lang) || 'Unknown', codec, channels(t['demux-channel-count'])];
  if (t.title && !/^(stereo|surround|5\.1|7\.1)$/i.test(t.title)) parts.push(t.title);
  return parts.filter(Boolean).join(' · ');
}
function subLabel(t) {
  var parts = [langName(t.lang) || (t.title || 'Unknown')];
  if (t.forced) parts.push('Forced');
  if (t.title && langName(t.lang)) parts.push(t.title);
  parts.push(SCODEC[t.codec] || String(t.codec || '').toUpperCase());
  if (t.external) parts.push('External');
  return parts.filter(Boolean).join(' · ');
}
function currentSubShort() {
  var s = tracks('sub').filter(function (t) { return t.selected; })[0];
  if (!s) return 'Off';
  return s.lang ? String(s.lang).slice(0, 3).toUpperCase() : 'On';
}

/* ------------------------------------------------------------ buttons ("chips") */
var CHIPS = [
  { id: 'rew', run: function () { stepSeek(-10000); } },
  { id: 'play', run: function () { mp.commandv('cycle', 'pause'); } },
  { id: 'fwd', run: function () { stepSeek(10000); } },
  { id: 'audio', run: function () { openPanel('audio'); } },
  { id: 'subs', run: function () { openPanel('subs'); } },
  { id: 'aa', run: function () { openPanel('style'); } },
  { id: 'info', run: function () { openPanel('info'); } }
];
function chipText(c) {
  if (c.id === 'audio') {
    var a = tracks('audio'), cur = a.filter(function (t) { return t.selected; })[0];
    return 'Audio' + (a.length > 1 && cur && cur.lang ? ' ' + String(cur.lang).slice(0, 3).toUpperCase() : '');
  }
  if (c.id === 'subs') return 'Subtitles ' + currentSubShort();
  if (c.id === 'aa') return 'Aa';
  return '';
}
function icon(id, cx, cy, color) {   // vector icons, drawn around (cx, cy)
  var p;
  if (id === 'play') p = 'm ' + n(cx - 11) + ' ' + n(cy - 15) + ' l ' + n(cx + 16) + ' ' + n(cy) + ' l ' + n(cx - 11) + ' ' + n(cy + 15);
  else if (id === 'pause') p = 'm ' + n(cx - 13) + ' ' + n(cy - 15) + ' l ' + n(cx - 4) + ' ' + n(cy - 15) + ' l ' + n(cx - 4) + ' ' + n(cy + 15) + ' l ' + n(cx - 13) + ' ' + n(cy + 15) +
    ' m ' + n(cx + 4) + ' ' + n(cy - 15) + ' l ' + n(cx + 13) + ' ' + n(cy - 15) + ' l ' + n(cx + 13) + ' ' + n(cy + 15) + ' l ' + n(cx + 4) + ' ' + n(cy + 15);
  else if (id === 'rew') p = 'm ' + n(cx - 2) + ' ' + n(cy - 11) + ' l ' + n(cx - 2) + ' ' + n(cy + 11) + ' l ' + n(cx - 18) + ' ' + n(cy) +
    ' m ' + n(cx + 14) + ' ' + n(cy - 11) + ' l ' + n(cx + 14) + ' ' + n(cy + 11) + ' l ' + n(cx - 2) + ' ' + n(cy);
  else if (id === 'fwd') p = 'm ' + n(cx + 2) + ' ' + n(cy - 11) + ' l ' + n(cx + 2) + ' ' + n(cy + 11) + ' l ' + n(cx + 18) + ' ' + n(cy) +
    ' m ' + n(cx - 14) + ' ' + n(cy - 11) + ' l ' + n(cx - 14) + ' ' + n(cy + 11) + ' l ' + n(cx + 2) + ' ' + n(cy);
  else if (id === 'info') return [shape(circle(cx, cy, 14), color, 1), text(cx, cy + 1, 5, 22, color === '#ffffff' ? DARK : '#ffffff', 'i')];
  return [shape(p, color, 1)];
}

/* ------------------------------------------------------------ drawing */
function draw() {
  try { drawNow(); } catch (e) { mp.msg.error('draw: ' + e + (e && e.stack ? '\n' + e.stack : '')); }
}
function drawNow() {
  var osd = mp.get_osd_size();
  if (!osd || !osd.width || !osd.height) return;
  H = 1080; W = Math.round(1080 * osd.width / osd.height); K = osd.height / 1080;
  ov.res_x = W; ov.res_y = H;
  var L = [];
  lastChipBoxes = []; lastBar = null; lastRows = [];
  // while choosing a subtitle style only the panel and the sample line are shown, so the sample is not hidden
  if (visible && !(panel && panel.type === 'style')) {
    var padX = Math.round(W * 0.04);
    // top: title and clock
    L = L.concat(gradient(0, 230, 0.75, 0, 18));
    L.push(text(W - padX, 38, 9, 32, '#ffffff', clock(), { shadow: true }));
    L.push(text(padX, 38, 7, 37, '#ffffff', prop('media-title', ''), { shadow: true, clipW: W - padX * 2 - 160 }));
    // bottom fade
    L = L.concat(gradient(H - 400, H, 0, 0.88, 26));

    // seek row
    var dur = durMs(), cur = scrubMs !== null ? scrubMs : posMs();
    var rowY = H - 43 - 28;                         // centre of the seek row
    var tW = 120, barX = padX + tW + 22, barW = W - padX * 2 - (tW + 22) * 2;
    var sOn = zone === 'seek' && !panel;
    var bh = sOn ? 16 : 11;
    L.push(text(padX, rowY, 4, 28, '#ffffff', fmt(cur), { shadow: true }));
    L.push(text(W - padX, rowY, 6, 28, '#ffffff', dur ? fmt(dur) : '--:--', { shadow: true }));
    L.push(shape(rr(barX, rowY - bh / 2, barW, bh, bh / 2), '#ffffff', 0.28));
    var frac = dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0;
    if (frac > 0) L.push(shape(rr(barX, rowY - bh / 2, Math.max(bh, barW * frac), bh, bh / 2), ACCENT, 1));
    var kx = barX + barW * frac;
    if (sOn) L.push(shape(circle(kx, rowY, 20), ACCENT, 0.45));
    L.push(shape(circle(kx, rowY, 12), sOn ? '#ffffff' : KNOB, 1));
    lastBar = { x: barX, y: rowY - 24, w: barW, h: 48 };

    // preview (keyboard scrub or mouse over the bar)
    var pvMs = scrubMs !== null ? scrubMs : (hover && hover.kind === 'bar' ? hover.ms : null);
    if (pvMs !== null && dur > 0) L = L.concat(drawPreview(pvMs, barX + barW * Math.max(0, Math.min(1, pvMs / dur)), rowY - 34));
    else hideThumb();

    // button row (above the seek bar, like the TV); hidden while a seek preview is up, which sits in the same place
    var chipH = 69, chipY = rowY - 28 - 26 - chipH, x = padX;
    for (var i = 0; pvMs === null && i < CHIPS.length; i++) {
      var c = CHIPS[i], label = chipText(c), wide = !!label;
      var w = wide ? Math.max(90, textWidth(label, 26) + 52) : 69;
      if (c.id === 'rew' || c.id === 'fwd') w = 104;
      var on = !panel && zone === 'ctrl' && i === focus;
      var hov = hover && hover.kind === 'chip' && hover.i === i;
      var bg = on ? '#ffffff' : '#ffffff', a = on ? 1 : (hov ? 0.26 : 0.16), fg = on ? DARK : '#ffffff';
      L.push(shape(rr(x, chipY, w, chipH, chipH / 2), bg, a, on ? { color: DEEP, size: 3 } : null));
      var cx = x + w / 2, cy = chipY + chipH / 2;
      if (c.id === 'play') L = L.concat(icon(paused() ? 'play' : 'pause', cx, cy, fg));
      else if (c.id === 'rew') { L = L.concat(icon('rew', cx - 18, cy, fg)); L.push(text(cx + 22, cy, 5, 25, fg, '10')); }
      else if (c.id === 'fwd') { L.push(text(cx - 22, cy, 5, 25, fg, '10')); L = L.concat(icon('fwd', cx + 18, cy, fg)); }
      else if (c.id === 'info') L = L.concat(icon('info', cx, cy, fg));
      else L.push(text(cx, cy, 5, 26, fg, label));
      lastChipBoxes.push({ x: x, y: chipY, w: w, h: chipH });
      x += w + 17;
    }
  } else hideThumb();

  if (panel) L = L.concat(drawPanel());
  ov.data = L.join('\n');
  ov.update();
}

function drawPreview(ms, x, bottomY) {
  var L = [], tw = 270, th = 152;
  var hasThumb = showThumb(ms, x, bottomY);
  if (hasThumb) { tw = hasThumb.w / K; th = hasThumb.h / K; }
  var left = Math.max(20, Math.min(W - tw - 20, x - tw / 2));
  if (hasThumb) {
    var top = bottomY - 40 - th;
    L.push(shape(rr(left - 3, top - 3, tw + 6, th + 6, 10), ACCENT, 1));
    L.push(shape(rr(left, top, tw, th, 8), '#000000', 1));   // the picture itself (overlay-add) is drawn on top of this
  }
  L.push(text(Math.max(20 + tw / 2, Math.min(W - 20 - tw / 2, x)), bottomY - 4, 2, 27, '#ffffff', fmt(ms), { shadow: true }));
  return L;
}

/* thumbnails: Strøm converts each sprite sheet to raw BGRA; overlay-add shows one tile straight from that file */
function showThumb(ms, x, bottomY) {
  if (!trick || !trick.count || !trick.interval) { hideThumb(); return null; }
  var tile = Math.max(0, Math.min(trick.count - 1, Math.floor(ms / 1000 / trick.interval)));
  var per = trick.cols * trick.rows, sheet = trick.sheets[Math.floor(tile / per)];
  if (!sheet) { hideThumb(); return null; }
  var idx = tile % per, col = idx % trick.cols, row = Math.floor(idx / trick.cols);
  var stride = sheet.w * 4, offset = row * trick.th * stride + col * trick.tw * 4;
  var tw = trick.tw, th = trick.th;
  var leftV = Math.max(20, Math.min(W - tw / K - 20, x - tw / K / 2));
  var px = Math.round(leftV * K), py = Math.round((bottomY - 40) * K - th);
  var args = [THUMB_ID, px, py, sheet.file, offset, 'bgra', tw, th, stride].join('|');
  if (args !== thumbShown) {
    mp.commandv('overlay-add', String(THUMB_ID), String(px), String(py), sheet.file, String(offset), 'bgra', String(tw), String(th), String(stride));
    thumbShown = args;
  }
  return { w: tw, h: th };
}
function hideThumb() { if (thumbShown) { mp.commandv('overlay-remove', String(THUMB_ID)); thumbShown = ''; } }

/* ------------------------------------------------------------ side panel */
var VISIBLE_ROWS = 7;
function drawPanel() {
  var L = [], pw = Math.round(W * 0.4), px = W - Math.round(W * 0.04) - pw, py = 119, rowH = 60, gap = 6;
  var body = [];
  var y = py + 24;
  body.push(text(px + 32, y, 7, 30, ACCENT, panel.title));
  y += 52;
  if (panel.items) {
    if (panel.idx < panel.off) panel.off = panel.idx;
    if (panel.idx >= panel.off + VISIBLE_ROWS) panel.off = panel.idx - VISIBLE_ROWS + 1;
    for (var k = panel.off; k < Math.min(panel.items.length, panel.off + VISIBLE_ROWS); k++) {
      var it = panel.items[k], on = k === panel.idx || (hover && hover.kind === 'row' && hover.i === k && !panel.keyed);
      body.push(shape(rr(px + 24, y, pw - 48, rowH, 13), '#ffffff', on ? 1 : 0.08, on ? { color: DEEP, size: 3 } : null));
      if (it.active) body.push(text(px + 44, y + rowH / 2, 4, 26, on ? DEEP : ACCENT, '✓'));
      body.push(text(px + 80, y + rowH / 2, 4, 26, on ? DARK : '#ffffff', it.label, { clipW: pw - 120 }));
      lastRows.push({ x: px + 24, y: y, w: pw - 48, h: rowH, i: k });
      y += rowH + gap;
    }
    if (panel.items.length > VISIBLE_ROWS) { body.push(text(px + pw / 2, y + 4, 8, 22, MUTED, (panel.idx + 1) + ' / ' + panel.items.length)); y += 34; }
  } else if (panel.type === 'style') {
    var rows = [['Color', COLORS[style.color].name], ['Size', style.size + ' sp'], ['Font', FONTS[style.font].name], ['Position', style.pos + ' %']];
    for (var r = 0; r < rows.length; r++) {
      var son = r === panel.row;
      body.push(shape(rr(px + 24, y, pw - 48, rowH, 13), '#ffffff', son ? 1 : 0.08, son ? { color: DEEP, size: 3 } : null));
      body.push(text(px + 48, y + rowH / 2, 4, 26, son ? DARK : '#ffffff', rows[r][0]));
      body.push(text(px + 24 + (pw - 48) * 0.6, y + rowH / 2, 5, 26, son ? DARK : '#ffffff', '◀   ' + rows[r][1] + '   ▶'));
      lastRows.push({ x: px + 24, y: y, w: pw - 48, h: rowH, i: r });
      y += rowH + gap;
    }
    body.push(text(px + 32, y + 8, 7, 21, MUTED, 'Up / Down: choose   Left / Right: change   Esc: done'));
    y += 44;
  } else {
    var lines = panel.lines.slice(panel.off, panel.off + 13);
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i];
      if (ln.head) { y += 10; body.push(text(px + 32, y, 7, 23, ACCENT, ln.head.toUpperCase())); y += 36; }
      else {
        body.push(text(px + 32, y, 7, 24, MUTED, ln.k, { bold: false }));
        body.push(text(px + 210, y, 7, 24, '#ffffff', ln.v, { clipW: pw - 240 }));
        y += 38;
      }
    }
    if (panel.lines.length > 13) { body.push(text(px + pw / 2, y + 6, 8, 21, MUTED, 'Up / Down: scroll')); y += 34; }
  }
  var ph = y - py + 22;
  L.push(shape(rr(px, py, pw, ph, 22), PANEL, 0.95, { color: '#5b4aa8', size: 2 }));
  panel.box = { x: px, y: py, w: pw, h: ph };
  return L.concat(body);
}

function openPanel(type) {
  if (type === 'audio') {
    var a = tracks('audio');
    var items = a.map(function (t) { return { label: audioLabel(t), active: !!t.selected, id: t.id }; });
    if (!items.length) items = [{ label: 'No audio tracks', active: false, id: null }];
    panel = { type: type, title: 'Audio', items: items, idx: Math.max(0, indexOfActive(items)), off: 0 };
  } else if (type === 'subs') {
    var s = tracks('sub');
    var list = [{ label: 'Off', active: !s.some(function (t) { return t.selected; }), id: 'no' }].concat(
      s.map(function (t) { return { label: subLabel(t), active: !!t.selected, id: t.id }; }));
    panel = { type: type, title: 'Subtitles', items: list, idx: Math.max(0, indexOfActive(list)), off: 0 };
  } else if (type === 'style') {
    panel = { type: type, title: 'Subtitle style', row: 0 };
  } else {
    panel = { type: 'info', title: 'Info', lines: infoLines(), off: 0 };
  }
  showControls(true);
  placeSubs();
  if (type === 'style') previewSub(true);
  draw();
}
function closePanel() {
  if (!panel) return;
  var wasStyle = panel.type === 'style';
  panel = null;
  if (wasStyle) previewSub(false);
  placeSubs();
  showControls();
  draw();
}
function indexOfActive(items) { for (var i = 0; i < items.length; i++) if (items[i].active) return i; return -1; }
function choose(i) {
  if (!panel || !panel.items || !panel.items[i]) return;
  var it = panel.items[i];
  if (it.id === null) return;
  if (panel.type === 'audio') mp.set_property('aid', String(it.id));
  else mp.set_property('sid', String(it.id));
  closePanel();
}
// while the style panel is open and no subtitle is on, show a sample line so the change can be seen
var previewing = false;
function previewSub(on) {
  if (on && !tracks('sub').some(function (t) { return t.selected; })) {
    previewing = true;
    mp.commandv('show-text', '', '0');
    sampleOverlay.data = sampleAss(); sampleOverlay.res_x = W; sampleOverlay.res_y = H; sampleOverlay.update();
  } else if (!on && previewing) { previewing = false; sampleOverlay.remove(); }
}
var sampleOverlay = mp.create_osd_overlay('ass-events');
sampleOverlay.z = -1;
function sampleAss() {   // drawn like a subtitle: size, colour, weight and height as chosen
  var size = Math.round(style.size * 2), y = H - H * style.pos / 100;
  return '{\\an2\\pos(' + n(W / 2) + ',' + n(y) + ')\\fn' + (style.font === 1 ? opts.font + ' Semibold' : opts.font) + '\\fs' + size + '\\b' + (style.font === 2 ? 1 : 0) +
    '\\1c' + assColor(COLORS[style.color].hex) + '\\bord2.5\\3c&H000000&\\shad1}' + esc('This is how subtitles will look.');
}

function infoLines() {
  var L = [], vp = prop('video-params', {}) || {}, ap = prop('audio-params', {}) || {};
  L.push({ head: 'Video' });
  if (vp.w) L.push({ k: 'Resolution', v: vp.w + ' × ' + vp.h + (vp.w >= 3200 ? '  (4K)' : vp.w >= 1800 ? '  (1080p)' : vp.w >= 1200 ? '  (720p)' : '') });
  var vc = prop('video-format', '') || prop('video-codec', '');
  if (vc) L.push({ k: 'Codec', v: String(vc).toUpperCase() });
  var fps = prop('container-fps', 0) || prop('estimated-vf-fps', 0);
  if (fps) L.push({ k: 'Frame rate', v: (Math.round(fps * 1000) / 1000) + ' fps' });
  var vb = prop('video-bitrate', 0);
  if (vb) L.push({ k: 'Bitrate', v: (vb / 1e6).toFixed(1) + ' Mbps' });
  var g = String(vp.gamma || '');
  L.push({ k: 'HDR', v: g === 'pq' ? 'HDR10 (PQ)' : g === 'hlg' ? 'HLG' : 'No (SDR)' });
  var hw = prop('hwdec-current', '');
  L.push({ k: 'Decoding', v: hw && hw !== 'no' ? 'Graphics chip (' + hw + ')' : 'Processor' });
  L.push({ head: 'Audio' });
  var at = tracks('audio').filter(function (t) { return t.selected; })[0];
  if (at) L.push({ k: 'Track', v: audioLabel(at) });
  if (ap.samplerate) L.push({ k: 'Sample rate', v: (ap.samplerate / 1000) + ' kHz' });
  var ab = prop('audio-bitrate', 0);
  if (ab) L.push({ k: 'Bitrate', v: Math.round(ab / 1000) + ' kbps' });
  var spdif = String(prop('audio-spdif', '') || '');
  if (spdif) L.push({ k: 'Passthrough', v: 'On (' + spdif + ')' });
  L.push({ head: 'Subtitles' });
  var st = tracks('sub').filter(function (t) { return t.selected; })[0];
  L.push({ k: 'Selected', v: st ? subLabel(st) : 'Off' });
  L.push({ head: 'File' });
  L.push({ k: 'Name', v: prop('filename', '') });
  return L;
}

/* ------------------------------------------------------------ showing / hiding */
function showControls(stay) {
  var was = visible;
  visible = true;
  if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
  if (!stay && !panel && !paused()) hideTimer = setTimeout(function () { hideControls(); }, 3500);
  if (!was) { placeSubs(); startTick(); }
  draw();
}
function hideControls() {
  if (panel || scrubMs !== null || paused()) return;
  visible = false; hover = null;
  if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
  stopTick();
  placeSubs();
  draw();
}
function startTick() { if (!tickTimer) tickTimer = setInterval(function () { if (visible) draw(); }, 500); }
function stopTick() { if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } }

/* ------------------------------------------------------------ seeking */
function stepSeek(deltaMs) { mp.commandv('seek', String(deltaMs / 1000), 'relative', 'exact'); showControls(); }
function scrub(dir, repeat) {   // keyboard: move a target, show the preview, jump there after a short pause
  var dur = durMs();
  if (scrubMs === null) scrubMs = posMs();
  var step = repeat ? Math.max(10000, Math.round(dur / 120)) : 10000;
  scrubMs = Math.max(0, Math.min(dur > 0 ? dur - 1000 : scrubMs + step, scrubMs + dir * step));
  zone = 'seek';
  showControls(true);
  if (scrubTimer) clearTimeout(scrubTimer);
  scrubTimer = setTimeout(commitScrub, 750);
}
function commitScrub() {
  if (scrubTimer) { clearTimeout(scrubTimer); scrubTimer = null; }
  if (scrubMs === null) return;
  mp.commandv('seek', String(scrubMs / 1000), 'absolute', 'exact');
  scrubMs = null;
  showControls();
}
function cancelScrub() { if (scrubTimer) clearTimeout(scrubTimer); scrubTimer = null; scrubMs = null; draw(); }

/* ------------------------------------------------------------ keys */
function onLeftRight(dir, ev) {
  var repeat = ev && ev.event === 'repeat';
  if (panel) {
    if (panel.type === 'style') { changeStyle(dir); return; }
    if (dir < 0) closePanel();
    return;
  }
  if (!visible || zone === 'seek') { scrub(dir, repeat); return; }
  focus = Math.max(0, Math.min(CHIPS.length - 1, focus + dir));
  showControls();
}
function onUpDown(dir) {
  if (panel) {
    panel.keyed = true;
    if (panel.items) panel.idx = Math.max(0, Math.min(panel.items.length - 1, panel.idx + dir));
    else if (panel.type === 'style') panel.row = Math.max(0, Math.min(3, panel.row + dir));
    else panel.off = Math.max(0, Math.min(Math.max(0, panel.lines.length - 13), panel.off + dir));
    draw();
    return;
  }
  if (!visible) { zone = dir > 0 ? 'seek' : 'ctrl'; if (zone === 'ctrl') focus = 1; showControls(); return; }
  if (scrubMs !== null) commitScrub();
  zone = dir < 0 ? 'ctrl' : 'seek';
  showControls();
}
function onEnter() {
  if (panel) {
    if (panel.items) choose(panel.idx);
    else closePanel();
    return;
  }
  if (scrubMs !== null) { commitScrub(); return; }
  if (!visible) { mp.commandv('cycle', 'pause'); showControls(); return; }
  if (zone === 'ctrl') CHIPS[focus].run();
  else mp.commandv('cycle', 'pause');
  showControls();
}
function onBack() {
  if (panel) { closePanel(); return; }
  if (scrubMs !== null) { cancelScrub(); showControls(); return; }
  mp.commandv('quit');
}
function changeStyle(dir) {
  var r = panel.row;
  if (r === 0) style.color = (style.color + dir + COLORS.length) % COLORS.length;
  else if (r === 1) style.size = Math.max(SIZE_MIN, Math.min(SIZE_MAX, style.size + dir * SIZE_STEP));
  else if (r === 2) style.font = (style.font + dir + FONTS.length) % FONTS.length;
  else style.pos = Math.max(POS_MIN, Math.min(POS_MAX, style.pos + dir));
  applySubStyle(); saveStyle();
  if (previewing) { sampleOverlay.data = sampleAss(); sampleOverlay.update(); }
  draw();
}

function bind(key, name, fn, repeatable) {
  mp.add_forced_key_binding(key, name, fn, { repeatable: !!repeatable, complex: true });
}
function onlyDown(fn) { return function (ev) { if (ev.event === 'up') return; fn(ev); }; }
bind('LEFT', 'strom-left', onlyDown(function (ev) { onLeftRight(-1, ev); }), true);
bind('RIGHT', 'strom-right', onlyDown(function (ev) { onLeftRight(1, ev); }), true);
bind('UP', 'strom-up', onlyDown(function () { onUpDown(-1); }), true);
bind('DOWN', 'strom-down', onlyDown(function () { onUpDown(1); }), true);
bind('ENTER', 'strom-enter', onlyDown(onEnter));
bind('KP_ENTER', 'strom-kpenter', onlyDown(onEnter));
bind('ESC', 'strom-esc', onlyDown(onBack));
bind('BS', 'strom-bs', onlyDown(onBack));
bind('SPACE', 'strom-space', onlyDown(function () { mp.commandv('cycle', 'pause'); showControls(); }));
bind('MBTN_LEFT', 'strom-click', function (ev) { if (ev.event === 'down' || ev.event === 'press') onClick(); });

/* ------------------------------------------------------------ mouse */
function toCanvas(p) { return { x: p.x / K, y: p.y / K }; }
function inBox(p, b) { return b && p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h; }
function hitTest(p) {
  if (panel) {
    for (var r = 0; r < lastRows.length; r++) if (inBox(p, lastRows[r])) return { kind: 'row', i: lastRows[r].i };
    if (inBox(p, panel.box)) return { kind: 'panel' };
  }
  if (!visible) return null;
  for (var i = 0; i < lastChipBoxes.length; i++) if (inBox(p, lastChipBoxes[i])) return { kind: 'chip', i: i };
  if (inBox(p, lastBar)) {
    var dur = durMs(), f = Math.max(0, Math.min(1, (p.x - lastBar.x) / lastBar.w));
    return { kind: 'bar', ms: Math.round(f * dur) };
  }
  return null;
}
mp.observe_property('mouse-pos', 'native', function (name, v) {
  if (!v || v.x === undefined) return;
  if (v.x === mouse.x && v.y === mouse.y) return;
  mouse.x = v.x; mouse.y = v.y;
  if (v.hover === false) { hover = null; draw(); return; }
  if (panel) panel.keyed = false;
  hover = null;
  if (!visible) showControls(); else showControls(!!panel);   // draws, so the button positions are current
  hover = hitTest(toCanvas(v));
  if (hover && hover.kind === 'chip') { zone = 'ctrl'; focus = hover.i; }
  draw();
});
function onClick() {
  var h = hitTest(toCanvas(mouse));
  if (panel) {
    if (h && h.kind === 'row') {
      if (panel.items) choose(h.i);
      else if (panel.type === 'style') {   // click left half = less, right half = more
        panel.row = h.i;
        var b = lastRows[0];
        changeStyle(mouse.x / K < b.x + b.w * 0.6 ? -1 : 1);
      }
      return;
    }
    if (h && h.kind === 'panel') return;
    closePanel();
    return;
  }
  if (!h) { showControls(); return; }
  if (h.kind === 'chip') { focus = h.i; zone = 'ctrl'; CHIPS[h.i].run(); showControls(); }
  else if (h.kind === 'bar') { mp.commandv('seek', String(h.ms / 1000), 'absolute', 'exact'); showControls(); }
}

/* ------------------------------------------------------------ mpv events */
mp.observe_property('pause', 'bool', function (name, p) { if (p) showControls(true); else if (visible) showControls(); });
mp.observe_property('track-list', 'native', function () { if (visible) draw(); });
var readySent = false;
mp.observe_property('osd-dimensions', 'native', function (name, d) {
  if (d && d.h > 0 && !readySent) { readySent = true; mp.commandv('script-message', 'strom-osc-ready', String(d.h)); }
  draw();
});
mp.register_event('file-loaded', function () { applySubStyle(); showControls(); });
mp.register_script_message('strom-trick', function (json) {
  try { trick = JSON.parse(json); } catch (e) { trick = null; }
  if (visible) draw();
});

// mpv's own controls off (they stay if this script cannot run), then our defaults
mp.commandv('script-message', 'osc-visibility', 'never', 'no_osd');
loadStyle();
applySubStyle();
