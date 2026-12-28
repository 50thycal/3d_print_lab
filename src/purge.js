// How much filament the printer flushes out when it changes from one color to another, in mm³.
// Bambu Studio fills this in for projects it makes itself, but not for a file that leaves it out: black to brown was then 0.
// The numbers follow its own calculation, src/libslic3r/FlushVolCalc.cpp and FlushVolPredictor.cpp, for a standard nozzle of a two-nozzle printer.

const inNozzle = 92; // mm³ of the old color that is still in the nozzle: nozzle_volume of the X2D
const most = 900;
const alike = 5; // colors closer than this (CIEDE2000) count as the measured color

// Measured by Bambu Lab: from the color of the row to the color of the column, in the same order. 0 was not measured.
// resources/flush/flush_data_dual_standard.txt
const measured = [
  ['#000000', 0, 900, 450, 540, 600, 900, 570, 900, 810, 480, 270, 540, 900, 900, 900, 0, 900, 630, 900],
  ['#FFFFFF', 90, 0, 240, 120, 90, 90, 90, 90, 120, 90, 0, 90, 150, 150, 120, 120, 120, 120, 90],
  ['#545454', 90, 360, 0, 120, 270, 330, 270, 390, 270, 120, 150, 180, 300, 240, 300, 120, 240, 270, 300],
  ['#8E9089', 270, 330, 300, 0, 240, 240, 240, 390, 210, 270, 300, 180, 240, 240, 240, 210, 240, 210, 270],
  ['#C12E1F', 150, 900, 300, 570, 0, 450, 390, 630, 420, 330, 210, 300, 660, 240, 180, 210, 270, 540, 360],
  ['#F4EE2A', 150, 900, 390, 450, 180, 0, 270, 570, 120, 330, 330, 240, 90, 330, 420, 240, 150, 360, 240],
  ['#0086D6', 150, 420, 120, 480, 240, 360, 0, 390, 120, 150, 150, 120, 0, 330, 330, 150, 300, 150, 270],
  ['#F7E6DE', 90, 90, 120, 120, 90, 60, 90, 0, 90, 90, 120, 120, 120, 150, 120, 150, 120, 90, 120],
  ['#00AE42', 150, 900, 240, 330, 210, 270, 0, 360, 0, 180, 180, 240, 300, 300, 390, 180, 300, 360, 270],
  ['#5E43B7', 90, 630, 150, 210, 210, 330, 180, 510, 240, 0, 150, 120, 540, 270, 420, 150, 330, 270, 330],
  ['#482960', 90, 900, 240, 510, 360, 420, 330, 510, 390, 270, 0, 300, 660, 360, 510, 180, 540, 450, 600],
  ['#0056B8', 90, 780, 270, 270, 330, 630, 180, 840, 270, 270, 150, 0, 630, 450, 0, 240, 510, 240, 510],
  ['#FEC600', 90, 900, 390, 600, 180, 150, 330, 600, 180, 270, 330, 300, 0, 390, 570, 240, 150, 510, 300],
  ['#EC008C', 90, 900, 240, 270, 120, 360, 270, 660, 330, 270, 270, 210, 510, 0, 120, 180, 0, 360, 570],
  ['#F5547C', 90, 900, 180, 180, 150, 270, 270, 540, 300, 210, 240, 210, 330, 120, 0, 180, 150, 300, 330],
  ['#6F5034', 180, 660, 180, 240, 240, 390, 330, 420, 300, 300, 180, 300, 270, 210, 240, 0, 240, 270, 360],
  ['#FF9016', 0, 900, 240, 270, 150, 330, 240, 390, 240, 270, 180, 240, 210, 210, 210, 180, 0, 300, 270],
  ['#00B1B7', 210, 480, 300, 180, 300, 300, 150, 390, 120, 270, 270, 150, 330, 270, 270, 210, 270, 0, 240],
  ['#BECF00', 270, 450, 270, 270, 150, 90, 300, 300, 180, 270, 210, 240, 210, 240, 150, 150, 150, 270, 0],
];

const { abs, atan2, cos, exp, hypot, max, min, PI, sin, sqrt } = Math;
const channels = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255);
const radians = degrees => degrees * PI / 180;
const brightness = ([red, green, blue]) => red * 0.3 + green * 0.59 + blue * 0.11;

