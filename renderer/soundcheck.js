/* Sound Check: plays every song at about the same loudness.
   Uses the song's ReplayGain tag when it has one; otherwise the player measures the
   song itself (ITU-R BS.1770 loudness, the same method streaming services use) in
   the background and remembers the result. */
'use strict';

const SC_TARGET = -16;         // LUFS every song is brought to
const SC_RG_REF = -18;         // ReplayGain tags are relative to this level
const SC_MAX_BOOST = 8;        // dB, never boost quiet songs more than this
const SC_MAX_CUT = -15;        // dB
const SC_MAX_MINUTES = 15;     // longer files aren't measured (memory)
const SC_RATE = 22050;         // analysis sample rate: plenty for loudness, half the memory

let scCtx = null;
const scGains = new Map();     // player -> GainNode
let scLoud = {};               // track id -> { stamp, lufs, peak }
const scQueue = [];
let scBusy = false;

async function scInit() {
  // Route both players through their own gain node (so quiet songs can be boosted too).
  scCtx = new AudioContext();
  players.forEach((p) => {
    const g = scCtx.createGain();
    scCtx.createMediaElementSource(p).connect(g).connect(scCtx.destination);
    scGains.set(p, g);
    p.addEventListener('play', () => { if (scCtx.state !== 'running') scCtx.resume(); });
  });
  try { scLoud = (await bridge.getLoudness()) || {}; } catch { scLoud = {}; }
  scQueueLibrary();
}

const scKnown = (t) => { const e = scLoud[t.id]; return e && e.stamp === t.stamp ? e : null; };
const scNeeds = (t) => t.rg == null && !scKnown(t) && (!t.duration || t.duration < SC_MAX_MINUTES * 60);

// Gain in dB for a song (0 = play as is).
function scGainDb(t) {
  if (!settings.soundCheck || !t) return 0;
  let db = null, peak = null;
  if (t.rg != null) { db = t.rg + (SC_TARGET - SC_RG_REF); peak = t.rgPeak; }
  else {
    const e = scKnown(t);
    if (e && e.lufs != null) { db = SC_TARGET - e.lufs; peak = e.peak; }
  }
  if (db == null) return 0;
  db = Math.min(SC_MAX_BOOST, Math.max(SC_MAX_CUT, db));
  // Don't boost past the song's loudest sample (no clipping).
  if (db > 0 && peak) db = Math.min(db, Math.max(0, -20 * Math.log10(peak)));
  return db;
}

// Set a player's gain for a song. `smooth` glides there (used mid-song).
function scApply(p, t, smooth = false) {
  const g = scGains.get(p);
  if (!g) return;
  const v = Math.pow(10, scGainDb(t) / 20);
  g.gain.cancelScheduledValues(scCtx.currentTime);
  if (smooth) g.gain.setTargetAtTime(v, scCtx.currentTime, 0.4);
  else g.gain.setValueAtTime(v, scCtx.currentTime);
}

function toggleSoundCheck() {
  setSetting({ soundCheck: !settings.soundCheck });
  if (hasQueue()) scApply(audio, nowTrack(), true);
  scQueueLibrary();
  render();
}

// ---------- Measuring ----------

// Current and upcoming songs jump the queue.
function scPrioritize() {
  if (!settings.soundCheck || !scCtx) return;
  const want = [nowTrack()];
  const up = upcomingPos();
  if (up != null) want.push(queue[order[up]]);
  for (const t of want.reverse()) {
    if (!t || !scNeeds(t)) continue;
    const i = scQueue.indexOf(t);
    if (i >= 0) scQueue.splice(i, 1);
    scQueue.unshift(t);
  }
  scPump();
}

// Everything else is measured slowly in the background.
function scQueueLibrary() {
  if (!settings.soundCheck || !scCtx) return;
  for (const t of lib.tracks) if (scNeeds(t) && !scQueue.includes(t)) scQueue.push(t);
  scPrioritize();
}

