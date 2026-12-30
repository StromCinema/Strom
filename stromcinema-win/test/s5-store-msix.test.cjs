// The Microsoft Store package (installer/make-msix.cjs): the folder that becomes the .msix, the manifest, the licences
// and STORE_BUILD following the package. MakeAppx itself only exists on Windows, so a stand-in records how it is called.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const msix = require('../installer/make-msix.cjs');

test('version: four numbers, the last one 0', () => {
  assert.equal(msix.msixVersion('1.2.0'), '1.2.0.0');
  assert.equal(msix.msixVersion('10.0.3'), '10.0.3.0');
});

test('the manifest: identity, full trust, firewall rule for the TVs, startup task, no public network', () => {
  const m = msix.manifest({ name: 'Me.Strom', publisher: 'CN=1234-ABCD', publisherDisplayName: 'Pappa & Co', displayName: 'Strøm' }, '1.2.0.0');
  assert.match(m, /<Identity Name="Me\.Strom" Publisher="CN=1234-ABCD" Version="1\.2\.0\.0" ProcessorArchitecture="x64" \/>/);
  assert.match(m, /<PublisherDisplayName>Pappa &amp; Co<\/PublisherDisplayName>/, 'escaped');
  assert.match(m, /<DisplayName>Strøm<\/DisplayName>/);
  assert.match(m, /Executable="Strom\.exe" EntryPoint="Windows\.FullTrustApplication"/);
  assert.match(m, /<rescap:Capability Name="runFullTrust" \/>/);
  assert.match(m, /<Capability Name="privateNetworkClientServer" \/>/, 'the TVs reach the server on the home network');
  assert.match(m, /Category="windows\.firewallRules"[\s\S]*IPProtocol="TCP" Profile="domainAndPrivate"[\s\S]*IPProtocol="UDP" Profile="domainAndPrivate"/);
  assert.doesNotMatch(m, /Profile="(public|all)"/, 'never open on public networks (the setup only allowed private and domain)');
  assert.match(m, /<uap5:StartupTask TaskId="StromStartup" Enabled="true"/);
  for (const a of ['StoreLogo', 'Square150x150Logo', 'Square44x44Logo', 'Wide310x150Logo']) {
    assert.ok(fs.existsSync(path.join(ROOT, 'installer', 'msix-assets', a + '.png')), a);
  }
});

