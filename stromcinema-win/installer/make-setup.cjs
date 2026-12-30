// Builds release\Strom-Setup-<version>.exe with Inno Setup (after npm run pack:win).
// Run with:  npm run dist:win
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const version = require(path.join(root, 'package.json')).version;
const fail = (msg) => { console.error('\n[setup] ' + msg + '\n'); process.exit(1); };
const exists = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

// 1. the packaged app
if (!exists(path.join(root, 'release', 'Strom-win32-x64', 'Strom.exe'))) fail('release\\Strom-win32-x64\\Strom.exe is missing – run "npm run pack:win" first.');

// 2. mpv and ffmpeg in vendor\
const need = [
  ['vendor\\mpv\\mpv.exe', 'mpv: unpack the mpv download (x86_64) into vendor\\mpv – see vendor\\README.txt'],
  ['vendor\\ffmpeg\\ffmpeg.exe', 'ffmpeg: run  powershell -ExecutionPolicy Bypass -File installer\\get-ffmpeg.ps1  – see vendor\\README.txt'],
];
for (const [file, help] of need) if (!exists(path.join(root, file))) fail(file + ' is missing.\n        ' + help);
if (!exists(path.join(root, 'vendor', 'ffmpeg', 'dovi_tool.exe'))) console.warn('[setup] note: vendor\\ffmpeg\\dovi_tool.exe is missing: Dolby Vision profile 7 films will play as HDR10 on LG (run installer\\get-ffmpeg.ps1 again).');
if (!exists(path.join(root, 'vendor', 'ffmpeg', 'ffprobe.exe'))) console.warn('[setup] note: vendor\\ffmpeg\\ffprobe.exe is missing (only used as a fallback for reading audio / subtitle tracks).');

// 3. Inno Setup's compiler
const candidates = [
  process.env.INNO_ISCC,
  'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
  'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Inno Setup 6', 'ISCC.exe'),
].filter(Boolean);
const iscc = candidates.find(exists);
if (!iscc) fail('Inno Setup 6 was not found. Install it (free): https://jrsoftware.org/isdl.php  or  winget install JRSoftware.InnoSetup\n        (or set INNO_ISCC to the full path of ISCC.exe)');

console.log(`[setup] building Strøm ${version} with ${iscc}`);
const r = spawnSync(iscc, [`/DAppVersion=${version}`, path.join(__dirname, 'strom.iss')], { stdio: 'inherit' });
if (r.status !== 0) fail('Inno Setup failed (see above).');
console.log(`\n[setup] done:  release\\Strom-Setup-${version}.exe\n`);
