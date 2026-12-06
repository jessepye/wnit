// The basemap's day and night palettes (src/mapstyle.js).
// tests/fixtures/style-positron.json is OpenFreeMap's Positron style as
// recorded in December 2026 (style © OpenMapTiles, CC BY 4.0).
// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { THEME } from '../src/hoodmap.js';
import { DAY, NIGHT, dayStyle, isGround, nightStyle, withGroundFirst, withStateLines } from '../src/mapstyle.js';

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

/** Hue in degrees and saturation (0..1) of a color. */
function hueSat(color) {
  const [r, g, b] = rgb(color).map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (!d) return { hue: 0, sat: 0 };
  const hue = max === r ? 60 * (((g - b) / d) % 6) : max === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
  return { hue: (hue + 360) % 360, sat: d / (1 - Math.abs(max + min - 1)) };
}

/** Every color string inside a paint value (plain or an expression). */
const colorsIn = (value) =>
  Array.isArray(value) ? value.flatMap(colorsIn) : typeof value === 'string' && rgb(value) ? [value] : [];

const THEMES = [
  { name: 'day', palette: DAY, make: dayStyle, shapesAre: (L) => L > 0.3, textIs: (L) => L < 0.2, shapes: 'light', text: 'dark' },
  { name: 'night', palette: NIGHT, make: nightStyle, shapesAre: (L) => L < 0.2, textIs: (L) => L > 0.25, shapes: 'dark', text: 'light' },
];

// --------------------------------------------------------------- tests

test('leaves the style it is given alone', () => {
  const before = JSON.stringify(positron);
  for (const { make } of THEMES) {
    const out = make(positron);
    assert.equal(out.layers.length, positron.layers.length + 1); // + state lines
    for (const layer of positron.layers) assert.ok(out.layers.some((l) => l.id === layer.id), layer.id);
    assert.deepEqual(out.sources, positron.sources);
  }
  assert.equal(JSON.stringify(positron), before);
});

test("built-up areas' shade right on the land, under parks and water, so WNIT's colors can go over it", () => {
  const before = positron.layers.map((l) => l.id);
  assert.ok(before.indexOf('landuse_residential') > before.indexOf('water'), "Positron draws it over the water and parks (so it washed out WNIT's colors)");
  const style = withGroundFirst(positron);
  assert.deepEqual(style.layers.slice(0, 2).map((l) => l.id), ['background', 'landuse_residential']);
  assert.equal(style.layers.length, positron.layers.length, 'nothing lost');
  assert.deepEqual(style.layers.slice(2).map((l) => l.id), before.filter((id) => !['background', 'landuse_residential'].includes(id)), 'the rest in order');
  assert.equal(positron.layers[0].id, 'background', '(the input as it was)');
  for (const { make } of THEMES) assert.deepEqual(make(positron).layers.slice(0, 2).map((l) => l.id), ['background', 'landuse_residential']);
  assert.equal(isGround({ type: 'fill', 'source-layer': 'park' }), false);
});

test('state and province lines from zoom 3, not just from 8', () => {
  const style = withStateLines(positron);
  const i = style.layers.findIndex((l) => l.id === 'boundary_state');
  const states = style.layers[i];
  assert.ok(states, 'a layer for states');
  assert.ok(states.minzoom <= 4, `from zoom ${states.minzoom}`);
  assert.equal(states['source-layer'], 'boundary');
  assert.deepEqual(states.filter[1], ['==', ['get', 'admin_level'], 4]);
  assert.equal(states.paint['line-dasharray'], undefined, 'solid, like Google Maps');
  // right before Positron's own line for levels 3-6, which now leaves level 4 out
  const rest = style.layers[i + 1];
  assert.equal(rest.id, 'boundary_3');
  assert.equal(rest.minzoom, 8);
  assert.deepEqual(rest.filter.at(-1), ['!', ['==', ['get', 'admin_level'], 4]]);
  // recolored like the other borders
  for (const { make, palette } of THEMES) {
    assert.equal(make(positron).layers.find((l) => l.id === 'boundary_state').paint['line-color'], palette.boundary);
  }
  // a style without Positron's layer is left as it is
  const other = { ...positron, layers: positron.layers.filter((l) => l.id !== 'boundary_3') };
  assert.equal(withStateLines(other), other);
});

