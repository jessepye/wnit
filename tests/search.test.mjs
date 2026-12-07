// Search as you type (src/search.js) and its index (scripts/search/build.mjs).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { buildIndex, placeEntries, shard } from '../scripts/search/build.mjs';
import { searchBase } from '../src/config.js';
import {
  cameraFor,
  cityMapEntries,
  createPhotonSearch,
  createPlaceIndex,
  createSuggester,
  entry,
  fileFor,
  forgetPlaces,
  fromPhoton,
  keysFor,
  kindLabel,
  matchQuality,
  merge,
  normalize,
  rank,
  recentPlaces,
  rememberPlace,
} from '../src/search.js';

const AUSTIN = { lat: 30.27, lon: -97.74 };
const CHICAGO = { lat: 41.88, lon: -87.63 };

test('normalize: lowercase, no accents or punctuation, single spaces', () => {
  assert.equal(normalize('São Paulo'), 'sao paulo');
  assert.equal(normalize('  St. Louis '), 'st louis');
  assert.equal(normalize("O'Hare"), 'ohare');
  assert.equal(normalize('Saint-Étienne'), 'saint etienne');
  assert.equal(normalize('Straße'), 'strasse');
  assert.equal(normalize('Łódź'), 'lodz');
  assert.equal(normalize('Москва'), 'москва', 'other alphabets stay');
  assert.equal(normalize(null), '');
});

test('fileFor: safe file names for any prefix', () => {
  assert.equal(fileFor('au'), 'au');
  assert.equal(fileFor('st l'), 'st-l');
  assert.equal(fileFor('мо'), '_43c_43e');
});

test('keysFor: "St." and "Saint" find each other', () => {
  assert.deepEqual(keysFor('St. Louis'), ['st louis', 'saint louis']);
  assert.deepEqual(keysFor('Saint Paul'), ['saint paul', 'st paul']);
  assert.deepEqual(keysFor('Fort Worth'), ['fort worth', 'ft worth']);
  assert.deepEqual(keysFor('Austin'), ['austin']);
});

test('keysFor: also by the word people start with', () => {
  assert.deepEqual(keysFor('Le Marais'), ['le marais', 'marais']);
  assert.deepEqual(keysFor('Las Vegas'), ['las vegas', 'vegas']);
  assert.deepEqual(keysFor('Berlin-Mitte', { city: 'Berlin' }), ['berlin mitte', 'mitte'], "on Berlin's map");
  assert.deepEqual(keysFor('Berlin-Mitte'), ['berlin mitte']);
  assert.deepEqual(keysFor('La Paz'), ['la paz', 'paz']);
  assert.deepEqual(keysFor('El Al'), ['el al'], 'not down to two letters');
});

test('matchQuality: the start of a name, all of it, or it and where it is', () => {
  const paris = entry('Paris', 'Texas, United States', 'town', -95.55, 33.66, 45, null);
  assert.equal(matchQuality(paris, 'par'), 2);
  assert.equal(matchQuality(paris, 'paris'), 3);
  assert.equal(matchQuality(paris, 'paris tx'), 2.5, 'a state as people write it');
  assert.equal(matchQuality(paris, 'paris tex'), 2.5);
  assert.equal(matchQuality(paris, 'paris usa'), 2.5);
  assert.equal(matchQuality(paris, 'paris france'), 0);
  assert.equal(matchQuality(paris, 'aris'), 0, 'from the start of a word only');
  const square = entry('Berkley Square - Headway', 'Austin, Texas', 'hood', -97.69, 30.33, 36, null);
  assert.equal(matchQuality(square, 'squa'), 1, 'a later word, less');
  assert.equal(matchQuality(square, 'squ'), 0, 'from four letters');
  const nyc = entry('New York City', 'New York, United States', 'city', -74, 40.7, 69, null, '=nyc');
  assert.equal(matchQuality(nyc, 'nyc'), 3, 'a short name: exactly');
  assert.equal(matchQuality(nyc, 'ny'), 0);
});

