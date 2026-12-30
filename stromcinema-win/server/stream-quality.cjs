// Streaming outside your home (Strøm Web now, friends' shares later): how good the picture may be, and whether the
// server can send the film's picture as it is or must convert it.
//  - The owner picks a quality on the setup page (like the streaming services: 720p ≈ 3, 1080p ≈ 5, 4K ≈ 15 Mbit/s).
//  - A film is sent unchanged when the browser can show its picture and it is within the limit.
//  - Otherwise the picture is converted to H.264 (every browser plays it) at the chosen quality, on the graphics card when
//    there is one (NVIDIA, Intel, AMD), otherwise on the processor. HDR / Dolby Vision is mapped to normal colours.
// The original file is never changed; only short temporary pieces are written while a film plays.
'use strict';
const { execFile } = require('child_process');

const PRESETS = {
  original: { label: 'Original', bps: 0, height: 0 },
  uhd: { label: '4K Ultra HD', bps: 15e6, height: 2160 },
  fhdHigh: { label: '1080p Full HD High', bps: 8e6, height: 1080 },
  fhd: { label: '1080p Full HD', bps: 5e6, height: 1080 },
  hd: { label: '720p HD', bps: 3e6, height: 720 },
  custom: { label: 'Custom', bps: 0, height: 0 },
};
const DEFAULT_PRESET = 'fhd';

/** the owner's choice from the settings: { preset, bps (0 = no limit), height (0 = keep) } */
function qualityOf(cfg = {}) {
  const preset = PRESETS[cfg.remoteQuality] ? cfg.remoteQuality : DEFAULT_PRESET;
  if (preset === 'custom') {
    const bps = Math.round(Math.min(100, Math.max(0.5, Number(cfg.remoteCustomMbps) || 5)) * 1e6);
    return { preset, bps, height: bps < 4e6 ? 720 : bps < 12e6 ? 1080 : 2160 };
  }
  return { preset, bps: PRESETS[preset].bps, height: PRESETS[preset].height };
}

/** what `ffmpeg -i file` prints about the first video stream and the whole file */
function parseProbe(text) {
  const t = String(text || '');
  const v = /Stream #\d+:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?: Video: (\w+)[^\n]*/.exec(t);
  const out = { codec: '', bitDepth: 8, hdr: '', width: 0, height: 0, bitrate: 0, dovi: 0 };
  // subtitle streams in file order (the same order as -map 0:s:N), with the canvas size of picture subtitles
  const subs = [...t.matchAll(/Stream #\d+:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?: Subtitle: (\w+)[^\n]*/g)].map((m) => {
    const sz = /, (\d{2,5})x(\d{2,5})/.exec(m[0]);
    return { codec: m[1].toLowerCase(), width: sz ? Number(sz[1]) : 0, height: sz ? Number(sz[2]) : 0 };
  });
  if (subs.length) out.subs = subs;
  const total = /Duration:[^\n]*bitrate: (\d+) kb\/s/.exec(t);
  if (total) out.bitrate = Number(total[1]) * 1000;
  if (!v) return out;
  const line = v[0];
  out.codec = v[1].toLowerCase();
  if (/p10|p12|10le|12le/.test(line)) out.bitDepth = 10;
  if (/smpte2084/.test(line)) out.hdr = 'pq';
  else if (/arib-std-b67/.test(line)) out.hdr = 'hlg';
  const size = /, (\d{2,5})x(\d{2,5})[, ]/.exec(line);
  if (size) { out.width = Number(size[1]); out.height = Number(size[2]); }
  const dv = /DOVI configuration record[^\n]*profile: (\d+)(?:, level: (\d+))?/.exec(t);
  if (dv) { out.dovi = Number(dv[1]); out.doviLevel = Number(dv[2]) || 0; if (!out.hdr) out.hdr = 'pq'; }
  const fps = /, ([\d.]+) fps/.exec(line);
  if (fps) out.fps = Number(fps[1]);
  return out;
}

