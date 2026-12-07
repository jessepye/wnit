// The city pages for search engines (scripts/seo/build-pages.mjs).
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { MIN_NAMES, build, city, cityPage, cityPages, indexPage, mapSvg, placeName, simplify, sitemap } from '../scripts/seo/build-pages.mjs';
import { localMaps } from '../scripts/search/build.mjs';

const maps = await localMaps(new URL('../data/hoods', import.meta.url).pathname);
const all = cityPages(maps);
const austin = all.find((c) => c.id === 'austin-us');

const square = (x, y, s = 0.01) => ({ type: 'Polygon', coordinates: [[[x, y], [x + s, y], [x + s, y + s], [x, y + s], [x, y]]] });
const feature = (props, geometry) => ({ type: 'Feature', properties: props, geometry });
/** A made-up city: area A holds neighborhoods A (with smaller B1, B2) and C; area D is one neighborhood D. */
function tiny(id, names = 12) {
  const features = [];
  const add = (level, fid, name, parent, x, y) => {
    features.push(feature({ level, id: fid, name, parent, color: features.length % 6, km2: 1 }, square(x, y)));
    features.push(feature({ level, id: fid, name, rank: 1, km2: 1 }, { type: 'Point', coordinates: [x + 0.005, y + 0.005] }));
  };
  add(1, `${id}:a0`, 'Alpha', null, 0, 0);
  add(2, `${id}:b0`, 'Alpha', `${id}:a0`, 0, 0);
  add(3, `${id}:c0`, 'Alpha', `${id}:b0`, 0, 0);
  add(3, `${id}:c1`, 'B1 <&>', `${id}:b0`, 0.02, 0);
  add(2, `${id}:b1`, 'Charlie', `${id}:a0`, 0.04, 0);
  add(1, `${id}:a1`, 'Delta', null, 0, 0.02);
  add(2, `${id}:b2`, 'Delta', `${id}:a1`, 0, 0.02);
  add(3, `${id}:c2`, 'Delta', `${id}:b2`, 0, 0.02);
  add(3, `${id}:c3`, 'Echo', `${id}:b2`, 0.02, 0.02);
  const distinct = () => new Set(features.map((f) => f.properties.name)).size;
  for (let i = 0; distinct() < names; i++) add(3, `${id}:x${i}`, `Extra ${i}`, `${id}:b1`, 0.06 + i * 0.02, 0);
  return { meta: { id, name: 'Tiny', region: 'Texas', country: 'United States', countryCode: 'us', built: '2026-12-01' }, data: { type: 'FeatureCollection', properties: {}, features } };
}

test('a page for each city with enough names, the parts of a split city as one', () => {
  assert.ok(austin, 'Austin has a page');
  assert.ok(all.every((c) => c.names >= MIN_NAMES));
  assert.ok(!all.some((c) => c.id === 'daly-city-us'), 'five names is too few for a page');
  const whole = tiny('tiny-us');
  const part = tiny('tiny-us-part2');
  part.meta.built = '2026-12-05';
  const [one, ...rest] = cityPages([whole, part]);
  assert.equal(rest.length, 0);
  assert.equal(one.id, 'tiny-us');
  assert.equal(one.built, '2026-12-05', 'the newer part dates the page');
  assert.equal(one.counts[1], 4, 'both parts');
  assert.deepEqual(cityPages([tiny('thin-us', 5)]), []);
});

test('areas hold their neighborhoods, which hold their smaller names, without repeats', () => {
  const c = city({ id: 'tiny-us', meta: tiny('tiny-us').meta, props: {}, features: tiny('tiny-us').data.features });
  const [alpha, delta] = c.areas;
  assert.equal(alpha.name, 'Alpha');
  assert.deepEqual(alpha.hoods.map((h) => h.name), ['Alpha', 'Charlie']);
  assert.deepEqual(alpha.hoods[0].parts.map((p) => p.name), ['B1 <&>'], 'not Alpha again');
  // one neighborhood named like its area: its smaller names are the area's list
  assert.deepEqual(delta.hoods.map((h) => h.name), ['Echo']);
  assert.deepEqual(delta.hoods[0].at && [delta.hoods[0].at.lat, delta.hoods[0].at.lon], [0.025, 0.025]);
  assert.equal(c.names, 12);
  assert.deepEqual(c.ends, ['Alpha', 'Extra 6']);
});

test('Austin: every neighborhood is listed under its area', () => {
  assert.equal(austin.counts[1], 94);
  assert.ok(austin.names >= 240, `${austin.names} names`);
  const owa = austin.areas.find((a) => a.name === 'Old West Austin');
  assert.ok(owa.hoods.some((h) => h.name === 'Clarksville'));
  const listed = new Set();
  for (const a of austin.areas) {
    listed.add(a.name);
    for (const h of a.hoods) [h, ...h.parts].forEach((x) => listed.add(x.name));
  }
  assert.ok(listed.has('Hyde Park') && listed.has('Zilker') && listed.has('Bouldin'));
});

