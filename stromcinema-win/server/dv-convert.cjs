'use strict';
// Dolby Vision profile 7 (4K Blu-ray) → profile 8.1, while the film plays, for TVs that cannot show profile 7 (LG).
//
//   film.mkv ─ FFmpeg #1 ─▶ chunk_000000.hevc, chunk_000001.hevc … (picture only, copied, a few seconds each)
//            └──────────▶ times.txt (the time of every picture, in the order they are stored)
//   each chunk ─ dovi_tool -m 2 convert --discard ─▶ the same pictures without the enhancement layer, with the Dolby
//                Vision data rewritten as profile 8.1 (dovi_tool by quietvoid, MIT licence)
//   Strøm puts the original times back on every picture and hands the pictures on as an MPEG-TS stream ─▶ FFmpeg #2
//   (live-transcode.cjs), which adds the sound and makes the HLS pieces for the TV.
//
// Why chunks: dovi_tool reads from a pipe but only writes to files. Short chunk files work the same on Windows and
// everywhere else, and at most two chunks are on disk at a time. Why the times: dovi_tool gives a bare picture stream
// without times, and with B-pictures FFmpeg cannot work out the right order of a bare stream by itself.
// Nothing in the picture is decoded or encoded: the PC does almost no work.
const fs = require('fs');
const path = require('path');
const { spawn: realSpawn, execFile } = require('child_process');
const { PassThrough } = require('stream');

// ─── HEVC: NAL units and access units (one picture each) ───────────────────────
/** the NAL units of an Annex B stream: { type, sc: where its start code begins, at: first byte of the NAL header } */
function nalUnits(buf) {
  const out = [];
  let i = 0;
  const n = buf.length;
  while (i + 3 <= n) {
    // find 00 00 01
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      const sc = i > 0 && buf[i - 1] === 0 && (!out.length || i - 1 >= out[out.length - 1].at) ? i - 1 : i;
      if (i + 3 < n) out.push({ type: (buf[i + 3] >> 1) & 63, sc, at: i + 3 });
      i += 3;
    } else i++;
  }
  return out;
}

const PREFIX = new Set([32, 33, 34, 35, 39, 41, 42, 43, 44, 48, 49, 50, 51, 52, 53, 54, 55]);
/**
 * Splits an Annex B stream into access units: [[start, end], …]. A picture starts with its first slice
 * (first_slice_segment_in_pic_flag); the parameter sets, delimiters and prefix SEI right before it belong to it, while
 * suffix NAL units (suffix SEI, the Dolby Vision RPU 62 and enhancement layer 63) belong to the picture before.
 */
function accessUnits(buf, nals = nalUnits(buf)) {
  const aus = [];
  if (!nals.length) return aus;
  let cur = nals[0].sc, seenVcl = false, prefixAt = null;
  for (const nal of nals) {
    if (nal.type < 32) {
      const firstSlice = nal.at + 2 < buf.length && (buf[nal.at + 2] & 0x80) !== 0;
      if (firstSlice && seenVcl) {
        const b = prefixAt !== null ? prefixAt : nal.sc;
        aus.push([cur, b]);
        cur = b;
      }
      seenVcl = true; prefixAt = null;
    } else if (PREFIX.has(nal.type)) {
      if (seenVcl && prefixAt === null) prefixAt = nal.sc;
    }
  }
  aus.push([cur, buf.length]);
  return aus;
}

/**
 * An end-of-sequence / end-of-stream mark (NAL 36 / 37) must be the last thing in its picture. A few files have the
 * Dolby Vision data after it, which makes FFmpeg see that data as a picture of its own: such marks are moved to the end.
 */
function tidyAccessUnit(au) {
  const nals = nalUnits(au);
  const endAt = nals.findIndex((n) => n.type === 36 || n.type === 37);
  if (endAt < 0 || endAt === nals.length - 1) return au;
  const parts = nals.map((n, i) => au.subarray(n.sc, i + 1 < nals.length ? nals[i + 1].sc : au.length));
  const marks = parts.filter((_, i) => nals[i].type === 36 || nals[i].type === 37);
  return Buffer.concat([...parts.filter((_, i) => nals[i].type !== 36 && nals[i].type !== 37), ...marks]);
}