test('npm run dist:store builds the package folder like the setup: app, mpv, ffmpeg, icons, licences, manifest', { skip: process.platform === 'win32' && 'uses a shell stand-in for MakeAppx' }, () => {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-msix-'));
  // a copy of the project with a pretend packaged app and vendor folder
  const proj = path.join(fake, 'proj');
  fs.mkdirSync(path.join(proj, 'installer'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'installer', 'make-msix.cjs'), path.join(proj, 'installer', 'make-msix.cjs'));
  fs.cpSync(path.join(ROOT, 'installer', 'msix-assets'), path.join(proj, 'installer', 'msix-assets'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'server'));
  fs.copyFileSync(path.join(ROOT, 'server', 'licenses.cjs'), path.join(proj, 'server', 'licenses.cjs'));
  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ version: '1.2.0' }));
  const app = path.join(proj, 'release', 'Strom-win32-x64');
  fs.mkdirSync(path.join(app, 'resources'), { recursive: true });
  fs.mkdirSync(path.join(app, 'mpv'));
  for (const f of ['Strom.exe', 'resources/app.asar', 'LICENSE', 'LICENSES.chromium.html', 'README.txt', 'mpv/PUT-MPV-HERE.txt']) fs.writeFileSync(path.join(app, f), 'x');
  fs.mkdirSync(path.join(proj, 'vendor', 'mpv', 'doc'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'vendor', 'ffmpeg'), { recursive: true });
  for (const f of ['mpv/mpv.exe', 'mpv/doc/LICENSE.GPL', 'ffmpeg/ffmpeg.exe', 'ffmpeg/ffprobe.exe', 'ffmpeg/dovi_tool.exe', 'ffmpeg/LICENSE.txt']) fs.writeFileSync(path.join(proj, 'vendor', f), 'x');
  fs.writeFileSync(path.join(proj, 'installer', 'store-identity.json'), JSON.stringify({ name: 'Me.Strom', publisher: 'CN=ABC', publisherDisplayName: 'Me', displayName: 'Strøm' }));
  const log = path.join(fake, 'makeappx.log');
  const tool = path.join(fake, 'makeappx.sh');
  fs.writeFileSync(tool, `#!/bin/sh\necho "$@" > "${log}"\n`); fs.chmodSync(tool, 0o755);
  try {
    // with the placeholders from the template the Store build refuses
    const tmpl = fs.readFileSync(path.join(ROOT, 'installer', 'store-identity.example.json'), 'utf8');
    fs.writeFileSync(path.join(proj, 'installer', 'store-identity.json.bak'), tmpl);
    fs.copyFileSync(path.join(proj, 'installer', 'store-identity.json.bak'), path.join(proj, 'installer', 'store-identity.json'));
    let r = spawnSync(process.execPath, [path.join(proj, 'installer', 'make-msix.cjs')], { env: { ...process.env, MAKEAPPX: tool }, encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /fill in "name" from Partner Center/);

    fs.writeFileSync(path.join(proj, 'installer', 'store-identity.json'), JSON.stringify({ name: 'Me.Strom', publisher: 'CN=ABC', publisherDisplayName: 'Me', displayName: 'Strøm' }));
    r = spawnSync(process.execPath, [path.join(proj, 'installer', 'make-msix.cjs')], { env: { ...process.env, MAKEAPPX: tool }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const stage = path.join(proj, 'release', 'msix');
    for (const f of ['Strom.exe', 'resources/app.asar', 'mpv/mpv.exe', 'ffmpeg/ffmpeg.exe', 'ffmpeg/ffprobe.exe', 'ffmpeg/dovi_tool.exe',
      'Assets/StoreLogo.png', 'Assets/Square44x44Logo.targetsize-48_altform-unplated.png', 'AppxManifest.xml',
      'licenses/README.txt', 'licenses/mpv-LICENSE.GPL', 'licenses/ffmpeg-LICENSE.txt', 'licenses/electron-LICENSE', 'licenses/electron-LICENSES.chromium.html']) {
      assert.ok(fs.existsSync(path.join(stage, f)), f);
    }
    assert.ok(!fs.existsSync(path.join(stage, 'mpv', 'PUT-MPV-HERE.txt')), 'the placeholder is gone');
    assert.match(fs.readFileSync(path.join(stage, 'AppxManifest.xml'), 'utf8'), /Name="Me\.Strom" Publisher="CN=ABC" Version="1\.2\.0\.0"/);
    assert.equal(fs.readFileSync(log, 'utf8').trim(), `pack /d ${stage} /p ${path.join(proj, 'release', 'Strom-1.2.0.msix')} /o`);
  } finally { fs.rmSync(fake, { recursive: true, force: true }); }
});

test('STORE_BUILD follows the Store package by itself', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'livetv.cjs'), 'utf8');
  assert.match(src, /const STORE_BUILD = false \|\| process\.windowsStore === true;/);
  const had = Object.getOwnPropertyDescriptor(process, 'windowsStore');
  const file = require.resolve('../server/livetv.cjs');
  try {
    delete require.cache[file];
    Object.defineProperty(process, 'windowsStore', { value: true, configurable: true });
    assert.equal(require('../server/livetv.cjs').STORE_BUILD, true, 'in the MSIX package');
    delete require.cache[file];
    Object.defineProperty(process, 'windowsStore', { value: undefined, configurable: true });
    assert.equal(require('../server/livetv.cjs').STORE_BUILD, false, 'the setup.exe version');
  } finally {
    if (had) Object.defineProperty(process, 'windowsStore', had); else delete process.windowsStore;
    delete require.cache[file];
  }
});

test('Settings links to the open-source licences, and the page lists mpv and FFmpeg with their sources', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strom-lic-'));
  fs.writeFileSync(path.join(dir, 'strom-config.json'), JSON.stringify({ libraryPaths: [] }));
  const srv = await require('../server/strom-server.cjs').start({ dataDir: dir, port: 0, mdns: false });
  try {
    const setup = await (await fetch(`http://127.0.0.1:${srv.port}/setup`)).text();
    assert.match(setup, /href="\/licenses"[^>]*>Open-source licences</);
    const page = await (await fetch(`http://127.0.0.1:${srv.port}/licenses`)).text();
    assert.match(page, /mpv[\s\S]*GPL[\s\S]*github\.com\/mpv-player\/mpv/);
    assert.match(page, /FFmpeg[\s\S]*ffmpeg\.org/);
    assert.match(page, /SIL Open Font License/);
  } finally { await srv.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});
