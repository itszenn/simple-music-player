/* Simple Music Player — renderer */
'use strict';

const bridge = window.api;
const $ = (s) => document.querySelector(s);
const viewEl = $('#view');
let pageEl = null; // the page (screen content) currently shown inside #view
// Two players: the active one (`audio`, which every control talks to) and a spare
// that preloads the next song or fades the previous one out during a crossfade.
const players = [new Audio(), new Audio()];
players.forEach((p) => {
  p.preload = 'auto';
  if (bridge.mediaCors) p.crossOrigin = 'anonymous'; // Tauri: lets Web Audio read the songs
});
let audio = players[0];
let masterVol = 0.8; // the user's volume; element volumes are this x the fade curve
// Listen on both players but only react to the active one.
function onAudio(type, fn) {
  players.forEach((p) => p.addEventListener(type, (e) => { if (e.target === audio) fn(e); }));
}

const PRESETS = [
  ['Blue', '#2f8cff'], ['Red', '#ff3b3b'], ['Orange', '#ff8a1f'], ['Yellow', '#ffd60a'],
  ['Green', '#34c759'], ['Mint', '#3ee6c1'], ['Teal', '#21b8d4'], ['Purple', '#9b5cff'],
  ['Pink', '#ff4fa3'], ['Silver', '#c7c7cc'],
];

const ICON = {
  play: '<svg viewBox="0 0 10 10"><path d="M1 0l9 5-9 5z"/></svg>',
  pause: '<svg viewBox="0 0 10 10"><rect x="1" y="0" width="3" height="10"/><rect x="6" y="0" width="3" height="10"/></svg>',
  shuffle: '<svg viewBox="0 0 10 10"><path d="M0 2h2l5 6h2V7l1 1.5L9 10V9H6.5l-5-6H0zM0 8h1.5l1.6-1.9.7.8L2 9H0zM6.5 1H9V0l1 1.5L9 3V2H7L5.6 3.7l-.7-.8z"/></svg>',
  repeat: '<svg viewBox="0 0 10 10"><path d="M1 4V3a1 1 0 0 1 1-1h6V0.5L10 2.5 8 4.5V3H2v1zM9 6v1a1 1 0 0 1-1 1H2v1.5L0 7.5l2-2V7h6V6z"/></svg>',
  note: '<svg viewBox="0 0 24 24"><path d="M9 3v11.5A3.5 3.5 0 1 0 11 18V8h8V3z"/></svg>',
  spkLo: '<svg viewBox="0 0 12 12"><path d="M1 4h2l3-3v10L3 8H1z"/></svg>',
  spkHi: '<svg viewBox="0 0 12 12"><path d="M0 4h2l3-3v10L2 8H0zM7 3.5a3.5 3.5 0 0 1 0 5l-.7-.7a2.5 2.5 0 0 0 0-3.6zM8.8 1.7a6 6 0 0 1 0 8.6l-.7-.7a5 5 0 0 0 0-7.2z"/></svg>',
};

let settings = {};
let lib = { albums: [], tracks: [], artists: [] };
let scanning = { scanning: true };
let stack = [];

// Playback state
let queue = [];      // tracks
let order = [];      // indices into queue
let pos = -1;        // position in order
let errorStreak = 0;

// ---------- Helpers ----------

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function fmt(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function shuffleArr(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });

function artImg(url, cls) {
  if (url) {
    const img = el('img', cls);
    img.src = url;
    img.draggable = false;
    img.onerror = () => img.replaceWith(placeholder(cls));
    return img;
  }
  return placeholder(cls);
}

function placeholder(cls) {
  const d = el('div', (cls || '') + ' ph');
  d.innerHTML = ICON.note;
  return d;
}

// ---------- Accent color ----------

function applyAccent(hex) {
  document.documentElement.style.setProperty('--accent', hex);
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  document.documentElement.style.setProperty('--accent-text', lum > 0.68 ? '#111' : '#fff');
}

// 'match' means: use the current finish's own highlight color.
function accentHex(finishId = settings.finish) {
  return settings.accent === 'match' ? findFinish(finishId).accent : settings.accent;
}

// Apply skin + highlight; finishId lets the Finish menu preview without saving.
function refreshLook(finishId = settings.finish) {
  applySkin(settings.shape, finishId);
  applyAccent(accentHex(finishId));
}

function setSetting(partial) {
  Object.assign(settings, partial);
  bridge.setSettings(partial);
}

// ---------- Click sound ----------

let actx = null;
let clickBuf = null;
// Click sound volume 0..1 (older settings only had clicker on/off).
function clickVolume() {
  if (typeof settings.clickVolume === 'number') return settings.clickVolume;
  return settings.clicker === false ? 0 : 0.5;
}

function tick() {
  const vol = clickVolume();
  if (!vol) return;
  try {
    if (!actx) {
      actx = new AudioContext();
      const len = Math.floor(actx.sampleRate * 0.006);
      clickBuf = actx.createBuffer(1, len, actx.sampleRate);
      const d = clickBuf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3);
    }
    const src = actx.createBufferSource();
    const g = actx.createGain();
    g.gain.value = 0.7 * vol; // 50% = the original click loudness
    src.buffer = clickBuf;
    src.connect(g).connect(actx.destination);
    src.start();
  } catch { /* no audio context */ }
}

