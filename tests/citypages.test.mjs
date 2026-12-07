// Each city's own address (scripts/seo/build-cities.mjs): the app's page, opened on the city.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, mkdir, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { MIN_NAMES, build, city, cityPage, cityPages, placeName, sitemap, slugFor, whereLine } from '../scripts/seo/build-cities.mjs';
import { localMaps } from '../scripts/search/build.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const template = await readFile(join(ROOT, 'index.html'), 'utf8');
const all = cityPages(await localMaps(join(ROOT, 'data/hoods')));
const austin = all.find((c) => c.id === 'austin-us');

const square = (x, y, s = 0.01) => ({ type: 'Polygon', coordinates: [[[x, y], [x + s, y], [x + s, y + s], [x, y + s], [x, y]]] });
/** A made-up city: area Alpha holds neighborhoods Alpha (with the smaller "B1 <&>") and Charlie; area Delta is one neighborhood, Delta. */
function tiny(id, names = 12) {
  const features = [];
  const add = (level, fid, name, parent, x, y) => {
    features.push({ type: 'Feature', properties: { level, id: fid, name, parent, color: 0, km2: 1 }, geometry: square(x, y) });
    features.push({ type: 'Feature', properties: { level, id: fid, name, rank: 1, km2: 1 }, geometry: { type: 'Point', coordinates: [x + 0.005, y + 0.005] } });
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

test('a page for each city with enough names; a split city is one page', () => {
  assert.ok(austin, 'Austin has a page');
  assert.ok(all.every((c) => c.names >= MIN_NAMES));
  assert.ok(!all.some((c) => c.id === 'daly-city-us'), 'five names is too few');
  const part = tiny('tiny-us-part2');
  part.meta.built = '2026-12-05';
  const [one, ...rest] = cityPages([tiny('tiny-us'), part]);
  assert.equal(rest.length, 0);
  assert.equal(one.id, 'tiny-us');
  assert.equal(one.built, '2026-12-05', 'the newer part dates the page');
  assert.equal(one.areas.length, 4, 'both parts');
  assert.deepEqual(cityPages([tiny('thin-us', 5)]), []);
});

test('areas hold their neighborhoods, which hold their smaller names, without repeats', () => {
  const t = tiny('tiny-us');
  const c = city({ id: 'tiny-us', meta: t.meta, props: {}, features: t.data.features });
  const [alpha, delta] = c.areas;
  assert.deepEqual(alpha.hoods.map((h) => h.name), ['Alpha', 'Charlie']);
  assert.deepEqual(alpha.hoods[0].parts.map((p) => p.name), ['B1 <&>'], 'not Alpha again');
  assert.deepEqual(delta.hoods.map((h) => h.name), ['Echo'], "an area that's one neighborhood lists what's inside it");
  assert.deepEqual([delta.hoods[0].at.lat, delta.hoods[0].at.lon], [0.025, 0.025]);
  assert.equal(c.names, 12);
  assert.deepEqual(c.bbox, [0, 0, 0.01, 0.03]);
});

test('addresses and names, the way people say them', () => {
  const us = (name, region) => ({ id: 'x-us', name, region, country: 'United States', countryCode: 'us' });
  assert.equal(slugFor(us('Austin', 'Texas')), 'austin-tx');
  assert.equal(slugFor(us('New York City', 'New York')), 'new-york-city-ny');
  assert.equal(slugFor(us('Washington, D.C.', 'District of Columbia')), 'washington-dc');
  assert.equal(slugFor({ id: 'sao-paulo-br', name: 'São Paulo', country: 'Brazil', countryCode: 'br' }), 'sao-paulo-br');
  assert.equal(slugFor({ id: 'x-jp', name: '東京', country: 'Japan', countryCode: 'jp' }), 'x-jp', 'no Latin letters: the map id');
  assert.equal(placeName(us('Austin', 'Texas')), 'Austin, Texas');
  assert.equal(placeName({ name: 'Paris', region: 'Île-de-France', country: 'France', countryCode: 'fr' }), 'Paris, France');
  assert.equal(whereLine(us('Austin', 'Texas')), 'Texas, United States');
  assert.equal(whereLine(us('Washington, D.C.', 'District of Columbia')), 'United States');
  assert.equal(whereLine({ name: 'Tokyo', region: 'Tokyo', country: 'Japan' }), 'Japan');
  assert.ok(all.some((c) => c.slug === 'austin-tx'));
  assert.equal(new Set(all.map((c) => c.slug)).size, all.length, 'every address its own');
});

test("a city's page is index.html, opened on the city", () => {
  const html = cityPage(template, austin, all);
  assert.match(html, /<title>Austin Neighborhoods Map – What Neighborhood Is This\?<\/title>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/whatneighborhoodisthis\.com\/neighborhoods\/austin-tx" \/>/);
  assert.match(html, /<meta property="og:url" content="https:\/\/whatneighborhoodisthis\.com\/neighborhoods\/austin-tx" \/>/);
  const description = /name="description" content="([^"]*)"/.exec(html)[1];
  assert.match(description, /^All \d+ neighborhoods in Austin, Texas on one map/);
  assert.ok(description.length <= 160, `${description.length} characters`);
  // the card, as the app shows it there
  assert.match(html, /data-state="city"/);
  assert.match(html, /<span id="eyebrow">Neighborhoods in<\/span>/);
  assert.match(html, /<h1 id="hood">Austin<\/h1>/);
  assert.match(html, /<p id="where" class="where">Texas, United States<\/p>/);
  assert.match(html, /<div id="city" class="city" data-bbox="-97\.\d+,30\.\d+,-97\.\d+,30\.\d+">/);
  assert.match(html, /<a href="#30\.\d{5},-97\.\d{5}">Clarksville<\/a>/, 'a name drops the pin on it');
  assert.match(html, /Other cities: <a href="\/neighborhoods\/[a-z-]+">/);
  // its files named from the top, one folder up; links elsewhere left alone
  assert.match(html, /<script type="module" src="\/src\/app\.js"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="\/style\.css" \/>/);
  assert.match(html, /href="\/privacy\.html"/);
  assert.match(html, /href="https:\/\/www\.openstreetmap\.org\/copyright"/);
  assert.doesNotMatch(html, /\s(?:href|src)="(?!https?:|\/|#)/, 'no file named from the page');
  // everything else is index.html's
  const strip = (s) => s.replace(/\n {6}<div id="city"[\s\S]*?\n {6}<\/div>/, '').replace(/<head>[\s\S]*<\/head>/, '').replace(/\s(href|src)="\//g, ' $1="');
  const changed = strip(html).split('\n').filter((l, i) => l !== strip(template).split('\n')[i]);
  assert.equal(changed.length, 4, `only the card's state, eyebrow, name and where line: ${changed.join(' | ')}`);
});

test("names are escaped; a change to index.html that hides the card's parts stops the build", () => {
  const [t] = cityPages([tiny('tiny-us')]);
  const html = cityPage(template, t, [t]);
  assert.match(html, /\(<a href="#[\d.,]+">B1 &lt;&amp;&gt;<\/a>\)/);
  assert.doesNotMatch(html, /B1 <&>/);
  assert.throws(() => cityPage(template.replace('<h1 id="hood">Finding you…</h1>', '<h1 id="hood">Hello</h1>'), t, [t]), /index\.html: expected exactly one/);
});

test('the sitemap names the home page and every city', () => {
  const map = sitemap(all);
  assert.match(map, /<loc>https:\/\/whatneighborhoodisthis\.com\/<\/loc>/);
  for (const c of all) assert.ok(map.includes(`<loc>https://whatneighborhoodisthis.com/neighborhoods/${c.slug}</loc>`), c.slug);
});

test('a build writes the pages, again the same, and drops a city that is gone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wnit-cities-'));
  try {
    await copyFile(join(ROOT, 'index.html'), join(root, 'index.html'));
    await mkdir(join(root, 'neighborhoods'), { recursive: true });
    await writeFile(join(root, 'neighborhoods', 'gone-tx.html'), 'old');
    assert.deepEqual(await build({ root, maps: [tiny('tiny-us')] }), { cities: 1, changed: 2, removed: 1 });
    assert.deepEqual(await readdir(join(root, 'neighborhoods')), ['tiny-tx.html']);
    assert.match(await readFile(join(root, 'sitemap.xml'), 'utf8'), /neighborhoods\/tiny-tx</);
    assert.deepEqual(await build({ root, maps: [tiny('tiny-us')] }), { cities: 1, changed: 0, removed: 0 }, 'the same maps make the same files');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
