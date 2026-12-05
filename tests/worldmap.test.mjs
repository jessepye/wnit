import assert from 'node:assert/strict';
import { test } from 'node:test';

import { THEME } from '../src/hoodmap.js';
import { openPmtilesFile } from './helpers.mjs';
import { WORLD_FILL, createWorldLayers, createWorldLookup, opacities, pickName, tilesOver, worldUrl } from '../src/worldmap.js';

const at = (href) => new URL(href);

test('worldUrl: next to the city maps on the CDN', () => {
  const site = at('https://whatneighborhoodisthis.com/');
  assert.equal(worldUrl('https://d123.cloudfront.net/hoods/', site), 'https://d123.cloudfront.net/world/world.pmtiles');
  assert.equal(worldUrl('', site), '', 'no CDN: no world map');
  // ?world= only counts on localhost (nobody can hand out links that point the site elsewhere)
  assert.equal(worldUrl('https://d123.cloudfront.net/hoods/', at('https://whatneighborhoodisthis.com/?world=https://evil.test/w.pmtiles')),
    'https://d123.cloudfront.net/world/world.pmtiles');
});

test('worldUrl: a city-map folder relative to the page (tests), or a broken one', () => {
  assert.equal(worldUrl('/tests/fixtures/hoods-remote/', at('http://127.0.0.1:8000/')), 'http://127.0.0.1:8000/tests/fixtures/world/world.pmtiles');
  assert.equal(worldUrl('https://[broken/', at('https://whatneighborhoodisthis.com/')), '');
});

test('worldUrl: ?world= on localhost, relative to the page; empty turns it off', () => {
  assert.equal(worldUrl('', at('http://localhost:8000/?world=tests/fixtures/world/world-test.pmtiles')),
    'http://localhost:8000/tests/fixtures/world/world-test.pmtiles');
  assert.equal(worldUrl('https://d123.cloudfront.net/hoods/', at('http://127.0.0.1:8000/?world=')), '');
});

test('opacities: countries far out, then states, counties closer in, handed over to a city map up close', () => {
  const t = WORLD_FILL.light;
  const o = opacities(t);
  const stops = (expr) => expr.slice(3); // ['interpolate', ['linear'], ['zoom'], z, v, z, v...]
  assert.deepEqual(stops(o['world-countries']), [3, t.land, 4, 0]);
  assert.deepEqual(stops(o['world-regions']), [3, 0, 4, t.land, 6, t.land, 7, 0]);
  assert.deepEqual(stops(o['world-districts']), [6, 0, 7, t.land], 'counties stay at every zoom');
  assert.equal(o['world-seas'], undefined, 'water stays plain');
  const dimmed = opacities(t, { dimmed: true });
  assert.deepEqual(stops(dimmed['world-districts']), [6, 0, 7, t.land, 8, t.land, 9, 0]);
  // county names come in with the county tints, and leave with them where a city map takes over
  assert.deepEqual(stops(o['world-district-labels']), [7.8, 0, 8.1, 1]);
  assert.deepEqual(stops(dimmed['world-district-labels']), [7.8, 0, 8.1, 1, 9, 0], 'gone by 9, with the county tints');
  // every fade's zooms go up (MapLibre rejects them otherwise)
  for (const expr of [...Object.values(o), ...Object.values(dimmed)]) {
    const z = stops(expr).filter((_, i) => i % 2 === 0);
    assert.deepEqual(z, [...z].sort((a, b) => a - b), JSON.stringify(expr));
    assert.equal(new Set(z).size, z.length);
  }
  // a city map takes over only from zoom 8 (when its data loads), so nothing jumps at 8
  assert.ok(WORLD_FILL.dark.land < THEME.dark.fill && WORLD_FILL.light.land < THEME.light.fill, 'fainter than the city maps');
});

test('pickName: the level tinted at this zoom', () => {
  const f = (layer, properties) => ({ layer: { id: layer }, properties });
  const here = [
    f('world-districts', { name: 'Oldham County', region: 'Texas', country: 'United States' }),
    f('world-regions', { name: 'Texas', country: 'United States' }),
    f('world-countries', { name: 'United States', iso: 'USA' }),
  ];
  assert.deepEqual(pickName(here, 2), { name: 'United States', country: null });
  assert.deepEqual(pickName(here, 6), { name: 'Texas', country: 'United States' });
  assert.deepEqual(pickName(here, 9), { name: 'Oldham County', country: 'United States' });
  assert.deepEqual(pickName(here.slice(1), 9), { name: 'Texas', country: 'United States' }, 'no county there: the state');
  assert.equal(pickName([], 6), null);
});

