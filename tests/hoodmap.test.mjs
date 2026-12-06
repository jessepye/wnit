// WNIT's own neighborhood map: the data file scripts/hoodmap/
// builds, and the code that reads it. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { answerFor, explain, levelsOf } from '../src/answer.js';
import {
  ASK_ZOOM,
  AUTO_ZOOM,
  CITY_ZOOM,
  MIN_ZOOM,
  THEME,
  atLevel,
  createHoodData,
  createHoodLayers,
  createHoodMapSource,
  initialMode,
  levelForZoom,
  rememberMode,
} from '../src/hoodmap.js';

const file = (name) => JSON.parse(readFileSync(new URL(`../data/hoods/${name}`, import.meta.url)));
const INDEX = file('index.json');
// The site's data layer, reading data/hoods/ from disk instead of the network.
let requests = [];
const hoods = () =>
  createHoodData({
    fetchImpl: async (url) => (requests.push(url.split('/').pop()), { ok: true, json: async () => file(url.split('/').pop()) }),
  });
const data = file('austin-us.json');
const shapes = data.features.filter((f) => f.geometry.type !== 'Point');
const points = data.features.filter((f) => f.geometry.type === 'Point');
const namesAt = async (h, lat, lon) => {
  const found = await h.lookup(lat, lon);
  return found && [1, 2, 3].map((l) => found.hit[l]?.properties.name);
};

const SPOTS = {
  hydePark: [30.306, -97.729],
  clarksville: [30.2805, -97.76],
  mueller: [30.299, -97.706],
  travisHeights: [30.244, -97.742],
  westLakeHills: [30.296, -97.802], // its own city, surrounded by Austin
  dallas: [32.78, -96.8], // no map
};

test('on by default ("auto"); a choice is remembered on the device', () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  assert.equal(initialMode(storage), 'auto');
  assert.equal(initialMode(null), 'auto');
  for (const m of ['areas', 'neighborhoods', 'labels', 'off', 'auto']) {
    rememberMode(m, storage);
    assert.equal(initialMode(storage), m);
  }
  store.set('wnit.hoods', 'sideways');
  assert.equal(initialMode(storage), 'auto', 'unknown values mean auto');
  const fail = () => {
    throw new Error('denied');
  };
  const blocked = { getItem: fail, setItem: fail };
  assert.equal(initialMode(blocked), 'auto');
  assert.doesNotThrow(() => rememberMode('off', blocked));
});

test('only downloads a city when the view or a lookup is in it', async () => {
  const h = hoods();
  requests = [];
  assert.equal(h.overlaps(-97.8, 30.2, -97.7, 30.3), false, 'nothing known before the index loads');
  await h.list();
  assert.equal(h.overlaps(-97.8, 30.2, -97.7, 30.3), true, 'central Austin');
  assert.equal(h.overlaps(-98.5, 29.3, -98.4, 29.5), false, 'San Antonio');
  assert.equal(h.cityAt(52.5, 13.4)?.name, 'Berlin');
  await h.loadIn(-97.8, 30.2, -97.7, 30.3);
  assert.deepEqual(requests, ['index.json', 'austin-us.json'], 'just Austin');
  await h.lookup(32.78, -96.8); // Dallas: no map, nothing downloaded
  assert.deepEqual(requests, ['index.json', 'austin-us.json']);
});

test('every city file: three levels, each shape nested in one of the level above', () => {
  assert.ok(INDEX.cities.length >= 4);
  for (const city of INDEX.cities) {
    const d = file(city.file);
    const feats = d.features.filter((f) => f.geometry.type !== 'Point');
    const byId = new Map(feats.map((f) => [f.properties.id, f.properties]));
    for (const level of [1, 2, 3]) assert.ok(feats.some((f) => f.properties.level === level), `${city.id} level ${level}`);
    for (const { properties: p } of feats) {
      assert.ok(p.id.startsWith(`${city.id}:`), `${p.id} carries its city`);
      if (p.level > 1) assert.equal(byId.get(p.parent)?.level, p.level - 1, `${city.id}: ${p.name} sits in a level-${p.level - 1} shape`);
    }
    assert.deepEqual(d.properties.counts, city.counts, `${city.id} index is up to date`);
  }
});

test("other cities: levels from the city's own districts", async () => {
  const h = hoods();
  const kreuzberg = await namesAt(h, 52.4986, 13.4033);
  assert.equal(kreuzberg[0], 'Kreuzberg', 'Berlin: its official districts (Ortsteile) are the top level');
  const marais = await namesAt(h, 48.8590, 2.3622);
  assert.match(marais[0], /Arrondissement/, 'Paris: arrondissements on top');
  assert.equal(marais[1], 'Le Marais');
  const ballard = await namesAt(h, 47.6687, -122.3842);
  assert.equal(ballard[0], 'Ballard');
});