// ---------- Library ----------

function setLibrary(data) {
  const albums = (data.albums || []).slice().sort((a, b) => byName(a.name, b.name));
  const tracks = [];
  const artistMap = new Map();
  for (const a of albums) {
    for (const t of a.tracks) {
      t.albumRef = a;
      t.cover = t.cover || a.cover; // songs in a mix bring their own art
      if (!t.album) t.album = a.name;
      tracks.push(t);
    }
    if (!artistMap.has(a.artist)) artistMap.set(a.artist, []);
    artistMap.get(a.artist).push(a);
  }
  tracks.sort((a, b) => byName(a.title, b.title));
  const artists = [...artistMap.entries()]
    .map(([name, albs]) => ({ name, albums: albs.sort((x, y) => (x.year || 0) - (y.year || 0) || byName(x.name, y.name)) }))
    .sort((a, b) => byName(a.name, b.name));
  lib = { albums, tracks, artists, root: data.root, missing: data.missing };
  scanning = { scanning: false };
  render();
}

// ---------- Views ----------

function listView(title, getItems, opts = {}) {
  return {
    type: 'list', title, getItems, sel: 0, top: 0,
    rowH: opts.thumbs ? 46 : opts.tall ? 36 : 23,
    split: !!opts.split, empty: opts.empty, onLeave: opts.onLeave,
  };
}

function push(v) { stack.push(v); render(1); }
function current() { return stack[stack.length - 1]; }
function back() {
  const cur = current();
  if (cur && cur.onBack && cur.onBack()) { tick(); return; }
  if (stack.length > 1) {
    const v = stack.pop();
    if (v.onLeave) v.onLeave();
    render(-1);
    tick();
  }
}

function hasQueue() { return pos >= 0 && queue.length > 0; }
function nowTrack() { return hasQueue() ? queue[order[pos]] : null; }

function emptyMsg() {
  if (scanning.scanning) return ['Scanning Library…', scanning.total ? `${scanning.done || 0} of ${scanning.total} folders` : 'Looking for music'];
  if (lib.missing) return ['Music folder not found', 'Choose one in Settings › Music Folder'];
  return ['No music found', 'Add folders of songs to your music folder'];
}

function mainMenu() {
  return listView('Music', () => {
    const items = [
      { label: 'Music', go: musicMenu },
      { label: 'Shuffle Songs', act: () => { if (lib.tracks.length) playList(lib.tracks, null, true); } },
      { label: 'Settings', go: settingsMenu },
    ];
    if (hasQueue()) items.push({ label: 'Now Playing', go: nowPlayingView });
    return items;
  }, { split: true });
}

function musicMenu() {
  return listView('Music', () => [
    { label: 'Shelf', go: shelfView },
    { label: 'Albums', right: String(lib.albums.length || ''), go: albumsView },
    { label: 'Artists', right: String(lib.artists.length || ''), go: artistsView },
    { label: 'Songs', right: String(lib.tracks.length || ''), go: songsView },
    { label: 'Genres', go: genresView },
  ]);
}

function albumItem(a) {
  return { label: a.name, sub: a.artist + (a.year ? ` · ${a.year}` : ''), thumb: a.cover || '', go: () => albumView(a) };
}

function albumsView() {
  return listView('Albums', () => lib.albums.map(albumItem), { thumbs: true, empty: emptyMsg });
}

function albumView(a) {
  return listView(a.name, () => {
    const items = [{ label: 'Shuffle', sub: `${a.tracks.length} songs`, act: () => playList(a.tracks, null, true) }];
    a.tracks.forEach((t, i) => items.push({
      label: t.title, track: t,
      sub: a.mix ? t.artist : undefined, // a mix's songs each have their own artist
      right: t.duration ? fmt(t.duration) : '',
      act: () => playList(a.tracks, i, false, true),
    }));
    return items;
  }, { tall: !!a.mix });
}

function artistsView() {
  return listView('Artists', () => lib.artists.map((ar) => ({
    label: ar.name,
    right: String(ar.albums.length),
    go: () => artistView(ar),
  })), { empty: emptyMsg });
}

function artistView(ar) {
  return listView(ar.name, () => {
    const all = ar.albums.flatMap((a) => a.tracks);
    return [
      { label: 'All Songs', sub: `${all.length} songs`, thumb: ar.albums[0].cover || '', act: () => playList(all, 0, settings.shuffle, true) },
      ...ar.albums.map(albumItem),
    ];
  }, { thumbs: true });
}

function songsView() {
  return listView('Songs', () => lib.tracks.map((t, i) => ({
    label: t.title, sub: t.artist, track: t,
    act: () => playList(lib.tracks, i, false, true),
  })), { empty: emptyMsg });
}

