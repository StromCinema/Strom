// Dolby Vision profile 7 (4K Blu-ray) → 8.1 while the film plays, for LG TVs (work in progress). See dv-convert.cjs.
// fixtures/dv-p7.mkv: 10.8 s, 256×144, a real profile 7 MEL stream (base layer + enhancement layer + RPU) from
// dovi_tool's own test files, muxed with mkvmerge, with 5.1 sound.
// The tests with the real chain need ffmpeg + ffprobe on PATH and dovi_tool (on PATH, or STROM_DOVI_TOOL).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const dc = require('../server/dv-convert.cjs');
const quality = require('../server/stream-quality.cjs');

const P7 = path.join(process.env.STROM_DV_FIXTURES_DIR || path.join(__dirname, 'fixtures'), 'dv-p7.mkv');
const DOVI = process.env.STROM_DOVI_TOOL || 'dovi_tool';
const works = (cmd, arg = '-version') => { try { execFileSync(cmd, [arg], { stdio: 'ignore' }); return true; } catch { return false; } };
const skipFf = !(works('ffmpeg') && works('ffprobe')) && 'needs ffmpeg and ffprobe on PATH';
const skip = (!fs.existsSync(P7) && 'optional private Dolby Vision fixture missing: dv-p7.mkv') || skipFf || (!works(DOVI, '--version') && 'needs dovi_tool (on PATH or STROM_DOVI_TOOL)');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const probeText = (f) => { try { execFileSync('ffmpeg', ['-hide_banner', '-i', f], { stdio: 'pipe' }); return ''; } catch (e) { return String(e.stderr); } };
const nalTypes = (buf) => { const t = {}; for (const n of dc.nalUnits(buf)) t[n.type] = (t[n.type] || 0) + 1; return t; };

test('pictures are found in the stream: parameter sets and delimiters go with the next picture, Dolby Vision data with the one before', () => {
  const nal = (type, first = true) => Buffer.from([0, 0, 0, 1, type << 1, 1, first ? 0x80 : 0x00, 0xaa]);
  const stream = Buffer.concat([nal(35), nal(32), nal(33), nal(34), nal(19), nal(19, false), nal(62), nal(63), nal(63),
    nal(35), nal(39), nal(1), nal(62), nal(63), nal(36), nal(62)]);
  const aus = dc.accessUnits(stream);
  assert.equal(aus.length, 2);
  assert.deepEqual(Object.keys(nalTypes(stream.subarray(...aus[0]))).map(Number), [19, 32, 33, 34, 35, 62, 63]);
  assert.equal(aus[1][0], 9 * 8, 'the second picture starts at its delimiter');
  // an end-of-sequence mark before Dolby Vision data is moved to the end of the picture
  const tidy = dc.tidyAccessUnit(stream.subarray(...aus[1]));
  assert.deepEqual(dc.nalUnits(tidy).map((n) => n.type), [35, 39, 1, 62, 63, 62, 36]);
  assert.equal(tidy.length, aus[1][1] - aus[1][0]);
});

test('the time list and the MPEG-TS writer', () => {
  assert.deepEqual(dc.parseFrameCrc('#tb 0: 1/1000\n#media_type 0: video\n0,         -1,          0,       42,    82788, 0x1\n0,          0,        167,       42,      300, 0x2\n'), [0, 0.167]);
  const ts = dc.createTsMuxer();
  const out = ts.au(Buffer.alloc(1000, 7), 180000, 150000);
  assert.equal(out.length % 188, 0);
  for (let i = 0; i < out.length; i += 188) assert.equal(out[i], 0x47);
  // the tables carry a correct CRC (CRC over the section and its CRC is 0)
  const pat = out.subarray(5, 5 + 16);
  assert.equal(dc.crc32mpeg(pat), 0);
  // the picture packet: PES with PTS and DTS
  const pes = out.indexOf(Buffer.from([0, 0, 1, 0xe0]));
  assert.ok(pes > 0);
  const readTs = (b) => (((b[0] >> 1) & 7) * 1073741824) + (b[1] << 22) + ((b[2] >> 1) << 15) + (b[3] << 7) + (b[4] >> 1);
  assert.equal(readTs(out.subarray(pes + 9, pes + 14)), 180000);
  assert.equal(readTs(out.subarray(pes + 14, pes + 19)), 150000);
  assert.equal(dc.fpsFraction(23.98), '24000/1001');
  assert.equal(dc.fpsFraction(25), '25');
});