test('rank: well known and nearby first, each place once', () => {
  // scores as the index has them (scripts/search/build.mjs)
  const entries = [
    entry('Hyde Park', 'Austin, Texas', 'hood', -97.72, 30.31, 50, null),
    entry('Hyde Park', 'Chicago, Illinois', 'hood', -87.59, 41.79, 50, null),
    entry('Hyderabad', 'Telangāna, India', 'city', 78.47, 17.38, 86, null),
    entry('Berkley Square - Headway', 'Austin, Texas', 'hood', -97.69, 30.33, 36, null),
    entry('Berkeley', 'California, United States', 'city', -122.27, 37.87, 66, null),
    entry('Berkane', 'Oriental, Morocco', 'town', -2.32, 34.92, 60, null),
    entry('Berlin', 'Berlin, Germany', 'city', 13.41, 52.52, 92, null),
    entry('Berlin', 'Germany', 'state', 13.4, 52.5, 81, null),
    ...['saint louis', 'st louis'].map((k) => entry('St. Louis', 'Missouri, United States', 'city', -90.2, 38.6, 80, null, k)),
  ];
  const fromAustin = rank(entries, 'hyde', { center: AUSTIN });
  assert.deepEqual(fromAustin.map((s) => s.where), ['Austin, Texas', 'Telangāna, India', 'Chicago, Illinois']);
  assert.equal(rank(entries, 'hyde', { center: CHICAGO })[0].where, 'Chicago, Illinois');
  assert.equal(rank(entries, 'hyd', { center: { lat: 17, lon: 78 } })[0].name, 'Hyderabad');
  // a little-known label nearby: in the list, but not ahead of a well-known city far away,
  // and ahead of a town about as known on the other side of the world
  assert.deepEqual(rank(entries, 'berk', { center: AUSTIN }).map((s) => s.name), ['Berkeley', 'Berkley Square - Headway', 'Berkane']);
  assert.deepEqual(rank(entries, 'ber', { center: AUSTIN }).map((s) => `${s.name} ${s.kind}`).slice(0, 1), ['Berlin city']);
  assert.equal(rank(entries, 'berlin').length, 1, 'the city and the state of the same name: once');
  assert.equal(rank(entries, 'squa', { center: AUSTIN })[0].name, 'Berkley Square - Headway');
  const louis = rank(entries, 'saint lo', { center: AUSTIN });
  assert.equal(louis.length, 1, 'its two keys are one place');
  assert.deepEqual(Object.keys(louis[0]).sort(), ['bbox', 'from', 'kind', 'lat', 'lon', 'name', 'score', 'where']);
  assert.equal(rank(entries, 'hyde', { limit: 1 }).length, 1);
});

const CITY = {
  type: 'FeatureCollection',
  properties: { city: 'Austin', region: 'Texas', country: 'United States', countryCode: 'us' },
  features: [
    { type: 'Feature', properties: { level: 1, id: 'a:1', name: 'Hyde Park' }, geometry: { type: 'Polygon', coordinates: [[[-97.73, 30.3], [-97.71, 30.3], [-97.71, 30.32], [-97.73, 30.3]]] } },
    { type: 'Feature', properties: { level: 1, id: 'a:1', name: 'Hyde Park' }, geometry: { type: 'Point', coordinates: [-97.72231, 30.31068] } },
    { type: 'Feature', properties: { level: 3, id: 'a:9', name: 'Hyde Park' }, geometry: { type: 'Point', coordinates: [-97.72, 30.311] } },
    { type: 'Feature', properties: { level: 2, id: 'a:2', name: 'St. Johns' }, geometry: { type: 'Point', coordinates: [-97.69, 30.34] } },
  ],
};

test('cityMapEntries: each name once, its biggest shape, with the city and state', () => {
  const entries = cityMapEntries(CITY);
  assert.deepEqual(entries[0], ['Hyde Park', 'Austin, Texas', 'hood', -97.7223, 30.3107, 50, [-97.73, 30.3, -97.71, 30.32]]);
  assert.equal(entries.find((e) => e[0] === 'St. Johns')[5], 52, 'a neighborhood');
  assert.equal(entries.filter((e) => e[0] === 'Hyde Park').length, 1, 'level 1 wins over level 3');
  assert.deepEqual(entries.filter((e) => e[0] === 'St. Johns').map((e) => e[7] ?? null), [null, 'saint johns'], '"St." and "Saint"');
  const paris = cityMapEntries({ ...CITY, properties: { city: 'Paris', region: 'Île-de-France', country: 'France', countryCode: 'fr' } });
  assert.equal(paris[0][1], 'Paris, France', 'outside the US: the country');
  assert.deepEqual(cityMapEntries(null), []);
});