function genresView() {
  return listView('Genres', () => {
    const m = new Map();
    for (const t of lib.tracks) {
      const g = t.genre || t.albumRef.genre || 'Unknown';
      if (!m.has(g)) m.set(g, []);
      m.get(g).push(t);
    }
    return [...m.entries()].sort((a, b) => byName(a[0], b[0])).map(([g, ts]) => ({
      label: g, right: String(ts.length),
      go: () => listView(g, () => ts.map((t, i) => ({ label: t.title, sub: t.artist, track: t, act: () => playList(ts, i, false, true) }))),
    }));
  }, { empty: emptyMsg });
}

function settingsMenu() {
  return listView('Settings', () => [
    { label: 'Skin', right: findFinish(settings.finish).name, go: skinMenu },
    { label: 'Size', right: Math.round((settings.scale || 1) * 100) + '%', act: cycleSize },
    { label: 'Highlight Color', swatch: accentHex(), go: colorMenu },
    { label: 'Shuffle', right: settings.shuffle ? 'Songs' : 'Off', act: toggleShuffle },
    { label: 'Repeat', right: { off: 'Off', one: 'One', all: 'All' }[settings.repeat], act: cycleRepeat },
    { label: 'Sound Check', right: settings.soundCheck ? 'On' : 'Off', act: toggleSoundCheck },
    { label: 'Shelf Order', right: settings.shelfSort === 'artist' ? 'Artist' : 'Album', act: () => { setSetting({ shelfSort: settings.shelfSort === 'artist' ? 'album' : 'artist' }); render(); } },
    { label: 'Close to Tray', right: settings.closeToTray ? 'On' : 'Off', act: () => { setSetting({ closeToTray: !settings.closeToTray }); render(); } },
    { label: 'Crossfade', right: crossfadeSecs() ? crossfadeSecs() + ' s' : 'Off', go: crossfadeView },
    { label: 'Clicker', right: clickVolume() ? Math.round(clickVolume() * 100) + '%' : 'Off', go: clickerView },
    { label: 'Music Folder', sub: settings.musicFolder, act: chooseFolder },
    { label: 'Rescan Library', right: scanning.scanning ? 'Scanning…' : '', act: () => bridge.rescan() },
    { label: 'About', go: aboutView },
  ]);
}

// Settings › Clicker: turn the wheel to set the click volume (each step plays a click).
function clickerView() {
  const v = { type: 'level', title: 'Clicker' };
  v.render = () => {
    pageEl.innerHTML = '';
    const pct = Math.round(clickVolume() * 100);
    const box = el('div', 'level');
    const vol = el('div', 'vol');
    const lo = el('span'); lo.innerHTML = ICON.spkLo;
    const hi = el('span'); hi.innerHTML = ICON.spkHi;
    const bar = el('div', 'bar');
    const fill = el('div', 'fill');
    fill.style.width = pct + '%';
    bar.append(fill);
    // Click the bar to jump to a level.
    bar.addEventListener('click', (e) => {
      const r = bar.getBoundingClientRect();
      setClickVolume((e.clientX - r.left) / r.width);
    });
    vol.append(lo, bar, hi);
    box.append(
      el('div', 'lv-title', 'Click Volume'),
      vol,
      el('div', 'lv-value', pct ? pct + '%' : 'Off'),
      el('div', 'lv-hint', 'Turn the wheel to adjust'),
    );
    pageEl.append(box);
  };
  v.onTurn = (dir) => setClickVolume(clickVolume() + dir * VOL_STEP); // same steps as music volume
  v.onSelect = () => back();
  return v;
}

// Settings › Crossfade: how many seconds songs overlap (0 = off).
const CF_MAX = 12;
function crossfadeView() {
  const v = { type: 'level', title: 'Crossfade' };
  v.render = () => {
    pageEl.innerHTML = '';
    const s = crossfadeSecs();
    const box = el('div', 'level');
    const vol = el('div', 'vol');
    const bar = el('div', 'bar');
    const fill = el('div', 'fill');
    fill.style.width = (s / CF_MAX) * 100 + '%';
    bar.append(fill);
    bar.addEventListener('click', (e) => {
      const r = bar.getBoundingClientRect();
      setCrossfade(((e.clientX - r.left) / r.width) * CF_MAX);
    });
    vol.append(el('span', 'lv-end', '0'), bar, el('span', 'lv-end', CF_MAX + ''));
    box.append(
      el('div', 'lv-title', 'Crossfade'),
      vol,
      el('div', 'lv-value', s ? s + (s === 1 ? ' second' : ' seconds') : 'Off'),
      el('div', 'lv-hint', 'Songs from the same album play gapless'),
    );
    pageEl.append(box);
  };
  v.onTurn = (dir) => setCrossfade(crossfadeSecs() + dir);
  v.onSelect = () => back();
  return v;
}

function setCrossfade(x) {
  const s = Math.min(CF_MAX, Math.max(0, Math.round(x)));
  if (s === crossfadeSecs()) return;
  setSetting({ crossfade: s });
  render();
}

function setClickVolume(x) {
  const vol = snapVolume(x);
  if (vol === clickVolume()) return;
  setSetting({ clickVolume: vol, clicker: vol > 0 });
  render();
  tick(); // preview at the new level
}