test('auto mode: bigger areas zoomed out, smaller ones zoomed in', () => {
  assert.equal(levelForZoom(9), 1);
  assert.equal(levelForZoom(AUTO_ZOOM[2][0]), 2);
  assert.equal(levelForZoom(12.5), 2);
  assert.equal(levelForZoom(AUTO_ZOOM[3][0]), 3);
  assert.equal(levelForZoom(18), 3);
});

test('the Austin file: three levels, each shape nested in one of the level above', () => {
  const byId = new Map(shapes.map((f) => [f.properties.id, f.properties]));
  for (const level of [1, 2, 3]) {
    const n = shapes.filter((f) => f.properties.level === level).length;
    assert.equal(n, data.properties.counts[level], `level ${level} count`);
    assert.ok(n > 50, `level ${level} has a real number of shapes (${n})`);
  }
  for (const { properties: p } of shapes) {
    assert.ok(p.name && typeof p.name === 'string', p.id);
    assert.equal(typeof p.color, 'number', p.id);
    if (p.level === 1) assert.equal(p.parent, null, p.id);
    else assert.equal(byId.get(p.parent)?.level, p.level - 1, `${p.id} (${p.name}) sits inside a level-${p.level - 1} shape`);
  }
  // one label point per shape
  assert.equal(points.length, shapes.length);
  const ids = new Set(points.map((f) => f.properties.id));
  assert.ok(shapes.every((f) => ids.has(f.properties.id)));
  // finer levels have more shapes
  assert.ok(data.properties.counts[1] < data.properties.counts[2] && data.properties.counts[2] < data.properties.counts[3]);
});

test('finds the shapes around a spot, at every level', async () => {
  const h = hoods();
  const names = (spot) => namesAt(h, ...SPOTS[spot]);
  assert.deepEqual(await names('hydePark'), ['Hyde Park', 'Hyde Park', 'Hyde Park']);
  assert.deepEqual(await names('clarksville'), ['Old West Austin', 'Clarksville', 'Clarksville']);
  assert.deepEqual((await names('travisHeights')).slice(0, 2), ['South River City', 'Travis Heights']);
  // the City calls it "RMMA" (the old airport); people say Mueller
  const mueller = (await h.lookup(...SPOTS.mueller)).hit[1].properties;
  assert.equal(mueller.name, 'Mueller');
  assert.match(mueller.why, /RMMA/);
  assert.equal(await h.lookup(...SPOTS.westLakeHills), null, 'not part of Austin');
  assert.equal(await h.lookup(...SPOTS.dallas), null);
});

