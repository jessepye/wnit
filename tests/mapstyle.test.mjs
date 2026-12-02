// Dark mode: the night recoloring of the basemap (src/mapstyle.js).
// tests/fixtures/style-positron.json is OpenFreeMap's Positron style as
// recorded in December 2026 (style © OpenMapTiles, CC BY 4.0).
// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { THEME } from '../src/hoodmap.js';
import { NIGHT, nightStyle } from '../src/mapstyle.js';

const positron = JSON.parse(readFileSync(new URL('./fixtures/style-positron.json', import.meta.url)));

// ------------------------------------------------- tiny color toolkit

function rgb(color) {
  const c = color.trim().toLowerCase();
  let m = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (m) {
    const h = m[1].length === 3 ? [...m[1]].map((x) => x + x).join('') : m[1];
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  }
  m = c.match(/^rgba?\(([^)]+)\)$/);
  if (m) return m[1].split(',').slice(0, 3).map((x) => parseFloat(x));
  m = c.match(/^hsla?\(([^)]+)\)$/);
  if (m) {
    const [h, s, l] = m[1].split(',').map((x) => parseFloat(x));
    const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
    const f = (n) => {
      const k = (n + h / 30) % 12;
      return 255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
    };
    return [f(0), f(8), f(4)];
  }
  return null;
}

/** WCAG relative luminance, 0 (black) to 1 (white). */
function luminance(color) {
  const [r, g, b] = rgb(color).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

/** Every color string inside a paint value (plain or an expression). */
const colorsIn = (value) =>
  Array.isArray(value) ? value.flatMap(colorsIn) : typeof value === 'string' && rgb(value) ? [value] : [];

// --------------------------------------------------------------- tests

test('leaves the light style it is given alone', () => {
  const before = JSON.stringify(positron);
  const night = nightStyle(positron);
  assert.equal(JSON.stringify(positron), before);
  assert.equal(night.layers.length, positron.layers.length);
  assert.deepEqual(night.sources, positron.sources);
});

test('no light color is left: dark shapes, light text', () => {
  const night = nightStyle(positron);
  let checked = 0;
  for (const layer of night.layers) {
    for (const [prop, value] of Object.entries(layer.paint || {})) {
      if (!/color/.test(prop)) continue;
      for (const c of colorsIn(value)) {
        checked++;
        if (prop === 'text-color') assert.ok(luminance(c) > 0.25, `${layer.id} ${prop} ${c} is light enough to read`);
        else assert.ok(luminance(c) < 0.2, `${layer.id} ${prop} ${c} is dark`);
      }
    }
  }
  assert.ok(checked > 50, `checked ${checked} colors`);
  // every label layer got a night text color, except road shields (dark text on a light sign)
  for (const layer of night.layers) {
    if (layer.type === 'symbol' && layer.layout?.['text-field'] && !/shield/.test(layer.id)) {
      assert.ok(layer.paint?.['text-color'], `${layer.id} has a text color`);
    }
  }
});

test('the night palette: streets lighter than land, warm highways, navy water', () => {
  assert.ok(luminance(NIGHT.street) > luminance(NIGHT.land));
  assert.ok(luminance(NIGHT.mainRoad) > luminance(NIGHT.street));
  assert.ok(luminance(NIGHT.water) < luminance(NIGHT.land));
  const [r, , b] = rgb(NIGHT.highway);
  assert.ok(r > b, 'highways are warm');
  const [wr, , wb] = rgb(NIGHT.water);
  assert.ok(wb > wr, 'water is blue');
});

test('every label is readable (WCAG AA, 4.5:1)', () => {
  const pairs = [
    ['street names', NIGHT.roadText, NIGHT.land],
    ['towns and cities', NIGHT.placeText, NIGHT.land],
    ['small places', NIGHT.minorPlaceText, NIGHT.land],
    ['states', NIGHT.regionText, NIGHT.land],
    ['countries', NIGHT.countryText, NIGHT.land],
    ['water names', NIGHT.waterText, NIGHT.water],
    ['neighborhood map names (dark)', THEME.dark.text, NIGHT.land],
    ['neighborhood map names (light)', THEME.light.text, positron.layers[0].paint['background-color']],
  ];
  for (const [what, fg, bg] of pairs) {
    const ratio = contrast(fg, bg);
    assert.ok(ratio >= 4.5, `${what}: ${fg} on ${bg} is ${ratio.toFixed(2)}:1`);
  }
});
