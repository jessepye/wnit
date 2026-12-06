// The map-label source: our tiny vector-tile reader (on a real OpenFreeMap
// tile, cross-checked against Mapbox's reference decoder during development),
// tile math, and how the nearest label is picked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  clipRing,
  createLabelSource,
  inRings,
  labelName,
  lonLatOf,
  pickLabels,
  placesInTile,
  polygonsOf,
  rankLabels,
  rankTowns,
  readLayer,
  ringArea,
  ringLines,
  ringsOf,
  settle,
  tileOf,
  tilesFor,
} from '../src/labels.js';
import { makeFetch } from './helpers.mjs';

const TILE = { z: 14, x: 3852, y: 6774 }; // Houston: Third Ward, Museum District, MacGregor...
const bytes = readFileSync(new URL('./fixtures/tile-14-3852-6774.pbf', import.meta.url));
const THIRD_WARD = [29.72437, -95.3576];

test('reads the place layer of a real vector tile', () => {
  const layer = readLayer(bytes, 'place');
  assert.equal(layer.name, 'place');
  assert.equal(layer.extent, 4096);
  assert.equal(layer.features.length, 15);
  assert.ok(layer.features.every((f) => f.type === 1 && f.points.length === 1));
  assert.equal(readLayer(bytes, 'no-such-layer'), null);

  const places = placesInTile(bytes, TILE);
  const third = places.find((p) => p.props.name === 'Third Ward');
  assert.equal(third.cls, 'suburb');
  assert.ok(Math.abs(third.lat - 29.725) < 0.01 && Math.abs(third.lon + 95.357) < 0.01, `${third.lat},${third.lon}`);
  assert.equal(typeof third.props.rank, 'number');
});

test('tile math round-trips, and edge pins read their neighbors too', () => {
  const { x, y } = tileOf(29.72437, -95.3576, 14);
  assert.deepEqual([Math.floor(x), Math.floor(y)], [TILE.x, TILE.y]);
  const [lon, lat] = lonLatOf(x, y, 14);
  assert.ok(Math.abs(lon + 95.3576) < 1e-9 && Math.abs(lat - 29.72437) < 1e-9);

  const [cx, cy] = [TILE.x + 0.5, TILE.y + 0.5];
  const [mlon, mlat] = lonLatOf(cx, cy, 14); // middle of a tile: just that tile
  assert.deepEqual(tilesFor(mlat, mlon), [TILE]);
  assert.equal(tilesFor(...THIRD_WARD).length, 4, 'near a corner: the 2x2 block around it');
});

test('labels in the viewer language, falling back to the local name', () => {
  const props = { name: '北沢', 'name:en': 'Kitazawa', 'name:de': 'Kitazawa (de)' };
  assert.equal(labelName(props, 'en'), 'Kitazawa');
  assert.equal(labelName(props, 'de'), 'Kitazawa (de)');
  assert.equal(labelName(props, 'fr'), '北沢');
  assert.equal(labelName({ name: 'Mueller Community', name_en: 'Mueller Community' }, 'en'), 'Mueller Community');
});

test('nearest label wins, with bigger areas counting as a little closer', () => {
  const at = (cls, name, km) => ({ cls, props: { name }, lat: 30 + km / 111.2, lon: -97 });
  const rank = (places) => rankLabels(places, 30, -97).map((p) => p.name);
  // Third Ward (suburb, 140 m) beats Canfield Oaks (neighbourhood, 570 m)
  assert.deepEqual(rank([at('neighbourhood', 'Canfield Oaks', 0.57), at('suburb', 'Third Ward', 0.14)])[0], 'Third Ward');
  // Berlin: Kreuzberg (suburb, 610 m) beats Spring-Siedlung (neighbourhood, 500 m)
  assert.equal(rank([at('neighbourhood', 'Spring-Siedlung', 0.5), at('suburb', 'Kreuzberg', 0.61)])[0], 'Kreuzberg');
  // Mexico City: Colonia Roma Norte (160 m) beats the Roma suburb label (300 m)...
  const roma = rankLabels([at('neighbourhood', 'Colonia Roma Norte', 0.16), at('suburb', 'Roma', 0.3)], 30, -97);
  assert.deepEqual(pickLabels(roma).primary.name, 'Colonia Roma Norte');
  assert.deepEqual(pickLabels(roma).broader.map((p) => p.name), ['Roma'], '...and Roma becomes the larger area');
  // Tokyo: the chome block "Kitazawa 2" is skipped as an admin code
  assert.equal(rank([at('neighbourhood', 'Kitazawa 2', 0.12), at('quarter', 'Kitazawa', 0.27)])[0], 'Kitazawa');
  // too far away, or not a neighborhood-level label: nothing
  assert.deepEqual(rank([at('neighbourhood', 'Far Away', 2.5), at('city', 'Houston', 0.1)]), []);
  assert.deepEqual(pickLabels([]), { primary: null, broader: [] });
});

test('label source: fetches the tiles around the pin (missing tiles are fine)', async () => {
  const { fetchImpl, log } = makeFetch();
  const source = createLabelSource({ fetchImpl, languages: () => 'en-US' });
  const ranked = await source.nearby(...THIRD_WARD);
  const { primary } = pickLabels(ranked);
  assert.equal(primary.name, 'Third Ward');
  assert.equal(primary.cls, 'suburb');
  assert.ok(primary.km < 0.2, `${primary.km} km`);
  const tiles = log.filter((u) => u.endsWith('.pbf'));
  assert.equal(tiles.length, 4);
  await source.nearby(...THIRD_WARD);
  assert.equal(log.filter((u) => u.endsWith('.pbf')).length, 4, 'tiles are cached');
});