test('as a data source: the finest name, the bigger ones it sits in, an outline', async () => {
  const source = createHoodMapSource(hoods());
  const report = await source.lookup(...SPOTS.clarksville);
  const answer = answerFor(report);
  assert.equal(answer.title, 'Clarksville');
  assert.deepEqual(answer.broader, ['Old West Austin']);
  assert.equal(answer.where, 'Austin, Texas, United States');
  assert.equal(report.outline.from, 'hoodmap');
  const why = explain(answer, report).join(' ');
  assert.match(why, /WNIT's own neighborhood map/);
  assert.match(why, /inside “Old West Austin”/);
  const rows = levelsOf(report).map((r) => `${r.label}: ${r.name}`);
  assert.deepEqual(rows.slice(0, 3), ['smallest: Clarksville', 'area: Old West Austin', 'city: Austin']);

  const far = await source.lookup(...SPOTS.dallas);
  assert.equal(answerFor(far).kind, 'none');
  assert.match(far.note, /doesn't cover this spot yet/);
});

test('the card names the shape you can see at this zoom', async () => {
  const source = createHoodMapSource(hoods());
  const report = await source.lookup(30.2786, -97.7182); // the "Chestnut" spot from a screenshot
  const names = report.hoodmap.names;
  assert.equal(names[1], 'Chestnut');
  assert.notEqual(names[3], 'Chestnut', 'a smaller label shape inside it');

  const zoomedOut = atLevel(report, 2);
  assert.equal(answerFor(zoomedOut).title, names[2]);
  assert.equal(zoomedOut.outline.name, names[2]);
  assert.ok(zoomedOut.hoodmap.smaller.includes(names[3]));
  assert.match(explain(answerFor(zoomedOut), zoomedOut).join(' '), new RegExp(`Zoom in .*${names[3]}`));

  const close = atLevel(report, 3);
  assert.equal(answerFor(close).title, names[3]);
  assert.deepEqual(answerFor(close).broader, [names[2], names[1]].filter((n, i, all) => n !== names[3] && all.indexOf(n) === i));

  const far = atLevel(report, 1);
  assert.equal(answerFor(far).title, 'Chestnut');
  assert.deepEqual(answerFor(far).broader, []);
  assert.equal(atLevel(report, null), report, 'map off: unchanged (finest first)');
});

// ------------------------------------------------- maps built on AWS (server/)

test('maps built on AWS join the ones in this repo; for the same city the newer one wins', async () => {
  const remote = {
    cities: [
      { id: 'tokyo-jp', name: 'Tokyo', file: 'tokyo-jp.json', bbox: [[139.4, 35.5], [139.95, 35.9]], built: '2026-12-01' },
      { ...INDEX.cities.find((c) => c.id === 'paris-fr'), file: 'paris-fr.json', built: '2099-01-01' },
    ],
  };
  const urls = [];
  const h = createHoodData({
    remoteBase: 'https://d1.cloudfront.net/hoods/',
    fetchImpl: async (url) => {
      urls.push(url);
      const json = url.startsWith('https://d1.') ? (url.endsWith('index.json') ? remote : file('paris-fr.json')) : file(url.split('/').pop());
      return { ok: true, json: async () => json };
    },
  });
  const list = await h.list();
  assert.ok(list.some((c) => c.id === 'tokyo-jp'));
  assert.ok(list.some((c) => c.id === 'austin-us'));
  assert.equal(list.filter((c) => c.id === 'paris-fr').length, 1);
  assert.equal(list.find((c) => c.id === 'paris-fr').url, 'https://d1.cloudfront.net/hoods/paris-fr.json', 'the newer copy');
  assert.equal(list.find((c) => c.id === 'austin-us').url.endsWith('data/hoods/austin-us.json'), true);
  await h.lookup(48.8566, 2.3522);
  assert.ok(urls.includes('https://d1.cloudfront.net/hoods/paris-fr.json'));
  await h.list();
  await h.loadIn(2.2, 48.8, 2.5, 48.9);
  assert.equal(urls.filter((u) => u.endsWith('index.json')).length, 2, 'each index is read once');
});

test('a map built while the page is open is added; covers() knows what is loaded', async () => {
  const h = createHoodData({
    remoteBase: 'https://d1.cloudfront.net/hoods/',
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => (url.startsWith('https://d1.') ? (url.endsWith('index.json') ? { cities: [] } : file('seattle-us.json')) : file(url.split('/').pop())),
    }),
  });
  await h.list();
  const seattle = INDEX.cities.find((c) => c.id === 'seattle-us');
  h.add({ ...seattle, id: 'seattle-us', built: '2099-01-01' });
  assert.equal(h.cityAt(47.668, -122.384).url, 'https://d1.cloudfront.net/hoods/seattle-us.json');
  assert.equal(h.covers(47.668, -122.384), false, 'not loaded yet');
  await h.lookup(47.668, -122.384);
  assert.equal(h.covers(47.668, -122.384), true, 'Ballard');
  assert.equal(h.covers(47.0, -122.384), false);
});

test('the city at a point is the one whose map covers it, not just the first box', async () => {
  // Alameda's box (its island, Bay Farm and the water between) reaches over Lake Merritt in Oakland
  const h = hoods();
  await h.list();
  const [lat, lon] = [37.81, -122.24];
  const boxes = h.cities.filter((c) => lon >= c.bbox[0][0] && lon <= c.bbox[1][0] && lat >= c.bbox[0][1] && lat <= c.bbox[1][1]);
  assert.deepEqual(boxes.map((c) => c.id).sort(), ['alameda-us', 'oakland-us']);
  await h.loadIn(lon - 0.01, lat - 0.01, lon + 0.01, lat + 0.01);
  assert.equal(h.cityAt(lat, lon).id, 'oakland-us');
});

test('a broken AWS index never hides the maps in this repo', async () => {
  const h = createHoodData({
    remoteBase: 'https://d1.cloudfront.net/hoods/',
    fetchImpl: async (url) => (url.startsWith('https://d1.') ? { ok: false, status: 403 } : { ok: true, json: async () => file(url.split('/').pop()) }),
  });
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal((await h.list()).length, INDEX.cities.length);
  } finally {
    console.warn = warn;
  }
});