for (const t of THEMES) {
  test(`${t.name}: every color recolored (${t.shapes} shapes, ${t.text} text)`, () => {
    const style = t.make(positron);
    let checked = 0;
    for (const layer of style.layers) {
      for (const [prop, value] of Object.entries(layer.paint || {})) {
        if (!/color/.test(prop)) continue;
        for (const c of colorsIn(value)) {
          checked++;
          const ok = prop === 'text-color' ? t.textIs(luminance(c)) : t.shapesAre(luminance(c));
          assert.ok(ok, `${layer.id} ${prop} ${c}`);
        }
      }
    }
    assert.ok(checked > 50, `checked ${checked} colors`);
    // every label got a text color, except road shields (dark text on a light sign)
    for (const layer of style.layers) {
      if (layer.type === 'symbol' && layer.layout?.['text-field'] && !/shield/.test(layer.id)) {
        assert.ok(layer.paint?.['text-color'], `${layer.id} has a text color`);
      }
    }
  });

  test(`${t.name}: streets lighter than land, warm highways, blue water, green parks`, () => {
    const P = t.palette;
    assert.ok(luminance(P.street) > luminance(P.land), 'streets are lighter than the land');
    assert.ok(luminance(P.mainRoad) >= luminance(P.street));
    const [hr, , hb] = rgb(P.highway);
    assert.ok(hr > hb, 'highways are warm');
    const [wr, , wb] = rgb(P.water);
    assert.ok(wb > wr, 'water is blue');
    const [pr, pg] = rgb(P.park);
    assert.ok(pg > pr, 'parks are green');
  });

  test(`${t.name}: every label is readable (WCAG AA, 4.5:1)`, () => {
    const P = t.palette;
    const pairs = [
      ['street names', P.roadText, P.land],
      ['towns and cities', P.placeText, P.land],
      ['small places', P.minorPlaceText, P.land],
      ['states', P.regionText, P.land],
      ['countries', P.countryText, P.land],
      ['water names', P.waterText, P.water],
      ['neighborhood map names', THEME[t.name === 'day' ? 'light' : 'dark'].text, P.land],
    ];
    for (const [what, fg, bg] of pairs) {
      const ratio = contrast(fg, bg);
      assert.ok(ratio >= 4.5, `${what}: ${fg} on ${bg} is ${ratio.toFixed(2)}:1`);
    }
  });
}

test('neighborhood tints never look like parks, water or the orange outline', () => {
  const park = hueSat(DAY.park).hue;
  const water = hueSat(DAY.water).hue;
  for (const theme of ['light', 'dark']) {
    for (const c of THEME[theme].colors) {
      const { hue, sat } = hueSat(c);
      if (sat < 0.15) continue; // a gray
      const away = (h) => Math.min(Math.abs(hue - h), 360 - Math.abs(hue - h));
      assert.ok(away(park) > 25, `${theme} ${c} (hue ${hue.toFixed(0)}°) is not park green (${park.toFixed(0)}°)`);
      assert.ok(away(water) > 15, `${theme} ${c} (hue ${hue.toFixed(0)}°) is not water blue (${water.toFixed(0)}°)`);
      assert.ok(!(hue >= 15 && hue <= 35), `${theme} ${c} (hue ${hue.toFixed(0)}°) is not orange`);
    }
    // the four most-used slots are clearly different hues
    const hues = THEME[theme].colors.slice(0, 4).map((c) => hueSat(c).hue);
    for (let i = 0; i < hues.length; i++) {
      for (let j = i + 1; j < hues.length; j++) {
        const d = Math.min(Math.abs(hues[i] - hues[j]), 360 - Math.abs(hues[i] - hues[j]));
        assert.ok(d >= 50, `${theme}: slots ${i} and ${j} are ${d.toFixed(0)}° apart`);
      }
    }
  }
});