// ─── FFmpeg's framecrc list: the time of every picture ─────────────────────────
/** reads the lines FFmpeg's framecrc writes: '#tb 0: 1/1000' and '0, dts, pts, duration, size, crc' → seconds */
function parseFrameCrc(text) {
  let num = 1, den = 1000;
  const pts = [];
  for (const line of String(text).split(/\r?\n/)) {
    const tb = /^#tb 0: (\d+)\/(\d+)/.exec(line);
    if (tb) { num = Number(tb[1]); den = Number(tb[2]); continue; }
    const m = /^0,\s*(-?\d+),\s*(-?\d+),/.exec(line);
    if (m) pts.push(Number(m[2]) * num / den);
  }
  return pts;
}

// ─── A small MPEG-TS writer: one HEVC picture stream with times ────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) { let c = i << 24; for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1; t[i] = c >>> 0; }
  return t;
})();
function crc32mpeg(buf) { let c = 0xffffffff; for (const b of buf) c = ((c << 8) ^ CRC_TABLE[((c >>> 24) ^ b) & 0xff]) >>> 0; return c >>> 0; }

function createTsMuxer() {
  const VPID = 0x100, PMT = 0x1000;
  const cc = { 0: 0, [PMT]: 0, [VPID]: 0 };
  let count = 0;
  function section(pid, body) {
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32mpeg(body));
    const payload = Buffer.concat([Buffer.from([0]), body, crc]);   // pointer field, table, CRC
    const p = Buffer.alloc(188, 0xff);
    p[0] = 0x47; p[1] = 0x40 | (pid >> 8); p[2] = pid & 0xff; p[3] = 0x10 | (cc[pid]++ & 15);
    payload.copy(p, 4);
    return p;
  }
  function tables() {
    const pat = Buffer.from([0x00, 0xb0, 13, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xe0 | (PMT >> 8), PMT & 0xff]);
    const pmt = Buffer.from([0x02, 0xb0, 18, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe0 | (VPID >> 8), VPID & 0xff, 0xf0, 0x00,
      0x24, 0xe0 | (VPID >> 8), VPID & 0xff, 0xf0, 0x00]);
    return [section(0, pat), section(PMT, pmt)];
  }
  const ts5 = (prefix, v) => {
    v = ((v % 8589934592) + 8589934592) % 8589934592;   // 33 bits
    const hi = Math.floor(v / 1073741824);               // bits 32..30
    const lo = v % 1073741824;
    return Buffer.from([(prefix << 4) | (hi << 1) | 1, (lo >>> 22) & 0xff, ((lo >>> 14) & 0xfe) | 1, (lo >>> 7) & 0xff, ((lo << 1) & 0xfe) | 1]);
  };
  /** one picture with its times (90 kHz) → TS packets */
  function au(data, pts, dts) {
    const out = [];
    if (count++ % 50 === 0) out.push(...tables());
    const pes = Buffer.concat([Buffer.from([0, 0, 1, 0xe0, 0, 0, 0x80, 0xc0, 10]), ts5(3, pts), ts5(1, dts), data]);
    let pos = 0, first = true;
    while (pos < pes.length) {
      const p = Buffer.alloc(188, 0xff);
      p[0] = 0x47; p[1] = (first ? 0x40 : 0) | (VPID >> 8); p[2] = VPID & 0xff;
      let h = 4;
      const left = pes.length - pos;
      let af = null;
      if (first) {
        // adaptation field with the clock (PCR) a little before the decode time
        const pcr = Math.max(0, dts - 9000);
        const base = ((pcr % 8589934592) + 8589934592) % 8589934592;
        af = Buffer.from([7, 0x10, Math.floor(base / 33554432) & 0xff, Math.floor(base / 131072) & 0xff, Math.floor(base / 512) & 0xff,
          Math.floor(base / 2) & 0xff, ((base & 1) << 7) | 0x7e, 0]);
      }
      const room = 184 - (af ? af.length : 0);
      if (left < room) {
        // stuffing in the adaptation field so the packet is exactly 188 bytes
        const need = 184 - left;
        if (!af) af = need === 1 ? Buffer.from([0]) : Buffer.concat([Buffer.from([need - 1, 0]), Buffer.alloc(need - 2, 0xff)]);
        else af = Buffer.concat([Buffer.from([af[0] + (need - af.length)]), af.subarray(1), Buffer.alloc(need - af.length, 0xff)]);
      }
      p[3] = (af ? 0x30 : 0x10) | (cc[VPID]++ & 15);
      if (af) { af.copy(p, h); h += af.length; }
      const take = Math.min(188 - h, left);
      pes.copy(p, h, pos, pos + take);
      pos += take; first = false;
      out.push(p);
    }
    return Buffer.concat(out);
  }
  return { au };
}