test('a failed AWS list is read again on a later move, and its cities are drawn then', async () => {
  let clock = 0;
  let awsUp = false;
  const tokyo = { id: 'tokyo-jp', name: 'Tokyo', bbox: [[139.5, 35.5], [139.9, 35.8]], file: 'tokyo-jp.json', built: '2099-01-01' };
  const urls = [];
  const h = createHoodData({
    remoteBase: 'https://d1.cloudfront.net/hoods/',
    now: () => clock,
    fetchImpl: async (url) => {
      urls.push(url);
      if (!url.startsWith('https://d1.')) return { ok: true, json: async () => file(url.split('/').pop()) };
      if (!awsUp) throw new TypeError('Failed to fetch');
      return { ok: true, json: async () => ({ cities: [tokyo] }) };
    },
  });
  const changes = [];
  h.onChange(() => changes.push(h.cities.length));
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal((await h.list()).length, INDEX.cities.length, "this site's maps still show");
    assert.equal(h.status().remote.ok, false);
    assert.equal(h.status().remote.error, 'Failed to fetch');

    awsUp = true;
    clock = 5_000;
    await h.list();
    assert.equal(urls.filter((u) => u.startsWith('https://d1.')).length, 1, 'not again right away');

    clock = 25_000; // the next move after 20 s
    await h.list();
    await h.refresh(); // (wait for the background read)
    assert.ok(h.cities.some((c) => c.id === 'tokyo-jp'));
    assert.deepEqual(changes, [INDEX.cities.length + 1], 'the layers heard about it once');
    assert.equal(h.status().remote.cities, 1);
    assert.equal(h.status().remote.tries, 2);
  } finally {
    console.warn = warn;
  }
});

test('the AWS list is read again when a tab comes back after 10 minutes, not before', async () => {
  let clock = 0;
  const built = [];
  let reads = 0;
  const h = createHoodData({
    remoteBase: 'https://d1.cloudfront.net/hoods/',
    now: () => clock,
    fetchImpl: async (url) =>
      url.startsWith('https://d1.')
        ? (reads++, { ok: true, json: async () => ({ cities: [...built] }) })
        : { ok: true, json: async () => file(url.split('/').pop()) },
  });
  await h.list();
  built.push({ id: 'lima-pe', name: 'Lima', bbox: [[-77.2, -12.3], [-76.8, -11.8]], file: 'lima-pe.json', built: '2099-01-01' });
  clock = 9 * 60_000;
  await h.refresh();
  assert.equal(reads, 1);
  assert.ok(!h.cities.some((c) => c.id === 'lima-pe'));
  clock = 11 * 60_000;
  await h.refresh();
  assert.equal(reads, 2);
  assert.ok(h.cities.some((c) => c.id === 'lima-pe'), 'built while the tab was away');
});

// A stand-in for MapLibre with nothing drawn: just where it looks, and what the basemap shows there.
function lookingAt(lat, lng, zoom, shown = []) {
  const handlers = {};
  return {
    center: { lat, lng },
    zoom,
    on: (name, fn) => (handlers[name] ||= []).push(fn),
    fire: async (name) => Promise.all((handlers[name] || []).map((fn) => fn())),
    getZoom() {
      return this.zoom;
    },
    getCenter() {
      return this.center;
    },
    getBounds: () => ({ getWest: () => lng - 0.1, getSouth: () => lat - 0.1, getEast: () => lng + 0.1, getNorth: () => lat + 0.1 }),
    getStyle: () => ({ layers: [{ id: 'label_other', type: 'symbol', 'source-layer': 'place' }] }),
    getSource: () => undefined,
    queryRenderedFeatures: () => shown.map((name) => ({ properties: { class: 'neighbourhood', name } })),
  };
}

test('asking for a map of a suburb: by the names around it, when the map is too far out to show them', async () => {
  const hoods = { remote: true, list: async () => {}, covers: () => false, overlaps: () => false, data: null };
  const settle = () => new Promise((ok) => setTimeout(ok, 0));
  const asks = [];
  // (answered "nothing to map here", so nothing polls afterwards)
  const requestMap = async (lat, lon) => (asks.push([lat, lon]), { status: 'none' });
  // Leander at zoom 12: no names on screen (they show from 14), but nine around the middle of the view
  let counted = 0;
  const map = lookingAt(30.5788, -97.8531, 12);
  const layers = createHoodLayers(map, hoods, { requestMap, namesAround: async () => (counted++, 9) });
  map.fire('style.load');
  await layers.setMode('auto');
  await settle();
  assert.deepEqual(asks, [[30.5788, -97.8531]]);
  assert.equal(layers.request.status, 'none');
  assert.equal(counted, 1);

  // farmland: none around, so no ask (and the count isn't made again for that place)
  asks.length = 0;
  const farm = lookingAt(30.75, -97.3, 12);
  const quiet = createHoodLayers(farm, hoods, { requestMap, namesAround: async () => (counted++, 0) });
  await quiet.setMode('auto');
  await farm.fire('moveend');
  await settle();
  assert.deepEqual(asks, []);
  assert.equal(quiet.request, null);
  assert.equal(counted, 2, 'counted once per map cell');

  // names on screen are enough by themselves; zoomed out past ASK_ZOOM, nothing is asked at all
  const city = lookingAt(41.9088, -87.6796, 13, ['Wicker Park', 'Bucktown', 'Ukrainian Village']);
  const shown = createHoodLayers(city, hoods, { requestMap });
  city.fire('style.load');
  await shown.setMode('auto');
  await settle();
  assert.equal(asks.length, 1);
  const far = lookingAt(30.5788, -97.8531, ASK_ZOOM - 0.5);
  await createHoodLayers(far, hoods, { requestMap, namesAround: async () => 9 }).setMode('auto');
  await settle();
  assert.equal(asks.length, 1);
});

