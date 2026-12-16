// Main process: window, settings, and the music library scanner.
const { app, BrowserWindow, ipcMain, dialog, screen, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const AUDIO_EXT = new Set(['.mp3', '.m4a', '.aac', '.flac', '.wav', '.ogg', '.oga', '.opus', '.webm']);
const IMG_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif']);
const COVER_NAMES = ['cover', 'folder', 'front', 'album', 'albumart', 'artwork'];

let win = null;
let settings = null;
let library = { root: '', albums: [] };
let scanPromise = null;
let rescanQueued = false;
let watcher = null;
let watchTimer = null;
let mm = null; // music-metadata (ESM, loaded lazily)

// Optional separate profile (used for testing without touching real settings).
// Same settings folder whether run from source or as the built .exe
// (the .exe's product name would otherwise give it a different folder).
app.setPath('userData', process.env.SMP_USER_DATA || path.join(app.getPath('appData'), 'simple-music-player'));

const userDir = () => app.getPath('userData');
const settingsFile = () => path.join(userDir(), 'settings.json');
const cacheFile = () => path.join(userDir(), 'tag-cache.json');
const loudFile = () => path.join(userDir(), 'loudness.json');
const CACHE_VERSION = 3; // bump when readTags() reads new fields
const coverDir = () => path.join(userDir(), 'covers');
const sessionFile = () => path.join(userDir(), 'session.json');

function defaults() {
  return {
    musicFolder: app.getPath('music'),
    accent: '#2f8cff',
    shuffle: false,
    repeat: 'off', // off | all | one
    clicker: true,      // legacy on/off, kept in step with clickVolume
    clickVolume: 0.5,   // wheel click sound, 0 (off) .. 1
    crossfade: 4,
    shelfSort: 'album', // Shelf order: 'album' or 'artist'
    closeToTray: false, // closing the window keeps playing from the tray
    soundCheck: true,   // even out loudness between songs       // seconds songs overlap (0 = off); same-album songs play gapless
    volume: 0.8,
    shape: 'tower',
    finish: 'onyx',
    scale: 1, // 1 | 1.25 | 1.5 — whole player is zoomed, so it stays sharp
  };
}

// Window size for each body shape (the body is drawn 6px inside the window).
const SHAPE_SIZES = {
  // window = body + 12px margin; body aspect matches the real players
  tower: [320, 528],
  pocket: [330, 437],
  slim: [250, 571],
  compact: [290, 507],
};
const SCALES = [1, 1.25, 1.5];
const scaleOf = (s) => (SCALES.includes(s) ? s : 1);
function windowSize() {
  const [w, h] = SHAPE_SIZES[settings.shape] || SHAPE_SIZES.tower;
  const k = scaleOf(settings.scale);
  return [Math.round(w * k), Math.round(h * k)];
}

// Resize for a new shape/scale, keeping the bottom-center roughly in place and on screen.
function applyWindowSize() {
  if (!win) return;
  const [w, h] = windowSize();
  const b = win.getBounds();
  const area = screen.getDisplayMatching(b).workArea;
  let x = Math.round(b.x + (b.width - w) / 2);
  let y = b.y + b.height - h;
  x = Math.min(Math.max(x, area.x), area.x + area.width - w);
  y = Math.min(Math.max(y, area.y), area.y + area.height - h);
  win.setResizable(true);
  win.setBounds({ x, y, width: w, height: h });
  win.setResizable(false);
  win.webContents.setZoomFactor(scaleOf(settings.scale));
}

function loadSettings() {
  try {
    settings = { ...defaults(), ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) };
  } catch {
    settings = defaults();
  }
}

function saveSettings() {
  fs.mkdirSync(userDir(), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// ---------- Library scanning ----------

// Every folder (at any depth) that directly contains audio files becomes an album.
async function findAlbumFolders(root) {
  const found = [];
  async function walk(dir, depth) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    const audio = [];
    const images = [];
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name.startsWith('$')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 12) await walk(full, depth + 1);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (AUDIO_EXT.has(ext)) audio.push(full);
        else if (IMG_EXT.has(ext)) images.push(full);
      }
    }
    if (audio.length) found.push({ dir, audio, images });
  }
  await walk(root, 0);
  return found;
}

function loadCache() {
  try { return JSON.parse(fs.readFileSync(cacheFile(), 'utf8')); } catch { return {}; }
}

function saveCache(cache) {
  try { fs.writeFileSync(cacheFile(), JSON.stringify(cache)); } catch { /* ignore */ }
}

