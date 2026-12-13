import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('nulltraceDesktop', {
  isElectron: true,
  platform: process.platform,
  saveFile: (defaultName: string, data: Uint8Array) =>
    ipcRenderer.invoke('dialog:save-file', defaultName, data),
  saveBatchToDir: (files: Array<{ name: string; data: Uint8Array }>) =>
    ipcRenderer.invoke('dialog:save-batch-dir', files),
});