// ─── Where the picture should start ─────────────────────────────────────────────
/**
 * The keyframe at or before `sec` (seconds), read from the packet list with ffprobe (fast: nothing is decoded).
 * The picture can only start on a keyframe; the sound is then cut at exactly the same time.
 */
function keyframeBefore(ffprobe, file, sec, execFileImpl = execFile) {
  if (!(sec > 0)) return Promise.resolve(0);
  return new Promise((resolve) => {
    const from = Math.max(0, sec - 15);
    execFileImpl(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', `${from.toFixed(3)}%${(sec + 0.5).toFixed(3)}`,
      '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', file], { windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(sec);
      let best = -1;
      for (const line of String(stdout).split(/\r?\n/)) {
        const [t, flags] = line.split(',');
        const v = Number(t);
        if (flags && flags.includes('K') && Number.isFinite(v) && v <= sec + 0.001 && v > best) best = v;
      }
      resolve(best >= 0 ? best : sec);
    });
  });
}

// ─── The chain ──────────────────────────────────────────────────────────────────
const CHUNK_SEC = 4;
const DTS_DELAY = 8;   // pictures: decode times run this far behind (B-pictures are shown after later ones are decoded)

/**
 * Starts FFmpeg #1 and the dovi_tool loop. Returns { output: a stream of MPEG-TS, pid() of FFmpeg #1 (the one to pause),
 * stop(), done: Promise }. keyTime must be a keyframe time (keyframeBefore).
 */