test('place names read the way people say them', () => {
  assert.equal(placeName({ name: 'Austin', region: 'Texas', country: 'United States', countryCode: 'us' }), 'Austin, Texas');
  assert.equal(placeName({ name: 'Washington, D.C.', region: 'District of Columbia', country: 'United States', countryCode: 'us' }), 'Washington, D.C.');
  assert.equal(placeName({ name: 'Paris', region: 'Île-de-France', country: 'France', countryCode: 'fr' }), 'Paris, France');
  assert.equal(placeName({ name: 'Baku', region: null, country: 'Azerbaijan', countryCode: 'az' }), 'Baku, Azerbaijan');
});

test('simplify keeps the ends and drops what stays within the tolerance', () => {
  const line = [[0, 0], [1, 0.1], [2, -0.1], [3, 0], [4, 5], [5, 0]];
  assert.deepEqual(simplify(line, 0.5), [[0, 0], [3, 0], [4, 5], [5, 0]]);
  assert.deepEqual(simplify([[0, 0], [1, 1], [0, 0]], 0.5), [[0, 0], [1, 1], [0, 0]]);
});

test('a city page: what search engines read, names escaped, each one a link to the map', () => {
  const html = cityPage(austin, all);
  assert.match(html, /<title>Neighborhoods in Austin, Texas: Map and List of All \d+<\/title>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/whatneighborhoodisthis\.com\/neighborhoods\/austin-us\/" \/>/);
  assert.match(html, /<h1>Neighborhoods in Austin, Texas<\/h1>/);
  assert.match(html, /<a href="\/#30\.\d{5},-97\.\d{5}">Clarksville<\/a>/);
  assert.match(html, /href="\/#[\d.]+,-[\d.]+,12">Open Austin on the map/);
  assert.match(html, /"@type":"BreadcrumbList"/);
  assert.match(html, /<img src="map\.svg" alt="Map of Austin's \d+ neighborhoods/);
  const description = /name="description" content="([^"]*)"/.exec(html)[1];
  assert.ok(description.length <= 160, `description is ${description.length} characters`);
  const t = cityPages([tiny('tiny-us')])[0];
  const page = cityPage(t, [t]);
  assert.match(page, /B1 &lt;&amp;&gt;/);
  assert.doesNotMatch(page, /B1 <&>/);
  assert.match(mapSvg(t), /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 \d+ \d+"/);
});

test('the map picture: colored shapes, area edges, names that fit', () => {
  const svg = mapSvg(austin);
  assert.match(svg, /<path class="f c\d" d="M[\d.]+ [\d.]+l/);
  assert.match(svg, /<path class="a" d="M/);
  const names = [...svg.matchAll(/<text [^>]*>(.*?)<\/text>/g)].length;
  assert.ok(names > 30 && names < austin.counts[2], `${names} names on the picture`);
  assert.ok(svg.length < 200_000, `${svg.length} bytes`);
});

test('the list of cities and the sitemap name every page', () => {
  const index = indexPage(all);
  const map = sitemap(all);
  for (const c of all) {
    assert.ok(index.includes(`href="/neighborhoods/${c.id}/"`), c.id);
    assert.ok(map.includes(`<loc>https://whatneighborhoodisthis.com/neighborhoods/${c.id}/</loc>`), c.id);
  }
  assert.match(map, /<loc>https:\/\/whatneighborhoodisthis\.com\/<\/loc>/);
  assert.ok(index.indexOf('<h2>United States</h2>') < index.indexOf('<h2>France</h2>'), 'the US first');
});

test('a build writes the pages, again the same, and drops a city that is gone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wnit-pages-'));
  try {
    await mkdir(join(root, 'neighborhoods', 'gone-us'), { recursive: true });
    await writeFile(join(root, 'neighborhoods', 'gone-us', 'index.html'), 'old');
    const first = await build({ root, maps: [tiny('tiny-us')] });
    assert.deepEqual(first, { cities: 1, changed: 4, removed: 1 });
    assert.deepEqual((await readdir(join(root, 'neighborhoods'))).sort(), ['index.html', 'tiny-us']);
    assert.match(await readFile(join(root, 'sitemap.xml'), 'utf8'), /tiny-us/);
    const again = await build({ root, maps: [tiny('tiny-us')] });
    assert.deepEqual(again, { cities: 1, changed: 0, removed: 0 }, 'the same maps make the same files');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