async function scPump() {
  if (scBusy || !settings.soundCheck) return;
  const t = scQueue.shift();
  if (!t) return;
  if (!scNeeds(t)) { scPump(); return; }
  scBusy = true;
  let entry;
  try {
    const r = await scMeasure(t.url);
    entry = { stamp: t.stamp, lufs: isFinite(r.lufs) ? +r.lufs.toFixed(2) : null, peak: +r.peak.toFixed(4) };
  } catch {
    entry = { stamp: t.stamp, lufs: null, peak: null }; // undecodable: play as is, don't retry
  }
  scLoud[t.id] = entry;
  bridge.saveLoudness(t.id, entry);
  // Measured while it plays: glide to the right level.
  if (hasQueue() && nowTrack() === t) scApply(audio, t, true);
  scBusy = false;
  setTimeout(scPump, scQueue.length && scQueue[0] === nowTrack() ? 0 : 120);
}

async function scMeasure(url) {
  const data = await (await fetch(url)).arrayBuffer();
  const buf = await new OfflineAudioContext(1, 1, SC_RATE).decodeAudioData(data);
  return scLoudness(buf);
}

// Integrated loudness (BS.1770-4): K-weighting, 400 ms blocks, -70 LUFS and -10 LU gates.
function scLoudness(buf) {
  const fs = buf.sampleRate;
  const step = Math.round(fs * 0.1);                 // 100 ms
  const nSeg = Math.floor(buf.length / step);
  const seg = new Float64Array(nSeg);                // summed channel energy per 100 ms
  let peak = 0;
  const chans = Math.min(2, buf.numberOfChannels);   // surround channels are ignored
  for (let c = 0; c < chans; c++) {
    const x = buf.getChannelData(c);
    const f = [kShelf(fs), kHighpass(fs)];
    const z = [[0, 0], [0, 0]];
    for (let s = 0; s < nSeg; s++) {
      let sum = 0;
      const end = (s + 1) * step;
      for (let i = s * step; i < end; i++) {
        let v = x[i];
        const a = v < 0 ? -v : v;
        if (a > peak) peak = a;
        for (let k = 0; k < 2; k++) { // biquad, transposed direct form II
          const q = f[k], st = z[k];
          const y = q[0] * v + st[0];
          st[0] = q[1] * v - q[3] * y + st[1];
          st[1] = q[2] * v - q[4] * y;
          v = y;
        }
        sum += v * v;
      }
      seg[s] += sum;
    }
  }
  const blocks = [];
  for (let s = 0; s + 4 <= nSeg; s++) {
    blocks.push((seg[s] + seg[s + 1] + seg[s + 2] + seg[s + 3]) / (4 * step));
  }
  const L = (ms) => -0.691 + 10 * Math.log10(ms);
  const abs = blocks.filter((ms) => L(ms) > -70);
  if (!abs.length) return { lufs: -Infinity, peak };
  const rel = L(abs.reduce((a, b) => a + b, 0) / abs.length) - 10;
  const gated = abs.filter((ms) => L(ms) > rel);
  return { lufs: L(gated.reduce((a, b) => a + b, 0) / gated.length), peak };
}

// K-weighting filter coefficients [b0, b1, b2, a1, a2] (normalized), for any sample rate.
function kShelf(fs) {
  const G = 3.99984385397, Q = 0.7071752369554193, fc = 1681.974450955533;
  const A = Math.pow(10, G / 40), w = 2 * Math.PI * fc / fs, cw = Math.cos(w);
  const al = Math.sin(w) / (2 * Q), sa = 2 * Math.sqrt(A) * al;
  const a0 = (A + 1) - (A - 1) * cw + sa;
  return [
    A * ((A + 1) + (A - 1) * cw + sa) / a0,
    -2 * A * ((A - 1) + (A + 1) * cw) / a0,
    A * ((A + 1) + (A - 1) * cw - sa) / a0,
    2 * ((A - 1) - (A + 1) * cw) / a0,
    ((A + 1) - (A - 1) * cw - sa) / a0,
  ];
}

function kHighpass(fs) {
  const Q = 0.5003270373253953, fc = 38.13547087613982;
  const w = 2 * Math.PI * fc / fs, cw = Math.cos(w), al = Math.sin(w) / (2 * Q);
  const a0 = 1 + al;
  return [(1 + cw) / 2 / a0, -(1 + cw) / a0, (1 + cw) / 2 / a0, -2 * cw / a0, (1 - al) / a0];
}
