// Builds release\Strom-<version>.msix for the Microsoft Store (after npm run pack:win).
//
//   npm run dist:store          the package to upload in Partner Center (unsigned: the Store signs it)
//   npm run dist:store-test     the same, signed with the test certificate so it can be installed on this PC first
//
// Needs: the Windows SDK (MakeAppx.exe, SignTool.exe), mpv and ffmpeg in vendor\ (like the setup), and for the Store
// package installer\store-identity.json filled in from Partner Center → Product identity.
//
// What the setup (Inno) did and the package does instead:
//   firewall rule for the TVs  → desktop2 firewallRules in the manifest (Windows adds and removes it itself)
//   start with Windows         → a startup task (the user can turn it off in Settings → Apps → Startup)
//   Program Files              → the package's own read-only folder; data stays in the user's AppData
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const TEST = process.argv.includes('--test');
const fail = (msg) => { console.error('\n[store] ' + msg + '\n'); process.exit(1); };
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// ---- version: the Store wants four numbers and the last one 0 ----
function msixVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
  if (!m) fail(`package.json "version" is "${v}" – it must look like 1.2.0`);
  const parts = m.slice(1, 4).map(Number);
  if (parts.some((n) => n > 65535)) fail('each part of the version must be 65535 or less');
  return parts.join('.') + '.0';
}

// ---- identity: from Partner Center for the Store, a fixed test identity for the test package ----
const TEST_IDENTITY = { name: 'StromCinema.Test', publisher: 'CN=Strom Test', publisherDisplayName: 'Strom Test', displayName: 'Strøm (test)' };
function readIdentity() {
  if (TEST) return TEST_IDENTITY;
  const file = path.join(__dirname, 'store-identity.json');
  if (!isFile(file)) fail('installer\\store-identity.json is missing.');
  let id;
  try { id = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail('installer\\store-identity.json is not valid JSON: ' + e.message); }
  const need = ['name', 'publisher', 'publisherDisplayName', 'displayName'];
  for (const k of need) if (!id[k] || /PASTE|FROM PARTNER/i.test(String(id[k]))) fail(`installer\\store-identity.json: fill in "${k}" from Partner Center → your app → Product identity.`);
  if (!/^CN=/.test(id.publisher)) fail('installer\\store-identity.json: "publisher" starts with CN= (copy it exactly from Product identity).');
  return id;
}

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function manifest(id, version) {
  return `<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
  xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
  xmlns:uap5="http://schemas.microsoft.com/appx/manifest/uap/windows10/5"
  xmlns:desktop2="http://schemas.microsoft.com/appx/manifest/desktop/windows10/2"
  xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
  IgnorableNamespaces="uap uap5 desktop2 rescap">
  <Identity Name="${xml(id.name)}" Publisher="${xml(id.publisher)}" Version="${version}" ProcessorArchitecture="x64" />
  <Properties>
    <DisplayName>${xml(id.displayName)}</DisplayName>
    <PublisherDisplayName>${xml(id.publisherDisplayName)}</PublisherDisplayName>
    <Logo>Assets\\StoreLogo.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.17763.0" MaxVersionTested="10.0.26100.0" />
  </Dependencies>
  <Resources>
    <Resource Language="en-us" />
  </Resources>
  <Applications>
    <Application Id="Strom" Executable="Strom.exe" EntryPoint="Windows.FullTrustApplication">
      <uap:VisualElements DisplayName="${xml(id.displayName)}" Description="Your own films and series on every TV at home"
        BackgroundColor="transparent" Square150x150Logo="Assets\\Square150x150Logo.png" Square44x44Logo="Assets\\Square44x44Logo.png">
        <uap:DefaultTile Wide310x150Logo="Assets\\Wide310x150Logo.png" />
      </uap:VisualElements>
      <Extensions>
        <uap5:Extension Category="windows.startupTask" Executable="Strom.exe" EntryPoint="Windows.FullTrustApplication">
          <uap5:StartupTask TaskId="StromStartup" Enabled="true" DisplayName="${xml(id.displayName)}" />
        </uap5:Extension>
      </Extensions>
    </Application>
  </Applications>
  <Extensions>
    <desktop2:Extension Category="windows.firewallRules">
      <desktop2:FirewallRules Executable="Strom.exe">
        <desktop2:Rule Direction="in" IPProtocol="TCP" Profile="domainAndPrivate" />
        <desktop2:Rule Direction="in" IPProtocol="UDP" Profile="domainAndPrivate" />
      </desktop2:FirewallRules>
    </desktop2:Extension>
  </Extensions>
  <Capabilities>
    <Capability Name="internetClient" />
    <Capability Name="internetClientServer" />
    <Capability Name="privateNetworkClientServer" />
    <rescap:Capability Name="runFullTrust" />
  </Capabilities>
</Package>
`;
}

// ---- open-source licences that go along in the package (licenses\ next to Strom.exe) ----
const { LICENSE_README } = require('../server/licenses.cjs');

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name), b = path.join(to, e.name);
    if (e.isDirectory()) copyDir(a, b); else fs.copyFileSync(a, b);
  }
}