const probeCache = new Map();
function probeVideo(ffmpeg, file) {
  if (probeCache.has(file)) return probeCache.get(file);
  const p = new Promise((resolve) => {
    execFile(ffmpeg, ['-hide_banner', '-i', file], { windowsHide: true, timeout: 20000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => resolve(parseProbe(stderr)));
  });
  probeCache.set(file, p);
  if (probeCache.size > 300) probeCache.delete(probeCache.keys().next().value);
  return p;
}

// sizes are judged by width, so wide films (1920×800, 1920×1040) count as 1080p
const widthFor = (h) => Math.round(h * 16 / 9);
const classOf = (w) => (w >= 3200 ? 2160 : w >= 2200 ? 1440 : w >= 1600 ? 1080 : w >= 1100 ? 720 : 480);
const defaultBpsFor = (h) => (h >= 2160 ? 20e6 : h >= 1440 ? 12e6 : h >= 1080 ? 8e6 : h >= 720 ? 4e6 : 2.5e6);
const mbps = (b) => `${Math.round(b / 1e5) / 10} Mbit/s`;
const pLabel = (h) => (h >= 2160 ? '4K' : `${h}p`);
// H.264 needs about twice the bitrate of HEVC / AV1 / VP9 for the same picture
const EFFICIENT = new Set(['hevc', 'av1', 'vp9']);

/**
 * Copy or convert? client = { hevc: the browser can show HEVC }.
 * Returns { video: 'copy' | 'encode', segment: 'ts' | 'fmp4', height, bps, direct, why }.
 * direct = the original file may be sent as it is (the browser then plays it without any server work).
 */
function decide(probe, quality, client = {}, opts = {}) {
  const limit = quality.bps || Infinity;
  // opts.burn = { n }: draw picture subtitle track n into the picture, so it must be converted
  if (opts.burn) return withBurn(encodePlan(probe, quality), probe, opts.burn.n);
  const within = !probe.bitrate || probe.bitrate <= limit * 1.1;
  const fitsHeight = !quality.height || !probe.width || probe.width <= widthFor(quality.height) * 1.05;
  if (probe.codec === 'h264' && probe.bitDepth === 8 && within && fitsHeight) {
    return { video: 'copy', segment: 'ts', height: probe.height, bps: probe.bitrate, direct: true, why: 'Original picture' };
  }
  // Dolby Vision profile 5 has no normal HDR layer: browsers would show wrong colours, so it is always converted
  if (probe.codec === 'hevc' && client.hevc && within && fitsHeight && probe.dovi !== 5) {
    return { video: 'copy', segment: 'fmp4', height: probe.height, bps: probe.bitrate, direct: false, why: 'Original picture (HEVC)' };
  }
  return encodePlan(probe, quality);
}

function encodePlan(probe, quality) {
  const srcW = probe.width || 1920;
  const width = Math.min(srcW, quality.height ? widthFor(quality.height) : srcW, 3840);
  const height = classOf(width);
  let bps = quality.bps || defaultBpsFor(height);
  // no point in more than the film has (allowing for H.264 needing more than HEVC), but never starve the picture
  if (probe.bitrate) {
    const cap = probe.bitrate * (EFFICIENT.has(probe.codec) ? 2 : 0.9);
    if (cap < bps) bps = Math.max(1.5e6, Math.round(cap));
  }
  return { video: 'encode', segment: 'ts', width, scale: width < srcW, height, bps, direct: false, hdr: probe.hdr, dv5: probe.dovi === 5 || undefined,
    why: `Converted to ${pLabel(height)} · ${mbps(bps)}${probe.hdr ? ' · HDR to normal colours' : ''}` };
}

// ─── Dolby Vision ──────────────────────────────────────────────────────────────
// LG TVs play Dolby Vision profile 5 and 8, but not from an .mkv on every model, and never profile 7 (4K Blu-ray).
// dvCopy: the picture is copied untouched into MP4 pieces (fMP4 HLS) that are marked as Dolby Vision ('dvh1' plus the
// Dolby Vision configuration box, written by FFmpeg itself). Nothing is converted, so this costs the PC almost nothing.
/** true when the film's picture can be sent to an LG TV as Dolby Vision (profile 5 or 8, HEVC) */
const dvCopyable = (probe) => !!probe && probe.codec === 'hevc' && (probe.dovi === 5 || probe.dovi === 8);

/** HLS CODECS value for a Dolby Vision picture, e.g. 'dvh1.08.06' (level 6 when the file does not say) */
function dvCodecString(probe) {
  const two = (n) => String(n).padStart(2, '0');
  return `dvh1.${two(probe.dovi)}.${two(probe.doviLevel || 6)}`;
}

/** the picture part of a live session that keeps Dolby Vision (see live-transcode.cjs: dv sessions) */
function dvCopyVideo(probe) {
  return {
    args: ['-c:v', 'copy', '-tag:v', 'dvh1', '-strict', 'unofficial'],
    segment: 'fmp4', key: `dv${probe.dovi}`,
    why: `Dolby Vision profile ${probe.dovi}, original picture`,
    dv: { profile: probe.dovi, codecs: dvCodecString(probe), width: probe.width, height: probe.height, bps: probe.bitrate, fps: probe.fps || 0 },
  };
}

function withBurn(plan, probe, n) {
  const srcW = probe.width || 1920, srcH = probe.height || 1080;
  const outH = 2 * Math.round((srcH * plan.width) / srcW / 2);   // the exact output size, so the subtitle can be scaled to it
  return { ...plan, burn: { n, width: plan.width, height: outH }, why: plan.why + ' · subtitles burned in' };
}

// ─── encoders: graphics card first, processor last. Each is tried once with a tiny test picture. ───
const ENCODERS = [
  { name: 'h264_nvenc', label: 'NVIDIA graphics card' },
  { name: 'h264_qsv', label: 'Intel graphics (Quick Sync)' },
  { name: 'h264_amf', label: 'AMD graphics card' },
  { name: 'libx264', label: 'processor (no graphics card found – slower)' },
];
let encoderPromise = null, filterPromise = null;

function run(ffmpeg, args, timeout = 15000) {
  return new Promise((resolve) => execFile(ffmpeg, args, { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || '') + String(stderr || '') })));
}