// A numeric tag read straight from the file's own tag blocks (TXXX:..., Vorbis
// comments, iTunes ----:com.apple.iTunes:...), for when the common mapping misses it.
function rawTag(meta, name) {
  const want = name.toLowerCase();
  for (const tags of Object.values(meta.native || {})) {
    for (const tag of tags) {
      if (!String(tag.id).toLowerCase().endsWith(want)) continue;
      const v = typeof tag.value === 'object' && tag.value !== null ? tag.value.text ?? tag.value.data : tag.value;
      const n = parseFloat(String(v));
      if (isFinite(n)) return n;
    }
  }
  return null;
}

async function readTags(file, cache) {
  let st;
  try { st = await fsp.stat(file); } catch { return null; }
  const hit = cache.files[file];
  if (hit && hit.m === st.mtimeMs && hit.s === st.size) return hit.t;
  let t = {};
  try {
    const meta = await mm.parseFile(file, { skipCovers: true });
    const c = meta.common;
    t = {
      title: c.title || '',
      artist: c.artist || '',
      albumartist: c.albumartist || '',
      album: c.album || '',
      year: c.year || null,
      track: (c.track && c.track.no) || null,
      disc: (c.disk && c.disk.no) || null,
      genre: (c.genre && c.genre[0]) || '',
      duration: meta.format.duration || 0,
      // ReplayGain (used by Sound Check); songs without it get measured by the player.
      rg: c.replaygain_track_gain ? c.replaygain_track_gain.dB : rawTag(meta, 'replaygain_track_gain'),
      rgPeak: c.replaygain_track_peak ? c.replaygain_track_peak.ratio : rawTag(meta, 'replaygain_track_peak'),
    };
  } catch { /* unreadable tags: fall back to file names */ }
  t.stamp = st.mtimeMs + ':' + st.size; // changes when the file changes
  cache.files[file] = { m: st.mtimeMs, s: st.size, t };
  return t;
}

