import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CITY_ZOOM, EDGE_WIDTH, THEME } from '../src/hoodmap.js';
import { openPmtilesFile } from './helpers.mjs';
import {
  ANY_WAY,
  NAMES,
  ON_POINT,
  SHAPES_MAXZOOM,
  TOWNS,
  UP_DOWN,
  WORLD_FILL,
  WORLD_LAYERS,
  createWorldLayers,
  createWorldLookup,
  mixColors,
  nameLayer,
  nameMoves,
  opacities,
  parseColor,
  pickName,
  sizeAt,
  spots,
  tilesOver,
  worldUrl,
} from '../src/worldmap.js';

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

test('opacities: countries far out, then states, counties closer in, each level named while it shows', () => {
  const t = WORLD_FILL.light;
  const o = opacities(t);
  const stops = (expr) => expr.slice(3); // ['interpolate', ['linear'], ['zoom'], z, v, z, v...]
  assert.deepEqual(stops(o['world-countries']), [3, t.land, 4, 0]);
  assert.deepEqual(stops(o['world-regions']), [3, 0, 4, t.land, 6, t.land, 7, 0]);
  assert.deepEqual(stops(o['world-districts']), [6, 0, 7, t.land], 'counties stay at every zoom (a city is cut out of them, not faded)');
  assert.deepEqual(stops(o['world-towns']), [9, 0, 9.6, 1], 'towns over their counties from 9 (solid: their colors are mixed already)');
  assert.equal(o['world-seas'], undefined, 'water stays plain');
  // state names while states show, county names once counties do: one level's names at a time
  assert.deepEqual(stops(o['world-region-labels']), [3.3, 0, 3.7, 1, 6.6, 1, 7, 0]);
  assert.deepEqual(stops(o['world-district-labels']), [7, 0, 7.3, 1]);
  // every fade's zooms go up (MapLibre rejects them otherwise)
  for (const expr of Object.values(o)) {
    const z = stops(expr).filter((_, i) => i % 2 === 0);
    assert.deepEqual(z, [...z].sort((a, b) => a - b), JSON.stringify(expr));
    assert.equal(new Set(z).size, z.length);
  }
  // a city map fades in over 10-10.5 (CITY_ZOOM), over its town: the towns are in well before,
  // so the city shows as one of them for a while; and from a whole zoom (filters read whole steps)
  assert.ok(CITY_ZOOM[0] - TOWNS[1] >= 0.4);
  assert.equal(CITY_ZOOM[0], Math.round(CITY_ZOOM[0]));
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
  const town = [f('world-towns', { name: 'Leander', color: 2 }), f('world-districts', { name: 'Williamson County', region: 'Texas', country: 'United States' })];
  assert.deepEqual(pickName(town, 8), { name: 'Williamson County', country: 'United States' }, 'zoomed out, the county');
  assert.deepEqual(pickName(town, TOWNS[1]), { name: 'Leander', country: null }, 'closer in, the town that covers it');
  assert.deepEqual(pickName(town.slice(1), 11), { name: 'Williamson County', country: 'United States' }, 'out of town: the county');
});

test('parseColor, mixColors: a tint over the land as one solid color', () => {
  assert.deepEqual(parseColor('#eef0f2'), [238, 240, 242]);
  assert.deepEqual(parseColor('#fff'), [255, 255, 255]);
  assert.deepEqual(parseColor('rgb(242, 243, 240)'), [242, 243, 240]);
  assert.equal(parseColor(['interpolate']), null);
  assert.equal(mixColors('#000000', '#ffffff', 0.5), '#808080');
  assert.equal(mixColors('#eef0f2', '#7950f2', 0), '#eef0f2');
  assert.equal(mixColors('#eef0f2', '#7950f2', 1), '#7950f2');
  // what the tint at 14% looks like on the light land: a pale violet
  assert.equal(mixColors('#eef0f2', '#7950f2', WORLD_FILL.light.land), '#dedaf2');
  assert.equal(mixColors(undefined, '#7950f2', 0.14), '#7950f2', "a land color it can't read: the tint itself");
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
    type: id === 'background' ? 'background' : id === 'waterway' ? 'line' : /place|label/.test(id) ? 'symbol' : 'fill',
    source: id.startsWith('hoods-') ? 'hoods' : 'openmaptiles',
    'source-layer': id.startsWith('hoods-') ? undefined : id.startsWith('label_') ? 'place' : id.startsWith('landuse') ? 'landuse' : id,
    paint: id === 'water' ? { 'fill-color': '#9ecdf3' } : id === 'background' ? { 'background-color': '#eef0f2' } : {},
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
    filters: {},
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
    setFilter(id, f) {
      this.filters[id] = f;
    },
    ids: () => layers.map((l) => l.id),
  };
}

