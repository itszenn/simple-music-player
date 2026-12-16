const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getSettings: () => ipcRenderer.invoke('get-settings'),
  setSettings: (partial) => ipcRenderer.invoke('set-settings', partial),
  getLibrary: () => ipcRenderer.invoke('get-library'),
  getSession: () => ipcRenderer.invoke('get-session'),
  saveSession: (data) => ipcRenderer.send('save-session', data),
  saveSessionNow: (data) => ipcRenderer.sendSync('save-session-sync', data),
  getLoudness: () => ipcRenderer.invoke('get-loudness'),
  saveLoudness: (id, entry) => ipcRenderer.send('save-loudness', id, entry),
  rescan: () => ipcRenderer.invoke('rescan'),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  windowAction: (action) => ipcRenderer.send('window', action),
  nowPlaying: (np) => ipcRenderer.send('now-playing', np),
  onTrayCmd: (fn) => ipcRenderer.on('tray-cmd', (_e, cmd) => fn(cmd)),
  onLibrary: (fn) => ipcRenderer.on('library-updated', (_e, lib) => fn(lib)),
  onScanStatus: (fn) => ipcRenderer.on('scan-status', (_e, s) => fn(s)),
});