function cycleSize() {
  const sizes = [1, 1.25, 1.5];
  const i = sizes.indexOf(settings.scale || 1);
  setSetting({ scale: sizes[(i + 1) % sizes.length] });
}

function skinMenu() {
  return listView('Skin', () => [
    { label: 'Shape', right: findShape(settings.shape).name, go: shapeMenu },
    { label: 'Finish', right: findFinish(settings.finish).name, go: finishMenu },
  ]);
}

function shapeMenu() {
  const v = listView('Shape', () => SHAPES.map((s) => ({
    label: s.name, sub: s.desc, check: settings.shape === s.id,
    act: () => { setSetting({ shape: s.id }); refreshLook(); },
  })), { tall: true });
  v.sel = Math.max(0, SHAPES.findIndex((s) => s.id === settings.shape));
  return v;
}

function finishMenu() {
  // Turning the wheel previews each finish; select saves it, MENU reverts.
  const v = listView('Finish', () => FINISHES.map((f) => ({
    label: f.name, swatch: f.base, check: settings.finish === f.id,
    preview: () => refreshLook(f.id),
    act: () => { setSetting({ finish: f.id }); refreshLook(); },
  })), { onLeave: () => refreshLook() });
  v.sel = Math.max(0, FINISHES.findIndex((f) => f.id === settings.finish));
  return v;
}

function colorMenu() {
  const isPreset = (hex) => PRESETS.some((p) => p[1] === hex.toLowerCase());
  return listView('Highlight Color', () => [
    {
      label: 'Match Finish', swatch: findFinish(settings.finish).accent, check: settings.accent === 'match',
      act: () => { setSetting({ accent: 'match' }); refreshLook(); },
    },
    ...PRESETS.map(([name, hex]) => ({
      label: name, swatch: hex, check: settings.accent.toLowerCase() === hex,
      act: () => { applyAccent(hex); setSetting({ accent: hex }); },
    })),
    {
      label: 'Custom…', swatch: settings.accent === 'match' || isPreset(settings.accent) ? null : settings.accent,
      act: () => { const cp = $('#colorpick'); cp.value = accentHex(); cp.click(); },
    },
  ]);
}

function aboutView() {
  return listView('About', () => [
    { label: 'Albums', right: String(lib.albums.length) },
    { label: 'Artists', right: String(lib.artists.length) },
    { label: 'Songs', right: String(lib.tracks.length) },
    { label: 'Folder', sub: lib.root || settings.musicFolder },
    { label: 'Version', right: '1.0' },
  ]);
}

function nowPlayingView() {
  return { type: 'np', title: 'Now Playing', mode: 'progress' };
}

async function chooseFolder() {
  const dir = await bridge.chooseFolder();
  if (dir) setSetting({ musicFolder: dir });
  render();
}

// ---------- Rendering ----------

let sideTimer = null;

function renderStatus(v) {
  $('#st-title').textContent = v.title;
  $('#st-left').innerHTML = hasQueue() ? (audio.paused ? ICON.pause : ICON.play) : '';
  $('#st-right').innerHTML = (settings.shuffle ? ICON.shuffle : '') + (settings.repeat !== 'off' ? ICON.repeat : '');
}

// nav: 1 = went deeper (slide left), -1 = went back (slide right), 0 = redraw in place.
function render(nav = 0) {
  const v = current();
  if (!v) return;
  renderStatus(v);
  clearInterval(sideTimer);
  if (nav || !pageEl) {
    const old = pageEl;
    pageEl = el('div', 'page');
    viewEl.append(pageEl);
    if (old) slidePages(old, pageEl, nav);
  } else if (!v.render) {
    pageEl.innerHTML = '';
  }
  if (v.render) return v.render(); // custom views manage their own DOM inside pageEl
  if (v.type === 'np') return renderNowPlaying(v);

  let container;
  if (v.split) {
    const split = el('div', 'split');
    container = el('div', 'list');
    const side = el('div', 'side');
    split.append(container, side);
    pageEl.append(split);
    renderSide(side);
  } else {
    container = el('div', 'list');
    pageEl.append(container);
  }
  renderList(v, container);
}

function slidePages(old, neu, nav) {
  // Drop any page still mid-animation from fast navigation.
  viewEl.querySelectorAll('.page').forEach((p) => { if (p !== old && p !== neu) p.remove(); });
  const fwd = nav > 0;
  old.classList.remove('in-fwd', 'in-back');
  old.classList.add(fwd ? 'out-fwd' : 'out-back');
  neu.classList.add(fwd ? 'in-fwd' : 'in-back');
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    old.remove();
    neu.classList.remove('in-fwd', 'in-back');
  };
  old.addEventListener('animationend', done, { once: true });
  setTimeout(done, 450);
}

function renderSide(side) {
  const pick = () => {
    const t = nowTrack();
    if (t && t.cover) return t.cover;
    const withArt = lib.albums.filter((a) => a.cover);
    return withArt.length ? withArt[Math.floor(Math.random() * withArt.length)].cover : null;
  };
  side.append(artImg(pick()));
  if (!nowTrack() || !nowTrack().cover) {
    sideTimer = setInterval(() => {
      const url = pick();
      if (!url) return;
      const img = artImg(url);
      img.style.opacity = 0;
      side.append(img);
      requestAnimationFrame(() => { img.style.opacity = 1; });
      setTimeout(() => { while (side.children.length > 1) side.firstChild.remove(); }, 900);
    }, 7000);
  }
}