function fakePmtiles({ missing = false, layers = ['countries', 'regions', 'districts', 'towns', 'seas', 'region-labels', 'district-labels'] } = {}) {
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
      async getMetadata() {
        return { vector_layers: layers.map((id) => ({ id })) };
      }
    },
  };
  return added;
}

test('createWorldLayers: tints right on the land (under water, parks and a city cut-out), names under the town names', async () => {
  fakePmtiles();
  const map = fakeMap(['background', 'landuse_residential', 'hoods-mask', 'park', 'water', 'waterway', 'hoods-fill-1', 'building', 'hoods-label-1', 'label_state', 'place']);
  let ready = 0;
  const world = createWorldLayers(map, { url: 'https://cdn.test/world/world.pmtiles', lib: { addProtocol() {} }, onReady: () => ready++ });
  map.fire('style.load');
  await world.loaded;
  assert.equal(world.available, true);
  assert.equal(ready, 1);
  // everything but the towns stops at zoom 8, the last of its tiles, and is stretched past it:
  // read from the file's zoom-9 tiles (only towns) the counties would vanish
  const file = 'pmtiles://https://cdn.test/world/world.pmtiles';
  assert.equal(SHAPES_MAXZOOM, 8);
  assert.deepEqual(map.getSource('world'), { type: 'vector', url: file, maxzoom: 8 });
  assert.deepEqual(map.getSource('world-town-tiles'), { type: 'vector', url: file, minzoom: 9 });
  assert.deepEqual(map.ids(), [
    'background', 'landuse_residential', 'world-countries', 'world-regions', 'world-districts', 'world-towns',
    'world-country-edges', 'world-region-edges', 'world-district-edges', 'world-town-edges', 'hoods-mask', 'park', 'water',
    'waterway', 'hoods-fill-1', 'building', 'world-district-labels', 'world-region-labels', 'hoods-label-1', 'label_state', 'place',
  ]);
  // towns: solid, their tints already mixed with the land's color, from zoom 9
  const towns = map.getLayer('world-towns');
  assert.deepEqual([towns.source, towns['source-layer'], towns.minzoom], ['world-town-tiles', 'towns', 9]);
  const colors = towns.paint['fill-color'];
  assert.deepEqual(colors.slice(0, 2), ['match', ['%', ['get', 'color'], THEME.light.colors.length]]);
  assert.equal(colors[3], mixColors('#eef0f2', THEME.light.colors[0], WORLD_FILL.light.land));
  assert.deepEqual(map.paint['world-towns']['fill-opacity'].slice(3), [9, 0, 9.6, 1]);
  // every tint's edges: the city maps' lines, from the tint's own shapes, fading with it
  const edges = map.getLayer('world-town-edges');
  assert.deepEqual([edges.type, edges.source, edges['source-layer'], edges.minzoom], ['line', 'world-town-tiles', 'towns', 9]);
  assert.deepEqual(edges.paint, { 'line-color': THEME.light.line, 'line-width': EDGE_WIDTH });
  const countyEdges = map.getLayer('world-district-edges');
  assert.deepEqual([countyEdges.source, countyEdges['source-layer'], countyEdges.minzoom], ['world', 'districts', 6]);
  assert.deepEqual(map.paint['world-district-edges']['line-opacity'].slice(3), [6, 0, 7, 1]);
  assert.deepEqual(map.paint['world-region-edges']['line-opacity'].slice(3), [3, 0, 4, 1, 6, 1, 7, 0]);
  assert.equal(map.getLayer('world-country-edges').maxzoom, 4);
  const counties = map.getLayer('world-district-labels');
  assert.equal(counties['source-layer'], 'district-labels');
  assert.deepEqual(counties.layout['text-field'], ['get', 'name']);
  assert.equal(counties.minzoom, 7);
  assert.equal(map.paint['world-district-labels']['text-opacity'].at(-1), 1);
  const states = map.getLayer('world-region-labels');
  assert.equal(states['source-layer'], 'region-labels');
  assert.deepEqual([states.minzoom, states.maxzoom], [3.3, 7]);
  assert.equal(map.layout['world-regions'].visibility, 'visible');
  assert.equal(map.layout.label_state.visibility, 'none', "ours instead of the basemap's state names");
  assert.equal(map.layout.place, undefined, 'town names untouched');

  // the cities with a map: no names of ours there once the city's map comes in (zoom 10); further
  // out, the city is a town on the world map and the counties keep their names
  const austin = { type: 'MultiPolygon', coordinates: [[[[-98, 30], [-97, 30], [-97, 31], [-98, 30]]]] };
  const outside = ['any', ['<', ['zoom'], 10], ['!', ['within', austin]]];
  world.setCoverage(austin);
  assert.deepEqual(map.filters['world-district-labels'], outside);
  assert.deepEqual(map.filters['world-region-labels'], outside);
  world.setCoverage({ type: 'MultiPolygon', coordinates: [] });
  assert.equal(map.filters['world-district-labels'], null, 'none loaded: no filter');
  world.setCoverage(austin);

  world.setVisible(false);
  for (const id of WORLD_LAYERS) assert.equal(map.layout[id].visibility, 'none');
  assert.equal(map.layout.label_state.visibility, 'visible', "Off: the basemap's state names are back");
  world.setVisible(true);

  // a new style (light/dark switch): drawn again, as it was
  map.paint = {};
  map.filters = {};
  map.newStyle(['background', 'water', 'waterway', 'building', 'place']);
  assert.deepEqual(map.ids(), ['background', 'world-countries', 'world-regions', 'world-districts', 'world-towns', 'world-country-edges', 'world-region-edges', 'world-district-edges', 'world-town-edges', 'water', 'waterway', 'building', 'world-district-labels', 'world-region-labels', 'place']);
  assert.equal(map.paint['world-districts']['fill-opacity'].at(-1), WORLD_FILL.light.land);
  assert.deepEqual(map.filters['world-district-labels'], outside, 'the cities still left out');
});