function lab(rgb) {
  const [r, g, b] = rgb.map(value => (value > 0.04045 ? ((value + 0.055) / 1.055) ** 2.4 : value / 12.92) * 100);
  const [x, y, z] = [
    (0.412453 * r + 0.35758 * g + 0.180423 * b) / 95.0489,
    (0.212671 * r + 0.71516 * g + 0.072169 * b) / 100,
    (0.019334 * r + 0.119193 * g + 0.950227 * b) / 108.884,
  ].map(value => value > 0.008856 ? Math.cbrt(value) : 7.787 * value + 0.137931);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

/** How different two colors look: CIEDE2000. */
export function colorDistance(from, to) {
  const [[l1, a1, b1], [l2, a2, b2]] = [from, to].map(hex => lab(channels(hex)));
  const seventh = value => sqrt(value ** 7 / (value ** 7 + 25 ** 7));
  const stretch = 1 + 0.5 * (1 - seventh((hypot(a1, b1) + hypot(a2, b2)) / 2));
  const polar = (a, b) => [hypot(a * stretch, b), a || b ? (atan2(b, a * stretch) + 2 * PI) % (2 * PI) : 0];
  const [[c1, h1], [c2, h2]] = [polar(a1, b1), polar(a2, b2)];
  const grey = c1 * c2 === 0;
  const turn = grey ? 0 : h2 - h1 > PI ? h2 - h1 - 2 * PI : h2 - h1 < -PI ? h2 - h1 + 2 * PI : h2 - h1;
  const [light, chroma, hue] = [l2 - l1, c2 - c1, 2 * sqrt(c1 * c2) * sin(turn / 2)];
  const middle = grey ? h1 + h2 : abs(h1 - h2) <= PI ? (h1 + h2) / 2 : h1 + h2 < 2 * PI ? (h1 + h2) / 2 + PI : (h1 + h2) / 2 - PI;
  const [lightness, strength] = [((l1 + l2) / 2 - 50) ** 2, (c1 + c2) / 2];
  const wave = 1 - 0.17 * cos(middle - radians(30)) + 0.24 * cos(2 * middle) + 0.32 * cos(3 * middle + radians(6)) - 0.2 * cos(4 * middle - radians(63));
  const byLight = light / (1 + 0.015 * lightness / sqrt(20 + lightness));
  const byChroma = chroma / (1 + 0.045 * strength);
  const byHue = hue / (1 + 0.015 * strength * wave);
  const blue = -sin(2 * radians(30) * exp(-(((middle - radians(275)) / radians(25)) ** 2))) * 2 * seventh(strength);
  return sqrt(byLight ** 2 + byChroma ** 2 + byHue ** 2 + blue * byChroma * byHue);
}

/** Hue in radians, saturation and value. */
function hsv([r, g, b]) {
  const high = max(r, g, b);
  const spread = high - min(r, g, b);
  const hue = spread < 0.001 ? 0 : high === r ? (g - b) / spread % 6 : high === g ? (b - r) / spread + 2 : (r - g) / spread + 4;
  return [hue * PI / 3, high < 0.001 ? 0 : spread / high, high];
}

/** From one color to another. */
export function purgeVolume(from, to) {
  const known = hex => measured.findIndex(([color]) => colorDistance(color, hex) <= alike);
  const [row, column] = [known(from), known(to)];
  const test = row >= 0 && column >= 0 ? measured[row][column + 1] : 0;
  if (test) return min(test, most);
  const [source, target] = [channels(from), channels(to)];
  const [[h1, s1, v1], [h2, s2, v2]] = [hsv(source), hsv(target)];
  const step = brightness(target) - brightness(source);
  let tint = min(1.2, hypot(cos(h1) * s1 * v1 - cos(h2) * s2 * v2, sin(h1) * s1 * v1 - sin(h2) * s2 * v2));
  // A lighter color shows what is left of a darker one much more than the other way round.
  if (step < 0) tint = min(0.67 * v2 + 0.33 * v1, tint);
  const byLight = step >= 0 ? step ** 0.7 * 560 : -step * 80;
  const byTint = tint * 230;
  const volume = Math.floor(max(60, sqrt(byTint ** 2 + byLight ** 2 + byTint * byLight)));
  const toBlack = brightness(target) * 255 < 75 / 255 && brightness(source) * 255 > 180 / 255;
  return min(most, Math.floor(volume * (toBlack ? 1.3 : 1) + inNozzle));
}

/** Every change on one nozzle, row by row: from the first color to the first, to the second, and so on. */
export const purgeTable = colors => colors.flatMap((from, row) => colors.map((to, column) => row === column ? 0 : purgeVolume(from, to)));
