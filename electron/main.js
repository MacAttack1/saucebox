// Saucebox desktop shell (Windows / macOS / Linux)
const { app, BrowserWindow, ipcMain, net, shell, Menu } = require('electron');
const path = require('path');
let autoUpdater = null;
try { autoUpdater = require('electron-updater').autoUpdater; } catch (e) { autoUpdater = null; }

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
let win;

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 380,
    minHeight: 600,
    title: 'Saucebox',
    backgroundColor: '#F6F1E9',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, '..', 'www', 'index.html'));
  // Open recipe source links in the user's browser, never inside the app
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (/^https?:/i.test(url)) { e.preventDefault(); shell.openExternal(url); } });
}

// Fetch recipe pages from the main process (no browser CORS limits)
ipcMain.handle('fetch-text', async (_e, url) => {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('Invalid URL');
  const res = await net.fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Accept: 'text/html,application/json;q=0.9,*/*;q=0.8' }, redirect: 'follow' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const text = await res.text();
  return text.slice(0, 8 * 1024 * 1024);
});

// Generic HTTP for AI providers and video downloads (no CORS in the main process)
ipcMain.handle('http-request', async (_e, o) => {
  if (!o || typeof o.url !== 'string' || !/^https?:\/\//i.test(o.url)) throw new Error('Invalid URL');
  const res = await net.fetch(o.url, {
    method: o.method || 'GET',
    headers: { 'User-Agent': UA, ...(o.headers || {}) },
    body: o.body,
    redirect: 'follow',
    credentials: 'include',
  });
  const contentType = res.headers.get('content-type') || '';
  if (o.responseType === 'base64') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 60 * 1024 * 1024) throw new Error('File too large');
    return { status: res.status, contentType, base64: buf.toString('base64') };
  }
  return { status: res.status, contentType, text: await res.text() };
});

ipcMain.handle('open-external', (_e, url) => { if (typeof url === 'string' && /^https:\/\//i.test(url)) shell.openExternal(url); });

/* ---------- auto-update from GitHub Releases ---------- */
// Works for the Windows installer and the Linux AppImage. The portable .exe, .deb and the
// unsigned Mac app can't replace themselves, so the app just tells the user a new version is out.
function updaterSupported() {
  if (!autoUpdater || !app.isPackaged) return false;
  if (process.platform === 'win32') return !process.env.PORTABLE_EXECUTABLE_DIR;
  if (process.platform === 'linux') return !!process.env.APPIMAGE;
  return false;
}
function sendUpdate(ev) { if (win && !win.isDestroyed()) win.webContents.send('updater:event', ev); }
if (autoUpdater) {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-available', (i) => sendUpdate({ type: 'available', version: i.version, notes: typeof i.releaseNotes === 'string' ? i.releaseNotes : '' }));
  autoUpdater.on('update-not-available', () => sendUpdate({ type: 'none' }));
  autoUpdater.on('download-progress', (p) => sendUpdate({ type: 'progress', percent: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (i) => sendUpdate({ type: 'downloaded', version: i.version }));
  autoUpdater.on('error', (err) => sendUpdate({ type: 'error', message: String((err && err.message) || err).slice(0, 200) }));
}
ipcMain.handle('updater:check', async () => {
  if (!updaterSupported()) return { supported: false };
  try { const r = await autoUpdater.checkForUpdates(); return { supported: true, version: r && r.updateInfo && r.updateInfo.version }; }
  catch (e) { return { supported: true, error: String(e.message || e) }; }
});
ipcMain.handle('updater:install', () => { if (updaterSupported()) autoUpdater.quitAndInstall(false, true); });

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