function hash(s) {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

function pickFolderImage(images) {
  if (!images.length) return null;
  const named = (n) => path.parse(n).name.toLowerCase();
  for (const want of COVER_NAMES) {
    const f = images.find((i) => named(i) === want);
    if (f) return f;
  }
  const loose = images.find((i) => /cover|front|folder|large/.test(named(i)));
  if (loose) return loose;
  return images.find((i) => !/small|back|thumb/.test(named(i))) || images[0];
}

async function findCover(folder, cache) {
  const img = pickFolderImage(folder.images);
  if (img) return img;

  const key = folder.dir;
  const first = folder.audio[0];
  let firstStat;
  try { firstStat = await fsp.stat(first); } catch { return null; }
  const hit = cache.covers[key];
  if (hit && hit.m === firstStat.mtimeMs) {
    if (!hit.f) return null;
    if (fs.existsSync(hit.f)) return hit.f;
  }

  // Look for embedded artwork in the first few tracks.
  let out = null;
  for (const file of folder.audio.slice(0, 3)) {
    try {
      const meta = await mm.parseFile(file, { skipCovers: false, duration: false });
      const pic = mm.selectCover(meta.common.picture);
      if (pic && pic.data) {
        const ext = /png/i.test(pic.format) ? '.png' : '.jpg';
        await fsp.mkdir(coverDir(), { recursive: true });
        out = path.join(coverDir(), hash(key) + ext);
        await fsp.writeFile(out, pic.data);
        break;
      }
    } catch { /* try next */ }
  }
  cache.covers[key] = { m: firstStat.mtimeMs, f: out };
  return out;
}

function mostCommon(values) {
  const counts = new Map();
  let best = '';
  let bestN = 0;
  for (const v of values) {
    if (!v) continue;
    const n = (counts.get(v) || 0) + 1;
    counts.set(v, n);
    if (n > bestN) { bestN = n; best = v; }
  }
  return best;
}

async function pool(items, size, fn) {
  const results = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return results;
}

async function buildAlbum(folder, root, cache) {
  const tags = await pool(folder.audio, 6, (f) => readTags(f, cache));
  const tracks = folder.audio.map((file, i) => {
    const t = tags[i] || {};
    const base = path.parse(file).name;
    const numMatch = base.match(/^(\d{1,3})[\s.\-_]+/);
    return {
      id: hash(file),
      url: pathToFileURL(file).href,
      file: path.basename(file),
      title: t.title || base.replace(/^\d{1,3}[\s.\-_]+/, '') || base,
      artist: t.artist || t.albumartist || '',
      albumartist: t.albumartist || '',
      album: t.album || '',
      track: t.track || (numMatch ? parseInt(numMatch[1], 10) : null),
      disc: t.disc || 1,
      genre: t.genre || '',
      year: t.year || null,
      duration: t.duration || 0,
      rg: typeof t.rg === 'number' && isFinite(t.rg) ? t.rg : null,
      rgPeak: typeof t.rgPeak === 'number' && t.rgPeak > 0 ? t.rgPeak : null,
      stamp: t.stamp || '',
    };
  });
  tracks.sort((a, b) =>
    (a.disc - b.disc) ||
    ((a.track ?? 9999) - (b.track ?? 9999)) ||
    a.file.localeCompare(b.file, undefined, { numeric: true }));

  const parent = path.dirname(folder.dir);
  const parentName = path.resolve(parent) !== path.resolve(root) ? path.basename(parent) : '';
  const artist =
    mostCommon(tracks.map((t) => t.albumartist)) ||
    mostCommon(tracks.map((t) => t.artist)) ||
    parentName || 'Unknown Artist';
  for (const t of tracks) if (!t.artist) t.artist = artist;

  const cover = await findCover(folder, cache);
  return {
    id: hash(folder.dir),
    dir: folder.dir,
    name: mostCommon(tracks.map((t) => t.album)) || path.basename(folder.dir),
    artist,
    year: mostCommon(tracks.map((t) => t.year)) || null,
    genre: mostCommon(tracks.map((t) => t.genre)) || '',
    cover: cover ? pathToFileURL(cover).href : null,
    tracks: tracks.map(({ albumartist, file, ...rest }) => rest),
  };
}

async function doScan() {
  if (!mm) mm = await import('music-metadata');
  const root = settings.musicFolder;
  send('scan-status', { scanning: true, root });
  const cache = loadCache();
  if (cache.v !== CACHE_VERSION) cache.files = {}; // re-read tags once after an update
  cache.v = CACHE_VERSION;
  cache.files = cache.files || {};
  cache.covers = cache.covers || {};

  let albums = [];
  if (root && fs.existsSync(root)) {
    const folders = await findAlbumFolders(root);
    let done = 0;
    albums = await pool(folders, 3, async (f) => {
      const a = await buildAlbum(f, root, cache);
      done++;
      if (done % 5 === 0) send('scan-status', { scanning: true, root, done, total: folders.length });
      return a;
    });
  }
  saveCache(cache);
  library = { root, albums, missing: !root || !fs.existsSync(root) };
  send('scan-status', { scanning: false, root });
  send('library-updated', library);
  return library;
}

function scan() {
  if (scanPromise) { rescanQueued = true; return scanPromise; }
  scanPromise = doScan().finally(() => {
    scanPromise = null;
    if (rescanQueued) { rescanQueued = false; scan(); }
  });
  return scanPromise;
}

// Re-scan automatically when files in the music folder change.
function watchFolder() {
  if (watcher) { watcher.close(); watcher = null; }
  const root = settings.musicFolder;
  if (!root || !fs.existsSync(root)) return;
  try {
    watcher = fs.watch(root, { recursive: true }, (_evt, name) => {
      if (name) {
        const ext = path.extname(String(name)).toLowerCase();
        // Directory changes have no extension; ignore unrelated files.
        if (ext && !AUDIO_EXT.has(ext) && !IMG_EXT.has(ext)) return;
      }
      clearTimeout(watchTimer);
      watchTimer = setTimeout(scan, 2000);
    });
    watcher.on('error', () => {});
  } catch { /* watching is best-effort */ }
}

// ---------- Window & IPC ----------

function createWindow() {
  const [width, height] = windowSize();
  // Reopen where it was last closed, if that spot is still on a screen.
  const pos = settings.windowPos;
  const onScreen = pos && screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return pos.x >= a.x - 40 && pos.y >= a.y - 40 && pos.x + width <= a.x + a.width + 40 && pos.y + 60 <= a.y + a.height;
  });
  win = new BrowserWindow({
    width,
    height,
    ...(onScreen ? { x: pos.x, y: pos.y } : {}),
    icon: ICON,
    resizable: false,
    maximizable: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    title: 'Simple Music Player',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false, // keep crossfades smooth while minimized
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('close', (e) => {
    const b = win.getBounds();
    settings.windowPos = { x: b.x, y: b.y };
    saveSettings();
    if (settings.closeToTray && !quitting) {
      e.preventDefault(); // keep running (and playing) in the tray
      win.hide();
    }
  });
  win.webContents.on('did-finish-load', () => {
    win.webContents.setZoomFactor(scaleOf(settings.scale));
    win.webContents.setVisualZoomLevelLimits(1, 1); // no accidental pinch-zoom
  });
  // Block Ctrl +/-/0 zoom; size is chosen in Settings.
  win.webContents.on('before-input-event', (e, input) => {
    if (input.control && ['+', '-', '=', '0'].includes(input.key)) e.preventDefault();
  });
}

ipcMain.handle('get-settings', () => settings);

// Last session (screen, queue, position). Saved often and synchronously on close.
ipcMain.handle('get-session', () => {
  try { return JSON.parse(fs.readFileSync(sessionFile(), 'utf8')); } catch { return null; }
});
function writeSession(data) {
  try { fs.writeFileSync(sessionFile(), JSON.stringify(data)); } catch { /* ignore */ }
}
ipcMain.on('save-session', (_e, data) => writeSession(data));

// Measured loudness of songs without ReplayGain tags (Sound Check).
let loudness = null;
let loudTimer = null;
function loadLoudness() {
  if (!loudness) {
    try { loudness = JSON.parse(fs.readFileSync(loudFile(), 'utf8')); } catch { loudness = {}; }
  }
  return loudness;
}
ipcMain.handle('get-loudness', () => loadLoudness());
ipcMain.on('save-loudness', (_e, id, entry) => {
  loadLoudness()[id] = entry;
  clearTimeout(loudTimer);
  loudTimer = setTimeout(() => {
    try { fs.writeFileSync(loudFile(), JSON.stringify(loudness)); } catch { /* ignore */ }
  }, 2000);
});
ipcMain.on('save-session-sync', (e, data) => { writeSession(data); e.returnValue = true; });

ipcMain.handle('set-settings', (_e, partial) => {
  const folderChanged = partial.musicFolder && partial.musicFolder !== settings.musicFolder;
  const sizeChanged = (partial.shape && partial.shape !== settings.shape) ||
    (partial.scale && partial.scale !== settings.scale);
  settings = { ...settings, ...partial };
  saveSettings();
  if (sizeChanged) applyWindowSize();
  if ('closeToTray' in partial) updateTray();
  if (folderChanged) { watchFolder(); scan(); }
  return settings;
});

ipcMain.handle('get-library', async () => (library.root ? library : scan()));
ipcMain.handle('rescan', () => scan());

ipcMain.handle('choose-folder', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose your music folder',
    defaultPath: settings.musicFolder,
    properties: ['openDirectory'],
  });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
});

