// Strøm for Windows: the movie server, the shelf UI and mpv playback in one program.
const { app, BrowserWindow, ipcMain, dialog, Menu, Tray, nativeImage, shell, safeStorage, Notification } = require('electron');
const path = require('path');
const os = require('os');
const { isAllowedOrigin, guardNavigation } = require('./server/navigation.cjs');

app.setName('Strom');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required'); // lets the start-up intro play its sound
if (!app.requestSingleInstanceLock()) { app.quit(); return; }

let win = null, settingsWin = null, welcomeWin = null, srv = null, player = null, tray = null;
const origin = () => `http://127.0.0.1:${srv.port}`;

function secure(w) {
  // Strøm website links and the exact public security documentation link open in the browser; nothing else opens a window
  w.webContents.setWindowOpenHandler(({ url } = {}) => {
    if (url === 'https://github.com/StromCinema/Strom#str%C3%B8m-cloud--security--privacy') shell.openExternal(url);
    else if (srv && require('./server/cloud.cjs').isSiteUrl(url, srv.getConfig().cloudUrl)) shell.openExternal(url);
    return { action: 'deny' };
  });
  guardNavigation(w.webContents, (url) => isAllowedOrigin(url, [origin()]));
}

function createMainWindow() {
  win = new BrowserWindow({
    fullscreen: process.env.STROM_WINDOWED !== '1', width: 1280, height: 720, backgroundColor: '#0c0918', autoHideMenuBar: true, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true },
  });
  secure(win);
  win.once('ready-to-show', () => win.show());
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
  });
  win.on('closed', () => { win = null; });
  win.loadURL(origin() + (require('./server/welcome.cjs').startsInDemo(srv.getConfig()) ? '/?demo=1' : '/'));
}

function refreshShelf() {
  if (!win) return;
  if (new URL(win.webContents.getURL() || origin()).searchParams.get('demo') === '1' &&
      !require('./server/welcome.cjs').startsInDemo(srv.getConfig())) {
    win.loadURL(origin() + '/');
  } else win.webContents.reloadIgnoringCache();
}

function openSettings() {
  if (settingsWin) { settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({
    width: 1000, height: 820, parent: win || undefined, backgroundColor: '#0c0918', autoHideMenuBar: true, title: 'Strøm settings',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true },
  });
  secure(settingsWin);
  settingsWin.on('closed', async () => {
    settingsWin = null;
    maybeWebIntro();
    try { await fetch(origin() + '/api/tv/refresh', { method: 'POST' }); } catch { /* ignore */ }
    refreshShelf();
  });
  // apply shelf-look changes right away when Save is pressed (no need to close the settings window)
  settingsWin.webContents.session.webRequest.onCompleted({ urls: ['*://*/api/tv/settings'] }, (d) => {
    if (d.method === 'POST' && win) refreshShelf();
  });
  settingsWin.loadURL(origin() + '/setup');
}

// First start ("How will you use Strøm on this PC?") and the "Watch anywhere with Strøm Web" box: one small window.
function openWelcome(view) {
  if (welcomeWin) { welcomeWin.loadURL(origin() + '/welcome#' + view); welcomeWin.focus(); return; }
  welcomeWin = new BrowserWindow({
    width: 820, height: view === 'web' ? 600 : 680, resizable: false, maximizable: false, fullscreenable: false,
    backgroundColor: '#0c0918', autoHideMenuBar: true, title: 'Strøm', show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true },
  });
  secure(welcomeWin);
  welcomeWin.once('ready-to-show', () => welcomeWin.show());
  welcomeWin.on('closed', () => {
    const firstStart = welcomeWin && welcomeWin.firstStart;
    welcomeWin = null;
    if (firstStart && !modeNow()) app.quit();   // closed without choosing: nothing to run yet
  });
  welcomeWin.firstStart = view === 'mode' && !modeNow();
  welcomeWin.loadURL(origin() + '/welcome#' + view);
}
const modeNow = () => require('./server/welcome.cjs').modeOf(srv.getConfig());
// the settings file before anything starts: Player only must not start the server at all
function readSavedConfig(dataDir) {
  try { return JSON.parse(require('fs').readFileSync(path.join(dataDir, 'strom-config.json'), 'utf8')) || {}; } catch { return {}; }
}
const savedMode = (dataDir) => require('./server/welcome.cjs').modeOf(readSavedConfig(dataDir));