function collectLicenses(stage, vendor) {
  const dir = path.join(stage, 'licenses');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.txt'), LICENSE_README.replace(/\n/g, '\r\n'));
  const take = (from, prefix) => {
    if (!isDir(from)) return;
    for (const f of fs.readdirSync(from)) {
      if (/^(licen[cs]e|copying|notice|readme|authors)/i.test(f) && isFile(path.join(from, f))) fs.copyFileSync(path.join(from, f), path.join(dir, `${prefix}-${f}`));
    }
    for (const sub of ['doc', 'licenses', 'LICENSES']) if (isDir(path.join(from, sub))) take(path.join(from, sub), prefix);
  };
  take(path.join(vendor, 'mpv'), 'mpv');
  take(path.join(vendor, 'ffmpeg'), 'ffmpeg');
  for (const f of ['LICENSE', 'LICENSES.chromium.html']) if (isFile(path.join(stage, f))) fs.copyFileSync(path.join(stage, f), path.join(dir, 'electron-' + f));
}

// ---- Windows SDK tools ----
function findSdkTool(exe, envName) {
  if (process.env[envName] && isFile(process.env[envName])) return process.env[envName];
  const bases = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, 'C:\\Program Files (x86)', 'C:\\Program Files']
    .filter(Boolean).map((p) => path.join(p, 'Windows Kits', '10', 'bin'));
  const found = [];
  for (const b of bases) {
    if (!isDir(b)) continue;
    for (const v of fs.readdirSync(b)) {
      const f = path.join(b, v, 'x64', exe);
      if (/^10\./.test(v) && isFile(f)) found.push({ v: v.split('.').map(Number), f });
    }
    if (isFile(path.join(b, 'x64', exe))) found.push({ v: [0], f: path.join(b, 'x64', exe) });
  }
  found.sort((a, b) => { for (let i = 0; i < 4; i++) { const d = (b.v[i] || 0) - (a.v[i] || 0); if (d) return d; } return 0; });
  return found.length ? found[0].f : null;
}

function run(exe, args) {
  console.log(`[store] ${path.basename(exe)} ${args.join(' ')}`);
  const r = spawnSync(exe, args, { stdio: 'inherit' });
  if (r.status !== 0) fail(`${path.basename(exe)} failed (exit code ${r.status}).`);
}

function main() {
  const version = msixVersion(pkg.version);
  const id = readIdentity();
  const app = path.join(root, 'release', 'Strom-win32-x64');
  const vendor = path.join(root, 'vendor');
  if (!isFile(path.join(app, 'Strom.exe'))) fail('release\\Strom-win32-x64\\Strom.exe is missing – run "npm.cmd run pack:win" first (dist:store does it for you).');
  if (!isFile(path.join(vendor, 'mpv', 'mpv.exe'))) fail('vendor\\mpv\\mpv.exe is missing – see vendor\\README.txt');
  if (!isFile(path.join(vendor, 'ffmpeg', 'ffmpeg.exe'))) fail('vendor\\ffmpeg\\ffmpeg.exe is missing – run  powershell -ExecutionPolicy Bypass -File installer\\get-ffmpeg.ps1');

  const makeappx = findSdkTool('makeappx.exe', 'MAKEAPPX');
  if (!makeappx) fail('MakeAppx.exe was not found. Install the Windows SDK (free): https://developer.microsoft.com/windows/downloads/windows-sdk/');

  // 1. the folder that becomes the package: the app, mpv and ffmpeg (like the setup), the icons, licences, the manifest
  const stage = path.join(root, 'release', 'msix');
  fs.rmSync(stage, { recursive: true, force: true });
  copyDir(app, stage);
  copyDir(path.join(vendor, 'mpv'), path.join(stage, 'mpv'));
  copyDir(path.join(vendor, 'ffmpeg'), path.join(stage, 'ffmpeg'));
  for (const f of [['mpv', 'PUT-MPV-HERE.txt'], ['README.txt']]) fs.rmSync(path.join(stage, ...f), { force: true });
  copyDir(path.join(__dirname, 'msix-assets'), path.join(stage, 'Assets'));
  collectLicenses(stage, vendor);
  fs.writeFileSync(path.join(stage, 'AppxManifest.xml'), manifest(id, version));

  // 2. pack
  const out = path.join(root, 'release', `Strom-${pkg.version}${TEST ? '-test' : ''}.msix`);
  fs.rmSync(out, { force: true });
  run(makeappx, ['pack', '/d', stage, '/p', out, '/o']);

  // 3. the test package is signed with the test certificate so Windows lets you install it; the Store package is not
  if (TEST) {
    const pfx = path.join(__dirname, 'test-cert', 'strom-test.pfx');
    if (!isFile(pfx)) fail('installer\\test-cert\\strom-test.pfx is missing – run (as administrator):  powershell -ExecutionPolicy Bypass -File installer\\msix-test-cert.ps1');
    const signtool = findSdkTool('signtool.exe', 'SIGNTOOL');
    if (!signtool) fail('SignTool.exe was not found (it comes with the Windows SDK).');
    run(signtool, ['sign', '/fd', 'SHA256', '/f', pfx, '/p', 'strom-test', out]);
  }

  console.log(`\n[store] Done: ${out}`);
  console.log(TEST
    ? '[store] Install it on this PC:  powershell -Command "Add-AppxPackage -Path \'' + out + '\'"'
    : '[store] Upload this file in Partner Center → your app → Packages.');
}

if (require.main === module) main();
module.exports = { msixVersion, manifest, LICENSE_README, TEST_IDENTITY };
