/* Connects the UI to the Rust side (src-tauri) as window.api, and adds the
   window behavior a desktop app needs: -webkit-app-region drag areas, and no
   browser menus or shortcuts. */
'use strict';
(() => {
  if (!window.__TAURI__) return;
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const appWindow = window.__TAURI__.window.getCurrentWindow();
  let pendingSave = null;

  window.api = {
    mediaCors: true, // songs come from http://media.localhost, so Web Audio needs CORS
    getSettings: () => invoke('get_settings'),
    setSettings: (partial) => invoke('set_settings', { partial }),
    getLibrary: () => invoke('get_library'),
    getSession: () => invoke('get_session'),
    saveSession: (data) => { invoke('save_session', { data }); },
    saveSessionNow: (data) => { pendingSave = invoke('save_session', { data }); return true; },
    getLoudness: () => invoke('get_loudness'),
    saveLoudness: (id, entry) => { invoke('save_loudness', { id, entry }); },
    rescan: () => invoke('rescan'),
    chooseFolder: () => invoke('choose_folder'),
    windowAction: (action) => { invoke('window_action', { action }); },
    nowPlaying: (np) => { invoke('now_playing', { np }); },
    onTrayCmd: (fn) => { listen('tray-cmd', (e) => fn(e.payload)); },
    onLibrary: (fn) => { listen('library-updated', (e) => fn(e.payload)); },
    onScanStatus: (fn) => { listen('scan-status', (e) => fn(e.payload)); },
  };

  // Closing: save where we were (session.js listens for beforeunload), then exit.
  listen('flush-session', async () => {
    pendingSave = null;
    window.dispatchEvent(new Event('beforeunload'));
    try { await pendingSave; } catch { /* exit anyway */ }
    invoke('exit_app');
  });

  // -webkit-app-region: drag areas move the window, as in Electron.
  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const cs = getComputedStyle(e.target);
    const region = (cs.getPropertyValue('-webkit-app-region') || cs.getPropertyValue('app-region')).trim();
    if (region === 'drag') {
      e.preventDefault();
      appWindow.startDragging();
    }
  });

  // No browser right-click menu, reload, find, print or zoom shortcuts.
  document.addEventListener('contextmenu', (e) => e.preventDefault());
  document.addEventListener('keydown', (e) => {
    const k = e.key;
    const browserKey = ['F3', 'F5', 'F7', 'F12', 'BrowserBack', 'BrowserForward', 'BrowserRefresh'].includes(k) ||
      (e.ctrlKey && k.length === 1) ||
      (e.altKey && (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'Home'));
    if (browserKey) e.preventDefault();
  }, true);
})();