test("label source: how many neighborhood names are around a point (when the map's too far out to show them)", async () => {
  const { fetchImpl, log } = makeFetch();
  const source = createLabelSource({ fetchImpl, languages: () => 'en-US' });
  const ranked = await source.nearby(...THIRD_WARD);
  const n = await source.around(...THIRD_WARD);
  assert.ok(n >= ranked.length && n >= 3, `${n} names around, ${ranked.length} near the pin`);
  const tiles = log.filter((u) => u.endsWith('.pbf'));
  assert.equal(new Set(tiles).size, 9, 'the zoom 14 tile under it and the eight around (four recorded here, the rest missing)');
});

// ------------------------------------------------------- polygons in tiles

// A 10 x 10 square with a 4 x 4 hole, as a vector tile draws it: MoveTo, LineTo x3, ClosePath (twice).
const zz = (n) => (n << 1) ^ (n >> 31);
const SQUARE_WITH_HOLE = [
  9, zz(0), zz(0), 26, zz(10), zz(0), zz(0), zz(10), zz(-10), zz(0), 15,
  9, zz(3), zz(-7), 26, zz(0), zz(4), zz(4), zz(0), zz(0), zz(-4), 15,
];

test('ringsOf / polygonsOf: a polygon with a hole, from its drawing commands', () => {
  const rings = ringsOf(SQUARE_WITH_HOLE);
  assert.deepEqual(rings, [
    [[0, 0], [10, 0], [10, 10], [0, 10]],
    [[3, 3], [3, 7], [7, 7], [7, 3]],
  ]);
  assert.ok(ringArea(rings[0]) > 0 && ringArea(rings[1]) < 0, 'outer rings wind one way, holes the other');
  assert.deepEqual(polygonsOf(rings), [rings], 'one polygon, with its hole');
  assert.deepEqual(polygonsOf([...rings, rings[0]]).length, 2, 'another outer ring starts another polygon');
});

test('inRings: inside, in the hole, outside', () => {
  const rings = ringsOf(SQUARE_WITH_HOLE);
  assert.equal(inRings(rings, 1, 1), true);
  assert.equal(inRings(rings, 5, 5), false, 'in the hole');
  assert.equal(inRings(rings, 11, 5), false);
});

test('clipRing: cut to the tile square (tiles carry a margin beyond it)', () => {
  const big = [[-5, -5], [15, -5], [15, 15], [-5, 15]];
  const cut = clipRing(big, 10);
  assert.ok(cut.every(([x, y]) => x >= 0 && x <= 10 && y >= 0 && y <= 10));
  assert.equal(ringArea(cut), 200);
  assert.deepEqual(clipRing([[20, 20], [30, 20], [30, 30]], 10), [], 'all outside');
  const inside = [[2, 2], [8, 2], [8, 8], [2, 8]];
  assert.deepEqual(clipRing(inside, 10), inside, 'all inside: as it was');
});

test("ringLines: an outline's lines without the tile's own edges", () => {
  // a shape that goes on into the next tile on the right
  assert.deepEqual(ringLines([[2, 2], [10, 2], [10, 8], [2, 8]], 10), [[[10, 8], [2, 8], [2, 2], [10, 2]]]);
  assert.deepEqual(ringLines([[0, 0], [10, 0], [10, 10], [0, 10]], 10), [], 'all around it: no lines in this tile');
  assert.deepEqual(ringLines([[2, 2], [8, 2], [8, 8]], 10), [[[2, 2], [8, 2], [8, 8], [2, 2]]], 'inside: the whole ring');
});

// ------------------------------------------------------------ towns around

test('rankTowns: cities, towns, villages and hamlets within 30 km, nearest first', () => {
  const place = (cls, name, lat, lon) => ({ cls, props: { name, class: cls }, lat, lon });
  const towns = rankTowns(
    [
      place('town', 'Vega', 35.243, -102.428), // ~21 km from the pin
      place('city', 'Amarillo', 35.207, -101.834), // ~47 km
      place('hamlet', 'Tascosa', 35.522, -102.248),
      place('suburb', 'Not a town', 35.4, -102.3),
      place('town', 'Vega', 35.243, -102.428), // (the same label in two tiles)
    ],
    35.4,
    -102.3,
  );
  assert.deepEqual(towns.map((t) => [t.name, t.cls]), [['Tascosa', 'hamlet'], ['Vega', 'town']]);
  assert.ok(Math.abs(towns[1].km - 20.6) < 0.5, towns[1].km);
});

test('settle: in a town, near one, or ask (the edge of a town)', () => {
  const t = (cls, km, name = cls) => ({ name, cls, km });
  assert.deepEqual(settle([t('hamlet', 13), t('town', 21, 'Vega')]), { status: 'near', town: t('town', 21, 'Vega') }, 'hamlets are too small to be near');
  assert.deepEqual(settle([t('village', 1)]), { status: 'in', town: t('village', 1) });
  assert.equal(settle([t('village', 1.4), t('city', 3)]).town.cls, 'city', 'the one you are most clearly in');
  assert.deepEqual(settle([t('town', 3)]), { status: 'unsure', town: null }, 'just past where a town usually ends');
  assert.deepEqual(settle([t('city', 9)]), { status: 'unsure', town: null }, 'cities reach further');
  assert.deepEqual(settle([t('hamlet', 2)]), { status: 'none', town: null });
  assert.deepEqual(settle([]), { status: 'none', town: null });
});