// The Strøm Web box opens once by itself, after the first set-up of a server, when Strøm Cloud has given it a code.
let webIntroTries = 0;
async function maybeWebIntro() {
  const cfg = srv.getConfig();
  if (!cfg.cloudUrl || cfg.webIntroSeen || welcomeWin || modeNow() === 'player' || !(cfg.libraryPaths || []).length) return;
  try {
    const s = await (await fetch(origin() + '/api/welcome')).json();
    if (s.id && s.webUrl) { openWelcome('web'); return; }
  } catch { /* try again below */ }
  // Strøm Cloud may still be registering this new installation: look again a few times
  if (++webIntroTries <= 6) setTimeout(maybeWebIntro, 10000);
}

// Start the windows that fit how this PC is used.
function startMode(mode, firstStart = false) {
  // Player only runs without the server: start Strøm again, and main.cjs hands over to player-main.cjs
  if (mode === 'player') { app.relaunch(); app.exit(0); return; }
  const noFolders = !((srv.getConfig().libraryPaths || []).length);
  const demo = require('./server/welcome.cjs').startsInDemo(srv.getConfig());
  if (mode === 'server') {
    if (!tray) createTray();
    if (firstStart && demo) createMainWindow();  // preview the shelf once; later starts stay in the tray
    else if (noFolders && !demo) openSettings();
  } else { createMainWindow(); if (noFolders && !demo) openSettings(); }   // 'both'
}

// the home-network address (Wi-Fi / Ethernet), never a VirtualBox / VPN adapter – see server/lan.cjs
function lanAddress() {
  return `${require('./server/lan.cjs').bestLanAddress()}:${srv.port}`;
}

