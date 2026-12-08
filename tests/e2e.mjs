// End-to-end check in a real browser (Chromium via Playwright).
//
//   npm run e2e                 offline: Nominatim / Photon / Esri answers come from
//                               tests/fixtures, map tiles are blocked -> deterministic
//   npm run e2e:live            real services (be gentle: ~25 requests in total)
//   node tests/e2e.mjs --live --shots out/   also save screenshots
//
// Needs Playwright once per machine:  npm i -D playwright && npx playwright install chromium
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildIndex, localMaps, writeIndex } from '../scripts/search/build.mjs';
import { startServer } from '../scripts/serve.mjs';
import { startApiServer } from '../server/local.mjs';
import { mockBody, mockTile } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const LIVE = process.argv.includes('--live');
const shotsArg = process.argv.indexOf('--shots');
const SHOTS = shotsArg > 0 ? process.argv[shotsArg + 1] : null;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

// The search index (scripts/search/build.mjs) from a piece of the world (Texas and around:
// tests/fixtures/search/places.json, from scripts/worldmap/build.py --bbox) and the city maps
// in data/hoods/, written where the test server serves it (out/ isn't committed).
await writeIndex(
  fileURLToPath(new URL('./fixtures/search/out/', import.meta.url)),
  buildIndex({
    places: JSON.parse(readFileSync(new URL('./fixtures/search/places.json', import.meta.url), 'utf8')),
    cityMaps: await localMaps(fileURLToPath(new URL('../data/hoods/', import.meta.url))),
  }),
);
const SEARCH = '?searchBase=/tests/fixtures/search/out/';

const HYDE_PARK = { latitude: 30.306, longitude: -97.729 };
const GPS = { geolocation: HYDE_PARK, permissions: ['geolocation'] };
const ALLOWED_HOSTS = new Set([
  '127.0.0.1',
  'nominatim.openstreetmap.org',
  'photon.komoot.io',
  'geocode.arcgis.com',
  'tiles.openfreemap.org',
  'pagead2.googlesyndication.com', // only where a scenario sets an ad network up (and stubs it)
]);
const MOCKED = ['https://nominatim.openstreetmap.org/**', 'https://photon.komoot.io/**', 'https://geocode.arcgis.com/**'];

// -------------------------------------------------------------- harness

// index.html as committed points at the deployed AWS side; tests use their own (?api=, ?hoodsBase=) or none.
const server = await startServer(0, '127.0.0.1', { blankConfig: true });
const BASE = `http://127.0.0.1:${server.address().port}/`;
// The lookup cache (server/), run locally; offline it answers from the same recorded fixtures.
// Its stand-in map builder "builds" tests/fixtures/hoods-remote/wicker-test-us.json a second
// after GET /hoods/at queues a job.
const builtJobs = [];
const apiServer = await startApiServer({
  port: 0,
  intervals: { nominatim: 50, photon: 20 },
  builder: (job, cells) => {
    builtJobs.push(job);
    const city = readFileSync(new URL('./fixtures/hoods-remote/entry.json', import.meta.url), 'utf8');
    setTimeout(() => cells.put(job.cell, { status: 'ready', at: 'now', expiresAt: Date.now() / 1000 + 3600, city }), 1000);
  },
  ...(LIVE ? {} : { fetchImpl: async (url) => ({ ok: true, status: 200, text: async () => mockBody(url) }) }),
});
const API = `http://127.0.0.1:${apiServer.address().port}`;
const browser = await chromium.launch();
const failures = [];
let passed = 0;