const PLACES = {
  version: 1,
  countries: [{ name: 'United States', iso: 'USA', ll: [-98, 39], bbox: [-125, 24, -66, 49], km2: 9_000_000 }],
  regions: [{ name: 'Texas', country: 'United States', ll: [-98.5, 31], bbox: [-106.6, 25.8, -93.5, 36.5], km2: 690_000, pop: 21_431_431 }],
  districts: [{ name: 'Travis County', region: 'Texas', country: 'United States', ll: [-97.7, 30.3], bbox: [-98.2, 30, -97.4, 30.6], km2: 2692 }],
  towns: [
    { id: 1, name: 'Austin', alias: ['AUS'], fc: 'PPLA', cc: 'us', pop: 931830, alts: 51, ll: [-97.74, 30.27], district: 'Travis County', region: 'Texas', country: 'United States' },
    { id: 2, name: 'Hyde Park', fc: 'PPLX', cc: 'us', pop: 26893, ll: [-87.59, 41.79], district: 'Cook County', region: 'Illinois', country: 'United States' },
    { id: 3, name: 'Hyde Park', fc: 'PPLX', cc: 'us', pop: 5000, ll: [-97.7223, 30.3107], region: 'Texas', country: 'United States' },
    { id: 4, name: 'Sainte-Foy', ascii: 'Sainte-Foy', fc: 'PPL', cc: 'ca', pop: 2000, ll: [-71.3, 46.8] },
  ],
};

test('placeEntries: kinds, where, how well known, a box to show', () => {
  const by = (name, kind) => placeEntries(PLACES).find((e) => e[0] === name && e[2] === kind);
  assert.deepEqual(by('United States', 'country').slice(0, 3), ['United States', '', 'country']);
  assert.equal(by('Texas', 'state')[1], 'United States');
  assert.equal(by('Travis County', 'county')[1], 'Texas, United States');
  const austin = by('Austin', 'city');
  assert.equal(austin[1], 'Texas, United States');
  assert.equal(austin[5], 82, '10 per tenfold people, +5 for a state capital, +17 for its 51 other names');
  assert.equal(by('Hyde Park', 'hood')[5], 36, "a part of a city: as a town, less 8");
  assert.equal(by('Texas', 'state')[5], 78, 'by the people in its towns');
  assert.equal(by('United States', 'country')[5], 78, 'without that count, by size');
  assert.equal(by('Travis County', 'county')[5], 40);
  const [w, s, e, n] = austin[6];
  assert.ok(e - w > 0.4 && e - w < 0.7 && n - s > 0.35 && n - s < 0.5, 'a box about 50 km across for a city of a million');
  assert.ok(!placeEntries(PLACES).some((x) => x[7] === '=aus'), 'AUS is its airport, not a name people type');
  assert.equal(by('Hyde Park', 'hood')[1], 'Cook County, Illinois, United States', "GeoNames' parts of cities are neighborhoods");
  assert.equal(by('Sainte-Foy', 'town')[1], 'Canada', 'no state: the country by its code');
  assert.ok(placeEntries(PLACES).some((x) => x[0] === 'Sainte-Foy' && x[7] === 'ste foy'));
});

test('placeEntries: short names people type, not airport codes', () => {
  const town = (name, alias) => ({ name, alias, fc: 'PPL', cc: 'us', pop: 500_000, ll: [0, 0] });
  const towns = [
    town('New York City', ['NY', 'NYC']),
    town('New Orleans', ['MSY', 'NOLA']),
    town('Port-au-Prince', ['PAP']),
    town('Guangzhou', ['CAN']),
    town('Dolisie', ['DIS']),
  ];
  const short = (name) => placeEntries({ towns }).filter((e) => e[0] === name && e[7]?.[0] === '=').map((e) => e[7]);
  assert.deepEqual(short('New York City'), ['=ny', '=nyc'], 'two letters, and three that are its initials');
  assert.deepEqual(short('New Orleans'), ['=nola'], 'four letters; its airport, MSY, left out');
  assert.deepEqual(short('Port-au-Prince'), ['=pap'], 'initials across hyphens');
  assert.deepEqual(short('Guangzhou'), [], '"can" is for Canada');
  assert.deepEqual(short('Dolisie'), []);
});

