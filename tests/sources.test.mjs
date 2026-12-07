// Data sources + the "always have an answer" ladder, against recorded responses.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { answerFor, emptyReport, explain, levelsOf, nameFrom, wantsWater, wrongHelp } from '../src/answer.js';
import { createLabelSource } from '../src/labels.js';
import { createNominatim } from '../src/nominatim.js';
import {
  cleanZillow,
  createAutoSource,
  createEsriSource,
  createLabelsSource,
  createOsmSource,
  createOutlineFinder,
  createPhotonSource,
  createWaterLookup,
  createZillowSource,
} from '../src/sources.js';
import { makeFetch } from './helpers.mjs';

const EN = () => 'en';
function setup() {
  const { fetchImpl, log } = makeFetch();
  const nominatim = createNominatim({ fetchImpl, minIntervalMs: 0, languages: EN });
  const zillow = createZillowSource({ baseUrl: 'http://localhost/data/zillow/', fetchImpl });
  const osm = createOsmSource(nominatim);
  const labels = createLabelSource({ fetchImpl, languages: EN });
  return {
    log,
    nominatimCalls: () => log.filter((u) => u.includes('nominatim')).length,
    osm,
    zillow,
    auto: createAutoSource({ osm, zillow }), // without map labels: the older rules
    autoWithLabels: (l = labels) => createAutoSource({ osm, zillow, labels: l }),
    labelsSource: createLabelsSource({ osm, labels }),
    photon: createPhotonSource({ fetchImpl, languages: EN }),
    esri: createEsriSource({ fetchImpl, languages: EN }),
    findOutline: createOutlineFinder({ nominatim, zillow }),
    waterAt: createWaterLookup({ url: 'http://localhost/data/seas.json', fetchImpl }),
  };
}

// ----------------------------------------------------------------- ladder

test('ladder: Texas panhandle ranchland -> the county, near the ghost town', async () => {
  const { osm, findOutline } = setup();
  const report = await osm.lookup(35.4, -102.3);
  assert.deepEqual(report.settlement, { name: 'Tascosa', kind: 'hamlet' });
  assert.equal(report.settlementStatus, 'near');
  const a = answerFor(report);
  assert.equal(a.kind, 'county');
  assert.equal(a.title, 'Oldham County');
  assert.equal(a.tag, 'county');
  assert.equal(a.near, 'Tascosa');
  assert.equal(a.where, 'Texas, United States');
  const outline = await findOutline(a, report, 35.4, -102.3);
  assert.equal(outline?.name, 'Oldham County');
  assert.ok(outline.isPrimary);
  assert.match(explain(a, report, { outline }).join(' '), /outside any town \(the nearest one OpenStreetMap knows is Tascosa\)/);
  assert.deepEqual(
    levelsOf(report).map((r) => [r.label, r.name, r.note]),
    [
      ['hamlet', 'Tascosa', "nearest one; you're outside it"],
      ['county', 'Oldham County', ''],
      ['state', 'Texas', ''],
      ['country', 'United States', ''],
    ],
  );
});

test('ladder: suburb with no neighborhood -> the city you are in, outlined', async () => {
  const { osm, findOutline } = setup();
  const report = await osm.lookup(33.0198, -96.6989);
  assert.equal(report.settlementStatus, 'in');
  const a = answerFor(report);
  assert.deepEqual([a.kind, a.tag, a.title, a.where], ['settlement', 'city', 'Plano', 'Collin County, Texas, United States']);
  assert.equal((await findOutline(a, report, 33.0198, -96.6989))?.name, 'Plano');
});

test('ladder: open ocean -> IHO sea area name', async () => {
  const { osm, waterAt } = setup();
  const report = await osm.lookup(5, -140);
  assert.ok(wantsWater(report));
  report.water = await waterAt(5, -140);
  report.waterSource = 'iho';
  const a = answerFor(report);
  assert.deepEqual([a.kind, a.tag, a.title], ['water', 'ocean', 'North Pacific Ocean']);
  assert.match(explain(a, report).join(' '), /IHO/);
  assert.equal(await waterAt(25, -90), 'Gulf of Mexico');
  assert.equal(await waterAt(30.306, -97.729), null, 'Austin is not at sea');
});

