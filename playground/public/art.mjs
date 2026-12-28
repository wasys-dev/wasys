// SPDX-License-Identifier: MIT
const paths = {
  terminal: 'M4 5l7 7-7 7m9 0h7',
  restart: 'M3 4v6h6M3 10a9 9 0 1 1 1 7',
  power: 'M12 2v10M6 5a9 9 0 1 0 12 0',
  log: 'M4 3h16v18H4zM8 8h8m-8 4h8m-8 4h5',
  expand: 'M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6',
  shrink: 'M9 3v6H3m18 0h-6V3m0 18v-6h6M3 15h6v6',
  cpu: 'M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3m4 4h3m-3 6h3M9 19v3m6-3v3M2 9h3m-3 6h3',
  local: 'M2 4h20v13H2zM8 21h8m-4-4v4',
  arrow: 'M3 12h17m-6-6 6 6-6 6',
  external: 'M6 18 18 6M6 6h12v12',
  close: 'M5 5l14 14M5 19 19 5',
  play: 'M6 4l13 8-13 8z',
  github:
    'M9 22v-3c-4 1-4-2-6-3m12 6v-3c0-1-.2-2-1-2.5 3.5-.4 7-1.5 7-7a6 6 0 0 0-1.6-4 5 5 0 0 0-.1-4S18 1 15 3a14 14 0 0 0-6 0C6 1 4.7 1.5 4.7 1.5a5 5 0 0 0-.1 4A6 6 0 0 0 3 9.5c0 5.5 3.5 6.6 7 7-.8.5-1 1.5-1 2.5',
};
export const icon = (name) =>
  '<svg viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" fill="' +
  (name === 'play' ? 'currentColor' : 'none') +
  '"><path d="' +
  paths[name] +
  '"/></svg>';

// Pixel landscape drawn in integer columns so the ridges stay crisp.
const ctx = document.querySelector('#mountains').getContext('2d');
function rect(color, x, y, w, h) {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, h);
}
for (let y = -11; y <= 11; y++) {
  const r = Math.round(Math.sqrt(124 - y * y));
  rect('#ffbd67', 206 - r, 21 + y, r * 2 + 1, 1);
}
for (const [x, y] of [
  [34, 32],
  [105, 13],
  [226, 23],
]) {
  rect('#d3e3ff', x, y, 24, 2);
  rect('#d3e3ff', x + 5, y - 2, 12, 2);
  rect('#d3e3ff', x + 8, y - 4, 5, 2);
}
function peak(center, h, slope, light, shade) {
  for (let i = -90; i <= 90; i++) {
    const x = center + i;
    const rough = Math.sin(i * 0.42) * 1.4 + Math.cos(i * 0.17) * 2.3;
    const height = Math.round(h - Math.abs(i) * slope + rough);
    if (height <= 0) continue;
    const lit = i < rough;
    rect(lit ? light : shade, x, 58 - height, 1, height);
    const snow = Math.floor((height - h * 0.66) * (lit ? 1.3 : 0.75) + Math.cos(x * 0.65) * 3);
    if (snow > 0) rect(lit ? '#fff' : '#ddebff', x, 58 - height, 1, snow);
  }
}
peak(73, 25, 0.58, '#c5dcff', '#aacbfc');
peak(211, 22, 0.5, '#c5dcff', '#aacbfc');
peak(124, 38, 0.8, '#8bbdff', '#6194ef');
peak(161, 51, 0.87, '#67acff', '#3975ec');
peak(189, 31, 0.86, '#5497fb', '#2959d1');
for (let x = 0; x < 278; x++) {
  const h = Math.round((7 + 4 * Math.cos(x * 0.061) + 2 * Math.sin(x * 0.13)) * Math.min(1, x / 40));
  const base = 58 - h;
  rect('#194abf', x, base, 1, h);
  if (x > 17 && x % 4 === 0) {
    const size = Math.floor(2 + Math.pow(Math.cos(x * 0.043), 4) * 9 + 3 * Math.sin(x * 5));
    for (let j = 0; j < size; j++) {
      const w = Math.floor(j / 4);
      rect('#194abf', x - w, base - size + j, 1 + 2 * w, 1);
    }
  }
}
