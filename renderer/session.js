/* Remember where you were: menu screens, play queue, current song and position.
   Saved every few seconds and on close; restored (paused) on the next launch. */
'use strict';

let sessionReady = false; // don't save until the last session has been restored

function snapshotSession() {
  const levels = stack.map((v, k) => {
    const parent = stack[k - 1];
    // The parent's selected row is the item that was chosen to open this screen.
    // Screens are named after the row that opens them; fall back to the selected row.
    const items = (parent && parent.items) || [];
    const via = items.find((i) => i.label === v.title) || items[parent ? parent.sel : -1];
    const lv = { type: v.type, title: v.title, sel: v.sel || 0, top: v.top || 0, via: via ? via.label : null };
    if (v.type === 'shelf') {
      const a = shelfAlbums()[v.sel];
      lv.album = a && a.id;
      lv.flipped = !!v.flipped;
      lv.trackSel = v.trackSel || 0;
    }
    return lv;
  });
  return {
    v: 1,
    levels,
    queue: queue.map((t) => t.id),
    order,
    pos,
    time: hasQueue() ? audio.currentTime || 0 : 0,
  };
}

function restoreQueue(data) {
  const byId = new Map(lib.tracks.map((t) => [t.id, t]));
  const q = (data.queue || []).map((id) => byId.get(id));
  const ord = Array.isArray(data.order) ? data.order : [];
  if (!q.length || data.pos == null || data.pos < 0 || data.pos >= ord.length) return;

  if (q.every(Boolean) && ord.length === q.length) {
    queue = q; order = ord; pos = data.pos;
  } else {
    // Some songs were removed since last time: keep the rest if the current one still exists.
    const cur = q[ord[data.pos]];
    if (!cur) return;
    queue = q.filter(Boolean);
    order = queue.map((_, i) => i);
    pos = queue.indexOf(cur);
  }

  const t = nowTrack();
  audio.src = t.url; // loaded but paused, like a player waking up
  audio._url = t.url;
  const time = data.time || 0;
  audio.addEventListener('loadedmetadata', () => {
    if (time > 0 && time < (audio.duration || 0) - 1) audio.currentTime = time;
    updateBar();
  }, { once: true });
  updateMediaSession(t);
  scApply(audio, t);
  prepareNext();
}

function restoreScreens(levels) {
  stack = [mainMenu()];
  for (let k = 0; k < levels.length; k++) {
    const lv = levels[k];
    if (k > 0) {
      const parent = current();
      const items = parent.getItems ? parent.getItems() : [];
      parent.items = items;
      let next = null;
      if (lv.type === 'np') {
        next = hasQueue() ? nowPlayingView() : null;
      } else {
        // Same row as before if it still has the same name; otherwise find it by name.
        let it = items[levels[k - 1].sel];
        if (!it || it.label !== lv.via) it = items.find((i) => i.label === lv.via);
        if (it && it.go) next = it.go();
      }
      if (!next) break; // that screen no longer exists (e.g. album removed)
      stack.push(next);
    }
    const v = current();
    if (v.type === 'shelf') {
      const i = shelfAlbums().findIndex((a) => a.id === lv.album);
      if (i >= 0) {
        v.sel = i;
        v.pos = i;
        v.flipped = !!lv.flipped;
        v.flip = v.flipped ? 1 : 0;
        v.trackSel = lv.trackSel || 0;
      }
    } else if (v.type === 'list') {
      v.sel = lv.sel || 0;
      v.top = lv.top || 0;
    }
  }
  render();
}

function restoreSession(data) {
  try {
    if (data && data.v === 1) {
      restoreQueue(data);
      restoreScreens(data.levels || []);
    }
  } catch (err) {
    console.error('Could not restore last session', err);
    stack = [mainMenu()];
    render();
  }
  sessionReady = true;
}

function saveSession(now = false) {
  if (!sessionReady) return;
  const data = snapshotSession();
  if (now) bridge.saveSessionNow(data);
  else bridge.saveSession(data);
}

setInterval(() => saveSession(), 4000);
onAudio('pause', () => saveSession());
onAudio('play', () => saveSession());
window.addEventListener('beforeunload', () => saveSession(true));