test('the keyframe before a position, read from the packet list', async () => {
  const fake = (out) => (cmd, args, opts, cb) => cb(null, out);
  assert.equal(await dc.keyframeBefore('ffprobe', 'f.mkv', 30, fake('19.0,K__\n20.5,___\n21.642,K__\n30.2,K__\n')), 21.642);
  assert.equal(await dc.keyframeBefore('ffprobe', 'f.mkv', 0, fake('')), 0);
  assert.equal(await dc.keyframeBefore('ffprobe', 'f.mkv', 30, (c, a, o, cb) => cb(new Error('no'))), 30, 'ffprobe missing: the position as it is');
});

test('the Dolby Vision mark Strøm writes into the MP4 header', () => {
  const rec = dc.doviRecord({ profile: 8, level: 6, compat: 1 });
  assert.deepEqual([...rec.subarray(0, 5)], [1, 0, 0x10, 0x35, 0x10]);   // 1.0, profile 8, level 6, rpu+bl, compatibility 1
  // a minimal moov > trak > mdia > minf > stbl > stsd > dvh1
  const box = (type, ...kids) => { const body = Buffer.concat(kids); const h = Buffer.alloc(8); h.writeUInt32BE(8 + body.length); h.write(type, 4, 'latin1'); return Buffer.concat([h, body]); };
  const entry = box('dvh1', Buffer.alloc(78), box('hvcC', Buffer.alloc(10)));
  const stsd = box('stsd', Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), entry);
  const init = Buffer.concat([box('ftyp', Buffer.alloc(8)), box('moov', box('trak', box('mdia', box('minf', box('stbl', stsd)))))]);
  const out = dc.addDoviBox(init, { profile: 8, level: 6, compat: 1 });
  assert.equal(out.length, init.length + 32);
  assert.ok(out.includes(Buffer.from('dvvC')));
  assert.equal(out.readUInt32BE(16), init.readUInt32BE(16) + 32, 'moov grew');
  assert.strictEqual(dc.addDoviBox(out, { profile: 8, level: 6, compat: 1 }), out, 'added once');
  assert.ok(dc.addDoviBox(init, { profile: 7, level: 6, compat: 6 }).includes(Buffer.from('dvcC')), 'profile 7 and lower use dvcC');
});

test('profile 7 is offered for conversion; 5 and 8 are copied as before', () => {
  const p = { codec: 'hevc', dovi: 7, doviLevel: 6, width: 3840, height: 2160, bitrate: 74e6, fps: 23.98 };
  assert.equal(quality.dvConvertible(p), true);
  assert.equal(quality.dvCopyable(p), false);
  assert.equal(quality.dvConvertible({ ...p, dovi: 8 }), false);
  const v = quality.dvConvertVideo(p);
  assert.equal(v.dv.profile, 8, 'the TV gets profile 8');
  assert.equal(v.dv.codecs, 'dvh1.08.06');
  assert.deepEqual(v.dvBox, { profile: 8, level: 6, compat: 1 });
  assert.equal(v.segment, 'fmp4');
  assert.match(v.why, /profile 7 as 8\.1/);
});