test('tilesOver: the tiles a bounding box covers', () => {
  // Oldham County, Texas
  assert.deepEqual(tilesOver([-103.06, 35.17, -102.15, 35.64], 8), { z: 8, x0: 54, x1: 55, y0: 100, y1: 101 });
  assert.deepEqual(tilesOver([-103.06, 35.17, -102.15, 35.64], 6), { z: 6, x0: 13, x1: 13, y0: 25, y1: 25 });
  assert.deepEqual(tilesOver([170, -90, 180, -60], 1), { z: 1, x0: 1, x1: 1, y0: 1, y1: 1 }, 'the poles and the antimeridian stay on the map');
});

// A stand-in for MapLibre: just the style calls createWorldLayers makes.
function fakeMap(layerIds) {
  const handlers = {};
  const styleLayers = (ids) => ids.map((id) => ({
    id,
    type: id === 'waterway' ? 'line' : id === 'place' || id.startsWith('hoods-label') ? 'symbol' : 'fill',
    source: 'openmaptiles',
    'source-layer': id.startsWith('hoods-') ? undefined : id,
    paint: id === 'water' ? { 'fill-color': '#9ecdf3' } : {},
  }));
  let layers = styleLayers(layerIds);
  let sources = {};
  return {
    /** setStyle: a new style, without our layers */
    newStyle(ids) {
      layers = styleLayers(ids);
      sources = {};
      this.fire('styledataloading');
      this.fire('style.load');
    },
    layout: {},
    paint: {},
    on(name, fn) {
      (handlers[name] ||= []).push(fn);
    },
    fire(name) {
      for (const fn of handlers[name] || []) fn();
    },
    getStyle: () => ({ layers }),
    getSource: (id) => sources[id],
    addSource(id, s) {
      sources[id] = s;
    },
    getLayer: (id) => layers.find((l) => l.id === id),
    addLayer(layer, before) {
      const i = before ? layers.findIndex((l) => l.id === before) : layers.length;
      layers.splice(i < 0 ? layers.length : i, 0, layer);
    },
    setLayoutProperty(id, k, v) {
      this.layout[id] = { ...this.layout[id], [k]: v };
    },
    setPaintProperty(id, k, v) {
      this.paint[id] = { ...this.paint[id], [k]: v };
    },
    ids: () => layers.map((l) => l.id),
  };
}

function fakePmtiles({ missing = false } = {}) {
  const added = [];
  globalThis.pmtiles = {
    Protocol: class {
      tile = () => {};
      add(archive) {
        added.push(archive.url);
      }
    },
    PMTiles: class {
      constructor(url) {
        this.url = url;
      }
      async getHeader() {
        if (missing) throw new Error('HTTP 404');
        return { maxZoom: 8 };
      }
    },
  };
  return added;
}

test('createWorldLayers: under the city maps, water drawn again over the land tints, county names under the town names', async () => {
  fakePmtiles();
  const map = fakeMap(['background', 'park', 'water', 'landuse_residential', 'waterway', 'hoods-fill-1', 'building', 'hoods-label-1', 'place']);
  let ready = 0;
  const world = createWorldLayers(map, { url: 'https://cdn.test/world/world.pmtiles', lib: { addProtocol() {} }, onReady: () => ready++ });
  map.fire('style.load');
  await world.loaded;
  assert.equal(world.available, true);
  assert.equal(ready, 1);
  assert.deepEqual(map.getSource('world'), { type: 'vector', url: 'pmtiles://https://cdn.test/world/world.pmtiles' });
  assert.deepEqual(map.ids(), [
    'background', 'park', 'water', 'landuse_residential', 'waterway',
    'world-countries', 'world-regions', 'world-districts', 'world-water', 'hoods-fill-1', 'building',
    'world-district-labels', 'hoods-label-1', 'place',
  ]);
  const names = map.getLayer('world-district-labels');
  assert.equal(names['source-layer'], 'district-labels');
  assert.deepEqual(names.layout['text-field'], ['get', 'name']);
  assert.equal(map.paint['world-district-labels']['text-opacity'].at(-1), 1);
  assert.equal(map.getLayer('world-water')['source-layer'], 'water');
  assert.deepEqual(map.getLayer('world-water').paint, { 'fill-color': '#9ecdf3' });
  assert.equal(map.layout['world-regions'].visibility, 'visible');

  world.setVisible(false);
  for (const id of ['world-countries', 'world-regions', 'world-districts', 'world-water', 'world-district-labels']) assert.equal(map.layout[id].visibility, 'none');
  world.setVisible(true);
  world.setDimmed(true);
  assert.equal(map.paint['world-districts']['fill-opacity'].at(-1), 0, 'faded out up close');
  assert.equal(map.paint['world-district-labels']['text-opacity'].at(-1), 0, 'names too');

  // a new style (light/dark switch): drawn again, as it was (dimmed, here)
  map.paint = {};
  map.newStyle(['background', 'water', 'waterway', 'building', 'place']);
  assert.deepEqual(map.ids(), ['background', 'water', 'world-countries', 'world-regions', 'world-districts', 'world-water', 'waterway', 'building', 'world-district-labels', 'place']);
  assert.equal(map.paint['world-districts']['fill-opacity'].at(-1), 0);
});