function startConversion({ ffmpeg, doviTool, file, keyTime, fps, dir, readArgs = [], log = () => {}, spawn = realSpawn, pollMs = 250 }) {
  const output = new PassThrough({ highWaterMark: 8 * 1024 * 1024 });
  const list = path.join(dir, 'chunks.txt'), times = path.join(dir, 'times.txt');
  const frameDur = 90000 / (fps > 0 ? fps : 24000 / 1001);
  const args = ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'warning', '-y', ...readArgs];
  // input -ss a hair after the keyframe: FFmpeg starts on the keyframe at or before it, i.e. exactly this one
  if (keyTime > 0) args.push('-ss', (keyTime + 0.0005).toFixed(4));
  args.push('-i', file,
    '-map', '0:v:0', '-c:v', 'copy', '-bsf:v', 'hevc_mp4toannexb', '-f', 'segment', '-segment_time', String(CHUNK_SEC), '-segment_format', 'hevc',
    '-segment_list', list, '-segment_list_type', 'flat', '-segment_list_flags', '+live', path.join(dir, 'chunk_%06d.hevc'),
    '-map', '0:v:0', '-c:v', 'copy', '-flush_packets', '1', '-f', 'framecrc', times);
  log(`dolby vision 7 → 8.1: ${ffmpeg} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`);
  const ff1 = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let ff1Err = '', ff1Done = null, stopped = false, tool = null;
  ff1.stderr.on('data', (d) => { ff1Err = (ff1Err + String(d)).slice(-4000); });
  const ff1Exit = new Promise((resolve) => {
    ff1.on('error', (e) => { ff1Done = { code: -1, err: e.message }; resolve(); });
    ff1.on('close', (code) => { if (!ff1Done) ff1Done = { code, err: ff1Err.trim().split('\n').slice(-2).join(' ') }; resolve(); });
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
  const write = (buf) => (output.write(buf) ? Promise.resolve() : new Promise((r) => output.once('drain', r)));
  const runTool = (src, dst) => new Promise((resolve) => {
    tool = spawn(doviTool, ['-m', '2', 'convert', '--discard', src, '-o', dst], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    tool.stderr.on('data', (d) => { err = (err + String(d)).slice(-2000); });
    tool.on('error', (e) => { tool = null; resolve(e.message); });
    tool.on('close', (code) => { tool = null; resolve(code === 0 ? null : (err.trim().split('\n').pop() || `dovi_tool exited with ${code}`)); });
  });

  const createTs = createTsMuxer();
  const done = (async () => {
    let chunkNo = 0, timeAt = 0, keyPts = null;
    for (;;) {
      if (stopped) return;
      const names = readText(list).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (chunkNo >= names.length) {
        if (ff1Done) {
          // FFmpeg #1 has ended and every chunk it listed is done
          if (ff1Done.code !== 0) throw new Error(`reading the film failed: ${ff1Done.err || 'FFmpeg exited with ' + ff1Done.code}`);
          output.end();
          return;
        }
        await Promise.race([sleep(pollMs), ff1Exit]);
        continue;
      }
      const src = path.join(dir, path.basename(names[chunkNo]));
      const dst = src + '.dv.hevc';
      const err = await runTool(src, dst);
      if (stopped) return;
      if (err) throw new Error(`dovi_tool could not convert the picture: ${err}`);
      const data = fs.readFileSync(dst);
      const aus = accessUnits(data);
      // the times of this chunk's pictures (they arrive with the chunk; wait a moment if the list lags behind)
      let all = parseFrameCrc(readText(times));
      for (let i = 0; i < 40 && all.length < timeAt + aus.length && !ff1Done; i++) { await sleep(50); all = parseFrameCrc(readText(times)); }
      if (all.length < timeAt + aus.length) all = parseFrameCrc(readText(times));
      if (all.length < timeAt + aus.length) throw new Error(`picture times missing (${all.length - timeAt} for ${aus.length} pictures)`);
      const pts = all.slice(timeAt, timeAt + aus.length);
      timeAt += aus.length;
      if (keyPts === null) keyPts = pts[0];
      // decode times: the chunk's show times in order, a fixed number of pictures earlier
      const sorted = pts.filter((p) => p >= keyPts).sort((a, b) => a - b);
      let k = 0;
      for (let i = 0; i < aus.length; i++) {
        // pictures shown before the keyframe we started on belong to the part before the seek and cannot be decoded
        if (pts[i] < keyPts - 0.0005) continue;
        const p90 = Math.round((pts[i] - keyPts) * 90000) + 180000;   // the film starts 2 s into the stream (room for decode times)
        const d90 = Math.round((sorted[k++] - keyPts) * 90000) + 180000 - Math.round(DTS_DELAY * frameDur);
        await write(createTs.au(tidyAccessUnit(data.subarray(aus[i][0], aus[i][1])), p90, Math.min(d90, p90)));
      }
      try { fs.unlinkSync(src); } catch {}
      try { fs.unlinkSync(dst); } catch {}
      chunkNo++;
    }
  })().catch((e) => { if (!stopped) { log(`dolby vision 7 → 8.1 failed: ${e.message}`); output.destroy(e); } throw e; });
  done.catch(() => {});

  return {
    output,
    // the first picture is shown this long after the first decode time; FFmpeg #2 moves picture and sound together
    // (they stay in step), so stream time `leadSec` is the film's keyTime
    leadSec: Math.round(DTS_DELAY * frameDur) / 90000,
    pid: () => (ff1.exitCode === null ? ff1.pid : 0),
    done,
    stop() {
      if (stopped) return;
      stopped = true;
      try { if (ff1.exitCode === null) ff1.kill(); } catch {}
      try { if (tool) tool.kill(); } catch {}
      output.end();
    },
  };
}

/** the exact frame rate as a fraction for FFmpeg (23.98 → 24000/1001) */
function fpsFraction(fps) {
  const known = [[23.976, '24000/1001'], [29.97, '30000/1001'], [59.94, '60000/1001'], [47.952, '48000/1001'], [119.88, '120000/1001']];
  for (const [v, f] of known) if (Math.abs(fps - v) < 0.01) return f;
  return fps > 0 ? String(Math.round(fps * 1000) / 1000) : '24000/1001';
}

module.exports = { nalUnits, accessUnits, tidyAccessUnit, parseFrameCrc, createTsMuxer, crc32mpeg, keyframeBefore, startConversion, fpsFraction, CHUNK_SEC };

// ─── Dolby Vision mark in the MP4 header (init.mp4) ────────────────────────────
// FFmpeg #2 gets the picture from a pipe without the film's Dolby Vision description, so it cannot write the Dolby
// Vision configuration box itself. Strøm adds it: 'dvvC' (profile 8–10) or 'dvcC' (profile ≤ 7) inside the picture's
// sample entry ('dvh1'), with the sizes of every box around it made larger to match.
/** the 24-byte Dolby Vision decoder configuration record */
function doviRecord({ profile, level, compat }) {
  const r = Buffer.alloc(24);
  r[0] = 1; r[1] = 0;                                          // version 1.0
  r[2] = ((profile & 0x7f) << 1) | ((level >> 5) & 1);
  r[3] = ((level & 0x1f) << 3) | (1 << 2) | (0 << 1) | 1;      // rpu present, no enhancement layer, base layer present
  r[4] = (compat & 0x0f) << 4;
  return r;
}
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
/** init.mp4 with the Dolby Vision box added (or the same buffer when it is already there or no picture entry is found) */
function addDoviBox(buf, conf) {
  if (buf.includes(Buffer.from('dvvC')) || buf.includes(Buffer.from('dvcC'))) return buf;
  const type = conf.profile > 7 ? 'dvvC' : 'dvcC';
  const box = Buffer.concat([Buffer.from([0, 0, 0, 32]), Buffer.from(type), doviRecord(conf)]);
  const chain = [];   // offsets of the boxes that contain the sample entry
  function find(start, end) {
    let i = start;
    while (i + 8 <= end) {
      const size = buf.readUInt32BE(i), kind = buf.toString('latin1', i + 4, i + 8);
      if (size < 8 || i + size > end) return null;
      if (CONTAINERS.has(kind)) { chain.push(i); const r = find(i + 8, i + size); if (r !== null) return r; chain.pop(); }
      else if (kind === 'stsd') {
        chain.push(i);
        // full box: version/flags (4) + entry count (4), then the sample entries
        let j = i + 16;
        while (j + 8 <= i + size) {
          const es = buf.readUInt32BE(j), ek = buf.toString('latin1', j + 4, j + 8);
          if (ek === 'dvh1' || ek === 'dvhe' || ek === 'hvc1' || ek === 'hev1') { chain.push(j); return j + es; }
          j += es;
        }
        chain.pop();
      }
      i += size;
    }
    return null;
  }
  const at = find(0, buf.length);
  if (at === null) return buf;
  const out = Buffer.concat([buf.subarray(0, at), box, buf.subarray(at)]);
  for (const off of chain) out.writeUInt32BE(out.readUInt32BE(off) + box.length, off);
  return out;
}

module.exports.addDoviBox = addDoviBox;
module.exports.doviRecord = doviRecord;