test('with FFmpeg + dovi_tool: a profile 7 film reaches the TV as profile 8.1, without the enhancement layer, every picture in order', { skip, timeout: 180_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-dv7-'));
  const live = require('../server/live-transcode.cjs')({ baseDir: dir, getConfig: () => ({ doviToolPath: DOVI !== 'dovi_tool' ? DOVI : undefined }), log: () => {} });
  try {
    const p = quality.parseProbe(probeText(P7));
    assert.equal(p.dovi, 7, 'fixture is profile 7');
    const st = await live.start({ file: P7, audioTrack: 0, audioCodec: 'AAC', video: quality.dvConvertVideo(p), dvMode: 'lg' });
    assert.equal(st.dv, 8);
    let s;
    for (let i = 0; i < 600; i++) { s = live.get(st.sessionId); if (s.state !== 'running') break; await sleep(100); }
    assert.equal(s.state, 'ended', s.error);
    const sdir = path.join(dir, 'live-transcode', st.sessionId);
    assert.match(live.masterText(st.sessionId), /CODECS="dvh1\.08\.01,ac-3"/);
    // the header is marked when the TV asks for it
    assert.ok(live.fileFor(st.sessionId, 'init.mp4'));
    const side = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_tag_string:stream_side_data=dv_profile,el_present_flag,dv_bl_signal_compatibility_id', '-of', 'compact', path.join(sdir, 'index.m3u8')]).toString();
    assert.match(side, /codec_tag_string=dvh1/);
    assert.match(side, /dv_profile=8/);
    assert.match(side, /el_present_flag=0/);
    assert.match(side, /dv_bl_signal_compatibility_id=1/);
    // every picture, in the original order and times
    const pts = (f) => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', f]).toString().split(/\s+/).filter(Boolean).map(Number);
    const a = pts(P7), b = pts(path.join(sdir, 'index.m3u8'));
    assert.equal(b.length, a.length);
    const shift = b[0] - a[0];
    b.forEach((t, i) => assert.ok(Math.abs(t - a[i] - shift) < 0.002, `picture ${i}`));
    // picture and sound start together
    const first = (sel) => Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', sel, '-read_intervals', '%+#1', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', path.join(sdir, 'index.m3u8')]).toString().trim().split(/\s+/)[0]);
    assert.ok(Math.abs(first('v:0') - first('a:0')) < 0.05, `picture ${first('v:0')} / sound ${first('a:0')}`);
    // the Dolby Vision data is profile 8 now, and the enhancement layer is gone
    const hevc = path.join(dir, 'out.hevc');
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', path.join(sdir, 'index.m3u8'), '-map', '0:v:0', '-c:v', 'copy', '-bsf:v', 'hevc_mp4toannexb', '-f', 'hevc', hevc]);
    const types = nalTypes(fs.readFileSync(hevc));
    assert.equal(types[63], undefined, 'no enhancement layer');
    assert.ok(types[62] >= a.length, 'Dolby Vision data on every picture');
    execFileSync(DOVI, ['extract-rpu', '-i', hevc, '-o', path.join(dir, 'rpu.bin')], { stdio: 'ignore' });
    assert.match(execFileSync(DOVI, ['info', '-i', path.join(dir, 'rpu.bin'), '-s']).toString(), /Profile: 8/);
    // chunks are deleted as they are used
    assert.deepEqual(fs.readdirSync(sdir).filter((f) => /\.hevc$/.test(f)), []);
    live.stop(st.sessionId);
  } finally { live.close(); await sleep(1700); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});

test('with FFmpeg + dovi_tool: a seek starts on the keyframe before, with sound in step; pausing pauses the FFmpeg that reads the film', { skip: skip || (process.platform !== 'linux' && 'uses SIGSTOP and /proc (Linux)'), timeout: 240_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-dv7s-'));
  const long = path.join(dir, 'long.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-stream_loop', '19', '-i', P7, '-map', '0', '-c', 'copy', long]);   // 3.6 minutes, a keyframe every 10.8 s
  const calls = [];
  const real = require('../server/pause-process.cjs').createPauser();
  const pauser = { pause: (pid) => { calls.push(['pause', pid]); return real.pause(pid); }, resume: (pid) => { calls.push(['resume', pid]); return real.resume(pid); } };
  const live = require('../server/live-transcode.cjs')({ baseDir: dir, getConfig: () => ({ doviToolPath: DOVI !== 'dovi_tool' ? DOVI : undefined }), log: () => {}, pauser, paceMs: 200 });
  try {
    const p = quality.parseProbe(probeText(long));
    const st = await live.start({ file: long, audioTrack: 0, audioCodec: 'AAC', startAt: 30, video: quality.dvConvertVideo(p), dvMode: 'lg' });
    const sdir = path.join(dir, 'live-transcode', st.sessionId);
    let s;
    for (let i = 0; i < 300; i++) { s = live.get(st.sessionId); if (s.ready || s.state === 'error') break; await sleep(100); }
    assert.equal(s.ready, true, s.error);
    // the keyframe at 21.642 s (2 × 10.821) is shown at stream time 0.333 s
    assert.ok(Math.abs(s.filmStart - (21.642 - 8 / 23.98)) < 0.01, `film start ${s.filmStart}`);
    // pretend FFmpeg is far ahead: the reading FFmpeg (the one with the time list) is paused, not the one making HLS
    fs.writeFileSync(path.join(sdir, 'seg_000060.m4s'), 'x');
    for (let i = 0; i < 200 && !calls.length; i++) await sleep(100);
    assert.equal(calls[0] && calls[0][0], 'pause');
    const cmd = fs.readFileSync(`/proc/${calls[0][1]}/cmdline`, 'utf8');
    assert.match(cmd, /framecrc/);
    live.fileFor(st.sessionId, 'seg_000040.m4s');
    for (let i = 0; i < 200 && calls.length < 2; i++) await sleep(50);
    assert.equal(calls[1][0], 'resume');
    live.stop(st.sessionId);
    await sleep(500);
    let alive = true;
    try { process.kill(calls[0][1], 0); } catch { alive = false; }
    if (alive) { const st2 = fs.readFileSync(`/proc/${calls[0][1]}/stat`, 'utf8').split(') ')[1][0]; assert.equal(st2, 'Z', 'reading FFmpeg has ended'); }
  } finally { live.close(); await sleep(1700); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});