function renderList(v, container) {
  const items = v.getItems();
  v.items = items;
  const h = container.clientHeight || pageEl.clientHeight;
  const vis = Math.max(1, Math.floor(h / v.rowH));

  if (!items.length && v.empty) {
    const [a, b] = v.empty();
    const m = el('div', 'message');
    m.append(el('b', null, a), el('div', null, b));
    container.append(m);
    return;
  }

  v.sel = Math.min(Math.max(0, v.sel), Math.max(0, items.length - 1));
  if (v.sel < v.top) v.top = v.sel;
  if (v.sel >= v.top + vis) v.top = v.sel - vis + 1;
  v.top = Math.max(0, Math.min(v.top, Math.max(0, items.length - vis)));

  const playing = nowTrack();
  const rowH = h / vis;

  // Highlight bar sits behind the rows and glides to the selected row.
  const hl = el('div', 'hl');
  hl.style.height = rowH + 'px';
  const hlY = (v.sel - v.top) * rowH;
  if (items.length && v.hlPage === pageEl && v.hlY != null && v.hlY !== hlY) {
    hl.style.transform = `translateY(${v.hlY}px)`;
    container.append(hl);
    void hl.offsetWidth; // start the transition from the old spot
    hl.classList.add('glide');
  } else if (items.length) {
    container.append(hl);
  }
  hl.style.transform = `translateY(${hlY}px)`;
  v.hlY = hlY;
  v.hlPage = pageEl;
  for (let i = v.top; i < Math.min(items.length, v.top + vis); i++) {
    const it = items[i];
    const row = el('div', 'row');
    row.style.height = rowH + 'px';
    if (i === v.sel) row.classList.add('sel');
    if (it.track && playing && it.track.id === playing.id) row.classList.add('playing');
    if (!it.go && !it.act) row.classList.add('dim');
    if (it.thumb !== undefined) row.append(artImg(it.thumb, 'thumb'));
    if (it.swatch !== undefined && it.swatch !== null) {
      const sw = el('span', 'swatch');
      sw.style.background = it.swatch;
      row.append(sw);
    } else if (it.swatch === null) {
      row.append(el('span', 'swatch'));
    }
    const txt = el('div', 'txt');
    txt.append(el('div', 'l1', it.label));
    if (it.sub && v.rowH > 30) txt.append(el('div', 'l2', it.sub));
    row.append(txt);
    if (it.right) row.append(el('span', 'right', it.right));
    if (it.check) row.append(el('span', 'check', '✓'));
    if (it.go) row.append(el('span', 'arrow', '›'));
    row.addEventListener('click', () => { v.sel = i; activate(); });
    container.append(row);
  }

  if (items.length > vis) {
    container.classList.add('has-bar');
    hl.style.right = '7px';
    const bar = el('div', 'scrollbar');
    const knob = el('div', 'knob');
    const total = container.clientHeight;
    const kh = Math.max(14, total * (vis / items.length));
    knob.style.height = kh + 'px';
    knob.style.top = ((total - kh) * (v.top / (items.length - vis))) + 'px';
    bar.append(knob);
    container.append(bar);
  }
}

function renderNowPlaying(v) {
  const t = nowTrack();
  if (!t) {
    const m = el('div', 'message');
    m.append(el('b', null, 'Nothing playing'));
    pageEl.append(m);
    return;
  }
  const np = el('div', 'np');
  np.append(el('div', 'np-count', `${pos + 1} of ${order.length}`));

  const main = el('div', 'np-main');
  main.append(artImg(t.cover, 'np-art'));
  const info = el('div', 'np-info');
  const title = el('div', 'np-title');
  const span = el('span', null, t.title);
  title.append(span);
  info.append(title, el('div', 'np-artist', t.artist), el('div', 'np-album', t.album));
  main.append(info);
  np.append(main);

  const barWrap = el('div', 'np-bar');
  np.append(barWrap);
  pageEl.append(np);
  v.barWrap = barWrap;

  // Scrolling title when it doesn't fit.
  requestAnimationFrame(() => {
    if (span.offsetWidth > title.clientWidth) {
      title.classList.add('marquee');
      span.textContent = t.title + '     ' + t.title;
      span.style.setProperty('--dur', Math.max(6, t.title.length / 3) + 's');
    }
  });
  updateBar();
}