test('ladder: order of fallbacks', () => {
  const r = (extra) => answerFor(emptyReport('osm', extra));
  assert.equal(r({ region: 'Agadez Region', country: 'Niger' }).title, 'Agadez Region');
  assert.equal(r({ region: 'Agadez Region', country: 'Niger' }).tag, 'region');
  assert.equal(r({ country: 'Mongolia' }).kind, 'country');
  assert.equal(r({}).kind, 'none');
  const offshore = r({ water: 'Gulf of Mexico', county: 'Galveston County', region: 'Texas', country: 'United States', countryCode: 'us' });
  assert.deepEqual([offshore.kind, offshore.where], ['water', 'off Texas, United States']);
  const near = r({ settlement: { name: 'Vega', kind: 'city' }, settlementStatus: 'near', county: 'Oldham County', countryCode: 'us' });
  assert.deepEqual([near.kind, near.near], ['county', 'Vega']);
});

// ----------------------------------------------------------------- sources

test('Photon: Austin, Seattle, and nothing at sea', async () => {
  const { photon } = setup();
  const austin = answerFor(await photon.lookup(30.306, -97.729));
  assert.deepEqual([austin.title, austin.where], ['Hyde Park', 'Austin, Texas, United States']);
  const seattle = answerFor(await photon.lookup(47.6253, -122.3222));
  assert.equal(seattle.title, 'Madison Valley');
  assert.deepEqual(seattle.broader, ['Capitol Hill']);
  const sea = await photon.lookup(0, -140);
  assert.equal(answerFor(sea).kind, 'none');
  assert.ok(wantsWater(sea));
});

test('Esri: neighborhoods, postal towns we are only near, oceans', async () => {
  const { esri } = setup();
  assert.equal(answerFor(await esri.lookup(30.306, -97.729)).title, 'Hyde Park');
  assert.equal(answerFor(await esri.lookup(47.6253, -122.3222)).title, 'Broadway');
  assert.equal(answerFor(await esri.lookup(52.497, 13.403)).title, 'Kreuzberg');
  const tx = await esri.lookup(35.4, -102.3);
  assert.equal(tx.settlementStatus, 'near');
  assert.deepEqual([answerFor(tx).kind, answerFor(tx).title, answerFor(tx).near], ['county', 'Oldham County', 'Vega']);
  const sea = answerFor(await esri.lookup(0, -140));
  assert.deepEqual([sea.kind, sea.title], ['water', 'Pacific Ocean']);
});

test('Zillow: static boundaries with outline; nothing outside its 151 cities', async () => {
  const { zillow } = setup();
  const austin = await zillow.lookup(30.306, -97.729);
  const a = answerFor(austin);
  assert.deepEqual([a.title, a.where], ['Hyde Park', 'Austin, Texas, United States']);
  assert.equal(austin.county, 'Travis County');
  assert.equal(austin.outline.name, 'Hyde Park');
  const nyc = await zillow.lookup(40.787, -73.9754);
  assert.deepEqual([answerFor(nyc).title, answerFor(nyc).broader, nyc.settlement.name], ['Upper West Side', ['Manhattan'], 'New York']);
  const plano = await zillow.lookup(33.0198, -96.6989);
  assert.equal(answerFor(plano).kind, 'none');
  assert.match(plano.note, /151 US cities/);
  assert.equal(answerFor(await zillow.lookup(52.497, 13.403)).kind, 'none', 'Berlin: no data');
});