// Server-only mode: no window, just a tray icon (bottom right, near the clock) with a small menu.
function trayMenu(address) {
  tray.setToolTip('Strøm server – TV address ' + address);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'TV address: ' + address, enabled: false },
    { type: 'separator' },
    { label: 'Open shelf on this PC', click: () => { if (win) { win.show(); win.focus(); } else createMainWindow(); } },
    { label: 'Strøm Web – watch in a browser…', click: () => openWelcome('web') },
    { label: 'Settings', click: () => openSettings() },
    { type: 'separator' },
    { label: 'Quit Strøm', click: () => app.quit() },
  ]));
}
function createTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'tray.png')));
  let shown = lanAddress();
  trayMenu(shown);
  // the PC can change network (cable <-> Wi-Fi): keep the shown TV address current
  setInterval(() => { const now = lanAddress(); if (now !== shown) { shown = now; trayMenu(now); } }, 10000);
  tray.on('double-click', () => { if (win) { win.show(); win.focus(); } else createMainWindow(); });
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  const dataDir = app.getPath('userData');
  // Player only: no server on this PC at all; player-main.cjs finds a server on the network and shows its shelf
  if (savedMode(dataDir) === 'player') {
    try {
      const electron = require('electron');
      const getCfg = () => readSavedConfig(dataDir);
      await require('./player-main.cjs').run({
        electron, dataDir, appDir: __dirname,
        createPlayer: require('./mpv.cjs').createPlayer,
        findFfmpeg: require('./server/live-transcode.cjs')({ baseDir: dataDir, getConfig: getCfg }).findFfmpeg,
        lanAddress: () => require('./server/lan.cjs').bestLanAddress(),
      });
    } catch (e) {
      dialog.showErrorBox('Strøm', 'Could not start the player: ' + e.message);
      app.quit();
    }
    return;
  }
  try {
    // the Share Your Library key is encrypted with Windows' own protection (only this Windows user can read it)
    const crypt = safeStorage.isEncryptionAvailable() ? { protect: (t) => safeStorage.encryptString(t), unprotect: (b) => safeStorage.decryptString(b) } : {};
    srv = await require('./server/strom-server.cjs').start({ dataDir, webDir: path.join(__dirname, 'web'), portFallback: true, port: Number(process.env.STROM_PORT) || 5000, ...crypt,
      // Strøm Web: a browser asks for access -> Windows notification; clicking it opens the settings (approve / deny there)
      notify: (title, body) => { if (!Notification.isSupported()) return; const n = new Notification({ title, body }); n.on('click', () => openSettings()); n.show(); } });
  } catch (e) {
    dialog.showErrorBox('Strøm', 'Could not start the server: ' + e.message);
    app.quit(); return;
  }
  player = require('./mpv.cjs').createPlayer({
    getConfig: srv.getConfig, dataDir, findFfmpeg: srv.findFfmpeg,
    searchDirs: [path.dirname(process.execPath), process.resourcesPath || __dirname, __dirname],
    // our own films are played straight from disk; the address only carries the film's id
    fileForUrl: (u) => {
      try {
        const x = new URL(u);
        if (!['127.0.0.1', 'localhost'].includes(x.hostname)) return null;
        const m = /^\/api\/stream\/([^/]+)$/.exec(x.pathname);
        return m ? srv.fileById(decodeURIComponent(m[1])) : null;
      } catch { return null; }
    },
  });

  ipcMain.on('strom-info', (e) => { e.returnValue = { host: `127.0.0.1:${srv.port}` }; });
  // Grid on this PC: posters per row (Settings → Windows player); the shelf asks when it lays out the grid
  ipcMain.handle('strom-play', async (e, opts) => {
    try {
      const r = await player.play(opts);
      if (win) { win.show(); win.focus(); }
      return r;
    } catch (err) {
      if (win) { win.show(); win.focus(); }
      if (err && err.message === 'mpv-not-found') {
        dialog.showErrorBox('mpv not found', 'Strøm plays films with mpv, but mpv.exe was not found.\n\nPut mpv.exe in a folder named "mpv" next to Strom.exe, or set its location in Settings.');
      } else {
        dialog.showErrorBox('Could not play the film', String(err && err.message || err));
      }
      throw err;
    }
  });
  ipcMain.handle('strom-pick-folder', async (e) => {
    const parent = BrowserWindow.fromWebContents(e.sender) || undefined;
    const r = await dialog.showOpenDialog(parent, { properties: ['openDirectory'] });
    return r.canceled || !r.filePaths.length ? '' : r.filePaths[0];
  });
  ipcMain.on('strom-settings', () => openSettings());
  ipcMain.on('strom-welcome-done', (e, mode) => {
    const w = welcomeWin;
    if (!w || e.sender !== w.webContents || !w.firstStart || mode !== modeNow()) return;
    w.firstStart = false;
    startMode(mode, true);  // create the next window/tray before closing the welcome window
    if (mode !== 'player') w.close();
  });
  ipcMain.on('strom-welcome-close', () => { if (welcomeWin) welcomeWin.close(); });
  ipcMain.on('strom-web-intro', () => openWelcome('web'));
  ipcMain.on('strom-quit', () => app.quit());
  ipcMain.on('strom-open-external', (e, url) => { if (/^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{6,20}$/.test(String(url))) shell.openExternal(url); });   // trailers only

  // first start: ask how this PC is used; later starts go straight to that
  const mode = modeNow();
  if (!mode) openWelcome('mode');
  else { startMode(mode); setTimeout(maybeWebIntro, 8000); }
});

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } else if (tray && srv) createMainWindow(); });
app.on('window-all-closed', () => { if (!tray && !welcomeWin) app.quit(); }); // in server-only mode the tray keeps Strøm running
let closing = false;
app.on('before-quit', (e) => {
  if (closing || !srv) return;
  closing = true; e.preventDefault();
  srv.close().finally(() => app.exit(0));
});