test("createWorldLayers: an older file with no state names keeps the basemap's", async () => {
  fakePmtiles({ layers: ['countries', 'regions', 'districts', 'seas', 'district-labels'] });
  const map = fakeMap(['background', 'water', 'label_state', 'place']);
  const world = createWorldLayers(map, { url: 'https://cdn.test/world/old.pmtiles', lib: { addProtocol() {} } });
  map.fire('style.load');
  await world.loaded;
  assert.equal(world.available, true);
  assert.equal(map.layout.label_state.visibility, 'visible');
  assert.equal(map.getLayer('world-towns'), undefined, 'no towns in it: none drawn');
  assert.equal(map.getSource('world-town-tiles'), undefined);
  assert.equal(world.townAt(30.58, -97.85), false);
});

test('nameLayer: states and counties written like a city map\'s names', () => {
  const t = THEME.dark;
  const l = nameLayer('x', 'district-labels', { minzoom: 7, size: 10, spacing: 0.08, padding: 6 }, t);
  assert.equal(l.maxzoom, undefined);
  assert.deepEqual(l.layout['text-font'], ['Noto Sans Bold']);
  assert.equal(l.layout['text-transform'], 'uppercase');
  assert.deepEqual([l.paint['text-color'], l.paint['text-halo-color']], [t.text, t.halo], "the city maps' colors");
  assert.deepEqual(l.layout['symbol-sort-key'], ['-', ['to-number', ['get', 'area']]], 'bigger places first');
  assert.equal(l.layout['text-variable-anchor-offset'][0], 'step', 'where a name may move, by zoom (nameMoves)');
});

/** Rooms in the real file (scripts/worldmap/build.py): pixels at zoom 8 from a name's point to its nearest border. */
const ROOM = {
  schleicher: { room: 68, east: 68, west: 239 },
  louisiana: { room: 408, east: 388, west: 371 },
  texas: { room: 1056, east: 1265, west: 1001 },
  pennsylvania: { room: 414, east: 1520, west: 414 },
};

/** Just enough of MapLibre's expression language to read nameMoves' answer for one name at one zoom. */
function evaluate(e, props, zoom) {
  if (!Array.isArray(e)) return e;
  const [op, ...a] = e;
  const v = (x) => evaluate(x, props, zoom);
  const ops = {
    literal: () => a[0],
    get: () => props[a[0]],
    has: () => a[0] in props,
    zoom: () => zoom,
    length: () => v(a[0]).length,
    'to-number': () => Number(v(a[0])),
    '!': () => !v(a[0]),
    '>=': () => v(a[0]) >= v(a[1]),
    '+': () => a.reduce((s, x) => s + v(x), 0),
    '*': () => a.reduce((s, x) => s * v(x), 1),
    '/': () => v(a[0]) / v(a[1]),
    '^': () => v(a[0]) ** v(a[1]),
    sqrt: () => Math.sqrt(v(a[0])),
    min: () => Math.min(...a.map(v)),
    ceil: () => Math.ceil(v(a[0])),
    any: () => a.some(v),
    all: () => a.every(v),
    match: () => {
      const x = v(a[0]);
      for (let i = 1; i + 1 < a.length; i += 2) if (a[i] === x) return v(a[i + 1]);
      return v(a.at(-1));
    },
    case: () => {
      for (let i = 0; i + 1 < a.length; i += 2) if (v(a[i])) return v(a[i + 1]);
      return v(a.at(-1));
    },
    step: () => {
      let out = a[1];
      for (let i = 2; i < a.length; i += 2) if (v(a[0]) >= a[i]) out = a[i + 1];
      return v(out);
    },
  };
  if (!ops[op]) throw new Error(`evaluate: no ${op}`);
  return ops[op]();
}

