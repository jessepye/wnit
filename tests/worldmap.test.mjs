import assert from 'node:assert/strict';
import { test } from 'node:test';

import { THEME } from '../src/hoodmap.js';
import { WORLD_FILL, createWorldLayers, opacities, pickName, worldUrl } from '../src/worldmap.js';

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

test('opacities: countries far out, states closer in, handed over to a city map up close', () => {
  const t = WORLD_FILL.light;
  const o = opacities(t);
  const stops = (expr) => expr.slice(3); // ['interpolate', ['linear'], ['zoom'], z, v, z, v...]
  assert.deepEqual(stops(o['world-countries']), [3, t.land, 4, 0]);
  assert.deepEqual(stops(o['world-regions']), [3, 0, 4, t.land], 'states stay at every zoom');
  assert.equal(o['world-seas'], t.sea);
  const dimmed = opacities(t, { dimmed: true });
  assert.deepEqual(stops(dimmed['world-regions']), [3, 0, 4, t.land, 8, t.land, 9, 0]);
  // a city map takes over only from zoom 8 (when its data loads), so nothing jumps at 8
  assert.ok(WORLD_FILL.dark.land < THEME.dark.fill && WORLD_FILL.light.land < THEME.light.fill, 'fainter than the city maps');
});

test('pickName: the level tinted at this zoom, else the sea', () => {
  const f = (layer, properties) => ({ layer: { id: layer }, properties });
  const here = [f('world-regions', { name: 'Texas', country: 'United States' }), f('world-countries', { name: 'United States', iso: 'USA' })];
  assert.deepEqual(pickName(here, 2), { name: 'United States', country: null });
  assert.deepEqual(pickName(here, 6), { name: 'Texas', country: 'United States' });
  assert.deepEqual(pickName([f('world-seas', { name: 'Gulf of Mexico' })], 6), { name: 'Gulf of Mexico', country: null });
  assert.equal(pickName([], 6), null);
});

// A stand-in for MapLibre: just the style calls createWorldLayers makes.
function fakeMap(layerIds) {
  const handlers = {};
  const styleLayers = (ids) => ids.map((id) => ({
    id,
    type: id === 'waterway' ? 'line' : 'fill',
    source: 'openmaptiles',
    'source-layer': id === 'hoods-fill-1' ? undefined : id,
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

test('createWorldLayers: under the city maps, water drawn again over the land tints', async () => {
  fakePmtiles();
  const map = fakeMap(['background', 'park', 'water', 'landuse_residential', 'waterway', 'hoods-fill-1', 'building']);
  let ready = 0;
  const world = createWorldLayers(map, { url: 'https://cdn.test/world/world.pmtiles', lib: { addProtocol() {} }, onReady: () => ready++ });
  map.fire('style.load');
  await world.loaded;
  assert.equal(world.available, true);
  assert.equal(ready, 1);
  assert.deepEqual(map.getSource('world'), { type: 'vector', url: 'pmtiles://https://cdn.test/world/world.pmtiles' });
  assert.deepEqual(map.ids(), [
    'background', 'park', 'water', 'landuse_residential', 'waterway',
    'world-countries', 'world-regions', 'world-water', 'world-seas', 'hoods-fill-1', 'building',
  ]);
  assert.equal(map.getLayer('world-water')['source-layer'], 'water');
  assert.deepEqual(map.getLayer('world-water').paint, { 'fill-color': '#9ecdf3' });
  assert.equal(map.layout['world-regions'].visibility, 'visible');

  world.setVisible(false);
  for (const id of ['world-countries', 'world-regions', 'world-water', 'world-seas']) assert.equal(map.layout[id].visibility, 'none');
  world.setVisible(true);
  world.setDimmed(true);
  assert.equal(map.paint['world-regions']['fill-opacity'].at(-1), 0, 'faded out up close');

  // a new style (light/dark switch): drawn again, as it was (dimmed, here)
  map.paint = {};
  map.newStyle(['background', 'water', 'waterway', 'building']);
  assert.deepEqual(map.ids(), ['background', 'water', 'world-countries', 'world-regions', 'world-water', 'world-seas', 'waterway', 'building']);
  assert.equal(map.paint['world-regions']['fill-opacity'].at(-1), 0);
});

test('createWorldLayers: no file (yet) -> nothing drawn, not available', async () => {
  fakePmtiles({ missing: true });
  const map = fakeMap(['background', 'water', 'waterway']);
  const warn = console.warn;
  console.warn = () => {};
  try {
    const world = createWorldLayers(map, { url: 'https://cdn.test/world/world.pmtiles', lib: { addProtocol() {} } });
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