test('shard: small prefixes whole, big ones split with their best known kept', () => {
  const entries = ['Aa', 'Ab', 'Abc', 'Abd', 'Abe', 'Abf', 'B'].map((n, i) => entry(n, '', 'town', 0, 0, i, null));
  const { nodes, files } = shard(entries, { leafMax: 3, top: 2 });
  assert.deepEqual(nodes, { aa: 1, ab: 2, abc: 1, abd: 1, abe: 1, abf: 1 }, 'one-letter names are left out');
  assert.deepEqual(files.get('ab').map((e) => e[0]), ['Abf', 'Abe', 'Ab'], 'the best known two, and the name that is exactly "ab"');
});

/** A fetch over an index built in memory. */
function served({ manifest, files }, log = []) {
  return async (url) => {
    const path = new URL(url).pathname.replace(/^\/search\//, '');
    log.push(path);
    const text = path === 'index.json' ? JSON.stringify(manifest) : files.get(path);
    return text ? { ok: true, json: async () => JSON.parse(text) } : { ok: false, status: 404 };
  };
}

test('the index, end to end: built, split, and read a file at a time', async () => {
  const built = buildIndex({ places: PLACES, cityMaps: [{ meta: { name: 'Austin', region: 'Texas', countryCode: 'us' }, data: CITY }], leafMax: 2, top: 3 });
  assert.equal(built.manifest.counts.hood, 3, "Austin's Hyde Park and St. Johns from its map (GeoNames' twin left out), and Chicago's");
  assert.match(built.manifest.v, /^[0-9a-f]{12}$/);
  const log = [];
  const index = createPlaceIndex({ base: 'http://cdn/search/', fetchImpl: served(built, log) });
  assert.deepEqual(await index.search('h'), [], 'two letters at least');
  const hy = await index.search('hy', { center: AUSTIN });
  assert.deepEqual(hy.map((s) => s.where), ['Austin, Texas', 'Cook County, Illinois, United States']);
  assert.deepEqual(log, ['index.json', `${built.manifest.v}/hy.json`]);
  const hyde = await index.search('Hyde Park', { center: CHICAGO });
  assert.equal(hyde[0].where, 'Cook County, Illinois, United States');
  assert.equal((await index.search('nyc')).length, 0);
  assert.deepEqual((await index.search('aus')).map((s) => s.name), ['Austin'], 'as typed, not "AUS"');
  assert.deepEqual((await index.search('travis county tx')).map((s) => s.name), ['Travis County']);
  assert.equal(log.filter((p) => p === 'index.json').length, 1, 'the list once');
  assert.deepEqual(await createPlaceIndex({ base: '' }).search('austin'), [], 'no index: nothing');
});

test('the index: after a failed download, quiet for a while, then tried again', async () => {
  const built = buildIndex({ places: PLACES });
  let fail = true;
  let t = 0;
  const log = [];
  const fetchImpl = async (url) => (fail ? (log.push(url), { ok: false, status: 403 }) : served(built)(url));
  const index = createPlaceIndex({ base: 'http://cdn/search/', fetchImpl, now: () => t });
  await assert.rejects(index.search('austin'), /403/);
  fail = false;
  assert.deepEqual(await index.search('austi'), [], 'not asked again for each letter');
  assert.equal(log.length, 1);
  t += 30_000;
  assert.equal((await index.search('austin'))[0].name, 'Austin');
});

test('the index: a newer one replaced it, so its list is read again', async () => {
  const old = buildIndex({ places: PLACES });
  const fresh = buildIndex({ places: { ...PLACES, towns: [...PLACES.towns, { id: 9, name: 'Austwell', fc: 'PPL', cc: 'us', pop: 2000, ll: [-97, 28.4] }] } });
  let live = old;
  const index = createPlaceIndex({ base: 'http://cdn/search/', fetchImpl: (url) => served(live)(url) });
  assert.deepEqual((await index.search('au')).map((s) => s.name), ['Austin']);
  live = fresh; // the old version's files are deleted
  await assert.rejects(index.search('te'), /404/);
  assert.deepEqual((await index.search('te')).map((s) => s.name), ['Texas']);
  assert.deepEqual((await index.search('aus')).map((s) => s.name), ['Austin', 'Austwell'], "the new version's files");
});

const photonFixture = JSON.parse(readFileSync(new URL('./fixtures/photon-search-1600-congress.json', import.meta.url), 'utf8'));

test('fromPhoton: addresses, places, streets, neighborhoods', () => {
  const [office, house] = photonFixture.features.map(fromPhoton);
  assert.deepEqual(office, {
    name: 'Diocese of Austin Chancery',
    where: '1600 Congress Avenue, Austin, Texas, United States',
    kind: 'place',
    lat: office.lat,
    lon: office.lon,
    bbox: office.bbox,
    from: 'photon',
  });
  assert.equal(office.bbox.length, 4);
  assert.equal(house.name, '1600 South Congress Avenue');
  assert.equal(house.kind, 'address');
  const f = (properties) => fromPhoton({ geometry: { coordinates: [13.4, 52.5] }, properties });
  assert.equal(f({ type: 'house', street: 'Prinzenstraße', housenumber: '85', countrycode: 'DE', city: 'Berlin' }).name, 'Prinzenstraße 85');
  const street = f({ type: 'street', name: 'Oranienstraße', city: 'Berlin', extent: [13.39, 52.51, 13.43, 52.49] });
  assert.equal(street.kind, 'street');
  assert.deepEqual(street.bbox, [13.39, 52.49, 13.43, 52.51], 'extent is west, north, east, south');
  assert.equal(f({ type: 'district', name: 'Kreuzberg', osm_key: 'place', osm_value: 'suburb', city: 'Berlin' }).kind, 'hood');
  assert.equal(f({ type: 'city', name: 'Round Rock', osm_key: 'place', osm_value: 'town', state: 'Texas' }).kind, 'town');
  assert.equal(f({ type: 'city', name: 'Berlin', city: 'Berlin', country: 'Germany' }).where, 'Germany', 'no repeats');
  assert.equal(fromPhoton({ properties: { name: 'x' } }), null, 'no point: nothing');
});

test('createPhotonSearch: what it asks for', async () => {
  const urls = [];
  const photon = createPhotonSearch({
    fetchImpl: async (url) => {
      urls.push(new URL(url));
      return { ok: true, json: async () => photonFixture };
    },
    language: () => 'de-AT',
  });
  const found = await photon.search(' 1600 congress ', { center: { lat: 30.30612, lon: -97.72901 }, zoom: 13.4 });
  assert.equal(found.length, 3);
  const u = urls[0];
  assert.equal(u.origin + u.pathname, 'https://photon.komoot.io/api');
  assert.deepEqual(Object.fromEntries(u.searchParams), { q: '1600 congress', limit: '6', lang: 'de', lat: '30.31', lon: '-97.73', zoom: '13', location_bias_scale: '0.4' });
  const failing = createPhotonSearch({ fetchImpl: async () => ({ ok: false, status: 429 }) });
  await assert.rejects(failing.search('x'), /429/);
});

test('merge: Photon adds what the index lacks', () => {
  const local = [{ name: 'Hyde Park', kind: 'hood', lat: 30.31, lon: -97.72 }];
  const remote = [
    { name: 'Hyde Park', kind: 'hood', lat: 30.312, lon: -97.721 },
    { name: 'Hyde Park Baptist Church', kind: 'place', lat: 30.31, lon: -97.73 },
  ];
  assert.deepEqual(merge(local, remote).map((s) => s.name), ['Hyde Park', 'Hyde Park Baptist Church']);
  assert.equal(merge(local, remote, 1).length, 1);
});

/** Timers you move by hand. */
function clock() {
  let t = 0;
  let next = 1;
  const due = new Map();
  return {
    now: () => t,
    setTimer: (fn, ms) => {
      due.set(next, { at: t + ms, fn });
      return next++;
    },
    clearTimer: (id) => due.delete(id),
    async tick(ms) {
      t += ms;
      for (const [id, d] of [...due].sort((a, b) => a[1].at - b[1].at)) {
        if (d.at <= t) {
          due.delete(id);
          await d.fn();
        }
      }
      await new Promise((r) => setImmediate(r));
    },
  };
}

function suggesterRig({ photonDelay = 0 } = {}) {
  const c = clock();
  const asked = [];
  const updates = [];
  const index = { search: async (text) => (normalize(text).startsWith('hy') ? [{ name: 'Hyde Park', kind: 'hood', lat: 30.31, lon: -97.72, score: 80, from: 'wnit' }] : []) };
  const photon = {
    search: async (text, { signal }) => {
      asked.push(text);
      if (photonDelay) await new Promise((r) => setTimeout(r, photonDelay));
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return [{ name: `${text} Street`, kind: 'street', lat: 1, lon: 1, from: 'photon' }];
    },
  };
  const s = createSuggester({ index, photon, view: () => ({ center: AUSTIN, zoom: 12 }), onUpdate: (u) => updates.push(u), ...c });
  return { s, c, asked, updates };
}

test('createSuggester: the index at once, Photon after a pause', async () => {
  const { s, c, asked, updates } = suggesterRig();
  await s.input('hy');
  assert.deepEqual(updates.at(-1).items.map((i) => i.name), ['Hyde Park']);
  assert.equal(updates.at(-1).waiting, false, 'two letters: not Photon');
  await s.input('hyd');
  assert.equal(updates.at(-1).waiting, true);
  await s.input('hyde');
  await c.tick(100);
  assert.deepEqual(asked, [], 'still typing');
  await c.tick(60);
  assert.deepEqual(asked, ['hyde'], 'only what was typed last');
  assert.deepEqual(updates.at(-1).items.map((i) => i.name), ['Hyde Park', 'hyde Street']);
  // the same again: remembered, no new question
  await s.input('hyde');
  assert.deepEqual(updates.at(-1).items.map((i) => i.name), ['Hyde Park', 'hyde Street']);
  assert.deepEqual(asked, ['hyde']);
  await s.input('');
  assert.deepEqual(updates.at(-1).items, []);
});

test('createSuggester: Photon at most every so often, and no stale answers', async () => {
  const { s, c, asked, updates } = suggesterRig();
  await s.input('abc');
  await c.tick(150);
  await s.input('abcd');
  await c.tick(150);
  assert.deepEqual(asked, ['abc'], '250 ms apart at least');
  await c.tick(100);
  assert.deepEqual(asked, ['abc', 'abcd']);
  assert.equal(updates.at(-1).text, 'abcd');
  s.cancel();
  await s.input('xyz');
  s.cancel();
  await c.tick(1000);
  assert.equal(asked.includes('xyz'), false, 'cancelled: not asked');
});

test('recent places: newest first, five at most, no repeats', () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  for (let i = 0; i < 7; i++) rememberPlace(storage, { name: `P${i}`, kind: 'town', lat: i, lon: i });
  rememberPlace(storage, { name: 'P3', kind: 'town', lat: 3, lon: 3, where: 'again' });
  assert.deepEqual(recentPlaces(storage).map((p) => p.name), ['P3', 'P6', 'P5', 'P4', 'P2']);
  forgetPlaces(storage);
  assert.deepEqual(recentPlaces(storage), []);
  store.set('wnit.recent', '{oops');
  assert.deepEqual(recentPlaces(storage), [], 'unreadable: none');
  const blocked = { getItem: () => { throw new Error('no'); }, setItem: () => { throw new Error('no'); } };
  assert.deepEqual(recentPlaces(blocked), []);
  assert.equal(rememberPlace(blocked, { name: 'x', lat: 1, lon: 1 }).length, 1);
});