/** the first encoder that actually works on this PC: { name, label } */
function detectEncoder(ffmpeg) {
  if (!encoderPromise) encoderPromise = (async () => {
    for (const e of ENCODERS) {
      const r = await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x240:d=0.3', '-vf', 'format=nv12', '-c:v', e.name, '-f', 'null', '-']);
      if (r.ok) return e;
    }
    return ENCODERS[ENCODERS.length - 1];
  })();
  return encoderPromise;
}
// libplacebo (GPU, Vulkan) reads Dolby Vision itself, which is the only way to show profile 5 with the right colours
// on a screen without Dolby Vision. Tested once with a tiny picture: false without a Vulkan graphics card.
let placeboPromise = null;
function hasPlacebo(ffmpeg) {
  if (!placeboPromise) placeboPromise = run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-init_hw_device', 'vulkan', '-f', 'lavfi', '-i', 'color=black:s=320x240:d=0.3', '-vf', 'libplacebo=format=yuv420p', '-f', 'null', '-']).then((r) => r.ok);
  return placeboPromise;
}
function hasZscale(ffmpeg) {
  if (!filterPromise) filterPromise = run(ffmpeg, ['-hide_banner', '-filters']).then((r) => / zscale /.test(r.out));
  return filterPromise;
}

/** which picture goes into the stream: the film's own, or the filter result with the burned-in subtitle */
const videoMap = (plan) => (plan.burn ? '[v]' : '0:v:0');

/** FFmpeg arguments that must come before -i (libplacebo needs a Vulkan device) */
const inputArgs = (plan) => (plan && plan.dv5 && plan.placebo ? ['-init_hw_device', 'vulkan'] : []);