test('createWorldLayers: no file (yet) -> nothing drawn, not available', async () => {
  fakePmtiles({ missing: true });
  const map = fakeMap(['background', 'water', 'waterway']);
  const warn = console.warn;
  console.warn = () => {};
  try {
    const world = createWorldLayers(map, { url: 'https://cdn.test/world/missing.pmtiles', lib: { addProtocol() {} } });
    map.fire('style.load');
    await world.loaded;
    assert.equal(world.available, false);
    assert.equal(map.getSource('world'), undefined);
    assert.equal(world.nameInView(), null);
  } finally {
    console.warn = warn;
  }
  const none = createWorldLayers(fakeMap([]), { url: '' });
  await none.loaded;
  assert.equal(none.available, false);
});

// ------------------------------------------------------------ the lookup

// The small world map of Texas, northern Mexico and the Gulf that the end-to-end tests use
// (scripts/worldmap/build.py --bbox=-107,25,-93,37), read with the site's own pmtiles.js.
const FIXTURE = new URL('./fixtures/world/world-test.pmtiles', import.meta.url);
const lookup = () => createWorldLookup({ url: 'fixture', open: () => openPmtilesFile(FIXTURE) });

test('createWorldLookup: no file address, no lookup', () => {
  assert.equal(createWorldLookup({ url: '' }), null);
});

test('createWorldLookup.at: the county, state and country under a pin', async () => {
  const w = lookup();
  assert.deepEqual(await w.at(35.4, -102.3), {
    district: 'Oldham County', region: 'Texas', country: 'United States', iso: 'USA', land: true, sea: null, coast: null,
  });
  const mx = await w.at(25.67, -100.31); // Monterrey
  assert.deepEqual([mx.region, mx.country, mx.iso, mx.land], ['Nuevo León', 'Mexico', 'MEX', true]);
  assert.ok(mx.district, 'a municipio');
});

test('createWorldLookup.at: at sea, the sea and the nearest coast', async () => {
  const w = await lookup().at(28.9, -94.6); // off Galveston
  assert.deepEqual([w.land, w.sea, w.district], [false, 'Gulf of Mexico', null]);
  assert.deepEqual(w.coast, { region: 'Texas', country: 'United States' });
});

test('createWorldLookup.outline: a county put together from the tiles it spans', async () => {
  const w = lookup();
  const o = await w.outline('districts', 35.4, -102.3);
  assert.equal(o.name, 'Oldham County');
  assert.equal(o.from, 'world');
  assert.equal(o.geometry.type, 'MultiPolygon');
  const pts = o.geometry.coordinates.flat(2);
  const [lons, lats] = [pts.map((p) => p[0]), pts.map((p) => p[1])];
  // Oldham County runs from about 102.17°W to 103.04°W and 35.18°N to 35.62°N
  assert.ok(Math.abs(Math.min(...lons) + 103.04) < 0.02 && Math.abs(Math.max(...lons) + 102.17) < 0.02, `${Math.min(...lons)} ${Math.max(...lons)}`);
  assert.ok(Math.abs(Math.min(...lats) - 35.18) < 0.02 && Math.abs(Math.max(...lats) - 35.62) < 0.02, `${Math.min(...lats)} ${Math.max(...lats)}`);
  assert.equal(o.edges.type, 'MultiLineString');
  assert.ok(o.edges.coordinates.length >= 1);

  const tx = await w.outline('regions', 35.4, -102.3);
  assert.equal(tx.name, 'Texas');
  const txLons = tx.geometry.coordinates.flat(2).map((p) => p[0]);
  assert.ok(Math.min(...txLons) < -106.5 && Math.max(...txLons) > -93.6, 'all of Texas');
});
