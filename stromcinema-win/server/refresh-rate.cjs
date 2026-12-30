// Match the screen to the film: on a home-cinema PC, switch the display's refresh rate to fit the film's frame rate
// (23.976 fps -> 23.976 Hz, 25 fps -> 50 Hz ...) before mpv starts, and put it back when mpv closes.
//
//   chooseRate(fps, currentHz, availableHz) -> the Hz to switch to, or null (the current one already fits / nothing fits)
//   windowsDisplay({ execFileImpl }) -> { read(): { width, height, bpp, hz, rates: [Hz…] }, set(hz): boolean }
//
// Windows lists the "NTSC" rates as whole numbers below the real ones: 23 Hz is 23.976, 59 Hz is 59.94 and so on.
// The change is made for the session only (not saved), so a restart of Windows also brings the old rate back.
'use strict';
const { execFile } = require('child_process');

const NTSC = new Set([23, 29, 47, 59, 71, 89, 119, 143]);
/** the real refresh rate behind the whole number Windows lists */
const realRate = (hz) => { const n = Math.round(Number(hz)); return NTSC.has(n) ? ((n + 1) * 1000) / 1001 : n; };

/**
 * How well a refresh rate fits a frame rate: { cls: 0 } exact (every frame shown equally often),
 * { cls: 1 } close (24 Hz for 23.976 fps: one repeated frame every ~40 s), null for no fit. k = refreshes per frame.
 */
function fit(rate, fps) {
  if (!(rate > 0 && fps > 0)) return null;
  const ratio = rate / fps, k = Math.round(ratio);
  if (k < 1 || k > 6) return null;
  const err = Math.abs(ratio - k) / k;
  if (err < 0.0005) return { cls: 0, k };
  if (err < 0.0015) return { cls: 1, k };
  return null;
}

/** The best refresh rate for this film, or null when the current rate already fits exactly or nothing fits. */
function chooseRate(fps, currentHz, availableHz, rateOf = realRate) {
  fps = Number(fps);
  if (!(fps >= 10 && fps <= 121)) return null;
  const now = fit(rateOf(currentHz), fps);
  if (now && now.cls === 0) return null;                       // already right: no black screen for nothing
  // among rates that fit equally well: films (23.976 / 24 fps) get their own rate (24p is what TVs show best);
  // everything else is shown at about 50–60 Hz (25 fps at 50 Hz, 29.97 fps at 59.94 Hz), and only then higher or lower
  const film = fps > 23.5 && fps < 24.5;
  const pref = (rate, k) => (film ? k : rate < 47 ? 100 + k : rate <= 61 ? k : 50 + k);
  let best = null;
  for (const hz of [...new Set((availableHz || []).map(Number))]) {
    const rate = rateOf(hz), f = fit(rate, fps);
    if (!f) continue;
    const p = pref(rate, f.k);
    if (!best || f.cls < best.f.cls || (f.cls === best.f.cls && p < best.p)) best = { hz, f, p };
  }
  if (!best) return null;
  if (now && now.cls <= best.f.cls) return null;               // nothing better than what we have
  return best.hz;
}

// ─── Windows: EnumDisplaySettings / ChangeDisplaySettingsEx through PowerShell (no extra program to ship) ──────────
const PS = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class StromDisplay {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
    public short dmSpecVersion; public short dmDriverVersion; public short dmSize; public short dmDriverExtra; public int dmFields;
    public int dmPositionX; public int dmPositionY; public int dmDisplayOrientation; public int dmDisplayFixedOutput;
    public short dmColor; public short dmDuplex; public short dmYResolution; public short dmTTOption; public short dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
    public short dmLogPixels; public int dmBitsPerPel; public int dmPelsWidth; public int dmPelsHeight; public int dmDisplayFlags;
    public int dmDisplayFrequency; public int dmICMMethod; public int dmICMIntent; public int dmMediaType; public int dmDitherType;
    public int dmReserved1; public int dmReserved2; public int dmPanningWidth; public int dmPanningHeight;
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool EnumDisplaySettings(string dev, int mode, ref DEVMODE dm);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int ChangeDisplaySettingsEx(string dev, ref DEVMODE dm, IntPtr hwnd, int flags, IntPtr lParam);
  public static DEVMODE Blank() { DEVMODE d = new DEVMODE(); d.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE)); return d; }
}
"@
$cur = [StromDisplay]::Blank()
[void][StromDisplay]::EnumDisplaySettings($null, -1, [ref]$cur)
if ($Action -eq 'read') {
  $rates = New-Object System.Collections.Generic.List[int]
  for ($i = 0; $i -lt 2000; $i++) {
    $m = [StromDisplay]::Blank()
    if (-not [StromDisplay]::EnumDisplaySettings($null, $i, [ref]$m)) { break }
    if ($m.dmPelsWidth -eq $cur.dmPelsWidth -and $m.dmPelsHeight -eq $cur.dmPelsHeight -and $m.dmBitsPerPel -eq $cur.dmBitsPerPel -and ($m.dmDisplayFlags -band 2) -eq 0 -and -not $rates.Contains($m.dmDisplayFrequency)) { $rates.Add($m.dmDisplayFrequency) }
  }
  @{ width = $cur.dmPelsWidth; height = $cur.dmPelsHeight; bpp = $cur.dmBitsPerPel; hz = $cur.dmDisplayFrequency; rates = @($rates) } | ConvertTo-Json -Compress
} else {
  $cur.dmDisplayFrequency = [int]$Hz
  $cur.dmFields = 0x400000
  $test = [StromDisplay]::ChangeDisplaySettingsEx($null, [ref]$cur, [IntPtr]::Zero, 2, [IntPtr]::Zero)
  if ($test -ne 0) { @{ ok = $false; code = $test } | ConvertTo-Json -Compress; exit }
  $r = [StromDisplay]::ChangeDisplaySettingsEx($null, [ref]$cur, [IntPtr]::Zero, 0, [IntPtr]::Zero)
  @{ ok = ($r -eq 0); code = $r } | ConvertTo-Json -Compress
}
`;

/** the PowerShell command line for one action: 'read', or 'set' with a whole-number Hz */
function psArgs(action, hz) {
  const head = `$Action = '${action === 'set' ? 'set' : 'read'}'; $Hz = ${Number.isInteger(hz) ? hz : 0};`;
  const encoded = Buffer.from(head + PS, 'utf16le').toString('base64');
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
}

/** The primary display on Windows. Every call answers (null / false on any problem) – playback never waits on an error. */
function windowsDisplay({ execFileImpl = execFile, timeoutMs = 15000 } = {}) {
  const run = (args) => new Promise((resolve) => {
    execFileImpl('powershell.exe', args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) { resolve(null); return; }
      try { resolve(JSON.parse(String(stdout).trim().split(/\r?\n/).pop())); } catch { resolve(null); }
    });
  });
  return {
    async read() {
      const r = await run(psArgs('read'));
      if (!r || !(r.hz > 0)) return null;
      return { width: r.width, height: r.height, bpp: r.bpp, hz: r.hz, rates: [].concat(r.rates || []).filter((x) => x > 0) };
    },
    async set(hz) {
      if (!Number.isInteger(hz) || hz < 10 || hz > 500) return false;
      const r = await run(psArgs('set', hz));
      return !!(r && r.ok);
    },
  };
}

module.exports = { chooseRate, fit, realRate, windowsDisplay, psArgs, PS };