/** FFmpeg arguments for the picture: copy it, or scale + (HDR→normal colours) [+ subtitle] + encode with the found encoder */
function videoArgs(plan, encoder, zscale) {
  if (plan.video === 'copy') return ['-c:v', 'copy', ...(plan.segment === 'fmp4' ? ['-tag:v', 'hvc1'] : [])];
  const finalFmt = encoder.name === 'h264_qsv' ? 'nv12' : 'yuv420p';
  let filters;
  if (plan.dv5 && plan.placebo) {
    // Dolby Vision profile 5: libplacebo applies the Dolby Vision colour data, scales and maps to normal colours in one go
    const w = plan.burn ? plan.burn.width : plan.width || -2, h = plan.burn ? plan.burn.height : plan.width ? -2 : plan.height;
    filters = [`libplacebo=w=${w}:h=${h}:apply_dolbyvision=1:tonemapping=bt.2390:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=${finalFmt}`];
  } else filters = plan.burn ? [`scale=${plan.burn.width}:${plan.burn.height}:flags=bicubic`]
    : plan.scale === false ? [] : [plan.width ? `scale=${plan.width}:-2:flags=bicubic` : `scale=-2:${plan.height}:flags=bicubic`];
  if (plan.hdr && zscale && !(plan.dv5 && plan.placebo)) {
    filters.push('zscale=t=linear:npl=100', 'format=gbrpf32le', 'zscale=p=bt709', 'tonemap=tonemap=hable:desat=0', 'zscale=t=bt709:m=bt709:r=tv');
  }
  const finalFormat = `format=${finalFmt}`;
  let graph;
  if (plan.burn) {
    // the picture subtitle is scaled to the picture and drawn on top, after the colours are mapped (subtitles are not HDR)
    const { n, width: w, height: h } = plan.burn;
    graph = ['-filter_complex', `[0:v:0]${filters.join(',')}[base];[0:s:${n}]scale=${w}:${h}[subs];[base][subs]overlay=eof_action=pass:repeatlast=0,${finalFormat}[v]`];
  } else {
    if (!(plan.dv5 && plan.placebo)) filters.push(finalFormat);   // libplacebo already gives the final format
    graph = ['-vf', filters.join(',')];
  }
  const b = String(Math.round(plan.bps)), buf = String(Math.round(plan.bps * 2));
  const enc = {
    h264_nvenc: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-b:v', b, '-maxrate', b, '-bufsize', buf, '-profile:v', 'high'],
    h264_qsv: ['-c:v', 'h264_qsv', '-preset', 'medium', '-b:v', b, '-maxrate', b, '-bufsize', buf, '-profile:v', 'high'],
    h264_amf: ['-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'vbr_peak', '-b:v', b, '-maxrate', b, '-profile:v', 'high'],
    libx264: ['-c:v', 'libx264', '-preset', 'veryfast', '-b:v', b, '-maxrate', b, '-bufsize', buf, '-profile:v', 'high'],
  }[encoder.name];
  // a key frame every 4 s, so every live piece can be played on its own
  return [...graph, ...enc, '-force_key_frames', 'expr:gte(t,n_forced*4)'];
}

/** profile 7 (4K Blu-ray): made into 8.1 while the film plays (dv-convert.cjs, needs dovi_tool) */
const dvConvertible = (probe) => !!probe && probe.codec === 'hevc' && probe.dovi === 7;
function dvConvertVideo(probe) {
  const level = probe.doviLevel || 6;
  const target = { ...probe, dovi: 8, doviLevel: level };
  return {
    args: ['-c:v', 'copy', '-tag:v', 'dvh1', '-strict', 'unofficial'],
    segment: 'fmp4', key: 'dv7to8',
    why: 'Dolby Vision profile 7 as 8.1 (the enhancement layer is left out)',
    convert: { fps: probe.fps || 0 },
    dvBox: { profile: 8, level, compat: 1 },
    dv: { profile: 8, from: 7, codecs: dvCodecString(target), width: probe.width, height: probe.height, bps: probe.bitrate, fps: probe.fps || 0 },
  };
}

module.exports = { PRESETS, DEFAULT_PRESET, qualityOf, parseProbe, probeVideo, decide, detectEncoder, hasZscale, hasPlacebo, videoArgs, inputArgs, videoMap, ENCODERS,
  dvCopyable, dvCodecString, dvCopyVideo, dvConvertible, dvConvertVideo };