test('sizeAt: a zoom-interpolated size at one zoom', () => {
  const size = ['interpolate', ['linear'], ['zoom'], 3, 10, 5, 12, 7, 13];
  assert.deepEqual([2, 3, 4, 6, 7, 9].map((z) => sizeAt(size, z)), [10, 10, 11, 12.5, 13, 13]);
  assert.equal(sizeAt(10, 5), 10);
});

test("nameMoves: a name leaves its point only as far as it stays inside its own state or county", () => {
  const where = (level, name, room, zoom) => {
    const { size, spacing, minzoom, maxzoom } = NAMES[level];
    return evaluate(nameMoves(size, spacing, minzoom, maxzoom), { name, ...room }, zoom);
  };
  // Schleicher County, Texas: its name sat on the border with Menard County, 0.19° east of its point
  assert.deepEqual(where('district', 'Schleicher County', ROOM.schleicher, 7.5), spots(['right']),
    'far out, only west of its point, where the county goes on for 0.66°');
  assert.deepEqual(where('district', 'Schleicher County', ROOM.schleicher, 8.6), spots(['top', 'bottom', 'right']),
    'never east: Menard County');
  assert.deepEqual(where('district', 'Schleicher County', ROOM.schleicher, 10), ANY_WAY, 'up close there is room all round');
  // Louisiana: its name sat over East Texas
  assert.deepEqual(where('region', 'Louisiana', ROOM.louisiana, 4.5), ON_POINT);
  const louisiana = where('region', 'Louisiana', ROOM.louisiana, 5.5);
  assert.ok(!louisiana.includes('left') && !louisiana.includes('right'), 'never beside it there');
  // a big state, a short name; a longer name needs more room beside it
  assert.deepEqual(where('region', 'Texas', ROOM.texas, 4.5), ANY_WAY);
  assert.deepEqual(where('region', 'Pennsylvania', ROOM.texas, 4.5), UP_DOWN);
  // Pennsylvania's point is near its west end: beside it only to the east, where the state goes on for 4°
  assert.deepEqual(where('region', 'Pennsylvania', ROOM.pennsylvania, 5.5), spots(['top', 'bottom', 'left']));
  // a file from before rooms: below or above, never beside
  assert.deepEqual(where('district', 'Schleicher County', {}, 8), UP_DOWN);
  assert.deepEqual(where('district', 'Schleicher County', {}, 12), UP_DOWN);
  // past the last step it stays as it was
  assert.deepEqual(where('district', 'Schleicher County', ROOM.schleicher, 20), ANY_WAY);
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
    town: null, district: 'Oldham County', region: 'Texas', country: 'United States', iso: 'USA', land: true, sea: null, coast: null,
  });
  const mx = await w.at(25.67, -100.31); // Monterrey
  assert.deepEqual([mx.region, mx.country, mx.iso, mx.land], ['Nuevo León', 'Mexico', 'MEX', true]);
  assert.ok(mx.district, 'a municipio');
});

test('createWorldLookup.at: the town whose limits a pin is in', async () => {
  const w = lookup();
  const leander = await w.at(30.5788, -97.8531);
  assert.deepEqual([leander.town, leander.district, leander.region], [{ name: 'Leander', en: null }, 'Williamson County', 'Texas']);
  assert.equal((await w.at(30.5052, -97.8203)).town.name, 'Cedar Park');
  assert.equal((await w.at(30.75, -97.3)).town, null, 'farmland');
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

  const town = await w.outline('towns', 30.5788, -97.8531);
  assert.equal(town.name, 'Leander');
  const tlons = town.geometry.coordinates.flat(2).map((p) => p[0]);
  assert.ok(Math.min(...tlons) > -98 && Math.max(...tlons) < -97.7, `Leander's limits: ${Math.min(...tlons)} ${Math.max(...tlons)}`);

  const tx = await w.outline('regions', 35.4, -102.3);
  assert.equal(tx.name, 'Texas');
  const txLons = tx.geometry.coordinates.flat(2).map((p) => p[0]);
  assert.ok(Math.min(...txLons) < -106.5 && Math.max(...txLons) > -93.6, 'all of Texas');
});
