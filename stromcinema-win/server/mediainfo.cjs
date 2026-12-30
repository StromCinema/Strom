'use strict';
/**
 * Technical info about a film (codec, resolution, frame rate, bitrate, HDR / Dolby Vision, audio formats)
 * for the player's Info panel on LG webOS, whose web player does not report any of this itself.
 * Reads the output of `ffmpeg -i <file>` (header only, normally well under a second, also for huge files).
 */
const fs = require('fs');
const { execFile } = require('child_process');

const cache = new Map(); // path|mtime|size -> info

const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : null; };

function parseCodec(rest) {
  const m = rest.match(/^([\w.-]+)(?:\s*\(([^)]*)\))?/);
  return { codec: m ? m[1] : '', detail: m && m[2] ? m[2] : '' };
}

function parseVideo(rest, block) {
  const { codec, detail } = parseCodec(rest);
  const v = { codec, profile: detail, width: null, height: null, fps: null, bitrateKbps: null, bitDepth: null, hdr: [] };

  const res = rest.match(/,\s*(\d{2,5})x(\d{2,5})/);
  if (res) { v.width = Number(res[1]); v.height = Number(res[2]); }
  const fps = rest.match(/([\d.]+)\s*fps/);
  if (fps) v.fps = num(fps[1]);

  const pix = rest.match(/,\s*((?:yuv|gbr|nv|p0)\w*)(?:\(([^)]*)\))?/);
  let color = '';
  if (pix) {
    color = pix[2] || '';
    const depth = pix[1].match(/(?:p|^p0)(\d{2})(?:le|be)?$/);
    v.bitDepth = depth ? Number(depth[1]) : 8;
  }
  if (/smpte2084/i.test(color)) v.hdr.push('HDR10');
  else if (/arib-std-b67/i.test(color)) v.hdr.push('HLG');

  const kb = rest.match(/,\s*(\d+)\s*kb\/s/);
  if (kb) v.bitrateKbps = Number(kb[1]);

  for (const line of block) {
    const bps = line.match(/^\s*BPS[\w-]*\s*:\s*(\d+)/);
    if (bps && v.bitrateKbps === null) v.bitrateKbps = Math.round(Number(bps[1]) / 1000);
    const dv = line.match(/DOVI configuration record:.*?profile:\s*(\d+)/i);
    if (dv) { v.hdr.unshift(`Dolby Vision (profile ${dv[1]})`); v.dvProfile = Number(dv[1]); }
    if (/HDR10\+|dynamic metadata.*2094-40/i.test(line) && !v.hdr.includes('HDR10+')) v.hdr.push('HDR10+');
  }
  return v;
}

function parseAudio(rest, block, isDefault, lang) {
  const { codec, detail } = parseCodec(rest);
  const a = { codec, desc: detail, sampleRate: null, channels: '', bitrateKbps: null, language: lang || '', default: isDefault };
  const hz = rest.match(/(\d+)\s*Hz/);
  if (hz) a.sampleRate = Number(hz[1]);
  const ch = rest.match(/Hz,\s*([^,]+)/);
  if (ch) a.channels = ch[1].replace(/\s*\(.*\)\s*$/, '').trim();
  const kb = rest.match(/,\s*(\d+)\s*kb\/s/);
  if (kb) a.bitrateKbps = Number(kb[1]);
  for (const line of block) {
    const bps = line.match(/^\s*BPS[\w-]*\s*:\s*(\d+)/);
    if (bps && a.bitrateKbps === null) a.bitrateKbps = Math.round(Number(bps[1]) / 1000);
  }
  return a;
}

/** Parses the text that `ffmpeg -i file` prints. Exported for testing. */
function parse(text) {
  const lines = String(text || '').split(/\r?\n/);
  const info = { container: '', durationSec: null, bitrateKbps: null, video: null, audio: [] };

  const input = lines.find((l) => /^Input #0,/.test(l));
  if (input) { const m = input.match(/^Input #0,\s*(.+?),\s*from\s/); if (m) info.container = m[1]; }

  const dur = lines.map((l) => l.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)(?:,.*?bitrate:\s*(\d+)\s*kb\/s)?/)).find(Boolean);
  if (dur) {
    info.durationSec = Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]);
    if (dur[4]) info.bitrateKbps = Number(dur[4]);
  }

  const starts = [];
  lines.forEach((l, i) => { if (/^\s*Stream #0:\d+/.test(l)) starts.push(i); });
  starts.forEach((start, k) => {
    const end = k + 1 < starts.length ? starts[k + 1] : lines.length;
    const header = lines[start];
    const block = lines.slice(start + 1, end);
    const m = header.match(/^\s*Stream #0:\d+(?:\[[^\]]*\])?(?:\((\w+)\))?:\s*(Video|Audio):\s*(.*)$/);
    if (!m) return;
    const isDefault = /\(default\)\s*$/.test(m[3]);
    if (m[2] === 'Video') {
      // cover art / thumbnails are "attached pics" – only the first real video stream counts
      if (!info.video && !/attached pic/i.test(m[3])) info.video = parseVideo(m[3], block);
    } else {
      info.audio.push(parseAudio(m[3], block, isDefault, m[1] && m[1] !== 'und' ? m[1] : ''));
    }
  });
  return info;
}

function runFfmpeg(ff, file) {
  return new Promise((resolve) => {
    execFile(ff, ['-hide_banner', '-nostdin', '-i', file], { timeout: 20000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => resolve(String(stderr || '')));  // ffmpeg exits with an error (no output file) but prints the info
  });
}

/** Info for one film file; null when ffmpeg is not available. Cached by path + modification time. */
async function get(file, ffmpegPath) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const key = `${file}|${st.mtimeMs}|${st.size}`;
  if (cache.has(key)) return cache.get(key);
  const ff = await ffmpegPath();
  if (!ff) return null;
  const info = parse(await runFfmpeg(ff, file));
  info.size = st.size;
  cache.set(key, info);
  if (cache.size > 200) cache.delete(cache.keys().next().value);
  return info;
}

module.exports = { get, parse };
