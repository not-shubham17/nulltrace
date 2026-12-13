import { app, BrowserWindow, ipcMain, dialog, session } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';

const isDev = Boolean(process.env.VITE_DEV_SERVER_URL);

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 820,
    minHeight: 620,
    backgroundColor: '#000000',
    title: 'NULLTRACE — Zero-Compression Metadata Scrubber',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Strict offline CSP: block any accidental external network access
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const url = details.url;
    if (
      url.startsWith('file://') ||
      url.startsWith('devtools://') ||
      url.startsWith('blob:') ||
      url.startsWith('data:') ||
      (isDev && url.startsWith('http://localhost:'))
    ) {
      callback({ cancel: false });
    } else {
      callback({ cancel: true });
    }
  });

  if (isDev && process.env.VITE_DEV_SERVER_URL) {
    void win.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    void win.loadFile(path.join(__dirname, '../dist/index.html'));
  }
}

ipcMain.handle('dialog:save-file', async (_event, defaultName: string, data: Uint8Array) => {
  const res = await dialog.showSaveDialog({
    defaultPath: defaultName,
  });
  if (res.canceled || !res.filePath) {
    return { saved: false };
  }
  await fs.writeFile(res.filePath, Buffer.from(data));
  return { saved: true, filePath: res.filePath };
});

ipcMain.handle('dialog:save-batch-dir', async (_event, files: Array<{ name: string; data: Uint8Array }>) => {
  const res = await dialog.showOpenDialog({
    properties: ['openDirectory', 'createDirectory'],
    title: 'Select Output Folder for Cleaned Files',
  });
  if (res.canceled || res.filePaths.length === 0) {
    return { saved: false, count: 0 };
  }
  const targetDir = res.filePaths[0];
  for (const item of files) {
    const safeName = path.basename(item.name);
    await fs.writeFile(path.join(targetDir, safeName), Buffer.from(item.data));
  }
  return { saved: true, count: files.length, directory: targetDir };
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
