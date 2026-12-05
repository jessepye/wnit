// Makes icons/share-card.jpg, the picture link previews show (og:image in index.html):
// the real page at 1200×630, on Hyde Park in Austin, with only the card left on the map.
//
//   node scripts/make-share-card.mjs [out.jpg]
//
// Needs Playwright (see README, "Test it") and the internet (map tiles, one lookup).
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { startServer } from './serve.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const out = process.argv[2] || fileURLToPath(new URL('../icons/share-card.jpg', import.meta.url));
const SPOT = { lat: 30.306, lon: -97.729 };
const CARD_W = 400; // the card's width on wide screens (style.css)

const server = await startServer(0, '127.0.0.1');
const browser = await chromium.launch();
try {
  // 800×420 CSS pixels at 1.5× = 1200×630: the wide-screen layout, with text big enough for a preview.
  const page = await browser.newPage({ viewport: { width: 800, height: 420 }, deviceScaleFactor: 1.5, colorScheme: 'light' });
  await page.goto(`http://127.0.0.1:${server.address().port}/#${SPOT.lat.toFixed(5)},${SPOT.lon.toFixed(5)}`);
  await page.waitForFunction(() => document.querySelector('#card').dataset.state === 'result', null, { timeout: 30000 });
  await page.addStyleTag({
    content: `
      .topbar, .hoodbar, .maplibregl-control-container, .card-buttons, .actions, .ad, .ads-corner { display: none !important; }
      .card { top: 50% !important; transform: translateY(-50%); left: 28px !important; }
      .share-url { margin: 14px 0 0; font-weight: 650; color: var(--accent); }
      .share-credit { position: fixed; right: 8px; bottom: 6px; font: 10px system-ui, sans-serif; color: #444;
        background: rgba(255,255,255,.75); padding: 1px 6px; border-radius: 6px; }`,
  });
  await page.evaluate(() => {
    const url = document.createElement('p');
    url.className = 'share-url';
    url.textContent = 'whatneighborhoodisthis.com';
    document.querySelector('#card').append(url);
    const credit = document.createElement('div');
    credit.className = 'share-credit';
    credit.textContent = '© OpenStreetMap contributors · OpenMapTiles · OpenFreeMap';
    document.body.append(credit);
  });
  // The whole neighborhood in the open part of the map, right of the card.
  await page.waitForFunction(() => window.wnit.boundary, null, { timeout: 15000 });
  await page.evaluate((left) => {
    const coords = JSON.stringify(window.wnit.boundary.geometry.coordinates).match(/-?\d+(\.\d+)?,-?\d+(\.\d+)?/g).map((p) => p.split(',').map(Number));
    const lons = coords.map((c) => c[0]);
    const lats = coords.map((c) => c[1]);
    const bounds = [
      [Math.min(...lons), Math.min(...lats)],
      [Math.max(...lons), Math.max(...lats)],
    ];
    window.wnit.map.fitBounds(bounds, { padding: { left, top: 36, right: 36, bottom: 36 }, duration: 0 });
  }, CARD_W + 28 + 36);
  await page.waitForFunction(() => window.wnit.map.areTilesLoaded(), null, { timeout: 30000 });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: out, type: 'jpeg', quality: 82 });
  console.log(`wrote ${out}`);
} finally {
  await browser.close();
  server.close();
}