test("a city's map fades in over zooms 10-10.5, over its town on the world map; further out the basemap keeps its names there", async () => {
  // what's drawn: the land, the world map's tints (a county, and the towns from a source of their own), the basemap
  const style = [
    { id: 'background', type: 'background', paint: { 'background-color': '#eef0f2' } },
    { id: 'world-districts', type: 'fill', source: 'world' },
    { id: 'world-towns', type: 'fill', source: 'world-town-tiles' },
    { id: 'water', type: 'fill', source: 'openmaptiles', 'source-layer': 'water' },
    { id: 'road', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation' },
    { id: 'label_village', type: 'symbol', source: 'openmaptiles', 'source-layer': 'place', filter: ['==', ['get', 'class'], 'village'] },
  ];
  const map = { ...lookingAt(30.27, -97.74, 9), layers: [], paint: {}, ranges: {}, filters: {}, sources: {} };
  Object.assign(map, {
    getStyle: () => ({ layers: style }),
    getSource: (id) => map.sources[id],
    addSource: (id, s) => (map.sources[id] = s),
    addLayer(layer, before) {
      style.splice(before ? style.findIndex((l) => l.id === before) : style.length, 0, layer);
      map.paint[layer.id] = layer.paint;
    },
    setLayoutProperty() {},
    setLayerZoomRange: (id, from, to) => (map.ranges[id] = [from, to]),
    setFilter: (id, f) => (map.filters[id] = f),
  });
  const coverage = { type: 'MultiPolygon', coordinates: [[[[-98, 30], [-97, 30], [-97, 31], [-98, 30]]]] };
  const hoods = { data: { type: 'FeatureCollection', features: [] }, coverage, list: async () => {}, overlaps: () => true, loadIn: async () => {}, covers: () => true };
  const layers = createHoodLayers(map, hoods);
  map.fire('style.load');
  await layers.setMode('auto');

  // the city's cut-out goes over every world tint, the towns' too
  const order = style.map((l) => l.id);
  assert.ok(order.indexOf('world-towns') < order.indexOf('hoods-mask') && order.indexOf('hoods-mask') < order.indexOf('water'), order.join(' '));
  // zoom 9: Austin is one of the towns (src/worldmap.js); its map is downloaded already, not shown
  assert.equal(layers.nearby(), false);
  assert.deepEqual(CITY_ZOOM, [10, 10.5]);
  assert.equal(MIN_ZOOM, 10);
  const fade = (to) => ['interpolate', ['linear'], ['zoom'], 10, 0, 10.5, to];
  assert.deepEqual(map.paint['hoods-mask']['fill-opacity'], fade(1));
  assert.deepEqual(map.paint['hoods-fill-1']['fill-opacity'], fade(THEME.light.fill));
  assert.deepEqual(map.paint['hoods-line-2']['line-opacity'], fade(1));
  assert.deepEqual(map.paint['hoods-label-3']['text-opacity'], fade(1));
  assert.deepEqual(map.ranges['hoods-mask'], [10, 24]);
  assert.deepEqual(map.ranges['hoods-fill-1'], [10, AUTO_ZOOM[1][1]]);
  // the basemap's suburb and village names inside the city go only once its map comes in
  const [all, original, keep] = map.filters.label_village;
  assert.equal(all, 'all');
  assert.deepEqual(original, ['==', ['get', 'class'], 'village']);
  assert.deepEqual(keep.slice(0, 2), ['any', ['<', ['zoom'], 10]]);
  assert.deepEqual(keep[2][1].at(-1), ['within', coverage]);
  map.zoom = 10.2;
  assert.equal(layers.nearby(), true);
});
