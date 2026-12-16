// After packaging: make the mpv folder next to Strom.exe and copy the optional readme files (when they exist).
const fs = require('fs'), path = require('path');
const out = path.join(__dirname, 'release', 'Strom-win32-x64');
fs.mkdirSync(path.join(out, 'mpv'), { recursive: true });
const copyIfThere = (from, to) => { const src = path.join(__dirname, from); if (fs.existsSync(src)) fs.copyFileSync(src, to); };
copyIfThere('extra-README.txt', path.join(out, 'README.txt'));
copyIfThere('extra-PUT-MPV-HERE.txt', path.join(out, 'mpv', 'PUT-MPV-HERE.txt'));
// Strøm's on-screen controls for mpv: mpv cannot read inside app.asar, so the script lives next to Strom.exe
fs.mkdirSync(path.join(out, 'mpv-scripts'), { recursive: true });
for (const f of ['strom-osc.js', 'strom-live.js']) fs.copyFileSync(path.join(__dirname, 'mpv-scripts', f), path.join(out, 'mpv-scripts', f));   // the controls for films, and for Live TV
console.log('\nPackaged: ' + out);
