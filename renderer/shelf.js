/* Shelf: flip through album covers in 3D; select one to flip it over and see its songs. */
'use strict';

// Albums in Shelf order: by album title (the library's order) or by artist.
let shelfCache = { lib: null, sort: null, list: [] };
function shelfAlbums() {
  const sort = settings.shelfSort === 'artist' ? 'artist' : 'album';
  if (shelfCache.lib !== lib || shelfCache.sort !== sort) {
    const list = lib.albums.slice();
    if (sort === 'artist') {
      // Artist A-Z, then each artist's albums oldest first (undated last), then by title.
      const unknown = (a) => (!a.artist || a.artist === 'Unknown Artist' ? 1 : 0); // those go last
      list.sort((a, b) => (unknown(a) - unknown(b)) || byName(a.artist, b.artist) ||
        ((a.year || 9999) - (b.year || 9999)) || byName(a.name, b.name));
    }
    shelfCache = { lib, sort, list };
  }
  return shelfCache.list;
}

function shelfView() {
  const v = { type: 'shelf', title: 'Shelf', sel: 0, flipped: false, trackSel: 0, trackTop: 0, dom: null };
  // Start on the album that's playing, if any.
  const t = nowTrack();
  if (t) {
    const i = shelfAlbums().findIndex((a) => a.id === t.albumRef.id);
    if (i >= 0) v.sel = i;
  }
  v.render = () => renderShelf(v);
  v.onTurn = (dir) => shelfTurn(v, dir);
  v.onSelect = () => shelfSelect(v);
  v.onBack = () => {
    if (!v.flipped) return false;
    shelfFlip(v, false);
    return true;
  };
  return v;
}

function renderShelf(v) {
  if (!shelfAlbums().length) {
    v.dom = null;
    pageEl.innerHTML = '';
    const [a, b] = emptyMsg();
    const m = el('div', 'message');
    m.append(el('b', null, a), el('div', null, b));
    pageEl.append(m);
    return;
  }
  // Rebuild only when the DOM was replaced or the library changed; otherwise just re-layout.
  if (!v.dom || v.dom.parentNode !== pageEl || v.lib !== lib || v.list !== shelfAlbums()) buildShelf(v);
  layoutShelf(v);
  if (v.flipped) renderPanel(v);
}

// Covers are drawn on a <canvas> with our own perspective math (vertical strips),
// instead of CSS 3D. CSS 3D + masks/reflections renders inconsistently on some
// GPUs / display scales (covers showing through each other, flat images).

const shelfTex = new Map();     // "url@size" -> { canvas, ok, bad, waiters }

// Texture size matched to how big covers really appear on this screen
// (cover size x display scale x Size setting), so they stay sharp.
function shelfTexSize(v) {
  const px = v.size * v.dpr * 1.25;
  return Math.min(1024, Math.max(256, 2 ** Math.ceil(Math.log2(px))));
}

const SHELF_REFL = 0.55; // reflection height, as a fraction of the cover

// Reflection baked once per cover: flipped, slightly blurred (a glossy floor is never
// a perfect mirror), fading to black. It is fully opaque, so drawing it in strips
// can't create overlap bands the way a see-through reflection did.
function buildReflection(cover, T) {
  const RH = Math.round(T * SHELF_REFL);
  const r = document.createElement('canvas');
  r.width = T; r.height = RH;
  const g = r.getContext('2d');
  g.fillStyle = '#000';
  g.fillRect(0, 0, T, RH);
  g.save();
  g.globalAlpha = 0.42;
  g.filter = `blur(${Math.max(0.6, T / 300)}px)`;
  g.translate(0, T);
  g.scale(1, -1); // cover's bottom edge ends up at the reflection's top
  g.drawImage(cover, 0, 0);
  g.restore();
  // Fade toward the floor (ease-out so it's strongest right under the cover).
  const f = g.createLinearGradient(0, 0, 0, RH);
  f.addColorStop(0, 'rgba(0,0,0,0)');
  f.addColorStop(0.35, 'rgba(0,0,0,.45)');
  f.addColorStop(1, 'rgba(0,0,0,1)');
  g.fillStyle = f;
  g.fillRect(0, 0, T, RH);
  // Thin bright line where the cover meets the glossy floor.
  const edge = g.createLinearGradient(0, 0, 0, 3);
  edge.addColorStop(0, 'rgba(255,255,255,.10)');
  edge.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = edge;
  g.fillRect(0, 0, T, 3);
  return r;
}

