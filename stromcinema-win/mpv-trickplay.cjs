// Seek preview thumbnails for mpv (Strøm's own controls, mpv-scripts/strom-osc.js).
// The server makes sprite sheets (server/trickplay.cjs). mpv can only show raw pictures (overlay-add), so each sheet is
// fetched once and converted with ffmpeg to raw BGRA, already scaled for this screen. The script then shows a single
// tile straight out of that file (offset + stride), with no work while you scrub.
// The thumbnail setting on the server decides: when it is off the address answers 404 and nothing is made.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const PREVIEW_W = 270;   // thumbnail width on a 1080-high screen (same size as the TV player)

function start({ url, screenH, findFfmpeg, send, fetchImpl = fetch, tmpRoot = os.tmpdir(), log = () => {} }) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'strom-trick-'));
  let stopped = false, timer = null, attempt = 0, info = null;
  const sheets = [];        // n -> { file, w, h }
  let tw = 0, th = 0;

  const convert = (ff, jpg, out, w, h) => new Promise((res) => execFile(ff,
    ['-hide_banner', '-loglevel', 'error', '-y', '-i', jpg, '-vf', `scale=${w}:${h}:flags=bicubic`, '-f', 'rawvideo', '-pix_fmt', 'bgra', out],
    { timeout: 30000, windowsHide: true }, (e) => res(!e)));

  async function loop() {
    if (stopped || attempt++ > 720) return;
    let wait = 10000;
    try {
      const r = await fetchImpl(url);
      if (r.status === 404) { log('thumbnails: none (off or not made)'); return; }
      if (r.ok) {
        const j = await r.json();
        if (!info) {
          info = j;
          tw = Math.max(64, Math.round(PREVIEW_W * (screenH || 1080) / 1080 / 2) * 2);
          th = Math.round(tw * j.tileH / j.tileW);
        }
        const ff = await findFfmpeg();
        if (!ff) { log('thumbnails: ffmpeg not found'); return; }
        let added = false;
        for (let n = 0; n < (j.ready || 0) && n < j.sheets && !stopped; n++) {
          if (sheets[n]) continue;
          const pic = await fetchImpl(`${url}/${n}.jpg`);
          if (!pic.ok) break;
          const jpg = path.join(dir, `${n}.jpg`), raw = path.join(dir, `${n}.bgra`);
          fs.writeFileSync(jpg, Buffer.from(await pic.arrayBuffer()));
          const w = info.cols * tw, h = info.rows * th;
          if (!(await convert(ff, jpg, raw, w, h))) break;
          try { fs.unlinkSync(jpg); } catch { /* fine */ }
          if (fs.statSync(raw).size !== w * h * 4) break;
          sheets[n] = { file: raw, w, h };
          added = true;
        }
        if (added && !stopped) send({ interval: info.interval, count: info.count, cols: info.cols, rows: info.rows, tw, th, sheets: sheets.slice() });
        if (j.done && sheets.filter(Boolean).length >= j.sheets) return;   // all there
        wait = sheets.filter(Boolean).length < (j.ready || 0) ? 2000 : 10000;
      } else wait = 2000;   // 202: the server is still making the first sheet
    } catch (e) { log('thumbnails: ' + e.message); }
    if (!stopped) timer = setTimeout(loop, wait);
  }
  loop();

  return {
    stop() {
      stopped = true; clearTimeout(timer);
      // mpv has the files open until it closes; try now and once more a little later
      const rm = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* still in use */ } };
      rm(); setTimeout(rm, 3000).unref();
    },
    dir,
  };
}

module.exports = { start, PREVIEW_W };