ipcMain.on('window', (_e, action) => {
  if (!win) return;
  if (action === 'minimize') win.minimize();
  if (action === 'close') win.close();
});

// ---------- Tray ----------
let tray = null;
let quitting = false;
let nowPlaying = { title: '', artist: '', playing: false, hasQueue: false };
const ICON = path.join(__dirname, 'assets', 'icon.png');

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function quitApp() {
  quitting = true;
  app.quit();
}

function trayCmd(cmd) {
  if (win) win.webContents.send('tray-cmd', cmd);
}

function updateTray() {
  if (!settings.closeToTray) {
    if (tray) { tray.destroy(); tray = null; }
    return;
  }
  if (!tray) {
    tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 32, height: 32, quality: 'best' }));
    tray.on('click', () => (win && win.isVisible() && win.isFocused() ? win.hide() : showWindow()));
  }
  const np = nowPlaying;
  tray.setToolTip(np.title ? `${np.title}${np.artist ? ' - ' + np.artist : ''}`.slice(0, 127) : 'Simple Music Player');
  tray.setContextMenu(Menu.buildFromTemplate([
    ...(np.title ? [{ label: np.title.slice(0, 60), enabled: false }] : []),
    ...(np.title ? [{ type: 'separator' }] : []),
    { label: np.playing ? 'Pause' : 'Play', click: () => trayCmd('playpause') },
    { label: 'Next', enabled: np.hasQueue, click: () => trayCmd('next') },
    { label: 'Previous', enabled: np.hasQueue, click: () => trayCmd('prev') },
    { type: 'separator' },
    { label: 'Show Player', click: showWindow },
    { label: 'Quit', click: quitApp },
  ]));
}

ipcMain.on('now-playing', (_e, np) => {
  nowPlaying = { ...nowPlaying, ...np };
  updateTray();
});

// One player at a time: opening it again brings back the running one (e.g. from the tray).
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', showWindow);
app.on('before-quit', () => { quitting = true; });

app.whenReady().then(() => {
  loadSettings();
  createWindow();
  updateTray();
  watchFolder();
  scan();
});

app.on('window-all-closed', () => app.quit());