function updateBar() {
  const v = current();
  if (!v || v.type !== 'np' || !v.barWrap) return;
  const w = v.barWrap;
  w.innerHTML = '';
  if (v.mode === 'volume') {
    const vol = el('div', 'vol');
    const lo = el('span'); lo.innerHTML = ICON.spkLo;
    const hi = el('span'); hi.innerHTML = ICON.spkHi;
    const bar = el('div', 'bar');
    const fill = el('div', 'fill');
    fill.style.width = (masterVol * 100) + '%';
    bar.append(fill);
    vol.append(lo, bar, hi);
    w.append(vol);
    const times = el('div', 'times');
    times.append(el('span', null, 'Volume'), el('span', null, Math.round(masterVol * 100) + '%'));
    w.append(times);
    return;
  }
  const dur = audio.duration || nowTrack()?.duration || 0;
  const cur = audio.currentTime || 0;
  const pct = dur ? Math.min(100, (cur / dur) * 100) : 0;
  const bar = el('div', 'bar');
  const fill = el('div', 'fill');
  fill.style.width = pct + '%';
  bar.append(fill);
  if (v.mode === 'scrub') {
    fill.style.opacity = 0.35;
    const d = el('div', 'diamond');
    d.style.left = pct + '%';
    bar.append(d);
  }
  bar.addEventListener('click', (e) => {
    const r = bar.getBoundingClientRect();
    if (dur) audio.currentTime = ((e.clientX - r.left) / r.width) * dur;
  });
  const times = el('div', 'times');
  times.append(el('span', null, fmt(cur)), el('span', null, '-' + fmt(dur - cur)));
  w.append(bar, times);
}

// ---------- Playback ----------

function playList(tracks, startIdx, shuffle, openNP = true) {
  if (!tracks.length) return;
  queue = tracks.slice();
  if (shuffle !== settings.shuffle && shuffle === true) setSetting({ shuffle: true });
  pos = buildOrder(startIdx, shuffle || settings.shuffle);
  loadAndPlay();
  if (openNP) {
    if (current().type === 'np') render();
    else push(nowPlayingView());
  }
}

// Builds the play order and returns the position of startIdx within it.
// With shuffle and no startIdx (the Shuffle buttons), any song can come first.
function buildOrder(startIdx, shuffle) {
  const idx = queue.map((_, i) => i);
  if (!shuffle) { order = idx; return startIdx || 0; }
  order = startIdx == null ? shuffleArr(idx) : [startIdx, ...shuffleArr(idx.filter((i) => i !== startIdx))];
  return 0;
}

// ---------- Crossfade / gapless ----------
const SKIP_FADE = 0.3;  // short fade when skipping by hand, so songs never cut with a click
let fade = null;        // { from, to, start, dur, timer }

const crossfadeSecs = () => settings.crossfade ?? 4;
const sparePlayer = () => (audio === players[0] ? players[1] : players[0]);

// Where playback goes when the current song ends by itself (null = it stops / repeats / reshuffles).
function upcomingPos() {
  if (!hasQueue() || settings.repeat === 'one') return null;
  if (pos < order.length - 1) return pos + 1;
  if (settings.repeat === 'all' && !settings.shuffle) return 0;
  return null;
}

// Next song on the same album: play it gapless (live albums, DJ mixes) instead of overlapping.
function isGapless(a, b) {
  const al = a && a.albumRef;
  // Mixes (songs from many albums in one folder) crossfade like any other change of album.
  return !!al && !al.mix && al === b.albumRef && al.tracks.indexOf(b) === al.tracks.indexOf(a) + 1;
}

// Load the upcoming song into the spare player so it starts instantly.
function prepareNext() {
  if (fade) return;
  const up = upcomingPos();
  const p = sparePlayer();
  if (up == null) return;
  const t = queue[order[up]];
  if (p._url !== t.url) { p.src = t.url; p._url = t.url; }
}

function startTrack(fadeSecs = 0) {
  const t = nowTrack();
  if (!t) return;
  const old = audio;
  const wasPlaying = !old.paused && !old.ended;
  finishFade();
  const p = sparePlayer();
  if (p._url !== t.url) { p.src = t.url; p._url = t.url; } else p.currentTime = 0;
  audio = p;
  if (wasPlaying && fadeSecs > 0) {
    p.volume = 0;
    fade = { from: old, to: p, start: performance.now(), dur: fadeSecs * 1000 };
    fade.timer = setInterval(stepFade, 30);
  } else {
    old.pause();
    p.volume = masterVol;
  }
  scApply(p, t); // soundcheck.js
  p.play().catch(() => {});
  updateMediaSession(t);
  render();
  if (!fade) prepareNext();
  scPrioritize();
}

function stepFade() {
  if (!fade) return;
  const k = Math.min(1, (performance.now() - fade.start) / fade.dur);
  // Equal-power curve: loudness stays even through the overlap.
  fade.to.volume = masterVol * Math.sin(k * Math.PI / 2);
  fade.from.volume = masterVol * Math.cos(k * Math.PI / 2);
  if (k >= 1) { finishFade(); prepareNext(); }
}

function finishFade() {
  if (!fade) return;
  clearInterval(fade.timer);
  fade.from.pause();
  fade.to.volume = masterVol;
  fade = null;
}

// Called as the song plays: start overlapping the next one in time.
function checkCrossfade() {
  const cf = crossfadeSecs();
  if (!cf || fade || audio.paused) return;
  const up = upcomingPos();
  if (up == null) return;
  const dur = audio.duration;
  if (!dur || !isFinite(dur) || dur < cf * 2 + 1) return; // very short songs just play through
  if (dur - audio.currentTime > cf) return;
  const cur = nowTrack(), nxt = queue[order[up]];
  if (isGapless(cur, nxt)) return; // let it end; the next song is preloaded
  pos = up;
  startTrack(cf);
}