async function scenario(name, contextOptions, fn) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, ...contextOptions });
  const page = await context.newPage();
  const nominatim = [];
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !/Failed to load resource|ERR_FAILED/.test(msg.text())) errors.push(`console: ${msg.text()}`);
  });
  page.on('request', (req) => {
    if (/^(blob|data):/.test(req.url())) return; // MapLibre's worker + inline images
    const host = new URL(req.url()).hostname;
    if (!ALLOWED_HOSTS.has(host)) errors.push(`unexpected third-party request: ${req.url()}`);
    if (host === 'nominatim.openstreetmap.org') nominatim.push({ url: new URL(req.url()), at: Date.now() });
  });
  if (!LIVE) {
    for (const pattern of MOCKED) {
      await page.route(pattern, (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: mockBody(route.request().url()) }),
      );
    }
    // Map tiles: the TileJSON + one recorded tile (Houston) for the label source; the
    // map style itself is blocked, so the map stays blank and results stay deterministic.
    await page.route('https://tiles.openfreemap.org/**', (route) => {
      const tile = mockTile(route.request().url());
      return tile ? route.fulfill({ status: tile.status, contentType: tile.type, body: tile.body }) : route.abort();
    });
  }
  try {
    await fn(page, nominatim);
    assert.deepEqual(errors, [], 'no page errors');
    for (let i = 1; i < nominatim.length; i++) {
      const gap = nominatim[i].at - nominatim[i - 1].at;
      assert.ok(gap >= 1000, `Nominatim requests spaced >= 1 s (got ${gap} ms)`);
    }
    passed++;
    console.log(`ok   ${name}  (${nominatim.length} Nominatim requests)`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL ${name}\n     ${err.message.split('\n').join('\n     ')}`);
    if (errors.length) console.log(`     page errors: ${errors.join(' | ')}`);
    await page.screenshot({ path: `e2e-failure-${name.replace(/\W+/g, '-')}.png` }).catch(() => {});
  } finally {
    await context.close();
  }
}

const hood = (page, text, timeout = 20000) => page.locator('#hood', { hasText: text }).waitFor({ timeout });
const text = (page, sel) => page.locator(sel).textContent();
const shot = async (page, name) => SHOTS && page.screenshot({ path: join(SHOTS, `${name}.png`) });
const boundaryName = (page) => page.evaluate(() => window.wnit.boundary?.properties?.name ?? null);
const waitBoundary = (page, name, timeout = 8000) =>
  page.waitForFunction((n) => window.wnit.boundary?.properties?.name === n, name, { timeout });
const says = (page, id) => page.locator(`.src-says[data-for="${id}"]`);
async function allSourcesAnswered(page, timeout = 15000) {
  await page.waitForFunction(() => !document.querySelector('.src-says.pending'), null, { timeout });
}

// ------------------------------------------------------------ scenarios

if (!LIVE) {
  await scenario('GPS on load -> pin, neighborhood name and outline', GPS, async (page) => {
    await page.goto(BASE);
    await hood(page, /^Hyde Park$/);
    assert.equal(await text(page, '#eyebrow'), "You're in");
    assert.equal(await text(page, '#tag'), 'neighborhood');
    assert.match(await text(page, '#where'), /Austin, Texas/);
    assert.equal(new URL(page.url()).hash, '#30.30600,-97.72900');
    assert.match(await page.locator('#fix').getAttribute('href'), /map=18\/30\.30600\/-97\.72900/);
    assert.equal(await page.locator('.maplibregl-marker').count(), 1);
    assert.equal(await page.isVisible('.intro'), false, 'the intro goes once there is an answer');
    await waitBoundary(page, 'Hyde Park'); // WNIT's own shape
    assert.equal(await page.evaluate(() => window.wnit.boundary.properties.from), 'hoodmap', "in Austin, WNIT's own shape");
  });

  await scenario('"Open in…": other maps at the pin, a menu that opens and closes', GPS, async (page) => {
    await page.goto(BASE);
    await hood(page, /^Hyde Park$/);
    assert.equal(await page.isVisible('#open-menu'), false);
    await page.click('#open-in');
    assert.equal(await page.getAttribute('#open-in', 'aria-expanded'), 'true');
    const href = (id) => page.locator(id).getAttribute('href');
    assert.equal(await href('#open-google'), 'https://www.google.com/maps/search/?api=1&query=30.30600,-97.72900');
    assert.equal(await href('#open-streetview'), 'https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=30.30600,-97.72900');
    assert.equal(await href('#open-apple'), 'https://maps.apple.com/?ll=30.30600,-97.72900&q=Hyde%20Park');
    assert.match(await href('#open-osm'), /openstreetmap\.org\/\?mlat=30\.30600&mlon=-97\.72900/);
    // Esc closes the menu, not the spot; a click elsewhere closes it too
    await page.keyboard.press('Escape');
    assert.equal(await page.isVisible('#open-menu'), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'open-in');
    assert.equal(await page.isVisible('#hood'), true, 'the spot is still there');
    await page.keyboard.press('ArrowDown'); // keyboard: into the list, arrows move
    assert.equal(await page.evaluate(() => document.activeElement.id), 'open-google');
    await page.keyboard.press('ArrowUp');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'open-osm');
    await page.mouse.click(900, 400);
    assert.equal(await page.isVisible('#open-menu'), false);
  });

  await scenario('search -> pick result -> name + outline', GPS, async (page, calls) => {
    await page.goto(BASE);
    await hood(page, 'Hyde Park');
    await page.fill('#q', 'Prinzenstraße, Berlin');
    await page.press('#q', 'Enter'); // nothing suggested: Nominatim, as before
    await page.locator('#results [role="option"]').first().waitFor();
    assert.equal(await page.locator('#results [role="option"]').count(), 2);
    await page.locator('#results [role="option"]').first().click();
    await hood(page, /^Kreuzberg$/); // Berlin has a WNIT map: its Ortsteil, outlined
    await waitBoundary(page, 'Kreuzberg');
    assert.equal(await page.evaluate(() => window.wnit.boundary.properties.from), 'hoodmap');
    assert.ok(calls.some((c) => c.url.pathname === '/search' && c.url.searchParams.get('accept-language')));
  });

  await scenario('search as you type: names at once from the index, addresses from Photon, recent places', GPS, async (page) => {
    // Photon slowed down: the index's names mustn't wait for it
    const photon = [];
    await page.route('https://photon.komoot.io/api**', async (route) => {
      photon.push(new URL(route.request().url()));
      await new Promise((r) => setTimeout(r, 1500));
      await route.fulfill({ status: 200, contentType: 'application/json', body: mockBody(route.request().url()) });
    });
    await page.goto(`${BASE}${SEARCH}`);
    await hood(page, 'Hyde Park');
    const rows = () => page.locator('#results [role="option"]');
    const names = () => page.locator('#results .result-name').allTextContents();

    await page.click('#q');
    await page.keyboard.type('tr', { delay: 40 });
    await rows().first().waitFor({ timeout: 1000 });
    assert.equal(photon.length, 0, 'not Photon for two letters');
    await page.keyboard.type('avis', { delay: 40 });
    await page.locator('#results .result-name', { hasText: 'Travis County' }).waitFor({ timeout: 1000 });
    assert.deepEqual((await names()).slice(0, 2), ['Travis Heights', 'Travis County'], 'the neighborhood nearby, then the county');
    assert.equal(await text(page, '#results [role="option"]:first-child .result-where'), 'Neighborhood · Austin, Texas');
    assert.match(await text(page, '#results [role="option"]:nth-child(2) .result-where'), /^County · Texas, United States/);

    // the keyboard: down to the second, back up, Enter
    await page.fill('#q', '');
    await page.keyboard.type('hyde p', { delay: 40 });
    await page.locator('#results .result-name', { hasText: 'Hyde Park' }).first().waitFor({ timeout: 1000 });
    assert.equal((await names())[0], 'Hyde Park');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowUp');
    assert.equal(await page.getAttribute('#q', 'aria-activedescendant'), 'result-0');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => location.hash === '#30.31070,-97.72220', null, { timeout: 5000 }); // its label point (to 4 decimals)
    await hood(page, 'Hyde Park');
    assert.equal(await page.inputValue('#q'), 'Hyde Park');
    assert.equal(await page.isHidden('#results'), true);

    // an address: Photon's answer joins a moment later, asked near the map's middle
    await page.click('#q');
    await page.fill('#q', '');
    await page.keyboard.type('1600 congress ave', { delay: 20 });
    await page.locator('#results .result-name', { hasText: '1600 South Congress Avenue' }).waitFor({ timeout: 5000 });
    const asked = photon.at(-1);
    assert.equal(asked.searchParams.get('q'), '1600 congress ave');
    assert.ok(Math.abs(Number(asked.searchParams.get('lat')) - 30.31) < 0.05 && asked.searchParams.get('lang') === 'en', asked.href);
    assert.ok(photon.length <= 3, `asked Photon ${photon.length} times while typing (it waits for a pause)`);
    assert.deepEqual(await page.locator('#results .result-where').allTextContents(), [
      'Place · 1600 Congress Avenue, Austin, Texas, United States',
      'Address · South River City, Austin, Texas, United States',
      'Place · 1600 South Congress Avenue, South River City, Austin, Texas, United States',
    ]);
    await page.locator('#results .result-name', { hasText: '1600 South Congress Avenue' }).click();
    await page.waitForFunction(() => location.hash.startsWith('#30.24'), null, { timeout: 5000 });

    // the empty box: places chosen lately, newest first; Esc closes the list
    await page.click('#q');
    await page.fill('#q', '');
    await page.locator('.results-head', { hasText: 'Recent' }).waitFor();
    assert.deepEqual(await names(), ['1600 South Congress Avenue', 'Hyde Park']);
    await page.keyboard.press('Escape');
    assert.equal(await page.isHidden('#results'), true);
    await page.keyboard.type('h');
    await page.keyboard.press('Backspace');
    await page.locator('.results-head .link-btn', { hasText: 'Clear' }).click();
    assert.equal(await page.evaluate(() => localStorage.getItem('wnit.recent')), null);
  });

  await scenario('search on a phone: tap a suggestion', { ...devices['Pixel 7'], ...GPS }, async (page) => {
    await page.goto(`${BASE}${SEARCH}`);
    await hood(page, 'Hyde Park');
    await page.tap('#q');
    await page.keyboard.type('kreuz', { delay: 40 });
    const row = page.locator('#results [role="option"]', { hasText: 'Kreuzberg' });
    await row.waitFor({ timeout: 2000 });
    assert.match(await row.locator('.result-where').textContent(), /^Neighborhood · Berlin, Germany/);
    await row.tap();
    await hood(page, /^Kreuzberg$/);
    assert.equal(await page.isHidden('#results'), true);
  });

  await scenario('dragging from the pin pans the map; the pin stays put', GPS, async (page, calls) => {
    await page.goto(BASE);
    await hood(page, 'Hyde Park');
    await page.waitForTimeout(2600); // let the map settle
    const before = new URL(page.url()).hash;
    const pin = await page.evaluate(() => window.wnit.pin());
    const center = await page.evaluate(() => window.wnit.map.getCenter().toArray());
    const lookups = calls.length;
    const box = await page.locator('.maplibregl-marker').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 90, box.y - 70, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(600);
    const after = await page.evaluate(() => window.wnit.map.getCenter().toArray());
    assert.ok(after[0] < center[0] - 1e-4, 'the map moved (dragged east, so the center went west)');
    assert.deepEqual(await page.evaluate(() => window.wnit.pin()), pin, 'the pin is where it was');
    assert.equal(new URL(page.url()).hash, before);
    assert.equal(calls.length, lookups, 'no new lookup');
    // A tap on the pin itself isn't a new spot either.
    const box2 = await page.locator('.maplibregl-marker').boundingBox();
    await page.mouse.click(box2.x + box2.width / 2, box2.y + box2.height / 3);
    await page.waitForTimeout(400);
    assert.equal(new URL(page.url()).hash, before);
  });

  // These two use reduced motion: offline the map has no style, and MapLibre then never
  // finishes an animated zoom or turn (it does with the real basemap).
  const STILL = { reducedMotion: 'reduce' };

  await scenario('a click moves the pin; a double-click zooms and leaves it', { ...GPS, ...STILL }, async (page) => {
    await page.goto(BASE);
    await hood(page, 'Hyde Park');
    await page.waitForTimeout(2600); // let the map settle
    const pin = await page.evaluate(() => window.wnit.pin());
    const zoom = await page.evaluate(() => window.wnit.map.getZoom());
    await page.mouse.dblclick(900, 400); // right of the card, away from the pin
    await page.waitForFunction((z) => window.wnit.map.getZoom() > z + 0.5, zoom, { timeout: 8000 });
    await page.waitForTimeout(600);
    assert.deepEqual(await page.evaluate(() => window.wnit.pin()), pin, 'the pin is where it was');
    await page.mouse.click(900, 550);
    await page.waitForFunction((p) => JSON.stringify(window.wnit.pin()) !== JSON.stringify(p), pin, { timeout: 3000 });
  });

  await scenario('phone: double-tap-and-drag zooms with one finger and leaves the pin', { ...devices['Pixel 7'], ...GPS }, async (page) => {
    await page.goto(BASE);
    await hood(page, 'Hyde Park');
    await page.waitForTimeout(2600);
    const pin = await page.evaluate(() => window.wnit.pin());
    const zoom = await page.evaluate(() => window.wnit.map.getZoom());
    // Real touch events, as a finger makes them: tap, then tap again, hold and drag down.
    const cdp = await page.context().newCDPSession(page);
    const touch = (type, x, y) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    const [x, y] = [320, 220];
    await touch('touchStart', x, y);
    await touch('touchEnd');
    await page.waitForTimeout(100);
    await touch('touchStart', x, y);
    for (let dy = 10; dy <= 150; dy += 10) {
      await touch('touchMove', x, y + dy);
      await page.waitForTimeout(16);
    }
    await touch('touchEnd');
    await page.waitForTimeout(900);
    assert.deepEqual(await page.evaluate(() => window.wnit.pin()), pin, 'the pin is where it was');
    const zoomed = await page.evaluate(() => window.wnit.map.getZoom());
    assert.ok(Math.abs(zoomed - zoom) > 0.3, `the map zoomed (${zoom.toFixed(2)} -> ${zoomed.toFixed(2)})`);
    // ...and a plain tap still moves it
    await page.touchscreen.tap(x, y + 40);
    await page.waitForFunction((p) => JSON.stringify(window.wnit.pin()) !== JSON.stringify(p), pin, { timeout: 3000 });
  });

  await scenario('compass: appears once the map is turned, and a tap turns it back north', { ...devices['Pixel 7'], ...STILL }, async (page) => {
    await page.goto(BASE);
    await page.waitForFunction(() => window.wnit?.map);
    const compass = page.locator('.compass');
    assert.equal(await compass.isVisible(), false, 'hidden while the map faces north');
    await page.evaluate(() => window.wnit.map.jumpTo({ bearing: 40, pitch: 30 }));
    await compass.waitFor();
    const box = await compass.boundingBox();
    const bar = await page.locator('.topbar').boundingBox();
    assert.ok(box.y >= bar.y + bar.height, `below the top bar (${box.y} vs ${bar.y + bar.height})`);
    assert.ok(box.x + box.width > page.viewportSize().width - 30, 'at the right edge');
    await compass.locator('button').click();
    await page.waitForFunction(() => Math.abs(window.wnit.map.getBearing()) < 0.01 && window.wnit.map.getPitch() < 0.01, null, {
      timeout: 8000,
    });
    await compass.waitFor({ state: 'hidden' });
  });

  await scenario('a city with no map gets one the first time someone looks at it', {}, async (page) => {
    // (the AWS side, faked: GET /hoods/at on the local API, maps "published" in tests/fixtures/hoods-remote/)
    await page.addInitScript(() => {
      window.WNIT_HOODS_TEST = { pollMs: 300, askWithoutLabels: true };
    });
    await page.goto(`${BASE}?api=${encodeURIComponent(API)}&hoodsBase=/tests/fixtures/hoods-remote/#41.90880,-87.67960`);
    await hood(page, 'Wicker Park');
    // a note over the map says so, and Settings too, even with no map nearby yet
    await page.locator('.map-note[data-kind="making"]', { hasText: 'Making a neighborhood map of this area' }).waitFor({ timeout: 10000 });
    await page.locator('.hoodbar-pill').click();
    await page.locator('.hoodbar-status', { hasText: 'Making a neighborhood map of this area. Usually' }).waitFor({ timeout: 5000 });
    await page.waitForFunction(() => window.wnit.hoods.cityInView()?.id === 'wicker-test-us', null, { timeout: 15000 });
    await page.locator('.hoodbar-title', { hasText: 'Wicker (test)' }).waitFor({ timeout: 5000 });
    // ...then that it's in, and goes
    await page.locator('.map-note[data-kind="ready"]', { hasText: 'The neighborhood map of Wicker (test) is in.' }).waitFor({ timeout: 5000 });
    await page.locator('.map-note').waitFor({ state: 'hidden', timeout: 8000 });
    // once its file is in, the spot is covered: nothing more to ask
    await page.waitForFunction(() => window.wnit.hoods.request === null, null, { timeout: 5000 });
    assert.equal(builtJobs.length, 1, 'one build');
    assert.equal(builtJobs[0].cell, '419_-877');
  });

  // A phone answers in two steps: Wi-Fi/cell at once, GPS a few seconds later.
  const twoStepGeolocation = (gpsDelay) => (delay) => {
    const quick = { latitude: 30.2672, longitude: -97.7431, accuracy: 900 }; // rough: downtown Austin
    const gps = { latitude: 30.306, longitude: -97.729, accuracy: 12 }; // Hyde Park, 4.5 km north
    navigator.geolocation.getCurrentPosition = (ok, _err, opts = {}) => {
      const c = opts.enableHighAccuracy ? gps : quick;
      setTimeout(() => ok({ coords: c, timestamp: Date.now() }), opts.enableHighAccuracy ? delay : 50);
    };
  };

  await scenario('location: a quick answer first, then the GPS fix moves the pin', {}, async (page) => {
    await page.addInitScript(twoStepGeolocation(), 1500);
    await page.goto(BASE);
    await page.waitForFunction(() => window.wnit.pin()?.[1] < 30.28, null, { timeout: 5000 }); // the quick fix, at once
    await page.waitForFunction(() => window.wnit.pin()?.[1] > 30.3, null, { timeout: 8000 }); // then GPS
    await hood(page, 'Hyde Park');
  });

  await scenario("location: a late GPS fix doesn't undo a spot you picked", {}, async (page) => {
    await page.addInitScript(twoStepGeolocation(), 2500);
    await page.goto(BASE);
    await page.waitForFunction(() => window.wnit.pin()?.[1] < 30.28, null, { timeout: 5000 });
    await page.evaluate(() => window.wnit.go({ lat: 30.2805, lon: -97.76 })); // Clarksville
    await page.waitForTimeout(3500);
    const [lon, lat] = await page.evaluate(() => window.wnit.pin());
    assert.ok(Math.abs(lat - 30.2805) < 1e-6 && Math.abs(lon + 97.76) < 1e-6, 'the pin stays where you put it');
  });

  await scenario('shared link opens that spot (NYC)', {}, async (page) => {
    await page.goto(`${BASE}#40.78700,-73.97540`);
    await hood(page, /^Upper West Side$/);
    assert.equal(await text(page, '#broader'), 'in Manhattan');
  });

  await scenario('no neighborhood -> the city you are in, outlined', {}, async (page) => {
    await page.goto(`${BASE}#33.01980,-96.69890`);
    await hood(page, /^Plano$/);
    assert.equal(await text(page, '#tag'), 'city');
    assert.equal(await text(page, '#where'), 'Collin County, Texas, United States');
    await waitBoundary(page, 'Plano');
  });

  await scenario('Texas panhandle ranchland -> the county, near the ghost town', {}, async (page) => {
    await page.goto(`${BASE}#35.40000,-102.30000`);
    await hood(page, /^Oldham County$/);
    assert.equal(await text(page, '#tag'), 'county');
    assert.equal(await text(page, '#where'), 'near Tascosa · Texas, United States');
    await waitBoundary(page, 'Oldham County');
  });

  await scenario('ocean -> the sea area name', {}, async (page) => {
    await page.goto(`${BASE}#0.00000,-30.00000`);
    await hood(page, /Atlantic Ocean$/);
    assert.equal(await text(page, '#tag'), 'ocean');
  });

  await scenario('location denied -> friendly fallback', {}, async (page) => {
    await page.goto(BASE);
    await hood(page, 'Pick a spot');
    assert.match(await text(page, '#note'), /turned off|Couldn't get your location/);
    // what search engines see too (they never share a location): a sentence on what the site does
    assert.match(await text(page, '.intro'), /name of the neighborhood you're in/);
    assert.equal(await page.isVisible('.intro'), true);
    assert.equal(await page.isVisible('#share'), false, 'nothing to share yet');
  });

  await scenario('"?" explains the answer and compares every source', GPS, async (page) => {
    await page.goto(BASE);
    await hood(page, 'Hyde Park');
    await waitBoundary(page, 'Hyde Park');
    await page.click('#why');
    await page.locator('#about[open]').waitFor();
    assert.equal(await text(page, '#about-title'), '“Hyde Park”');
    assert.match(await text(page, '#about-why'), /WNIT's own neighborhood map/);
    assert.equal(await page.locator('.src').count(), 7);
    await allSourcesAnswered(page);
    for (const id of ['auto', 'osm', 'photon', 'zillow', 'esri', 'hoodmap']) assert.match(await says(page, id).textContent(), /^Hyde Park/, id);
    assert.match(await says(page, 'labels').textContent(), /^Austin/, 'no recorded Austin tile, so labels fall back to the city');
    const levels = await page.locator('#levels li').allTextContents();
    assert.ok(levels.some((l) => /city\s*Austin/i.test(l)), levels.join(' / '));
    assert.ok(levels.some((l) => /state\s*Texas/i.test(l)), levels.join(' / '));

    await page.locator('.src', { hasText: 'Esri World Geocoder' }).click();
    await page.waitForFunction(() => window.wnit.source === 'esri');
    assert.equal(new URL(page.url()).searchParams.get('source'), 'esri');
    await page.keyboard.press('Escape');
    await page.locator('#about[open]').waitFor({ state: 'detached', timeout: 2000 }).catch(() => {});
    assert.equal(await page.locator('#about').evaluate((d) => d.open), false);
    assert.equal(await text(page, '#via'), 'Source: Esri World Geocoder');
    await hood(page, /^Hyde Park$/);
    await waitBoundary(page, 'Hyde Park'); // borrowed from Zillow: Esri has no shapes
  });

  await scenario('sources disagree in Seattle; Zillow-only is honest abroad', {}, async (page) => {
    await page.goto(`${BASE}#47.62530,-122.32220`);
    await hood(page, /^Capitol Hill$/);
    await page.click('#why');
    await allSourcesAnswered(page);
    assert.match(await text(page, '#about-why'), /WNIT's own neighborhood map of Seattle/);
    assert.match(await says(page, 'osm').textContent(), /^Madison Valley/);
    assert.match(await says(page, 'esri').textContent(), /^Broadway/);
    await page.locator('.src', { hasText: 'Zillow neighborhoods' }).click();
    await page.keyboard.press('Escape');
    await page.evaluate(() => window.wnit.go({ lat: 52.497, lon: 13.403 }));
    await hood(page, /Not in Zillow/);
    assert.match(await text(page, '#note'), /151 US cities/);
  });

  await scenario('Houston: WNIT\'s map names Third Ward, inside Zillow\'s "Southeast"; the "?" panel compares', {}, async (page) => {
    await page.goto(`${BASE}#29.72437,-95.35760`);
    await hood(page, /^Third Ward$/);
    assert.equal(await text(page, '#tag'), 'neighborhood');
    assert.equal(await text(page, '#where'), 'Houston, Texas, United States');
    await waitBoundary(page, 'Third Ward');
    assert.equal(await page.evaluate(() => window.wnit.boundary.properties.from), 'hoodmap');
    await page.click('#why');
    await allSourcesAnswered(page);
    assert.match(await text(page, '#about-why'), /WNIT's own neighborhood map of Houston/);
    assert.match(await text(page, '#about-why'), /“Southeast”/);
    // the other sources still answer: the map label, and Zillow's own name for the area
    assert.match(await says(page, 'labels').textContent(), /^Third Ward/);
    assert.match(await says(page, 'zillow').textContent(), /^Southeast/);
  });

  await scenario('neighborhood map: on by default in Austin, switcher remembered, its own answer in "?"', GPS, async (page) => {
    await page.goto(BASE);
    await hood(page, /^Hyde Park$/);
    await page.locator('.hoodbar-pill', { hasText: 'Settings' }).click(); // folded at first
    await page.locator('.hoodbar [data-mode="auto"][aria-pressed="true"]').waitFor();
    await page.locator('.hoodbar [data-mode="labels"]').click();
    await page.waitForFunction(() => window.wnit.hoods.mode === 'labels');
    assert.equal(new URL(page.url()).search, '', 'nothing added to the address');
    assert.equal(await page.evaluate(() => localStorage.getItem('wnit.hoods')), 'labels');
    await page.waitForTimeout(1100); // each page load has its own 1 request/s queue: keep the spacing rule across the reload
    await page.reload();
    await hood(page, /^Hyde Park$/);
    await page.locator('.hoodbar [data-mode="labels"][aria-pressed="true"]').waitFor();
    await page.locator('.hoodbar [data-mode="auto"]').click();

    await page.click('#why');
    await page.locator('#about[open]').waitFor();
    assert.equal(await page.locator('.src').count(), 7);
    await allSourcesAnswered(page);
    assert.match(await says(page, 'hoodmap').textContent(), /^Hyde Park/);
    await page.locator('.src', { hasText: 'WNIT neighborhood map' }).click();
    await page.waitForFunction(() => window.wnit.source === 'hoodmap');
    await page.waitForFunction(() => window.wnit.boundary?.properties?.from === 'hoodmap');
    assert.match(await text(page, '#about-why'), /WNIT's own neighborhood map/);
  });

  // The world map (src/worldmap.js) from a small file of Texas, northern Mexico and the Gulf
  // (scripts/worldmap/build.py --bbox), on a one-layer stand-in for the basemap so it draws.
  const WORLD = `${BASE}?world=tests/fixtures/world/world-test.pmtiles`;
  const blankStyle = (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ version: 8, sources: {}, layers: [{ id: 'background', type: 'background' }] }) });
  await scenario('world map: faint colors outside the cities, "Map colors" On/Off in Settings, the city map up close', STILL, async (page) => {
    await page.route('https://tiles.openfreemap.org/styles/**', blankStyle);
    await page.goto(WORLD);
    await page.waitForFunction(() => window.wnit.world.available && window.wnit.map.getLayer('world-regions'), null, { timeout: 15000 });
    await page.evaluate(() => window.wnit.map.jumpTo({ center: [-100, 31], zoom: 6 })); // West Texas
    await page.locator('.hoodbar[data-world] .hoodbar-pill', { hasText: 'Settings' }).click();
    await page.locator('.hoodbar-title', { hasText: 'Map colors · Texas' }).waitFor({ timeout: 10000 });
    assert.deepEqual(await page.locator('.hoodbar-modes button:visible').allTextContents(), ['OnOn', 'OffOff'], 'just On and Off');
    await page.locator('.hoodbar [data-mode="auto"][aria-pressed="true"]').waitFor();
    const visibility = () => page.evaluate(() => window.wnit.map.getLayoutProperty('world-regions', 'visibility'));
    assert.equal(await visibility(), 'visible');

    await page.locator('.hoodbar [data-mode="off"]').click();
    await page.waitForFunction(() => window.wnit.hoods.mode === 'off' && !window.wnit.world.visible);
    assert.equal(await visibility(), 'none');
    assert.equal(await page.evaluate(() => localStorage.getItem('wnit.hoods')), 'off', 'one setting for both maps');
    await page.locator('.hoodbar [data-mode="auto"]').click();
    await page.waitForFunction(() => window.wnit.hoods.mode === 'auto' && window.wnit.world.visible);

    // a county's name knows how far it may move out of a town's way and stay inside (nameMoves)
    await page.evaluate(() => window.wnit.map.jumpTo({ center: [-100.3, 30.9], zoom: 8.5 }));
    const schleicher = await page
      .waitForFunction(() => window.wnit.map.querySourceFeatures('world', { sourceLayer: 'district-labels' })
        .find((f) => f.properties.name === 'Schleicher County')?.properties, null, { timeout: 10000 })
      .then((h) => h.jsonValue());
    assert.deepEqual([schleicher.room, schleicher.east, schleicher.west], [68, 68, 239], 'Menard County just east');
    const moves = await page.evaluate(() => window.wnit.map.getLayoutProperty('world-district-labels', 'text-variable-anchor-offset'));
    assert.equal(moves[0], 'step');

    // the Gulf: water stays plain, so no color and no name
    await page.evaluate(() => window.wnit.map.jumpTo({ center: [-94, 26], zoom: 6 }));
    await page.waitForFunction(() => document.querySelector('.hoodbar-title').textContent.trim() === 'Map colors', null, { timeout: 10000 });
    assert.equal(await page.evaluate(() => window.wnit.map.getLayer('world-seas')), undefined);

    // the suburbs north of Austin: each town its own color over its county, and the county still
    // colored between them (the file's tiles from zoom 9 hold only the towns)
    await page.evaluate(() => window.wnit.map.jumpTo({ center: [-97.75, 30.56], zoom: 10.6 }));
    const under = (lat, lon) =>
      page
        .waitForFunction(([lat, lon]) => {
          const m = window.wnit.map;
          if (!m.areTilesLoaded()) return null;
          const hits = m.queryRenderedFeatures(m.project([lon, lat]), { layers: ['world-districts', 'world-towns'] });
          // (a shape in two tiles there comes back twice)
          return hits.length ? [...new Set(hits.map((f) => `${f.layer.id}: ${f.properties.name}`))].sort() : null;
        }, [lat, lon], { timeout: 10000 })
        .then((h) => h.jsonValue());
    assert.deepEqual(await under(30.5788, -97.8531), ['world-districts: Williamson County', 'world-towns: Leander']);
    assert.deepEqual(await under(30.58, -97.7), ['world-districts: Williamson County'], 'between the towns');

    // Austin up close: the city's own map and all its levels; the state's tint fades out
    await page.evaluate(() => window.wnit.map.jumpTo({ center: [-97.74, 30.3], zoom: 11 }));
    await page.locator('.hoodbar-title', { hasText: 'Neighborhood map · Austin' }).waitFor({ timeout: 10000 });
    assert.equal(await page.locator('.hoodbar[data-world]').count(), 0);
    assert.equal(await page.locator('.hoodbar-modes button:visible').count(), 5);
    assert.equal(await page.locator('.hoodbar [data-mode="auto"] .long').textContent(), 'Auto');
    assert.equal(await page.evaluate(() => window.wnit.map.getPaintProperty('world-regions', 'fill-opacity').at(-1)), 0);
    // around the city the counties stay, with their names; the city is cut out of them, so its
    // neighborhoods are the only colors and names there
    assert.ok((await page.evaluate(() => window.wnit.map.getPaintProperty('world-districts', 'fill-opacity').at(-1))) > 0);
    const order = await page.evaluate(() => window.wnit.map.getStyle().layers.map((l) => l.id));
    const at = (id) => order.indexOf(id);
    assert.ok(at('world-districts') >= 0 && at('world-districts') < at('hoods-mask') && at('hoods-mask') < at('hoods-fill-1'), order.join(' '));
    assert.ok(at('world-district-labels') < at('hoods-label-1'), "the city's names win a tight spot");
    // (from zoom 10, when the city's map comes in)
    await page.waitForFunction(() =>
      JSON.stringify(window.wnit.map.getFilter('world-district-labels') || '').startsWith('["any",["<",["zoom"],10],["!",["within"'),
    );

    // zoomed back out, the city's map (downloaded now) stays out of the way: no city names over
    // the whole country, in any mode
    for (const mode of ['auto', 'areas']) {
      await page.locator(`.hoodbar [data-mode="${mode}"]`).click();
      await page.waitForFunction((m) => window.wnit.hoods.mode === m, mode);
      const floors = await page.evaluate(() =>
        window.wnit.map.getStyle().layers.filter((l) => l.id.startsWith('hoods-')).map((l) => [l.id, l.minzoom ?? 0]),
      );
      assert.ok(floors.length >= 10 && floors.every(([, z]) => z >= 10), `${mode}: ${JSON.stringify(floors)}`);
    }
    await page.locator('.hoodbar [data-mode="auto"]').click();

    // a little further out, Austin is one of the towns among its suburbs, not 90 specks: its own
    // map fades in from zoom 10
    await page.evaluate(() => window.wnit.map.jumpTo({ center: [-97.74, 30.3], zoom: 9.6 }));
    assert.deepEqual(await under(30.27, -97.74), ['world-districts: Travis County', 'world-towns: Austin']);
    assert.equal(await page.evaluate(() => window.wnit.map.queryRenderedFeatures({ layers: ['hoods-mask', 'hoods-fill-1', 'hoods-label-1'] }).length), 0);
    await page.locator('.hoodbar-title', { hasText: 'Map colors' }).waitFor({ timeout: 10000 });
  });

  // Out of town and at sea, the world map answers alone: no OpenStreetMap lookup at all.
  await scenario('world map answers: Texas panhandle ranchland -> the county, near the nearest town, outlined, no OpenStreetMap', {}, async (page, nominatim) => {
    await page.goto(`${WORLD}#35.40000,-102.30000`);
    await hood(page, /^Oldham County$/);
    assert.equal(await text(page, '#tag'), 'county');
    assert.equal(await text(page, '#where'), 'near Vega · Texas, United States');
    await waitBoundary(page, 'Oldham County');
    assert.equal(await page.evaluate(() => window.wnit.boundary.properties.from), 'world');
    assert.equal(nominatim.length, 0, 'no OpenStreetMap lookups');
  });

  await scenario('world map answers: the Gulf, off Texas, no OpenStreetMap', {}, async (page, nominatim) => {
    await page.goto(`${WORLD}#28.90000,-94.60000`);
    await hood(page, /^Gulf of Mexico$/);
    assert.equal(await text(page, '#tag'), 'gulf');
    assert.equal(await text(page, '#where'), 'off Texas, United States');
    assert.equal(nominatim.length, 0, 'no OpenStreetMap lookups');
  });

  await scenario('world map: no file yet -> the site as before (no map colors to set out in the country)', STILL, async (page) => {
    await page.route('https://tiles.openfreemap.org/styles/**', blankStyle);
    await page.goto(`${BASE}?world=tests/fixtures/world/missing.pmtiles`);
    await page.waitForFunction(() => window.wnit.map.getLayer('hood-fill'), null, { timeout: 15000 });
    await page.evaluate(() => window.wnit.map.jumpTo({ center: [-100, 31], zoom: 6 }));
    await page.waitForTimeout(1500);
    assert.equal(await page.evaluate(() => window.wnit.world.available), false);
    assert.equal(await page.evaluate(() => document.querySelector('.hoodbar-map').hidden), true, 'no map section');
    assert.equal(await page.locator('.hoodbar-pill', { hasText: 'Settings' }).isVisible(), true, 'Settings still there (ads)');
    assert.equal(await page.evaluate(() => window.wnit.map.getLayer('world-regions')), undefined);
  });

  await scenario('?debug shows what the neighborhood map loaded, for phones without developer tools', GPS, async (page) => {
    await page.goto(`${BASE}?debug`);
    await hood(page, /^Hyde Park$/);
    const panel = page.locator('.debug pre');
    await page.waitForFunction(() => /loaded: austin-us/.test(document.querySelector('.debug pre')?.textContent || ''));
    const text = await panel.textContent();
    assert.match(text, /lists +this site: \d+, AWS: off/);
    assert.match(text, /city in view: austin-us/);
    assert.match(text, /← 200 \/data\/hoods\/austin-us\.json/, 'the downloads it watched');
    await page.locator('.debug button', { hasText: 'Hide' }).click();
    assert.equal(await panel.isVisible(), false);
    await page.goto(BASE);
    await hood(page, /^Hyde Park$/);
    assert.equal(await page.locator('.debug').count(), 0, 'only with ?debug');
  });

  await scenario('clear the spot with × or Esc; fold Settings', GPS, async (page) => {
    await page.goto(BASE);
    await hood(page, /^Hyde Park$/);
    await page.click('#close');
    await page.locator('#card').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.maplibregl-marker').count(), 0, 'no pin');
    assert.equal(await page.evaluate(() => window.wnit.boundary), null, 'no outline');
    assert.equal(new URL(page.url()).hash, '');
    await page.evaluate(() => window.wnit.go({ lat: 30.306, lon: -97.729 }, { move: false }));
    await hood(page, /^Hyde Park$/);
    await page.keyboard.press('Escape');
    await page.locator('#card').waitFor({ state: 'hidden' });

    // Settings starts folded; opening and folding it is remembered
    await page.locator('.hoodbar-pill').waitFor();
    assert.equal(await page.locator('.hoodbar-modes').isVisible(), false, 'folded by default');
    await page.locator('.hoodbar-pill').click();
    await page.locator('.hoodbar-modes').waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('wnit.switcher')), 'open');
    await page.locator('.hoodbar-fold').click();
    await page.locator('.hoodbar-pill').waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('wnit.switcher')), 'folded');
  });

  // scripts/seo/build-cities.mjs: index.html, opened on a city, at /neighborhoods/<city>
  await scenario("a city's own page: the city and every neighborhood in it, without asking where you are", GPS, async (page) => {
    await page.goto(`${BASE}neighborhoods/austin-tx`);
    await hood(page, /^Austin$/);
    assert.equal(await page.getAttribute('#card', 'data-state'), 'city');
    assert.equal(await text(page, '#where'), 'Texas, United States');
    await page.waitForTimeout(1500);
    assert.equal(await page.locator('.maplibregl-marker').count(), 0, 'no pin: the city, not you, though location is allowed');
    assert.ok((await page.evaluate(() => window.wnit.map.getZoom())) >= 10.5, 'close enough for its neighborhood map');
    assert.equal(await page.isVisible('.city-list'), false, 'the list starts folded');
    await page.click('.city-all summary');
    await page.locator('.city-list a', { hasText: /^Hyde Park$/ }).click();
    await hood(page, /^Hyde Park$/);
    assert.equal(new URL(page.url()).pathname, '/neighborhoods/austin-tx', "the address stays the city's");
    assert.equal(await page.isVisible('.city'), false);
    await page.click('#close');
    await hood(page, /^Austin$/);
    assert.equal(await page.getAttribute('#card', 'data-state'), 'city', '× goes back to the city');
  });

  await scenario('light/dark button: flips the page, survives a reload, flips back to following the system', GPS, async (page) => {
    await page.goto(BASE);
    await hood(page, /^Hyde Park$/);
    const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const light = await background();
    assert.equal(await page.getAttribute('#theme', 'aria-label'), 'Switch to dark mode');
    await page.click('#theme');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    assert.notEqual(await background(), light);
    assert.equal(await page.getAttribute('#theme', 'aria-label'), 'Switch to light mode');
    await page.waitForTimeout(1100); // keep Nominatim's 1 request/s across the reload
    await page.reload();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark', 'set before the page draws');
    await page.click('#theme');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), undefined, 'back to the system');
    assert.equal(await page.evaluate(() => localStorage.getItem('wnit.theme')), null);
    assert.equal(await background(), light);
  });

  await scenario('source choice survives a reload', {}, async (page) => {
    await page.goto(`${BASE}?source=photon#30.30600,-97.72900`);
    await hood(page, /^Hyde Park$/);
    assert.equal(await text(page, '#via'), 'Source: OpenStreetMap · Photon');
  });

  await scenario('with the lookup cache: no direct OSM calls, and a reload is served from cache', {}, async (page, direct) => {
    const viaApi = [];
    page.on('response', (res) => {
      if (res.url().startsWith(API)) viaApi.push(res.headers()['x-wnit-cache']);
    });
    await page.goto(`${BASE}?api=${encodeURIComponent(API)}#35.40000,-102.30000`);
    await hood(page, /^Oldham County$/);
    await waitBoundary(page, 'Oldham County');
    assert.ok(viaApi.length >= 2, `lookups went through the cache API (${viaApi.length})`);
    assert.ok(viaApi.every((h) => h === 'miss'), 'first visit: all misses');
    assert.equal(direct.length, 0, 'no direct calls to nominatim.openstreetmap.org');
    viaApi.length = 0;
    await page.reload();
    await hood(page, /^Oldham County$/);
    await waitBoundary(page, 'Oldham County');
    assert.ok(viaApi.length >= 2 && viaApi.every((h) => h === 'hit'), `reload served from cache: ${viaApi.join(',')}`);
  });

  // ----- banner ads (src/ads.js)
  const box = (page, sel) => page.evaluate((s) => document.querySelector(s).getBoundingClientRect().toJSON(), sel);
  const AD_CLIENT = 'ca-pub-1234567890123456/1234567890';
  // the ads switch lives in Settings (the pill in the corner)
  const settings = async (page) => {
    if (!(await page.isVisible('#ads-toggle'))) await page.click('.hoodbar-pill');
    await page.locator('#ads-toggle').waitFor();
  };

  await scenario('ads: a banner below the map on a phone; the Ads switch in Settings turns it off and on, and is remembered', { ...devices['Pixel 7'], ...GPS }, async (page) => {
    await page.goto(BASE);
    await hood(page, /^Hyde Park$/);
    await page.locator('#ad .house-ad').waitFor();
    assert.equal(await page.evaluate(() => document.body.dataset.ad), 'phone');
    const ad = await box(page, '#ad');
    const height = await page.evaluate(() => innerHeight);
    assert.ok(Math.abs(ad.bottom - height) < 1 && ad.height >= 58, `banner along the bottom: ${JSON.stringify(ad)}`);
    assert.ok((await box(page, '#map')).bottom <= ad.top + 0.5, 'the map ends where the banner starts');
    assert.ok((await box(page, '#card')).bottom <= ad.top, 'the card sits above the banner');
    assert.equal(await page.evaluate(() => location.hash), '#30.30600,-97.72900', 'no ad network: the pin stays in the address');
    assert.equal(await page.locator('#ad button').count(), 0, 'nothing to tap next to the ad');

    await settings(page);
    const toggle = page.getByRole('switch', { name: 'Ads' });
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    assert.equal(await text(page, '#ads-state'), 'Ads are on.');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    assert.equal(await text(page, '#ads-state'), 'Ads are off.');
    assert.equal(await page.isHidden('#ad'), true);
    assert.equal(Math.round((await box(page, '#map')).bottom), height, 'the map takes the room back');
    assert.equal(await page.evaluate(() => localStorage.getItem('wnit.ads')), 'off');
    await page.click('.hoodbar-fold');
    await page.click('#close');
    assert.equal(await page.getByText('Show ads').count(), 0, 'no "Show ads" link: the switch is the way back');

    await page.waitForTimeout(1100); // keep Nominatim's 1 request/s across the reload
    await page.reload();
    await hood(page, /^Hyde Park$/);
    assert.equal(await page.isHidden('#ad'), true, 'still off after a reload');
    await settings(page);
    assert.equal(await toggle.getAttribute('aria-checked'), 'false', 'the switch says so');
    // its name turns it on too, and the keyboard works it
    await page.click('label[for="ads-toggle"]');
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    assert.equal(await page.isVisible('#ad'), true);
    assert.equal(await page.evaluate(() => localStorage.getItem('wnit.ads')), null);
    await toggle.focus();
    await page.keyboard.press('Space');
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    assert.equal(await page.isHidden('#ad'), true);
    await page.keyboard.press('Enter');
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    assert.equal(await page.isVisible('#ad'), true);
  });

  await scenario('ads: a link with ?ads=off loads no ad network and drops the switch from the address', {}, async (page) => {
    const adRequests = [];
    page.on('request', (req) => req.url().includes('googlesyndication') && adRequests.push(req.url()));
    await page.goto(`${BASE}?ads=off&adClient=${AD_CLIENT}#30.30600,-97.72900`);
    await hood(page, /^Hyde Park$/);
    assert.equal(await page.isHidden('#ad'), true);
    assert.equal(await page.evaluate(() => localStorage.getItem('wnit.ads')), 'off');
    assert.equal(await page.evaluate(() => new URLSearchParams(location.search).has('ads')), false);
    assert.equal(await page.evaluate(() => location.hash), '#30.30600,-97.72900', 'nothing to hide it from');
    await settings(page);
    assert.equal(await page.getByRole('switch', { name: 'Ads' }).getAttribute('aria-checked'), 'false', 'the switch in Settings is off');
    await page.waitForTimeout(500);
    assert.deepEqual(adRequests, []);
  });

  await scenario('ads: with AdSense on the page, the pin stays out of the address; Share still links to it', {}, async (page) => {
    const adRequests = [];
    await page.route('https://pagead2.googlesyndication.com/**', (route) => {
      adRequests.push(route.request().url());
      // a stand-in for AdSense's script: note what the page's address was when it ran
      return route.fulfill({ contentType: 'text/javascript', body: 'window.__adSawUrl = location.href;' });
    });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => (window.__copied = t) }, configurable: true });
    });
    await page.goto(`${BASE}?adClient=${AD_CLIENT}#30.30600,-97.72900`);
    await hood(page, /^Hyde Park$/);
    const ins = page.locator('#ad ins.adsbygoogle');
    assert.equal(await ins.getAttribute('data-ad-client'), 'ca-pub-1234567890123456');
    assert.equal(await ins.getAttribute('data-ad-slot'), '1234567890');
    assert.equal(await page.evaluate(() => document.body.dataset.ad), 'leaderboard');
    await page.waitForFunction(() => window.__adSawUrl);
    assert.equal(adRequests.length, 1);
    assert.ok(!(await page.evaluate(() => window.__adSawUrl)).includes('#'), 'the ad code never saw the pin');
    assert.equal(await page.evaluate(() => location.hash), '');

    await page.click('#share');
    await page.waitForFunction(() => window.__copied);
    assert.equal(new URL(await page.evaluate(() => window.__copied)).hash, '#30.30600,-97.72900');

    // a spot picked later stays out of the address too
    await page.evaluate(() => window.wnit.go({ lat: 40.787, lon: -73.9754 }));
    await hood(page, /^Upper West Side$/);
    assert.equal(await page.evaluate(() => location.hash), '');
  });

  // Ad blockers (uBlock Origin with EasyList: `###ad-slot`, `##.house-ad`, `##.adsbygoogle`...)
  // hide what's named like an ad, or stop the ad network's script. The banner steps aside then.
  const blockerCss = '#ad-slot, .house-ad, .adsbygoogle { display: none !important; }';
  const fullHeight = async (page) => {
    await page.waitForFunction(() => document.querySelector('#ad').hidden && !('ad' in document.body.dataset));
    assert.equal(Math.round((await box(page, '#map')).bottom), await page.evaluate(() => innerHeight), 'the map gets the whole screen');
    assert.equal(await page.evaluate(() => window.wnit.ads.blocked), true);
    assert.equal(await page.locator('#ads-toggle').getAttribute('aria-checked'), 'true', 'ads are still switched on');
    assert.equal(await page.evaluate(() => localStorage.getItem('wnit.ads')), null, 'nothing remembered');
  };

  await scenario('ads: an ad blocker hiding the banner from the start -> no empty strip, the map gets the room', { ...devices['Pixel 7'], ...GPS }, async (page) => {
    await page.addInitScript((css) => {
      document.addEventListener('DOMContentLoaded', () => document.head.append(Object.assign(document.createElement('style'), { textContent: css })));
    }, blockerCss);
    await page.goto(BASE);
    await hood(page, /^Hyde Park$/);
    await fullHeight(page);
    await settings(page);
    assert.equal(await text(page, '#ads-state'), 'Ads are on, but this browser blocks them.');
  });

  await scenario('ads: an ad blocker hiding the banner a moment after it shows -> it goes then', { ...devices['Pixel 7'], ...GPS }, async (page) => {
    await page.goto(BASE);
    await hood(page, /^Hyde Park$/);
    await page.locator('#ad .house-ad').waitFor();
    assert.equal(await page.evaluate(() => document.body.dataset.ad), 'phone');
    await page.addStyleTag({ content: '.house-ad { display: none !important; }' });
    await fullHeight(page);
  });

  await scenario("ads: an ad blocker stopping AdSense's script -> no ad will come, the banner goes", {}, async (page) => {
    await page.route('https://pagead2.googlesyndication.com/**', (route) => route.abort('blockedbyclient'));
    await page.goto(`${BASE}?adClient=${AD_CLIENT}#30.30600,-97.72900`);
    await hood(page, /^Hyde Park$/);
    await fullHeight(page);
  });
} else {
  await scenario('LIVE: Austin via GPS + compare sources', { ...GPS, deviceScaleFactor: 2 }, async (page) => {
    await page.goto(BASE);
    await page.waitForFunction(() => document.querySelector('#card').dataset.state === 'result', null, { timeout: 30000 });
    console.log(`     -> ${await text(page, '#hood')} | ${await text(page, '#where')}`);
    await page.waitForTimeout(3000);
    await shot(page, 'desktop-austin');
    await page.click('#why');
    await allSourcesAnswered(page, 30000);
    for (const id of ['auto', 'osm', 'photon', 'zillow', 'esri']) console.log(`     ${id.padEnd(6)} says: ${(await says(page, id).textContent()).trim()}`);
    await shot(page, 'desktop-austin-why');
  });

  for (const [name, hash] of [['mueller', '30.29743,-97.70436'], ['third-ward', '29.72437,-95.35760']]) {
    await scenario(`LIVE: map labels at ${name} (phone)`, { ...devices['iPhone 13'] }, async (page) => {
      await page.goto(`${BASE}#${hash}`);
      await page.waitForFunction(() => document.querySelector('#card').dataset.state === 'result', null, { timeout: 30000 });
      await page.waitForTimeout(3500);
      console.log(`     -> ${await text(page, '#hood')} | ${await text(page, '#where')} | ${(await text(page, '#note')) || ''} | outline: ${await boundaryName(page)}`);
      await shot(page, `phone-${name}`);
    });
  }

  await scenario('LIVE: Texas panhandle (phone)', { ...devices['iPhone 13'] }, async (page) => {
    await page.goto(`${BASE}#35.40000,-102.30000`);
    await page.waitForFunction(() => document.querySelector('#card').dataset.state === 'result', null, { timeout: 30000 });
    await page.waitForFunction(() => window.wnit.boundary?.type === 'Feature', null, { timeout: 15000 }).catch(() => {});
    console.log(`     -> ${await text(page, '#tag')}: ${await text(page, '#hood')} | ${await text(page, '#where')} | outline: ${await boundaryName(page)}`);
    await page.waitForTimeout(3000);
    await shot(page, 'phone-panhandle');
  });

  await scenario('LIVE: middle of the Pacific (phone, dark)', { ...devices['Pixel 7'], colorScheme: 'dark' }, async (page) => {
    await page.goto(`${BASE}#5.00000,-140.00000`);
    await page.waitForFunction(() => document.querySelector('#card').dataset.state === 'result', null, { timeout: 30000 });
    console.log(`     -> ${await text(page, '#tag')}: ${await text(page, '#hood')}`);
    await page.waitForTimeout(2500);
    await shot(page, 'phone-pacific-dark');
  });

  await scenario('LIVE: Seattle sources disagree (phone)', { ...devices['iPhone 13'] }, async (page) => {
    await page.goto(`${BASE}#47.62530,-122.32220`);
    await page.waitForFunction(() => document.querySelector('#card').dataset.state === 'result', null, { timeout: 30000 });
    await page.click('#why');
    await allSourcesAnswered(page, 30000);
    for (const id of ['auto', 'osm', 'photon', 'zillow', 'esri']) console.log(`     ${id.padEnd(6)} says: ${(await says(page, id).textContent()).trim()}`);
    await page.waitForTimeout(500);
    await shot(page, 'phone-seattle-why');
  });
}

await browser.close();
server.close();
apiServer.close();
console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
