/* Skins: a body Shape and a color Finish, mixed freely. */
'use strict';

// Window sizes live in main.js (SHAPE_SIZES); these keys must match.
const SHAPES = [
  { id: 'tower',   name: 'Tower',   desc: 'Tall, big screen' },
  { id: 'pocket',  name: 'Pocket',  desc: 'Short and wide' },
  { id: 'slim',    name: 'Slim',    desc: 'Narrow, rounded' },
  { id: 'compact', name: 'Compact', desc: 'Small, with end caps' },
];

// material: gloss (shiny plastic) | metal (brushed anodized)
// wheel: dark | light | tint (wheel tinted in the body color) | a custom color
const FINISHES = [
  { id: 'onyx',      name: 'Onyx',      base: '#111113', material: 'gloss', wheel: 'dark',  accent: '#2f8cff' },
  { id: 'porcelain', name: 'Porcelain', base: '#f4f4f2', material: 'gloss', wheel: 'light', accent: '#2f8cff' },
  { id: 'aluminum',  name: 'Aluminum',  base: '#c9cbce', material: 'metal', wheel: 'light', accent: '#5aa0ff' },
  { id: 'silverink', name: 'Silver Ink', base: '#cfd1d4', material: 'metal', wheel: 'ink',   accent: '#5aa0ff' },
  { id: 'graphite',  name: 'Graphite',  base: '#4b4e54', material: 'metal', wheel: 'dark',  accent: '#9aa4b2' },
  { id: 'blush',     name: 'Blush',     base: '#ee9dbd', material: 'metal', wheel: 'light', accent: '#ff4fa3' },
  { id: 'seaglass',  name: 'Seaglass',  base: '#4fb8cc', material: 'metal', wheel: 'light', accent: '#21b8d4' },
  { id: 'fern',      name: 'Fern',      base: '#86c95f', material: 'metal', wheel: 'light', accent: '#34c759' },
  { id: 'sunbeam',   name: 'Sunbeam',   base: '#f0cf3f', material: 'metal', wheel: 'light', accent: '#ffd60a' },
  { id: 'tangerine', name: 'Tangerine', base: '#f2913a', material: 'metal', wheel: 'light', accent: '#ff8a1f' },
  { id: 'plum',      name: 'Plum',      base: '#8457c9', material: 'metal', wheel: 'light', accent: '#9b5cff' },
  { id: 'cherry',    name: 'Cherry',    base: '#c92236', material: 'metal', wheel: 'light', accent: '#ff3b3b' },
  { id: 'champagne', name: 'Champagne', base: '#d8c29a', material: 'metal', wheel: 'tint',  accent: '#e0b45c' },
  { id: 'powder',    name: 'Powder',    base: '#a6c6ea', material: 'metal', wheel: 'tint',  accent: '#5aa0ff' },
  { id: 'pistachio', name: 'Pistachio', base: '#b5d99c', material: 'metal', wheel: 'tint',  accent: '#52c76a' },
  { id: 'ember',     name: 'Ember',     base: '#0e0e0f', material: 'gloss', wheel: '#b3121f', accent: '#ff3b3b' },
];

function findShape(id) { return SHAPES.find((s) => s.id === id) || SHAPES[0]; }
function findFinish(id) { return FINISHES.find((f) => f.id === id) || FINISHES[0]; }

function hexLum(hex) {
  const n = parseInt(hex.slice(1), 16);
  return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
}

const mix = (a, b, pct) => `color-mix(in srgb, ${a}, ${b} ${pct}%)`;

// Procedural surface textures (SVG noise, no image files needed).
// Strength (opacity) is baked into the SVG because it is a background layer.
const svgNoise = (w, h, freq, oct, op) => `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='${w}' height='${h}'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='${freq}' numOctaves='${oct}' stitchTiles='stitch'/%3E%3CfeColorMatrix type='saturate' values='0'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='${op}'/%3E%3C/svg%3E")`;
const grainFine = (op) => svgNoise(160, 160, '.85', 3, op);       // plastic: fine speckle
const grainBrushed = (op) => svgNoise(240, 480, '.9 .008', 2, op); // metal: vertical brush streaks

function finishVars(f) {
  const b = f.base;
  const light = hexLum(b) > 0.6;
  const v = {};

  // Body
  v['--body-hi'] = mix(b, 'white', f.material === 'gloss' ? 14 : 22);
  v['--body'] = b;
  v['--body-lo'] = mix(b, 'black', light ? 14 : 30);
  v['--sheen'] = f.material === 'gloss'
    // gloss: soft specular bloom top-left + a long diagonal reflection
    ? 'radial-gradient(120% 60% at 18% 0%, rgba(255,255,255,.26), rgba(255,255,255,0) 55%), linear-gradient(160deg, rgba(255,255,255,.10) 0%, rgba(255,255,255,0) 38%)'
    // metal: broad anisotropic highlight band, like light across brushed aluminum
    : 'linear-gradient(100deg, rgba(255,255,255,0) 15%, rgba(255,255,255,.18) 45%, rgba(255,255,255,.05) 55%, rgba(255,255,255,0) 80%), linear-gradient(180deg, rgba(255,255,255,.12), rgba(255,255,255,0) 25%)';
  v['--grain'] = f.material === 'gloss'
    ? grainFine(light ? 0.10 : 0.16)
    : grainBrushed(light ? 0.32 : 0.40);
  v['--edge'] = light ? 'rgba(0,0,0,.25)' : 'rgba(255,255,255,.08)';
  v['--bezel'] = light ? mix(b, 'black', 30) : '#262628';
  v['--winbtn'] = light ? 'rgba(0,0,0,.18)' : '#2a2a2c';
  v['--winbtn-fg'] = light ? '#333' : '#999';

  // Wheel
  let wheel, label, center;
  if (f.wheel === 'dark') {
    wheel = '#1d1d1f'; label = '#d5d5d8'; center = '#0c0c0d';
  } else if (f.wheel === 'light') {
    wheel = '#f1f1f0'; label = '#8e8e93'; center = f.material === 'gloss' ? '#fafafa' : b;
  } else if (f.wheel === 'ink') {
    // black wheel ring on a metal body; the center button is cut from the body itself
    wheel = '#18181a'; label = '#ececee'; center = b;
  } else if (f.wheel === 'tint') {
    wheel = mix(b, 'white', 55); label = mix(b, 'black', 40); center = mix(b, 'white', 20);
  } else {
    wheel = f.wheel; label = '#0b0b0b'; center = '#0b0b0c';
  }
  v['--wheel'] = wheel;
  v['--wheel-hi'] = mix(wheel, 'white', 12);
  v['--wheel-lo'] = mix(wheel, 'black', 14);
  v['--wheel-lbl'] = label;
  v['--center'] = center;
  v['--center-lo'] = mix(center, 'black', 12);
  return v;
}

function applySkin(shapeId, finishId) {
  const shape = findShape(shapeId);
  const finish = findFinish(finishId);
  document.body.dataset.shape = shape.id;
  document.body.dataset.material = finish.material;
  for (const [k, val] of Object.entries(finishVars(finish))) {
    document.documentElement.style.setProperty(k, val);
  }
  return { shape, finish };
}
