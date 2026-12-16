// Strøm for Windows in Player only mode: no server on this PC. main.cjs hands over here when the settings say
// mode 'player'. The window shows "Find your Strøm server" (server/player-shell.cjs) until a server is chosen, then
// that server's own shelf; films and Live TV are played here with mpv, straight from the server over the network.
//
// Everything Electron is passed in (run({ electron, … })), so the tests can drive this file without Electron.
'use strict';
const path = require('path');

async function run({ electron, dataDir, appDir = __dirname, shellOpts = {}, createPlayer, findFfmpeg, browse, lanAddress, windowed = process.env.STROM_WINDOWED === '1', port = Number(process.env.STROM_PORT) || 5000 }) {
  const { app, BrowserWindow, ipcMain, dialog, shell: eShell } = electron;
  const shellMod = require('./server/player-shell.cjs');
  let win = null, settingsWin = null;

  const shell = await shellMod.start({
    dataDir, port, portFallback: true,
    findServers: () => shellMod.findServers({
      browse: browse || shellMod.bonjourBrowse(require('bonjour-service').Bonjour, lanAddress()),
      lanAddress, port: 5000,
    }),
    // a server was chosen on /find: show its shelf
    onConnect: () => { if (win) win.loadURL(shell.serverUrl() + '/'); if (settingsWin) settingsWin.close(); },
    // "Change server" in the settings: back to /find, without trying the saved one first
    onChangeServer: () => { shell.setProblem(''); if (settingsWin) settingsWin.close(); if (win) win.loadURL(shell.origin + '/find'); },
    // "Change and restart": Strøm starts again as a server
    onModeChange: () => { app.relaunch(); app.exit(0); },
    ...shellOpts,
  });

  // where the window may go: our own pages and the chosen server's shelf, nothing else
  const allowed = (url) => {
    const u = String(url || '');
    const srv = shell.serverUrl();
    return u.startsWith(shell.origin + '/') || u === shell.origin || (!!srv && (u === srv || u.startsWith(srv + '/')));
  };
  function secure(w) {
    // links to the Strøm website (the privacy policy) open in the browser; nothing else opens a window
    w.webContents.setWindowOpenHandler(({ url } = {}) => {
      if (require('./server/cloud.cjs').isSiteUrl(url, shell.getConfig().cloudUrl)) eShell.openExternal(url);
      return { action: 'deny' };
    });
    w.webContents.on('will-navigate', (e, url) => { if (!allowed(url)) e.preventDefault(); });
  }
  const prefs = { preload: path.join(appDir, 'preload.cjs'), contextIsolation: true, sandbox: true };

  /** the saved server if it answers, else "Find your Strøm server" (with the reason) */
  async function startPage() {
    const host = shell.server();
    if (!host) return shell.origin + '/find';
    if (await shell.ping(host)) return shell.serverUrl() + '/';
    shell.setProblem(`Could not reach the server at ${host}. Is Strøm running on that PC? Choose a server, or try again.`);
    return shell.origin + '/find';
  }

  async function createMainWindow() {
    win = new BrowserWindow({
      fullscreen: !windowed, width: 1280, height: 720, backgroundColor: '#0c0918', autoHideMenuBar: true, show: false, title: 'Strøm', webPreferences: prefs,
    });
    secure(win);
    win.once('ready-to-show', () => win.show());
    win.webContents.on('before-input-event', (e, input) => {
      if (input.type === 'keyDown' && input.key === 'F11') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
    });
    win.on('closed', () => { win = null; });
    win.loadURL(await startPage());
  }

  function openSettings() {
    if (settingsWin) { settingsWin.focus(); return; }
    settingsWin = new BrowserWindow({ width: 820, height: 760, parent: win || undefined, backgroundColor: '#0c0918', autoHideMenuBar: true, title: 'Strøm settings', webPreferences: prefs });
    secure(settingsWin);
    settingsWin.on('closed', () => { settingsWin = null; });
    settingsWin.loadURL(shell.origin + '/player-setup');
  }

  const player = createPlayer({
    getConfig: shell.getConfig, dataDir, findFfmpeg,
    searchDirs: [path.dirname(process.execPath), process.resourcesPath || appDir, appDir],
    fileForUrl: () => null,               // no films on this PC: mpv always streams from the server
    serverHost: () => shell.server(),     // Live TV tells the chosen server which channels played
  });

  // the shelf asks which server it talks to (preload.cjs): the chosen server, as "ip:port"
  ipcMain.on('strom-info', (e) => { e.returnValue = { host: shell.server(), player: true }; });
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
  ipcMain.handle('strom-pick-folder', async () => '');          // no folders on a player
  ipcMain.on('strom-settings', () => openSettings());
  ipcMain.on('strom-quit', () => app.quit());
  ipcMain.on('strom-open-external', (e, url) => { if (/^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{6,20}$/.test(String(url))) eShell.openExternal(url); });   // trailers only
  ipcMain.on('strom-welcome-done', () => {});
  ipcMain.on('strom-welcome-close', () => {});
  ipcMain.on('strom-web-intro', () => {});                      // Strøm Web belongs to the server PC

  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.on('before-quit', () => { shell.close().catch(() => {}); });

  await createMainWindow();
  return { shell, player, window: () => win, settingsWindow: () => settingsWin, openSettings, allowed };
}

module.exports = { run };
