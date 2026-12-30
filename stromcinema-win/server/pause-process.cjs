'use strict';
// Pause and resume a running program (FFmpeg), so a live session does not make the film far ahead of the viewer.
//  - Windows has no "stop" signal: a short PowerShell call uses NtSuspendProcess / NtResumeProcess (ntdll.dll), the same
//    thing Task Manager's "Suspend" and Resource Monitor do. Only the given process is touched.
//  - Linux / macOS: SIGSTOP / SIGCONT.
// Every call answers true / false and never throws: at worst FFmpeg simply keeps running, as before.
const { execFile } = require('child_process');

const PS = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class StromPause {
  [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);
  [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);
}
"@
$p = [System.Diagnostics.Process]::GetProcessById($ProcId)
if ($Action -eq 'pause') { $r = [StromPause]::NtSuspendProcess($p.Handle) } else { $r = [StromPause]::NtResumeProcess($p.Handle) }
if ($r -eq 0) { 'ok' } else { 'fail ' + $r }
`;

function psArgs(action, pid) {
  const head = `$Action = '${action === 'pause' ? 'pause' : 'resume'}'; $ProcId = ${Number.isInteger(pid) ? pid : 0};`;
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(head + PS, 'utf16le').toString('base64')];
}

function createPauser({ platform = process.platform, execFileImpl = execFile, killImpl = (pid, sig) => process.kill(pid, sig) } = {}) {
  function windows(action, pid) {
    return new Promise((resolve) => {
      try {
        execFileImpl('powershell.exe', psArgs(action, pid), { windowsHide: true, timeout: 15000 }, (err, stdout) => resolve(!err && /ok/.test(String(stdout || ''))));
      } catch { resolve(false); }
    });
  }
  function posix(action, pid) {
    try { killImpl(pid, action === 'pause' ? 'SIGSTOP' : 'SIGCONT'); return Promise.resolve(true); } catch { return Promise.resolve(false); }
  }
  const run = (action, pid) => (!Number.isInteger(pid) || pid <= 0 ? Promise.resolve(false) : platform === 'win32' ? windows(action, pid) : posix(action, pid));
  return { pause: (pid) => run('pause', pid), resume: (pid) => run('resume', pid) };
}

module.exports = { createPauser, psArgs, PS };