function shelfTexture(url, T, onReady) {
  if (!url) return null;
  const key = url + '@' + T;
  let e = shelfTex.get(key);
  if (!e) {
    e = { canvas: null, ok: false, bad: false, waiters: new Set() };
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = c.height = T;
      const g = c.getContext('2d');
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = 'high';
      const s = Math.min(img.naturalWidth, img.naturalHeight); // center-crop to square
      g.drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, T, T);
      e.canvas = c;
      e.refl = buildReflection(c, T);
      e.ok = true;
      e.waiters.forEach((f) => f());
      e.waiters.clear();
    };
    img.onerror = () => { e.bad = true; e.waiters.clear(); };
    img.src = url;
    shelfTex.set(key, e);
  }
  if (!e.ok && !e.bad && onReady) e.waiters.add(onReady);
  return e;
}

function buildShelf(v) {
  pageEl.innerHTML = '';
  const list = shelfAlbums();
  if (v.list && v.list !== list) {
    // Library was rescanned or the order changed: keep the same album selected if it still exists.
    const id = v.list[v.sel] && v.list[v.sel].id;
    const i = list.findIndex((a) => a.id === id);
    v.sel = i >= 0 ? i : 0;
    v.pos = v.sel; // jump there instead of sliding across the whole shelf
    if (i < 0) v.flipped = false;
  }
  v.lib = lib;
  v.list = list;
  v.sel = Math.min(v.sel, shelfAlbums().length - 1);
  if (v.pos == null || v.pos > shelfAlbums().length - 1) v.pos = v.sel;
  if (v.flip == null) v.flip = v.flipped ? 1 : 0;

  const W = pageEl.clientWidth;
  const H = pageEl.clientHeight;
  v.W = W; v.H = H;
  v.size = Math.round(Math.min(H * 0.56, W * 0.52));
  // Center covers + reflection in the space above the caption (matters on tall screens).
  v.top = Math.max(10, Math.round((H - 34 - v.size * 1.3) / 2));

  const root = el('div', 'shelf');
  const canvas = el('canvas', 'shelf-canvas');
  v.dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(W * v.dpr);
  canvas.height = Math.round(H * v.dpr);
  canvas.addEventListener('click', (e) => shelfClick(v, e));

  const cap = el('div', 'shelf-caption');
  v.capTitle = el('div', 'sc-title');
  v.capArtist = el('div', 'sc-artist');
  cap.append(v.capTitle, v.capArtist);
  const panel = el('div', 'shelf-panel');
  root.append(canvas, cap, panel);
  root.classList.toggle('flipped', v.flipped);
  pageEl.append(root);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  Object.assign(v, { dom: root, panel, canvas, ctx });
  v.tex = shelfTexSize(v);
}

function layoutShelf(v) {
  const a = shelfAlbums()[v.sel];
  v.capTitle.textContent = a.name;
  v.capArtist.textContent = a.artist;
  shelfAnimate(v);
}

// Ease pos -> sel and flip -> flipped, redrawing each frame until settled.
function shelfAnimate(v) {
  if (v.raf) return;
  let last = performance.now();
  const step = (now) => {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    v.pos += (v.sel - v.pos) * (1 - Math.exp(-dt * 13));
    const ft = v.flipped ? 1 : 0;
    v.flip += (ft - v.flip) * (1 - Math.exp(-dt * 15));
    const settled = Math.abs(v.sel - v.pos) < 0.002 && Math.abs(ft - v.flip) < 0.002;
    if (settled) { v.pos = v.sel; v.flip = ft; }
    drawShelf(v);
    v.raf = !settled && v.canvas.isConnected ? requestAnimationFrame(step) : 0;
  };
  v.raf = requestAnimationFrame(step);
}

const SHELF_ANGLE = 62 * Math.PI / 180;
const SHELF_PERSP = 420;