test('cleanZillow fixes city prefixes, NYC boroughs and county names', () => {
  assert.equal(cleanZillow({ name: 'Atlanta-Inman Park', city: 'Atlanta', county: 'Fulton', state: 'GA' }).hood, 'Inman Park');
  assert.deepEqual(cleanZillow({ name: 'SoHo', city: 'New York City-Manhattan', county: 'New York', state: 'NY' }), {
    hood: 'SoHo',
    borough: 'Manhattan',
    city: 'New York',
    county: 'New York County',
    region: 'New York',
  });
  assert.equal(cleanZillow({ name: 'Bywater', city: 'New Orleans', county: 'Orleans', state: 'LA' }).county, 'Orleans Parish');
});

// -------------------------------------------------------------- best guess

test('Best guess: OSM and Zillow agree -> OSM name, Zillow outline, no extra requests', async () => {
  const { auto, findOutline, nominatimCalls } = setup();
  const report = await auto.lookup(30.306, -97.729);
  const a = answerFor(report);
  assert.equal(a.title, 'Hyde Park');
  assert.ok(report.merge.agreed);
  const before = nominatimCalls();
  const outline = await findOutline(a, report, 30.306, -97.729);
  assert.equal(outline.name, 'Hyde Park');
  assert.ok(outline.isPrimary);
  assert.equal(nominatimCalls(), before, 'outline came from the bundled Zillow data');
  assert.match(explain(a, report, { outline }).join(' '), /agree/);
});

test('Best guess: Zillow is coarser -> keep the more local OSM name inside it', async () => {
  const { auto } = setup();
  const report = await auto.lookup(41.9088, -87.6796);
  const a = answerFor(report);
  assert.deepEqual([a.title, a.broader], ['Wicker Park', ['West Town']]);
  assert.equal(report.outline.name, 'West Town');
});

test('Best guess: OSM point guess vs Zillow boundary -> Zillow wins, and says why', async () => {
  const { auto } = setup();
  const report = await auto.lookup(47.6253, -122.3222);
  const a = answerFor(report);
  assert.equal(a.title, 'Capitol Hill');
  assert.deepEqual(report.merge, { zillow: 'Capitol Hill', osm: 'Madison Valley', agreed: false });
  assert.match(explain(a, report).join(' '), /OpenStreetMap guesses “Madison Valley”, but Zillow/);
});

test('Best guess outside the US is plain OpenStreetMap', async () => {
  const { auto } = setup();
  const report = await auto.lookup(52.497, 13.403);
  assert.equal(answerFor(report).title, 'Luisenstadt');
  assert.equal(report.merge, undefined);
});

// ------------------------------------------------------- with map labels

