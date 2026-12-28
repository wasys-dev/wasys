// SPDX-License-Identifier: MIT
// Compare small regions in the actual X11 frame. The calculator has a
// black border, a white readout and a single digit on its right at startup.
export function inspectFrame(rgba) {
  const red = (x, y) => rgba[(y * 640 + x) * 4];
  const dark = (x0, y0, w, h) => {
    let n = 0,
      total = 0;
    for (let y = y0; y < y0 + h; y++)
      for (let x = x0; x < x0 + w; x++)
        if (red(x, y) < 20) {
          n++;
          total += x;
        }
    return { n, mean: total / n };
  };
  const pupil = dark(368, 145, 76, 80);
  let digit = '';
  for (let y = 31; y < 47; y++) for (let x = 258; x < 284; x++) digit += red(x, y) < 20 ? '#' : '.';
  return {
    ready:
      red(53, 51) > 200 &&
      red(401, 165) > 200 &&
      red(407, 106) < 20 &&
      dark(96, 273, 26, 12).n > 5 &&
      digit.includes('#') &&
      pupil.n > 280 &&
      pupil.n < 800,
    x: pupil.mean,
    digit,
  };
}