function drawShelf(v) {
  const { ctx, dpr, W, H, size: S } = v;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  // Glossy stage floor: a soft pool of light under the center cover.
  const floorY = v.top + S;
  const glow = ctx.createRadialGradient(W / 2, floorY, 0, W / 2, floorY, S * 1.4);
  glow.addColorStop(0, 'rgba(255,255,255,.07)');
  glow.addColorStop(0.5, 'rgba(255,255,255,.025)');
  glow.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.save();
  ctx.translate(0, floorY);
  ctx.scale(1, 0.35); // flatten into an ellipse lying on the floor
  ctx.translate(0, -floorY);
  ctx.fillStyle = glow;
  ctx.fillRect(0, floorY - S * 1.4, W, S * 2.8);
  ctx.restore();
  const n = shelfAlbums().length;
  const gap = S * 0.74;   // center to first side cover
  const step = S * 0.27;  // spacing between stacked side covers
  const depth = -S * 0.95;  // side covers sit further back

  const items = [];
  const lo = Math.max(0, Math.floor(v.pos) - 8);
  const hi = Math.min(n - 1, Math.ceil(v.pos) + 8);
  for (let i = lo; i <= hi; i++) {
    const d = i - v.pos;
    const ad = Math.abs(d);
    const t = Math.min(1, ad);
    let sg = Math.sign(d) || 1;
    let x = ad < 1 ? Math.sign(d) * gap * ad : Math.sign(d) * (gap + (ad - 1) * step);
    let z = depth * t - Math.max(0, ad - 1) * 2;
    let ang = SHELF_ANGLE * t;
    let alpha = 1;
    let shade = t;
    if (i === v.sel && v.flip > 0) {
      // Selected cover turns away (to 90°) while the song list flips in.
      sg = 1; ang = Math.max(ang, (Math.PI / 2) * v.flip); alpha = 1 - 0.8 * v.flip; shade = Math.max(shade, v.flip * 0.6);
    } else if (v.flip > 0) {
      alpha = 1 - 0.88 * v.flip;
    }
    items.push({ i, ad, x, z, ang, sg, alpha, shade });
  }
  items.sort((p, q) => q.ad - p.ad); // far covers first, near ones on top

  v.hits = [];
  for (const it of items) drawCover(v, it, S);
}

function drawCover(v, it, S) {
  const { ctx, W, dpr } = v;
  const cx = W / 2;
  const cy = v.top + S / 2;
  const P = SHELF_PERSP;
  const half = S / 2;
  const cos = Math.cos(it.ang), sin = Math.sin(it.ang);
  // Project a point at horizontal offset u on the cover (u in [-S/2, S/2]).
  const proj = (u) => {
    const X = it.x + u * cos;
    const Z = it.z - it.sg * u * sin; // outer edge comes toward the viewer
    const f = P / (P - Z);
    return { x: cx + X * f, f };
  };
  const L = proj(-half), R = proj(half);
  if (R.x - L.x < 0.5) return; // edge-on
  const quad = [[L.x, cy - half * L.f], [R.x, cy - half * R.f], [R.x, cy + half * R.f], [L.x, cy + half * L.f]];

  const album = shelfAlbums()[it.i];
  const tex = shelfTexture(album.cover, v.tex, () => shelfAnimate(v));
  const src = tex && tex.ok ? tex.canvas : null;
  const refl = tex && tex.ok ? tex.refl : null;
  const T = v.tex;
  const RT = refl ? refl.height : 0;
  const gap = 1;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalAlpha = it.alpha;
  const snap = (x) => Math.round(x * dpr) / dpr; // strip edges on exact device pixels

  // Draw as thin vertical strips (exact for a rotation around the vertical axis).
  // Each strip gets its own shading, so the darkening always covers exactly the
  // pixels of the cover - no bright edge can peek out from under it.
  const N = Math.max(8, Math.min(160, Math.round((R.x - L.x) * dpr / 1.5)));
  const dark = 0.62 * it.shade, light = 0.12 * it.shade;
  let prev = proj(-half);
  let x0 = snap(prev.x);
  for (let k = 0; k < N; k++) {
    const next = proj(-half + ((k + 1) / N) * S);
    const x1 = snap(next.x);
    const w = x1 - x0;
    if (w > 0) {
      const h = S * (prev.f + next.f) / 2;
      const y = cy - h / 2;
      const rh = h * SHELF_REFL;
      const ry = y + h + gap;
      if (src) {
        const sx = (k / N) * T, sw = T / N;
        ctx.drawImage(src, sx, 0, sw, T, x0, y, w, h);
        ctx.drawImage(refl, sx, 0, sw, RT, x0, ry, w, rh);
      } else {
        // No art (yet): plain dark tile with a faint reflection.
        ctx.fillStyle = '#2c2c2e'; ctx.fillRect(x0, y, w, h);
        ctx.fillStyle = '#0d0d0e'; ctx.fillRect(x0, ry, w, rh);
      }
      if (it.shade > 0.001) {
        const t = (k + 0.5) / N; // 0 = left edge, 1 = right edge
        const outer = it.sg < 0 ? 1 - t : t; // left covers darken to the left, right ones to the right
        ctx.fillStyle = `rgba(0,0,0,${light + (dark - light) * outer})`;
        ctx.fillRect(x0, y, w, h);
        ctx.fillRect(x0, ry, w, rh);
      }
    }
    prev = next;
    x0 = x1;
  }
  ctx.restore();
  v.hits.push({ i: it.i, quad });
}