test('Best guess + map labels, Houston: "Third Ward" (not Zillow\'s "Southeast"), outlined by OSM', async () => {
  const { autoWithLabels, findOutline } = setup();
  const report = await autoWithLabels().lookup(29.72437, -95.3576);
  const a = answerFor(report);
  assert.deepEqual([a.kind, a.title, a.where], ['neighborhood', 'Third Ward', 'Houston, Texas, United States']);
  assert.equal(report.merge.zillow, 'Southeast');
  const outline = await findOutline(a, report, 29.72437, -95.3576);
  assert.deepEqual([outline?.name, outline?.isPrimary, outline?.from], ['Third Ward', true, 'osm']);
  const why = explain(a, report, { outline }).join(' ');
  assert.match(why, /printed on the map nearest your pin \(1\d0 m away/);
  assert.match(why, /Zillow's boundary says “Southeast”/);
});

test('Best guess + map labels, Mueller: the label beats Zillow\'s "Rmma", whose boundary stays as a stand-in', async () => {
  const { autoWithLabels, findOutline } = setup();
  const mueller = { nearby: async () => [{ name: 'Mueller Community', cls: 'neighbourhood', km: 0.41, score: 0.41 }] };
  const report = await autoWithLabels(mueller).lookup(30.29743, -97.70436);
  const a = answerFor(report);
  assert.deepEqual([a.title, a.where], ['Mueller Community', 'Austin, Texas, United States']);
  const outline = await findOutline(a, report, 30.29743, -97.70436);
  assert.deepEqual([outline?.name, outline?.alias], ['Rmma', true]);
  assert.match(explain(a, report, { outline }).join(' '), /which Zillow calls “Rmma”/);
});

test('Map labels as their own source; no label nearby falls back to the older rules', async () => {
  const { labelsSource, autoWithLabels } = setup();
  const houston = await labelsSource.lookup(29.72437, -95.3576);
  assert.equal(answerFor(houston).title, 'Third Ward');
  assert.ok(levelsOf(houston).some((r) => r.label === 'suburb / district' && r.name === 'Third Ward'));
  // Seattle: no recorded tile, so no labels -> OSM + Zillow rules (Zillow's drawn Capitol Hill)
  const seattle = await autoWithLabels().lookup(47.6253, -122.3222);
  assert.equal(answerFor(seattle).title, 'Capitol Hill');
  assert.equal(seattle.label, undefined);
});

test('Outlines: OSM neighborhood polygon, and Zillow borrowed for other sources', async () => {
  const { osm, esri, findOutline } = setup();
  const berlin = await osm.lookup(52.497, 13.403);
  assert.equal((await findOutline(answerFor(berlin), berlin, 52.497, 13.403))?.name, 'Luisenstadt');
  const esriAustin = await esri.lookup(30.306, -97.729);
  const o = await findOutline(answerFor(esriAustin), esriAustin, 30.306, -97.729);
  assert.deepEqual([o?.name, o?.from], ['Hyde Park', 'zillow']);
});

test("Best guess: WNIT's own map wins where it has the spot, with no outside lookup", async () => {
  let osmCalls = 0;
  const osmSpy = { lookup: async () => (osmCalls++, { neighborhoods: [], source: 'osm' }) };
  const zillowStub = { lookup: async () => null };
  const own = {
    neighborhoods: [{ key: 'hood-label', name: 'Chestnut', adminCode: false, weak: false }],
    settlement: { name: 'Austin', kind: 'city' },
    outline: { name: 'Chestnut', geometry: { type: 'Polygon', coordinates: [] }, from: 'hoodmap' },
    hoodmap: { names: { 1: 'Chestnut', 2: 'Chestnut', 3: 'Chestnut' } },
    source: 'hoodmap',
  };
  const inAustin = createAutoSource({ osm: osmSpy, zillow: zillowStub, hoodmap: { lookup: async () => own } });
  const report = await inAustin.lookup(30.2786, -97.7182);
  assert.equal(report.source, 'auto');
  assert.equal(report.neighborhoods[0].name, 'Chestnut');
  assert.equal(report.outline.from, 'hoodmap');
  assert.equal(osmCalls, 0);

  // no shape there (or the map is down): the usual rules
  const elsewhere = createAutoSource({ osm: osmSpy, zillow: zillowStub, hoodmap: { lookup: async () => ({ neighborhoods: [] }) } });
  await elsewhere.lookup(47.62, -122.32);
  assert.equal(osmCalls, 1);
  const broken = createAutoSource({ osm: osmSpy, zillow: zillowStub, hoodmap: { lookup: async () => Promise.reject(new Error('offline')) } });
  await broken.lookup(30.2786, -97.7182);
  assert.equal(osmCalls, 2);
});

// ---------------------------------------------- Best guess: our own data first

/** Stand-ins for the world map (src/worldmap.js), the map's labels and OpenStreetMap, counting asks. */
function ownData({ at, nearby = [], towns = [] } = {}) {
  const asked = { osm: 0, towns: 0 };
  const OLDHAM = { district: 'Oldham County', region: 'Texas', country: 'United States', iso: 'USA', land: true, sea: null, coast: null };
  const square = { type: 'Polygon', coordinates: [[[-103, 35], [-102, 35], [-102, 36], [-103, 36], [-103, 35]]] };
  const world = {
    at: async () => (typeof at === 'function' ? at() : at || OLDHAM),
    outline: async (layer) => ({ name: layer === 'districts' ? 'Oldham County' : 'Texas', geometry: square, edges: { type: 'MultiLineString', coordinates: [] }, from: 'world' }),
  };
  const labels = {
    nearby: async () => (typeof nearby === 'function' ? nearby() : nearby),
    towns: async () => (asked.towns++, towns),
  };
  const osm = {
    lookup: async () => (asked.osm++, emptyReport('osm', { county: 'Oldham County', region: 'Texas', country: 'United States', countryCode: 'us' })),
  };
  const zillow = { lookup: async () => null };
  return { asked, world, auto: createAutoSource({ osm, zillow, labels, world }) };
}

test('Best guess, out in the country: the county from the world map, near the nearest town, no OpenStreetMap', async () => {
  const { asked, auto, world } = ownData({ towns: [{ name: 'Tascosa', cls: 'hamlet', km: 13 }, { name: 'Vega', cls: 'town', km: 21 }] });
  const report = await auto.lookup(35.4, -102.3);
  assert.equal(asked.osm, 0);
  assert.equal(report.via, 'world');
  const a = answerFor(report);
  assert.deepEqual([a.kind, a.tag, a.title, a.near, a.where], ['county', 'county', 'Oldham County', 'Vega', 'Texas, United States']);
  assert.equal(wantsWater(report), false, 'on land: no need for the sea areas file');
  assert.match(explain(a, report).join(' '), /nearest on the map is Vega, 21\.0 km away.*county, state and country come from WNIT's own world map/);

  // the county's outline from the world map too
  let nominatimAsked = 0;
  const findOutline = createOutlineFinder({ nominatim: { reverse: async () => (nominatimAsked++, null) }, zillow: null, world });
  const outline = await findOutline(a, report, 35.4, -102.3);
  assert.deepEqual([outline.name, outline.from, outline.isPrimary, nominatimAsked], ['Oldham County', 'world', true, 0]);
  assert.ok(outline.edges, 'its lines, without the seams between tiles');
});

test('Best guess, in a village: the village, from the labels on the map', async () => {
  const { asked, auto } = ownData({ towns: [{ name: 'Vega', cls: 'town', km: 0.6 }] });
  const report = await auto.lookup(35.243, -102.428);
  const a = answerFor(report);
  assert.deepEqual([a.kind, a.tag, a.title, a.where, asked.osm], ['settlement', 'town', 'Vega', 'Oldham County, Texas, United States', 0]);
  assert.match(explain(a, report).join(' '), /the map marks Vega 600 m from your pin/);
});

test("Best guess at the edge of a town: its limits on the world map settle it, no OpenStreetMap", async () => {
  const OLDHAM = { district: 'Oldham County', region: 'Texas', country: 'United States', iso: 'USA', land: true, sea: null, coast: null };
  // 3.2 km from Vega's point is "maybe" by distance alone, but the pin is inside its limits
  let d = ownData({ at: { ...OLDHAM, town: { name: 'Vega', en: null } }, towns: [{ name: 'Vega', cls: 'town', km: 3.2 }] });
  let report = await d.auto.lookup(35.24, -102.46);
  let a = answerFor(report);
  assert.deepEqual([a.kind, a.title, a.where, d.asked.osm], ['settlement', 'Vega', 'Oldham County, Texas, United States', 0]);
  assert.match(explain(a, report).join(' '), /inside its limits on WNIT's world map/);
  // inside one town's limits, though nearer another's point: the limits win
  d = ownData({ at: { ...OLDHAM, town: { name: 'Cedar Park', en: null } }, towns: [{ name: 'Leander', cls: 'town', km: 1.9 }, { name: 'Cedar Park', cls: 'city', km: 4.1 }] });
  a = answerFor(await d.auto.lookup(30.53, -97.83));
  assert.deepEqual([a.title, a.tag], ['Cedar Park', 'city']);
  // limits whose name the map doesn't print nearby: by distance, as before
  d = ownData({ at: { ...OLDHAM, town: { name: 'Elsewhere', en: null } }, towns: [{ name: 'Vega', cls: 'town', km: 3.2 }] });
  await d.auto.lookup(35.24, -102.46);
  assert.equal(d.asked.osm, 1);
  // the town's outline from the world map too
  const square = { type: 'Polygon', coordinates: [[[-103, 35], [-102, 35], [-102, 36], [-103, 36], [-103, 35]]] };
  const world = { outline: async (layer) => (layer === 'towns' ? { name: 'Vega', en: null, geometry: square, from: 'world' } : null) };
  let nominatimAsked = 0;
  const findOutline = createOutlineFinder({ nominatim: { reverse: async () => (nominatimAsked++, null) }, zillow: null, world });
  const outline = await findOutline({ kind: 'settlement', tag: 'town', title: 'Vega', broader: [] }, report, 35.4, -102.3);
  assert.deepEqual([outline.name, outline.from, outline.isPrimary, nominatimAsked], ['Vega', 'world', true, 0]);
});

test('Best guess, nothing around: the county, no "near"', async () => {
  const { asked, auto } = ownData({ towns: [] });
  const a = answerFor(await auto.lookup(35.4, -102.3));
  assert.deepEqual([a.kind, a.near, asked.osm], ['county', null, 0]);
});

test('Best guess at sea: the sea from the world map, off the nearest coast, no OpenStreetMap', async () => {
  const { asked, auto } = ownData({
    at: { district: null, region: null, country: null, iso: null, land: false, sea: 'Gulf of Mexico', coast: { region: 'Texas', country: 'United States' } },
  });
  const report = await auto.lookup(27, -94);
  assert.equal(wantsWater(report), false, 'no need for the sea areas file');
  const a = answerFor(report);
  assert.deepEqual([a.kind, a.tag, a.title, a.where], ['water', 'gulf', 'Gulf of Mexico', 'off Texas, United States']);
  assert.deepEqual([asked.osm, asked.towns], [0, 0]);
});

test("Best guess asks OpenStreetMap what our own data can't settle", async () => {
  // the edge of a town: only its limits can tell
  let d = ownData({ towns: [{ name: 'Vega', cls: 'town', km: 3.2 }] });
  assert.equal((await d.auto.lookup(35.24, -102.46)).source, 'auto');
  assert.equal(d.asked.osm, 1);
  // a neighborhood on the map: which city it's in
  d = ownData({ nearby: [{ name: 'Hyde Park', cls: 'neighbourhood', km: 0.2, score: 0.2 }] });
  const report = await d.auto.lookup(30.306, -97.729);
  assert.equal(d.asked.osm, 1);
  assert.equal(d.asked.towns, 0, "(no need for the towns around)");
  assert.equal(report.neighborhoods[0].name, 'Hyde Park');
  // no world map (yet), or no map labels
  d = ownData({ at: () => Promise.reject(new Error('HTTP 404')) });
  await d.auto.lookup(35.4, -102.3);
  assert.equal(d.asked.osm, 1);
  d = ownData({ nearby: () => Promise.reject(new Error('offline')) });
  await d.auto.lookup(35.4, -102.3);
  assert.equal(d.asked.osm, 1);
});

test("Best guess with OpenStreetMap's answer: gaps filled in from the world map", async () => {
  const world = { at: async () => ({ district: 'Oldham County', region: 'Texas', country: 'United States', iso: 'USA', land: true, sea: null }) };
  const osm = { lookup: async () => emptyReport('osm', { settlement: { name: 'Vega', kind: 'town' }, settlementStatus: 'in', region: 'Texas' }) };
  const auto = createAutoSource({ osm, zillow: { lookup: async () => null }, labels: { nearby: async () => [], towns: async () => [{ name: 'Vega', cls: 'town', km: 3 }] }, world });
  const report = await auto.lookup(35.24, -102.46);
  assert.deepEqual([report.county, report.region, report.country, report.countryCode], ['Oldham County', 'Texas', 'United States', 'us']);
});

test("Best guess: a lake (only the country's shape there) is OpenStreetMap's to name", async () => {
  const d = ownData({ at: { district: null, region: null, country: 'United States', iso: 'USA', land: true, sea: null, coast: null } });
  await d.auto.lookup(43.8, -87.0); // Lake Michigan
  assert.equal(d.asked.osm, 1);
});

// ------------------------------------------------------------------ "Wrong?"

test('"Wrong?": OpenStreetMap names get a note to finish, with what WNIT showed and from what', async () => {
  const { auto, autoWithLabels, osm } = setup();
  const hyde = await auto.lookup(30.306, -97.729); // OSM and Zillow agree: OSM's name
  const h = wrongHelp(answerFor(hyde), hyde);
  assert.equal(h.from, 'osm');
  assert.match(h.text, /OpenStreetMap, the map anyone can edit/);
  assert.equal(h.note, "The What Neighborhood Is This app calls this spot “Hyde Park”, from OpenStreetMap's address here (neighbourhood). What people here call this place: ");

  const third = await autoWithLabels().lookup(29.72437, -95.3576); // the map label nearest the pin
  assert.match(wrongHelp(answerFor(third), third).note, /calls this spot “Third Ward”: the nearest place=suburb label on OpenStreetMap, 1\d0 m away\./);

  const panhandle = await osm.lookup(35.4, -102.3);
  assert.match(wrongHelp(answerFor(panhandle), panhandle).note, /finds no town or neighborhood here on OpenStreetMap, only “Oldham County”/);

  const plano = await osm.lookup(33.0198, -96.6989);
  assert.match(wrongHelp(answerFor(plano), plano).note, /puts this spot in “Plano” \(city\), from OpenStreetMap/);
});

test('"Wrong?": names OpenStreetMap can\'t fix go to WNIT (no note), and Esri\'s to no one', async () => {
  const { auto, esri, zillow, osm, waterAt } = setup();
  const seattle = await auto.lookup(47.6253, -122.3222); // Zillow's Capitol Hill won over OSM's Madison Valley
  assert.deepEqual(wrongHelp(answerFor(seattle), seattle).from, 'zillow');
  assert.equal(wrongHelp(answerFor(seattle), seattle).note, null);

  const z = await zillow.lookup(30.306, -97.729);
  assert.equal(nameFrom(answerFor(z), z), 'zillow');
  const e = await esri.lookup(30.306, -97.729);
  assert.equal(nameFrom(answerFor(e), e), 'esri');
  assert.match(wrongHelp(answerFor(e), e).text, /only Esri can fix/);

  const sea = await osm.lookup(5, -140);
  Object.assign(sea, { water: await waterAt(5, -140), waterSource: 'iho' });
  assert.equal(nameFrom(answerFor(sea), sea), 'iho');

  const own = { ...emptyReport('auto'), neighborhoods: [{ key: 'hood-label', name: 'Chestnut', adminCode: false, weak: false }], hoodmap: { names: {} } };
  assert.equal(nameFrom(answerFor(own), own), 'wnit', "WNIT's own shapes");

  const world = { ...emptyReport('auto'), county: 'Oldham County', region: 'Texas', country: 'United States', via: 'world' };
  assert.equal(nameFrom(answerFor(world), world), 'geoboundaries');
  const nearTown = { ...world, settlement: { name: 'Vega', kind: 'town' }, settlementStatus: 'in', town: { name: 'Vega', cls: 'town', km: 1.2 } };
  assert.equal(nameFrom(answerFor(nearTown), nearTown), 'wnit', 'in a town by how far its point is: our rule of thumb');
  const inLimits = { ...nearTown, town: { ...nearTown.town, limits: true } };
  assert.equal(nameFrom(answerFor(inLimits), inLimits), 'osm', "inside the town's limits, which are OpenStreetMap's");
});