function loadAndPlay() {
  startTrack(SKIP_FADE);
}

function playPause() {
  if (!hasQueue()) {
    if (lib.tracks.length) playList(lib.tracks, 0, settings.shuffle, false);
    return;
  }
  if (audio.paused) audio.play().catch(() => {});
  else { finishFade(); audio.pause(); }
}

function next(auto = false) {
  if (!hasQueue()) return;
  if (auto && settings.repeat === 'one') { audio.currentTime = 0; audio.play(); return; }
  if (pos < order.length - 1) pos++;
  else if (settings.repeat === 'all' || !auto) {
    pos = settings.shuffle ? buildOrder(null, true) : 0; // wrap around
  } else {
    audio.pause();
    audio.currentTime = 0;
    render();
    return;
  }
  loadAndPlay();
}

function prev() {
  if (!hasQueue()) return;
  if (audio.currentTime > 3 || pos === 0) { audio.currentTime = 0; return; }
  pos--;
  loadAndPlay();
}

function toggleShuffle() {
  const on = !settings.shuffle;
  setSetting({ shuffle: on });
  if (hasQueue()) {
    const curIdx = order[pos];
    pos = buildOrder(curIdx, on);
  }
  render();
}

function cycleRepeat() {
  const nextMode = { off: 'all', all: 'one', one: 'off' }[settings.repeat] || 'off';
  setSetting({ repeat: nextMode });
  render();
}

function updateMediaSession(t) {
  reportNowPlaying();
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: t.title, artist: t.artist, album: t.album,
    artwork: t.cover ? [{ src: t.cover }] : [],
  });
}

if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => audio.play());
  navigator.mediaSession.setActionHandler('pause', () => audio.pause());
  navigator.mediaSession.setActionHandler('nexttrack', () => next());
  navigator.mediaSession.setActionHandler('previoustrack', () => prev());
}

onAudio('timeupdate', () => {
  if (current()?.type === 'np' && current().mode !== 'volume') updateBar();
  checkCrossfade();
});
onAudio('play', () => { errorStreak = 0; renderStatus(current()); reportNowPlaying(); });
onAudio('pause', () => { renderStatus(current()); reportNowPlaying(); });

// Tell the main process what's playing (tray tooltip and menu).
function reportNowPlaying() {
  const t = hasQueue() ? nowTrack() : null;
  bridge.nowPlaying({ title: t ? t.title : '', artist: t ? t.artist : '', playing: !!t && !audio.paused, hasQueue: !!t });
}
bridge.onTrayCmd((cmd) => {
  if (cmd === 'playpause') playPause();
  if (cmd === 'next') next();
  if (cmd === 'prev') prev();
});
onAudio('ended', () => next(true));
onAudio('loadedmetadata', () => updateBar());
onAudio('error', () => {
  if (!audio.src) return;
  errorStreak++;
  if (errorStreak < order.length) setTimeout(() => next(true), 300);
});

let saveVolTimer = null;
// Volume moves on a 2% grid (0, 2, ... 50, ... 100) so round values are reachable.
const VOL_STEP = 0.02;
const snapVolume = (x) => Math.min(1, Math.max(0, Math.round(x / VOL_STEP) * VOL_STEP));

function changeVolume(delta) {
  masterVol = snapVolume(masterVol + delta);
  if (!fade) audio.volume = masterVol; // during a crossfade the fade applies it
  clearTimeout(saveVolTimer);
  saveVolTimer = setTimeout(() => setSetting({ volume: masterVol }), 500);
}

// ---------- Controls ----------

let npModeTimer = null;

function turn(dir) {
  const v = current();
  if (!v) return;
  if (v.onTurn) { v.onTurn(dir); return; }
  if (v.type === 'np') {
    if (v.mode === 'scrub') {
      const dur = audio.duration || 0;
      if (dur) audio.currentTime = Math.min(dur - 0.5, Math.max(0, audio.currentTime + dir * Math.max(2, dur / 100)));
    } else {
      changeVolume(dir * VOL_STEP);
      v.mode = 'volume';
    }
    tick();
    updateBar();
    clearTimeout(npModeTimer);
    npModeTimer = setTimeout(() => { v.mode = 'progress'; updateBar(); }, 2500);
    return;
  }
  const n = v.items ? v.items.length : 0;
  const nsel = Math.min(n - 1, Math.max(0, v.sel + dir));
  if (nsel !== v.sel) {
    v.sel = nsel;
    tick();
    const it = v.items[nsel];
    if (it && it.preview) it.preview();
    render();
  }
}