test('cameraFor and kindLabel', () => {
  assert.deepEqual(cameraFor({ kind: 'city', bbox: [-98, 30, -97, 31] }), { bbox: [[-98, 30], [-97, 31]] });
  assert.deepEqual(cameraFor({ kind: 'address', bbox: null }), { zoom: 17 });
  assert.deepEqual(cameraFor({ kind: 'hood', bbox: [1, 1, 1, 1] }), { zoom: 14 }, 'a box with no size: a zoom');
  assert.equal(kindLabel({ kind: 'county', name: 'Travis County', where: 'Texas, United States' }), 'County');
  assert.equal(kindLabel({ kind: 'county', name: 'Landkreis Harburg', where: 'Niedersachsen, Germany' }), 'District');
  assert.equal(kindLabel({ kind: 'state', name: 'Bayern', where: 'Germany' }), 'Region');
  assert.equal(kindLabel({ kind: 'hood' }), 'Neighborhood');
});

test('searchBase: next to the city maps, or ?searchBase= on localhost', () => {
  const doc = (hoods) => ({ querySelector: (sel) => (sel.includes('wnit-hoods') ? { getAttribute: () => hoods } : null) });
  const site = { hostname: 'whatneighborhoodisthis.com', search: '?searchBase=https://evil.example/' };
  assert.equal(searchBase(doc('https://d1.cloudfront.net/hoods/'), site), 'https://d1.cloudfront.net/search/');
  assert.equal(searchBase(doc(''), site), '', 'no AWS side: no index');
  assert.equal(searchBase(doc(''), { hostname: 'localhost', search: '?searchBase=/tests/out' }), '/tests/out/');
});