function shelfClick(v, e) {
  if (v.flipped || !v.hits) return;
  const r = v.canvas.getBoundingClientRect();
  const px = e.clientX - r.left, py = e.clientY - r.top;
  // Front-most covers were drawn last.
  for (let k = v.hits.length - 1; k >= 0; k--) {
    const q = v.hits[k].quad;
    if (px >= q[0][0] && px <= q[1][0]) {
      const t = (px - q[0][0]) / (q[1][0] - q[0][0]);
      const yTop = q[0][1] + (q[1][1] - q[0][1]) * t;
      const yBot = q[3][1] + (q[2][1] - q[3][1]) * t;
      if (py >= yTop && py <= yBot) {
        const i = v.hits[k].i;
        if (i === v.sel) shelfSelect(v);
        else { v.sel = i; tick(); layoutShelf(v); }
        return;
      }
    }
  }
}

function shelfTurn(v, dir) {
  if (!shelfAlbums().length) return;
  if (v.flipped) {
    const a = shelfAlbums()[v.sel];
    const n = Math.min(a.tracks.length, Math.max(0, v.trackSel + dir)); // row 0 is Shuffle
    if (n !== v.trackSel) { v.trackSel = n; tick(); renderPanel(v); }
    return;
  }
  const n = Math.min(shelfAlbums().length - 1, Math.max(0, v.sel + dir));
  if (n !== v.sel) { v.sel = n; tick(); layoutShelf(v); }
}

function shelfSelect(v) {
  if (!shelfAlbums().length) return;
  tick();
  if (!v.flipped) { shelfFlip(v, true); return; }
  const a = shelfAlbums()[v.sel];
  if (v.trackSel === 0) playList(a.tracks, null, true); // Shuffle
  else playList(a.tracks, v.trackSel - 1, false, true);
}

function shelfFlip(v, on) {
  v.flipped = on;
  if (on) {
    const a = shelfAlbums()[v.sel];
    const playing = nowTrack();
    const i = playing ? a.tracks.findIndex((t) => t.id === playing.id) : -1;
    v.trackSel = i + 1; // the playing song, or Shuffle (row 0)
    v.trackTop = 0;
  }
  v.dom.classList.toggle('flipped', on);
  layoutShelf(v);
  if (on) renderPanel(v);
}

function renderPanel(v) {
  const a = shelfAlbums()[v.sel];
  const p = v.panel;
  p.innerHTML = '';
  const head = el('div', 'sp-head');
  const txt = el('div', 'sp-txt');
  txt.append(el('div', 'sp-title', a.name), el('div', 'sp-sub', `${a.artist} · ${a.tracks.length} songs`));
  head.append(artImg(a.cover, 'sp-thumb'), txt);
  const list = el('div', 'sp-list');
  p.append(head, list);

  const rowH = 20;
  const vis = Math.max(1, Math.floor(list.clientHeight / rowH));
  if (v.trackSel < v.trackTop) v.trackTop = v.trackSel;
  if (v.trackSel >= v.trackTop + vis) v.trackTop = v.trackSel - vis + 1;

  const playing = nowTrack();
  // Row 0 is Shuffle, then the songs (row r is song r - 1).
  for (let r = v.trackTop; r < Math.min(a.tracks.length + 1, v.trackTop + vis); r++) {
    const row = el('div', 'sp-row');
    if (r === v.trackSel) row.classList.add('sel');
    if (r === 0) {
      row.classList.add('shuffle');
      const icon = el('span', 'sp-num');
      icon.innerHTML = ICON.shuffle;
      row.append(icon, el('span', 'sp-name', 'Shuffle'), el('span', 'sp-dur', ''));
    } else {
      const t = a.tracks[r - 1];
      if (playing && playing.id === t.id) row.classList.add('playing');
      row.append(el('span', 'sp-num', String(r)), el('span', 'sp-name', t.title), el('span', 'sp-dur', t.duration ? fmt(t.duration) : ''));
    }
    row.addEventListener('click', () => { v.trackSel = r; shelfSelect(v); });
    list.append(row);
  }
}

// On the Shelf, Left/Right arrows move between covers (instead of back/select).
window.addEventListener('keydown', (e) => {
  const v = current();
  if (!v || v.type !== 'shelf' || v.flipped || e.ctrlKey) return;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    e.stopImmediatePropagation();
    turn(e.key === 'ArrowLeft' ? -1 : 1);
  }
}, true);