function activate() {
  const v = current();
  if (!v) return;
  if (v.onSelect) { v.onSelect(); return; }
  if (v.type === 'np') {
    v.mode = v.mode === 'scrub' ? 'progress' : 'scrub';
    clearTimeout(npModeTimer);
    if (v.mode === 'scrub') npModeTimer = setTimeout(() => { v.mode = 'progress'; updateBar(); }, 6000);
    tick();
    updateBar();
    return;
  }
  const it = v.items && v.items[v.sel];
  if (!it) return;
  tick();
  if (it.go) push(it.go());
  else if (it.act) { it.act(); render(); }
}

function flash(cls) {
  const l = document.querySelector('.' + cls);
  if (!l) return;
  const zone = 'pz-' + cls.replace('lbl-', '');
  l.classList.add('pressed');
  wheel.classList.add(zone);
  setTimeout(() => { l.classList.remove('pressed'); wheel.classList.remove(zone); }, 160);
}

// Click wheel: drag around the ring to scroll, click a quadrant for a button.
const wheel = $('#wheel');
const center = $('#center');
let drag = null;

function wheelAngle(e) {
  const r = wheel.getBoundingClientRect();
  return Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2)) * 180 / Math.PI;
}

function zoneOf(angle) {
  if (angle >= -135 && angle < -45) return 'menu';
  if (angle >= -45 && angle < 45) return 'next';
  if (angle >= 45 && angle < 135) return 'play';
  return 'prev';
}

wheel.addEventListener('pointerdown', (e) => {
  if (e.target === center || e.button !== 0) return;
  wheel.setPointerCapture(e.pointerId);
  const a = wheelAngle(e);
  drag = { last: a, acc: 0, moved: false, zone: zoneOf(a), held: false, seek: null };
  wheel.classList.add('dragging');
  if (drag.zone === 'next' || drag.zone === 'prev') {
    const d = drag;
    d.holdTimer = setTimeout(() => {
      if (d.moved || !hasQueue()) return;
      d.held = true;
      const step = d.zone === 'next' ? 3 : -3;
      d.seek = setInterval(() => { audio.currentTime = Math.max(0, audio.currentTime + step); }, 120);
    }, 450);
  }
});

wheel.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const a = wheelAngle(e);
  let d = a - drag.last;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  drag.last = a;
  drag.acc += d;
  const STEP = 18;
  if (Math.abs(drag.acc) >= STEP) {
    drag.moved = true;
    clearTimeout(drag.holdTimer);
    while (Math.abs(drag.acc) >= STEP) {
      const dir = Math.sign(drag.acc);
      turn(dir);
      drag.acc -= dir * STEP;
    }
  }
});

function endDrag() {
  if (!drag) return;
  clearTimeout(drag.holdTimer);
  clearInterval(drag.seek);
  if (!drag.moved && !drag.held) {
    flash('lbl-' + drag.zone);
    tick();
    if (drag.zone === 'menu') back();
    else if (drag.zone === 'play') playPause();
    else if (drag.zone === 'next') next();
    else if (drag.zone === 'prev') prev();
  }
  drag = null;
  wheel.classList.remove('dragging');
}
wheel.addEventListener('pointerup', endDrag);
wheel.addEventListener('pointercancel', endDrag);
center.addEventListener('click', activate);

// Mouse wheel / trackpad anywhere on the player scrolls.
let wheelAcc = 0;
window.addEventListener('wheel', (e) => {
  wheelAcc += e.deltaY;
  const STEP = 40;
  while (Math.abs(wheelAcc) >= STEP) {
    const dir = Math.sign(wheelAcc);
    turn(dir);
    wheelAcc -= dir * STEP;
  }
}, { passive: true });

window.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key === 'ArrowRight') { next(); return; }
  if (e.ctrlKey && e.key === 'ArrowLeft') { prev(); return; }
  switch (e.key) {
    case 'ArrowUp': turn(-1); break;
    case 'ArrowDown': turn(1); break;
    case 'Enter': case 'ArrowRight': activate(); break;
    case 'Escape': case 'Backspace': case 'ArrowLeft': back(); break;
    case ' ': playPause(); break;
    default: return;
  }
  e.preventDefault();
});

$('#btn-min').addEventListener('click', () => bridge.windowAction('minimize'));
$('#btn-close').addEventListener('click', () => bridge.windowAction('close'));

$('#colorpick').addEventListener('input', (e) => applyAccent(e.target.value));
$('#colorpick').addEventListener('change', (e) => { applyAccent(e.target.value); setSetting({ accent: e.target.value }); render(); });

// ---------- Startup ----------

// Wait for every script (shelf.js, session.js) before starting.
window.addEventListener('DOMContentLoaded', async function init() {
  settings = await bridge.getSettings();
  refreshLook();
  masterVol = snapVolume(settings.volume ?? 0.8); // also fixes old values like 0.51
  players.forEach((p) => { p.volume = masterVol; });
  stack = [mainMenu()];
  render();

  bridge.onScanStatus((s) => {
    scanning = s;
    const v = current();
    if (v && v.type === 'list' && (!v.items || !v.items.length || v.title === 'Settings')) render();
  });
  bridge.onLibrary((l) => { setLibrary(l); scQueueLibrary(); });
  setLibrary(await bridge.getLibrary());
  await scInit(); // soundcheck.js
  restoreSession(await bridge.getSession()); // session.js: back to where you left off
});
