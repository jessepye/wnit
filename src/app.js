/* global maplibregl */
// WNIT: What Neighborhood Is This?
// Map + pin + "you're in ___", with a choice of data sources. Everything runs
// in the browser: OpenFreeMap tiles, OpenStreetMap (Nominatim / Photon), Esri,
// and static files shipped with the site (Zillow boundaries, IHO sea areas).
import { startDebug } from './debug.js'; // first: with ?debug it starts listening before anything loads
import { adNetwork, createAds } from './ads.js';
import { answerFor, explain, levelsOf, wantsWater } from './answer.js';
import { apiBase, hoodsBase, searchBase } from './config.js';
import { bboxOf, parseLatLon } from './hood.js';
import { CITY_ZOOM, INDEX_URL, atLevel, createHoodData, createHoodLayers, createHoodMapSource, initialMode, mountSwitcher, rememberMode } from './hoodmap.js';
import { STYLE_URL, dayStyle, nightStyle } from './mapstyle.js';
import { saveChoice, savedChoice, themeOf, toggledChoice } from './theme.js';
import { createLabelSource } from './labels.js';
import { createNominatim } from './nominatim.js';
import {
  cameraFor,
  cityMapEntries,
  createPhotonSearch,
  createPlaceIndex,
  createSuggester,
  forgetPlaces,
  kindLabel,
  normalize,
  recentPlaces,
  rememberPlace,
} from './search.js';
import { createWorldLayers, createWorldLookup, worldUrl } from './worldmap.js';
import {
  SOURCE_IDS,
  SOURCE_INFO,
  createAutoSource,
  createEsriSource,
  createLabelsSource,
  createOsmSource,
  createOutlineFinder,
  createPhotonSource,
  createWaterLookup,
  createZillowSource,
} from './sources.js';

const WORLD = { center: [-40, 25], zoom: 1.4 };
const LOOKUP_ZOOM = 15;
const ACCENT = '#e8590c';
const EMPTY = { type: 'FeatureCollection', features: [] };
// Largest outline (in degrees) worth zooming the map to, per kind of answer.
const FIT_SPAN = { neighborhood: 0.25, settlement: 1, county: 3 };

const ids = [
  'search', 'q', 'locate', 'theme', 'results', 'card', 'eyebrow', 'tag', 'why', 'close', 'hood', 'broader', 'where', 'note', 'via',
  'actions', 'share', 'open-in', 'open-menu', 'open-google', 'open-streetview', 'open-apple', 'open-osm', 'fix', 'toast', 'about', 'about-title', 'about-why', 'source-list', 'levels', 'osm-link',
  'ad', 'ad-slot', 'ads-setting', 'ads-state', 'ads-toggle',
];
const els = Object.fromEntries(ids.map((id) => [id.replace(/-(\w)/g, (_, c) => c.toUpperCase()), document.getElementById(id)]));

// A city's own page (/neighborhoods/austin-tx, made by scripts/seo/build-cities.mjs): the card
// lists its neighborhoods, and with no pin in the link the map shows the city instead of
// asking where you are. The page as written already says what the card will.
const cityEl = document.getElementById('city');
const CITY = cityEl && {
  name: els.hood.textContent,
  where: els.where.textContent,
  bbox: (([w, s, e, n]) => [[w, s], [e, n]])(cityEl.dataset.bbox.split(',').map(Number)),
};

// localStorage, when the browser allows it (source choice, light/dark, switcher state).
const storage = (() => {
  try {
    return globalThis.localStorage;
  } catch {
    return null; // blocked: choices just aren't remembered
  }
})();

// Banner ads along the bottom, with a free off switch (src/ads.js). Shown once the page has
// started, below. With an ad network's code on the page, the pin stays out of the address bar.
const ads = createAds({ bar: els.ad, slot: els.adSlot, storage, network: adNetwork() });

// Light/dark: the system's setting, unless the top-bar button picked the other one.
const systemDark = matchMedia('(prefers-color-scheme: dark)');
let themeChoice = savedChoice(storage);
const isDark = () => themeOf(themeChoice, systemDark.matches) === 'dark';
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

// -------------------------------------------------------------- sources

// With our lookup cache deployed, OSM lookups go through it (it enforces the
// 1 request/second limit for everyone, so the browser needn't wait as long).
const API = apiBase();
// The site's own files, named from its top folder rather than the page: a city's page
// (/neighborhoods/austin-tx) is one folder down.
const SITE_ROOT = new URL('../', import.meta.url);
const siteFile = (path) => new URL(path, SITE_ROOT).href;
const nominatim = createNominatim(API ? { baseUrl: `${API}/nominatim`, minIntervalMs: 250 } : {});
const zillow = createZillowSource({ baseUrl: siteFile('data/zillow/') });
const osm = createOsmSource(nominatim);
const labels = createLabelSource(); // names printed on the map (same tiles the map draws)
// WNIT's own neighborhood map (Austin so far): drawn on the map, Best guess's
// first choice where it has the spot, and its own row in "?".
const hoodData = createHoodData({ indexUrl: siteFile(INDEX_URL), remoteBase: hoodsBase() });
const hoodmap = createHoodMapSource(hoodData);
// WNIT's world map (src/worldmap.js) names the county, state and country, or the sea,
// from our own file, so out of town and at sea OpenStreetMap isn't asked at all.
const WORLD_FILE = worldUrl(hoodsBase());
const worldLookup = createWorldLookup({ url: WORLD_FILE });
const SOURCES = {
  auto: createAutoSource({ osm, zillow, labels, hoodmap, world: worldLookup }),
  labels: createLabelsSource({ osm, labels }),
  osm,
  photon: createPhotonSource(API ? { baseUrl: `${API}/photon` } : {}),
  zillow,
  esri: createEsriSource(),
  hoodmap,
};
const sourceIds = [...SOURCE_IDS, 'hoodmap'];
const findOutline = createOutlineFinder({ nominatim, zillow, world: worldLookup });
const waterAt = createWaterLookup({ url: siteFile('data/seas.json') });

let sourceId = initialSource();

function initialSource() {
  const fromUrl = new URLSearchParams(location.search).get('source');
  if (sourceIds.includes(fromUrl)) return fromUrl;
  try {
    const saved = localStorage.getItem('wnit.source');
    if (sourceIds.includes(saved)) return saved;
  } catch {
    /* storage blocked: fine */
  }
  return 'auto';
}

function persistSource(id) {
  try {
    localStorage.setItem('wnit.source', id);
  } catch {
    /* ignore */
  }
  const url = new URL(location.href);
  if (id === 'auto') url.searchParams.delete('source');
  else url.searchParams.set('source', id);
  history.replaceState(null, '', url);
}

// ------------------------------------------------------------------ map

const map = new maplibregl.Map({ container: 'map', ...WORLD, attributionControl: false });

// One basemap, recolored as it loads with a day or night palette (src/mapstyle.js).
let mapIsDark = null;
function applyTheme() {
  const darkNow = isDark();
  if (themeChoice === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = themeChoice;
  els.theme.dataset.showing = darkNow ? 'dark' : 'light';
  els.theme.title = els.theme.ariaLabel = darkNow ? 'Switch to light mode' : 'Switch to dark mode';
  if (darkNow === mapIsDark) return;
  mapIsDark = darkNow;
  map.setStyle(STYLE_URL, { diff: false, transformStyle: (_previous, next) => (darkNow ? nightStyle(next) : dayStyle(next)) });
}
applyTheme();
// Phones: three buttons share the top bar, so the search box gets a shorter hint.
if (matchMedia('(max-width: 719px)').matches) els.q.placeholder = 'Search a place';
els.theme.addEventListener('click', () => {
  themeChoice = toggledChoice(themeChoice, systemDark.matches);
  saveChoice(themeChoice, storage);
  applyTheme();
});
map.addControl(
  new maplibregl.AttributionControl({
    compact: true,
    customAttribution:
      'Names: <a href="https://nominatim.org/" target="_blank" rel="noopener">Nominatim</a>, ' +
      '<a href="https://github.com/zeke/hoods" target="_blank" rel="noopener">Zillow</a> (CC BY-SA), ' +
      '<a href="https://www.marineregions.org/" target="_blank" rel="noopener">Marine Regions</a> (CC BY)',
  }),
  'bottom-right',
);
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
map.on('error', (e) => console.warn('[map]', e?.error?.message || e));

// A compass, like Google Maps': it shows up only once the map is turned or tilted
// (two-finger twist or drag, right-drag with a mouse), points north, and a tap
// turns the map back to north-up and flat. It sits at the right, below the top bar
// and the neighborhood switcher, so phones show it too (their zoom buttons are hidden).
map.addControl(new maplibregl.NavigationControl({ showZoom: false, visualizePitch: true }), 'top-right');
const compassCorner = map.getContainer().querySelector('.maplibregl-ctrl-top-right');
const compass = compassCorner?.querySelector('.maplibregl-ctrl-compass')?.parentElement;
compass?.classList.add('compass');
function syncCompass() {
  if (compass) compass.hidden = Math.abs(map.getBearing()) < 0.5 && map.getPitch() < 0.5;
}
function placeCompass() {
  if (!compassCorner) return;
  // the lowest bottom edge among the top-of-screen panels that reach the right side
  const right = innerWidth - 80;
  let top = 0;
  for (const el of document.querySelectorAll('.topbar, .hoodbar')) {
    const box = el.getBoundingClientRect();
    if (box.height && box.right > right) top = Math.max(top, box.bottom);
  }
  compassCorner.style.top = `${Math.round(top + 8 - map.getContainer().getBoundingClientRect().top)}px`;
}
map.on('rotate', syncCompass);
map.on('pitch', syncCompass);
syncCompass();

let boundaryData = EMPTY;

// (Re)add our boundary layers whenever a style loads, e.g. on dark-mode switch.
map.on('style.load', () => {
  const firstLabel = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
  map.addSource('hood', { type: 'geojson', data: boundaryData });
  // (no antialiasing: an outline put together from map tiles mustn't show the seams; the line hides the edge)
  map.addLayer(
    {
      id: 'hood-fill',
      type: 'fill',
      source: 'hood',
      filter: ['==', ['get', 'part'], 'fill'],
      paint: { 'fill-color': ACCENT, 'fill-opacity': 0.12, 'fill-antialias': false },
    },
    firstLabel,
  );
  map.addLayer(
    { id: 'hood-line', type: 'line', source: 'hood', filter: ['==', ['get', 'part'], 'line'], paint: { 'line-color': ACCENT, 'line-width': 2.5 } },
    firstLabel,
  );
});
systemDark.addEventListener('change', applyTheme);

let switcher = null;
// With the AWS side deployed (server/), a city with no map gets one the first time someone looks at it.
const requestMap = API
  ? async (lat, lon) => {
      const res = await fetch(`${API}/hoods/at?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    }
  : null;
// A suburb's neighborhood names only show from zoom 14: zoomed out over a town, count the ones
// in the map's tiles around the middle of the view (not over farmland or the sea).
const namesAround = (lat, lon) => (world.townAt(lat, lon) ? labels.around(lat, lon) : 0);
const hoodLayers = createHoodLayers(map, hoodData, { isDark, onUpdate: () => syncMaps(), requestMap, namesAround });
// Everywhere else, faint colors and names for countries, states and counties, and colors for
// towns (src/worldmap.js), with the cities that have a map cut out of them. The switcher's
// Off turns off both.
const world = createWorldLayers(map, { url: WORLD_FILE, isDark, onReady: () => syncMaps() });
world.setVisible(initialMode(storage) !== 'off');
function syncMaps() {
  world.setVisible(hoodLayers.mode !== 'off');
  world.setCoverage(hoodData.coverage);
  switcher?.sync();
}
switcher = mountSwitcher(hoodLayers, {
  onChange: (mode) => {
    rememberMode(mode, storage);
    syncMaps();
  },
  storage,
  world,
  sections: [els.adsSetting], // the ads switch (index.html)
});
map.on('moveend', syncMaps);
// (and once the map has drawn: the switcher names the country, state or sea in view)
map.on('idle', () => switcher.sync());
// The compass follows the switcher as it shows, hides, folds and unfolds.
if (globalThis.ResizeObserver) {
  const watch = new ResizeObserver(placeCompass);
  for (const el of document.querySelectorAll('.topbar, .hoodbar')) watch.observe(el);
}
addEventListener('resize', placeCompass);
placeCompass();
map.on('zoomend', () => relevel());
hoodLayers
  .setMode(initialMode(storage))
  .then(syncMaps)
  .catch((err) => console.warn('[hoods]', err.message));
// Back to a tab left open: read the AWS list again if it's old (maps built since) or failed.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') hoodData.refresh();
});

/** The outline on the map: its area, and its line (`edges` where it was put together from map tiles: no seams). */
function setBoundary(b) {
  const part = (name, geometry) => ({ type: 'Feature', properties: { name: b.name, from: b.from || 'osm', part: name }, geometry });
  boundaryData = b ? { type: 'FeatureCollection', features: [part('fill', b.geometry), part('line', b.edges || b.geometry)] } : EMPTY;
  map.getSource('hood')?.setData(boundaryData);
}

let marker = null;
function placeMarker(lon, lat) {
  if (marker) {
    marker.setLngLat([lon, lat]);
    return;
  }
  // Not draggable: dragging that starts on the pin pans the map like anywhere
  // else. Tap the map to move the pin.
  marker = new maplibregl.Marker({ color: ACCENT }).setLngLat([lon, lat]).addTo(map);
  const el = marker.getElement();
  el.setAttribute('aria-label', 'Your pin. Tap the map to move it.');
  // A tap on the pin itself isn't a new spot (it would land a little above the tip).
  el.addEventListener('click', (e) => e.stopPropagation());
}

// A tap moves the pin, but only once it's clear the tap isn't the first half of a
// double tap: double-tap zooms in, and double-tap-hold-and-drag zooms with one
// finger, and the browser reports the first tap of both as a click. So wait a
// moment (Android's double-tap window) and drop the tap if a second one lands next to
// it. Same for a double-click with a mouse. 30 px is MapLibre's own double-tap reach.
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 30;
let pendingTap = null; // { x, y, timer }: a tap waiting out the double-tap window
let secondTap = null; // { x, y, until }: the second tap of a double, whose own click to ignore
const near = (a, x, y) => a && Math.hypot(x - a.x, y - a.y) <= DOUBLE_TAP_PX;
function pressed(x, y) {
  if (!near(pendingTap, x, y)) return;
  clearTimeout(pendingTap.timer);
  pendingTap = null;
  secondTap = { x, y, until: performance.now() + 1000 };
}
const canvasBox = map.getCanvasContainer();
canvasBox.addEventListener('touchstart', (e) => e.touches.length === 1 && pressed(e.touches[0].clientX, e.touches[0].clientY), {
  capture: true,
  passive: true,
});
canvasBox.addEventListener('mousedown', (e) => pressed(e.clientX, e.clientY), { capture: true });

map.on('click', (e) => {
  const { clientX: x, clientY: y } = e.originalEvent;
  if (near(secondTap, x, y) && performance.now() < secondTap.until) {
    secondTap = null;
    return;
  }
  clearTimeout(pendingTap?.timer);
  const { lat, lng } = e.lngLat;
  pendingTap = {
    x,
    y,
    timer: setTimeout(() => {
      pendingTap = null;
      hideResults();
      go({ lat, lon: lng }, { move: false });
    }, DOUBLE_TAP_MS),
  };
});

// Zoom to an outline when it arrives, unless the user has started
// panning/zooming themselves since the lookup began.
let autoFit = false;
map.on('movestart', (e) => {
  if (e.originalEvent) autoFit = false;
});

// Keep the pin out from under the card / search bar. This becomes the map's
// own padding (MapLibre adds fitBounds' padding on top of it, so fitBounds
// below only passes a small margin).
function syncPadding() {
  const bar = els.search.getBoundingClientRect();
  if (els.card.hidden) {
    map.setPadding({ top: innerWidth >= 720 ? 0 : bar.bottom, right: 0, bottom: 0, left: 0 });
    return;
  }
  const card = els.card.getBoundingClientRect();
  map.setPadding(
    innerWidth >= 720
      ? { top: 0, right: 0, bottom: 0, left: Math.min(card.right, innerWidth / 2) }
      : { top: bar.bottom, right: 0, left: 0, bottom: Math.max(innerHeight - card.top, 220) },
  );
}

function fitTo(bbox, { maxZoom = 17, animate = true } = {}) {
  syncPadding();
  map.fitBounds(bbox, { padding: 24, maxZoom, animate: animate && !reduceMotion.matches, maxDuration: 2000 });
}

function moveCamera({ lat, lon }, { zoom, bbox, instant } = {}) {
  if (bbox) {
    fitTo(bbox, { animate: !instant });
    return;
  }
  syncPadding();
  const options = { center: [lon, lat], zoom: Math.max(map.getZoom(), zoom ?? LOOKUP_ZOOM) };
  if (!instant && !reduceMotion.matches) map.flyTo({ ...options, maxDuration: 2200, essential: true });
  else map.jumpTo(options);
}

// ------------------------------------------------------------- lookups

/** The spot being looked up, with every source's report for it (fetched lazily, cached). */
let spot = null;

/** Put the pin at a spot, optionally move the camera there, and name it. */
function go({ lat, lon }, { move = true, zoom, bbox, instant, accuracy } = {}) {
  placeMarker(lon, lat);
  autoFit = move;
  if (move) moveCamera({ lat, lon }, { zoom, bbox, instant });
  if (!ads.privateUrl) history.replaceState(null, '', pinHash(lat, lon));
  return lookup(lat, lon, { accuracy });
}

/** The pin as the page's address keeps it: #30.30600,-97.72900. */
function pinHash(lat, lon) {
  return `#${lat.toFixed(5)},${lon.toFixed(5)}`;
}

function lookup(lat, lon, { accuracy } = {}) {
  spot?.ctrl.abort();
  const s = { lat, lon, accuracy, ctrl: new AbortController(), reports: new Map(), shown: null };
  spot = s;
  setBoundary(null);
  const ll = `${lat.toFixed(5)}/${lon.toFixed(5)}`;
  els.fix.href = `https://www.openstreetmap.org/note/new#map=18/${ll}`;
  els.osmLink.href = `https://www.openstreetmap.org/?mlat=${lat.toFixed(5)}&mlon=${lon.toFixed(5)}#map=17/${ll}`;
  setOpenLinks(lat, lon);
  render({ state: 'loading', eyebrow: 'Looking up', title: 'This spot…', note: `${lat.toFixed(5)}, ${lon.toFixed(5)}` });
  return show(s, sourceId);
}

/** One source's report for a spot (sea names filled in from the IHO areas when nothing on land fits). */
function reportFor(s, id) {
  if (!s.reports.has(id)) {
    const promise = (async () => {
      const report = await SOURCES[id].lookup(s.lat, s.lon, { signal: s.ctrl.signal });
      if (id !== 'zillow' && wantsWater(report)) {
        try {
          const water = await waterAt(s.lat, s.lon);
          if (water) Object.assign(report, { water, waterSource: 'iho' });
        } catch {
          /* sea data unavailable: answer without it */
        }
      }
      return report;
    })();
    s.reports.set(id, promise);
    promise.catch(() => s.reports.delete(id)); // allow a retry after network errors
  }
  return s.reports.get(id);
}

async function show(s, id) {
  let report;
  try {
    report = await reportFor(s, id);
  } catch (err) {
    if (s !== spot || id !== sourceId || err.name === 'AbortError') return;
    s.shown = null;
    render({
      state: 'error',
      eyebrow: 'Hmm',
      title: "Couldn't look that up",
      note: `${SOURCE_INFO[id].label} didn't answer. Tap the map to try again, or pick another source with the ? button.`,
    });
    refreshAbout();
    return;
  }
  if (s !== spot || id !== sourceId) return;

  // With WNIT's own map, the answer is the shape you can see at this zoom.
  const level = hoodLayers.level;
  report = atLevel(report, level);
  const answer = answerFor(report);
  s.shown = { id, report, answer, outline: null, level };
  setBoundary(null);
  renderAnswer(s);
  refreshAbout();
  // Mid-ocean at street zoom is a blank screen: back off until a coast shows.
  const waterZoom = answer.tag === 'ocean' ? 2.5 : 4.5;
  if (answer.kind === 'water' && autoFit && map.getZoom() > waterZoom) {
    const camera = { center: [s.lon, s.lat], zoom: waterZoom };
    if (reduceMotion.matches) map.jumpTo(camera);
    else map.easeTo({ ...camera, duration: 1200 });
  }

  let outline = null;
  try {
    outline = await findOutline(answer, report, s.lat, s.lon, { signal: s.ctrl.signal });
  } catch {
    return;
  }
  if (s !== spot || s.shown?.id !== id) return;
  s.shown.outline = outline;
  setBoundary(outline);
  renderAnswer(s);
  refreshAbout();
  if (outline && autoFit) {
    autoFit = false; // once per lookup (the zoom it lands on can change the level, and so the outline)
    const [[w, south], [e, n]] = bboxOf(outline.geometry);
    const max = FIT_SPAN[answer.kind] || 0;
    if (e - w < max && n - south < max) fitTo([[w, south], [e, n]], { maxZoom: 16 });
  }
}

// Zooming changes which neighborhood level the map shows: keep the card and outline in step.
function relevel() {
  const s = spot;
  if (!s?.shown?.report?.hoodmap || s.shown.level === hoodLayers.level) return;
  show(s, s.shown.id);
}

// ------------------------------------------------------------ rendering

function renderAnswer(s) {
  const { id, report, answer, outline } = s.shown;
  const via = id === 'auto' ? '' : `Source: ${SOURCE_INFO[id].label}`;
  if (answer.kind === 'none') {
    render({
      state: 'empty',
      eyebrow: 'No name here',
      title: id === 'zillow' ? 'Not in Zillow’s data' : 'Somewhere unnamed',
      note: report.note || 'None of this data has a name for this spot. Try another source with the ? button.',
      via,
    });
    return;
  }
  const gps = s.accuracy > 150 ? `Your location is approximate (±${Math.round(s.accuracy)} m). Tap where you are if it's off.` : '';
  const outlineNote =
    !outline || outline.isPrimary
      ? ''
      : outline.alias
        ? `Outline: Zillow's boundary, which it calls “${outline.name}”.`
        : `Outline shows ${outline.name}.`;
  const coords = answer.kind === 'water' ? formatCoords(s.lat, s.lon) : '';
  render({
    state: 'result',
    eyebrow: "You're in",
    tag: answer.tag,
    title: answer.title,
    broader: answer.broader.join(' · '),
    where: [answer.near && `near ${answer.near}`, answer.where].filter(Boolean).join(' · '),
    note: [coords, outlineNote, gps].filter(Boolean).join(' '),
    via,
  });
}

function render({ state, eyebrow, tag = '', title, broader = '', where = '', note = '', via = '' }) {
  els.card.hidden = false;
  els.card.dataset.state = state;
  els.eyebrow.textContent = eyebrow;
  setText(els.tag, tag);
  els.hood.textContent = title;
  setText(els.broader, broader ? `in ${broader}` : '');
  setText(els.where, where);
  setText(els.note, note);
  setText(els.via, via);
  els.actions.hidden = !['result', 'empty'].includes(state);
  if (els.actions.hidden) closeMenu();
  els.why.hidden = !['result', 'empty', 'error'].includes(state);
  els.close.hidden = !spot;
}

/** Forget the current spot: no pin, no outline, no card (until the next tap, search or "find me"). */
function clearSpot() {
  if (!spot) return;
  spot.ctrl.abort();
  spot = null;
  marker?.remove();
  marker = null;
  setBoundary(null);
  history.replaceState(null, '', location.pathname + location.search);
  if (CITY) showCity();
  else els.card.hidden = true;
}

els.close.addEventListener('click', clearSpot);

function formatCoords(lat, lon) {
  return `${Math.abs(lat).toFixed(3)}°${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(3)}°${lon >= 0 ? 'E' : 'W'}`;
}

function setText(el, text) {
  el.textContent = text;
  el.hidden = !text;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function welcome(note) {
  if (CITY) {
    showCity();
    if (note) toast(note);
    return;
  }
  render({ state: 'welcome', eyebrow: 'What neighborhood is this?', title: 'Pick a spot', note });
}

/** A city's page with no spot: the city, and (folded, in the page) every neighborhood in it. */
function showCity() {
  render({ state: 'city', eyebrow: 'Neighborhoods in', title: CITY.name, where: CITY.where });
}

let toastTimer;
function toast(msg) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (els.toast.hidden = true), 2400);
}

// ------------------------------------------- "why this name?" + sources

els.why.addEventListener('click', () => {
  if (!spot) return;
  buildSourceList();
  els.about.showModal();
  refreshAbout();
  compareAll(spot);
});
els.about.addEventListener('click', (e) => {
  if (e.target === els.about) els.about.close(); // tap on the backdrop
});

function buildSourceList() {
  els.sourceList.replaceChildren(
    ...sourceIds.map((id) => {
      const row = el('label', 'src');
      const input = el('input');
      input.type = 'radio';
      input.name = 'source';
      input.value = id;
      input.checked = id === sourceId;
      input.addEventListener('change', () => chooseSource(id));
      const says = el('span', 'src-says pending', '…');
      says.dataset.for = id;
      row.append(input, el('span', 'src-name', SOURCE_INFO[id].label), says, el('span', 'src-blurb', SOURCE_INFO[id].blurb));
      return row;
    }),
  );
}

/** Ask every source about this spot (each is polite and cached) and show what it says. */
function compareAll(s) {
  for (const id of sourceIds) {
    reportFor(s, id)
      .then((report) => {
        if (s !== spot) return;
        const a = answerFor(report);
        setSays(id, a.kind === 'none' ? '—' : a.title, a.kind === 'none' ? 'no answer' : a.tag);
      })
      .catch((err) => {
        if (s === spot && err.name !== 'AbortError') setSays(id, 'unavailable', '');
      });
  }
}

function setSays(id, text, small) {
  const node = els.sourceList.querySelector(`[data-for="${id}"]`);
  if (!node) return;
  node.classList.remove('pending');
  node.replaceChildren(document.createTextNode(text), ...(small ? [el('small', '', small)] : []));
}

function refreshAbout() {
  if (!els.about.open) return;
  for (const input of els.sourceList.querySelectorAll('input')) input.checked = input.value === sourceId;
  const shown = spot?.shown;
  if (!shown) {
    els.aboutTitle.textContent = 'Looking…';
    els.aboutWhy.replaceChildren();
    els.levels.replaceChildren();
    return;
  }
  const { answer, report, outline } = shown;
  els.aboutTitle.textContent = answer.kind === 'none' ? 'No name here' : `“${answer.title}”`;
  els.aboutWhy.replaceChildren(...explain(answer, report, { outline }).map((t) => el('p', '', t)));
  els.levels.replaceChildren(
    ...levelsOf(report).map((row) => {
      const li = el('li');
      const name = el('span', row.note.startsWith('skipped') ? 'skip' : '', row.name);
      if (row.note) name.append(el('span', 'why-note', row.note));
      li.append(el('span', 'lvl', row.label), name);
      return li;
    }),
  );
  if (!els.levels.children.length) els.levels.append(el('li', 'small', 'Nothing: this source has no data here.'));
}

function chooseSource(id) {
  sourceId = id;
  persistSource(id);
  if (spot) show(spot, id);
}

// ------------------------------------------------------------ location

// Two asks at once. A quick fix from Wi-Fi and cell towers (well under a second, good to
// ~20-100 m in a city: plenty to name a neighborhood) shows the answer right away; a GPS
// fix (5-15 s on a phone, longer indoors) then moves the pin if it's noticeably different,
// unless you've picked another spot by then.
let locateRun = 0;

/** Meters between two points (fine at these distances). */
function metersBetween(a, b) {
  const dy = (a.lat - b.lat) * 111320;
  const dx = (a.lon - b.lon) * 111320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

function locate({ initial = false } = {}) {
  if (!('geolocation' in navigator)) {
    welcome("This browser can't share your location. Search an address or tap the map.");
    return;
  }
  const run = ++locateRun;
  els.locate.setAttribute('aria-busy', 'true');
  if (initial || !spot) {
    render({ state: 'locating', eyebrow: 'What neighborhood is this?', title: 'Finding you…', note: 'Allow location access, or search / tap the map.' });
  }
  let shown = null; // {at, accuracy, spot} of the fix on screen
  let pending = 2;
  let denied = false;
  const settle = () => {
    if (--pending > 0) return;
    els.locate.removeAttribute('aria-busy');
    if (shown || run !== locateRun) return;
    const why = denied ? 'Location is turned off for this site.' : "Couldn't get your location.";
    if (spot) toast(why);
    else welcome(`${why} Search an address or tap the map.`);
  };
  const onFix = (pos) => {
    if (run !== locateRun) return settle();
    const at = { lat: pos.coords.latitude, lon: pos.coords.longitude };
    const accuracy = pos.coords.accuracy;
    if (!shown) {
      go(at, { accuracy });
      shown = { at, accuracy, spot };
    } else if (spot === shown.spot && accuracy < shown.accuracy) {
      // the better fix: move the pin if it's really somewhere else (and the camera only if far)
      const moved = metersBetween(at, shown.at);
      if (moved > Math.max(30, accuracy)) {
        go(at, { accuracy, move: moved > 300 });
        shown = { at, accuracy, spot };
      }
    }
    settle();
  };
  const onError = (err) => {
    if (err.code === err.PERMISSION_DENIED) denied = true;
    settle();
  };
  navigator.geolocation.getCurrentPosition(onFix, onError, { enableHighAccuracy: false, timeout: 8000, maximumAge: 300000 });
  navigator.geolocation.getCurrentPosition(onFix, onError, { enableHighAccuracy: true, timeout: 20000, maximumAge: 30000 });
}

els.locate.addEventListener('click', () => locate());

// --------------------------------------------------------------- search

// Suggestions as you type (src/search.js): WNIT's own index at once, Photon a moment later.
// Enter takes the highlighted suggestion (the first, if none); with none, Nominatim, as before.
const placeIndex = createPlaceIndex({ base: searchBase() });
const photonSearch = createPhotonSearch();
let suggestions = []; // what the list shows
let listText = ''; // what it's for
let active = -1; // the highlighted one
let cityMapNames = { maps: null, entries: [] };

/** The names on the city maps on the page (searched with the index: a new city's names show at once). */
function pageEntries() {
  const maps = hoodData.maps;
  if (cityMapNames.maps?.length !== maps.length) cityMapNames = { maps, entries: maps.flatMap(({ meta, data }) => cityMapEntries(data, meta)) };
  return cityMapNames.entries;
}

const suggester = createSuggester({
  index: placeIndex,
  photon: photonSearch,
  extra: pageEntries,
  view: () => {
    const c = map.getCenter();
    return { center: { lat: c.lat, lon: c.lng }, zoom: map.getZoom() };
  },
  onUpdate: ({ text, items, waiting }) => {
    if (text !== els.q.value || document.activeElement !== els.q) return;
    showSuggestions(items, { waiting, text });
  },
});

const KIND_ICON = {
  hood: '<path d="M4 6.5 9 4l6 2.5L20 4v13.5L15 20l-6-2.5L4 20Z"/><path d="M9 4v13.5M15 6.5V20"/>',
  city: '<path d="M3 21h18M5 21V9l5-3v15M10 21V4l7 4v13M14 10h0M14 14h0M7 12h0M7 16h0"/>',
  town: '<path d="M3 21h18M5 21v-8l6-5 6 5v8M10 21v-5h2v5"/>',
  county: '<path d="M4 5h16v14H4Z" stroke-dasharray="3 2.5"/>',
  state: '<path d="M4 5h16v14H4Z" stroke-dasharray="3 2.5"/>',
  country: '<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>',
  recent: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  place: '<path d="M12 21s-6.5-6.2-6.5-11A6.5 6.5 0 0 1 18.5 10c0 4.8-6.5 11-6.5 11Z"/><circle cx="12" cy="10" r="2.3"/>',
};

function icon(kind) {
  const svg = KIND_ICON[kind] || KIND_ICON.place;
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${svg}</svg>`;
}

/** The list under the box: suggestions, recent places, or a message. */
function showSuggestions(items, { waiting = false, text = '', recent = false, empty = '' } = {}) {
  suggestions = items;
  listText = recent ? '' : text;
  active = -1;
  els.results.replaceChildren();
  els.results.dataset.mode = recent ? 'recent' : 'suggest';
  if (recent && items.length) {
    const head = el('li', 'results-head');
    head.setAttribute('role', 'presentation');
    head.append(el('span', '', 'Recent'));
    const clear = el('button', 'link-btn', 'Clear');
    clear.type = 'button';
    clear.tabIndex = -1;
    clear.addEventListener('click', () => {
      forgetPlaces(storage);
      hideResults();
      els.q.focus();
    });
    head.append(clear);
    els.results.append(head);
  }
  items.forEach((s, i) => {
    const li = el('li', 'result');
    li.id = `result-${i}`;
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', 'false');
    li.dataset.kind = s.kind;
    li.dataset.from = recent ? 'recent' : s.from || '';
    const glyph = el('span', 'result-icon');
    glyph.innerHTML = icon(recent ? 'recent' : s.kind);
    const words = el('span', 'result-text');
    const name = el('span', 'result-name');
    highlight(name, s.name, text);
    words.append(name, el('span', 'result-where', [kindLabel(s), s.where].filter(Boolean).join(' · ')));
    li.append(glyph, words);
    // (pointerdown, so the box keeps focus and the keyboard stays up on phones)
    li.addEventListener('pointerdown', (e) => e.preventDefault());
    li.addEventListener('click', () => pick(s));
    els.results.append(li);
  });
  if (waiting && !items.length) els.results.append(el('li', 'empty', 'Searching…'));
  else if (!items.length && empty) els.results.append(el('li', 'empty', empty));
  const open = els.results.childElementCount > 0;
  els.results.hidden = !open;
  els.q.setAttribute('aria-expanded', String(open));
  els.q.removeAttribute('aria-activedescendant');
  els.search.toggleAttribute('data-waiting', waiting);
}

/** The typed part of a name in normal weight, the rest bold (like most search boxes). */
function highlight(node, name, text) {
  const typed = text.trim().length;
  const same = typed && normalize(name.slice(0, typed)) === normalize(text.trim());
  if (!same) {
    node.append(el('b', '', name));
    return;
  }
  node.append(name.slice(0, typed), el('b', '', name.slice(typed)));
}

function setActive(i) {
  const rows = els.results.querySelectorAll('[role="option"]');
  if (!rows.length) return;
  active = (i + rows.length) % rows.length;
  rows.forEach((row, j) => row.setAttribute('aria-selected', String(j === active)));
  rows[active].scrollIntoView({ block: 'nearest' });
  els.q.setAttribute('aria-activedescendant', rows[active].id);
}

/** Go to a suggestion: the pin there, the map around it, its name in the box. */
function pick(s) {
  suggester.cancel();
  rememberPlace(storage, s);
  hideResults();
  els.q.value = s.name;
  els.q.blur();
  go({ lat: s.lat, lon: s.lon }, cameraFor(s));
}

function showRecent() {
  const recent = recentPlaces(storage);
  if (recent.length) showSuggestions(recent, { recent: true });
  else hideResults();
}

els.q.setAttribute('role', 'combobox');
els.q.setAttribute('aria-autocomplete', 'list');
els.q.setAttribute('aria-controls', 'results');
els.q.setAttribute('aria-expanded', 'false');
els.results.setAttribute('role', 'listbox');
els.results.setAttribute('aria-label', 'Suggestions');

let warmed = false;
els.q.addEventListener('focus', () => {
  // Ready for the first letter: the index's list of files, and a connection to Photon.
  placeIndex.prefetch();
  if (!warmed) {
    warmed = true;
    document.head.append(Object.assign(document.createElement('link'), { rel: 'preconnect', href: photonSearch.baseUrl, crossOrigin: 'anonymous' }));
  }
  if (!els.q.value.trim()) showRecent();
  else suggester.input(els.q.value);
});

els.q.addEventListener('input', () => {
  const text = els.q.value;
  if (!text.trim() || parseLatLon(text)) {
    suggester.cancel();
    if (!text.trim()) showRecent();
    else hideResults();
    return;
  }
  suggester.input(text);
});

els.q.addEventListener('blur', () => {
  // (a tap on the map or elsewhere: put the list away)
  setTimeout(() => {
    if (document.activeElement !== els.q) hideResults();
  }, 0);
});

els.q.addEventListener('keydown', (e) => {
  if (els.results.hidden || !suggestions.length) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    setActive(active + (e.key === 'ArrowDown' ? 1 : -1));
  }
});

els.search.addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = els.q.value.trim();
  if (!q) return;
  const ll = parseLatLon(q);
  if (ll) {
    hideResults();
    els.q.blur();
    go(ll);
    return;
  }
  // Enter: the highlighted suggestion, else the first, from a list for what's typed now
  // (typed fast? the instant part first: it takes a moment at most)
  if (listText !== els.q.value) await suggester.input(els.q.value);
  if (!els.results.hidden && suggestions.length && listText === els.q.value) {
    pick(suggestions[Math.max(active, 0)]);
    return;
  }
  suggester.cancel();
  hideResults();
  els.search.setAttribute('aria-busy', 'true');
  try {
    let viewbox;
    if (map.getZoom() > 8) {
      const b = map.getBounds();
      viewbox = [b.getWest(), b.getNorth(), b.getEast(), b.getSouth()].map((n) => n.toFixed(4)).join(',');
    }
    const results = (await nominatim.search(q, { viewbox })).map(fromNominatim);
    if (results.length === 1) pick(results[0]);
    else showSuggestions(results, { text: q, empty: `No matches for “${q}”. Try adding a city or country.` });
  } catch {
    showSuggestions([], { empty: 'Search is unavailable right now. Try again in a moment.' });
  } finally {
    els.search.removeAttribute('aria-busy');
  }
});

/** A Nominatim result as a suggestion. */
function fromNominatim(r) {
  const [first, ...rest] = String(r.display_name || '').split(', ');
  let bbox = null;
  if (r.boundingbox) {
    const [s, n, w, e] = r.boundingbox.map(Number);
    bbox = [w, s, e, n];
  }
  return { name: first || r.name || 'Here', where: rest.join(', '), kind: 'place', lat: Number(r.lat), lon: Number(r.lon), bbox, from: 'nominatim' };
}

function hideResults() {
  els.results.hidden = true;
  els.q.setAttribute('aria-expanded', 'false');
  els.q.removeAttribute('aria-activedescendant');
  els.search.removeAttribute('data-waiting');
}

// Esc: close the search results, else leave the search box, else clear the spot.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || els.about.open) return;
  if (closeMenu(true)) return;
  if (!els.results.hidden) {
    suggester.cancel();
    hideResults();
  } else if (document.activeElement === els.q) els.q.blur();
  else clearSpot();
});

// ------------------------------------------------------------------ ads

function showAdsSetting(on) {
  // (with an ad blocker, the banner is put away: say why it's gone)
  els.adsState.textContent = !on ? 'Ads are off.' : ads.blocked ? 'Ads are on, but this browser blocks them.' : 'Ads are on.';
  els.adsToggle.setAttribute('aria-checked', String(on));
}

ads.onChange((on) => {
  showAdsSetting(on);
  // An ad network's code is about to load: take the pin out of the address first. With ads
  // off (and none loaded), put it back.
  if (ads.privateUrl) history.replaceState(null, '', location.pathname + location.search);
  else if (spot) history.replaceState(null, '', pinHash(spot.lat, spot.lon));
  map.resize(); // the banner took (or gave back) the bottom strip
});
els.adsToggle.addEventListener('click', () => ads.set(ads.on ? 'off' : 'on'));

// ---------------------------------------------------------------- share

/** A link to the pin. Built from the spot, not the address bar, which may leave it out (ads). */
function shareUrl() {
  const url = new URL(location.href);
  url.hash = spot ? pinHash(spot.lat, spot.lon) : '';
  return url.href;
}

els.share.addEventListener('click', async () => {
  const url = shareUrl();
  const a = spot?.shown?.answer;
  const text = a?.title ? `I'm in ${a.title}${a.kind === 'neighborhood' && spot.shown.report.settlement ? `, ${spot.shown.report.settlement.name}` : ''}` : 'What neighborhood is this?';
  try {
    if (navigator.share) {
      await navigator.share({ title: 'What Neighborhood Is This?', text, url });
    } else {
      await navigator.clipboard.writeText(url);
      toast('Link copied');
    }
  } catch (err) {
    if (err.name !== 'AbortError') toast("Couldn't share. Copy the address bar instead.");
  }
});

// ---------------------------------------------------------------- open in…
// Links out to other maps, for what WNIT doesn't do (businesses, Street View, directions).
// Plain links: nothing loads from them until someone picks one. Google's are its documented
// Maps URLs (no key needed); on phones they open the Maps app when it's installed.

/** Point the "Open in…" links at a spot (`name` labels Apple's pin once there's an answer). */
function setOpenLinks(lat, lon, name = '') {
  if (!els.openIn) return;
  const la = lat.toFixed(5);
  const lo = lon.toFixed(5);
  els.openGoogle.href = `https://www.google.com/maps/search/?api=1&query=${la},${lo}`;
  els.openStreetview.href = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${la},${lo}`;
  els.openApple.href = `https://maps.apple.com/?ll=${la},${lo}${name ? `&q=${encodeURIComponent(name)}` : ''}`;
  els.openOsm.href = els.osmLink.href;
}

function openMenu(focusFirst) {
  const a = spot?.shown?.answer;
  if (spot) setOpenLinks(spot.lat, spot.lon, a?.title || '');
  els.openMenu.hidden = false;
  els.openIn.setAttribute('aria-expanded', 'true');
  if (focusFirst) els.openMenu.querySelector('a').focus();
}

function closeMenu(refocus) {
  if (!els.openMenu || els.openMenu.hidden) return false;
  els.openMenu.hidden = true;
  els.openIn.setAttribute('aria-expanded', 'false');
  if (refocus) els.openIn.focus();
  return true;
}

// (a city page made from an older index.html has no menu until it's rebuilt)
if (els.openIn) {
  els.openIn.addEventListener('click', (e) => {
    if (els.openMenu.hidden) openMenu(e.detail === 0); // keyboard: straight into the list
    else closeMenu();
  });
  els.openIn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      openMenu(true);
    }
  });
  els.openMenu.addEventListener('keydown', (e) => {
    const items = [...els.openMenu.querySelectorAll('a')];
    const i = items.indexOf(document.activeElement);
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step) {
      e.preventDefault();
      items[(i + step + items.length) % items.length].focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      items[e.key === 'Home' ? 0 : items.length - 1].focus();
    } else if (e.key === 'Tab') closeMenu();
  });
  els.openMenu.addEventListener('click', (e) => {
    if (e.target.closest('a')) closeMenu();
  });
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.open-in')) closeMenu();
  });
}

// ---------------------------------------------------------------- start

window.addEventListener('hashchange', () => {
  const ll = parseLatLon(location.hash);
  if (ads.privateUrl) history.replaceState(null, '', location.pathname + location.search);
  if (ll) go(ll);
});

const start = parseLatLon(location.hash);
{
  // ?ads=on|off has been remembered (src/ads.js); keep it out of links people share. And with
  // an ad network about to load, the pin comes out of the address before its code can read it.
  const url = new URL(location.href);
  url.searchParams.delete('ads');
  if (ads.privateUrl) url.hash = '';
  history.replaceState(null, '', url);
}
ads.start();
if (start) go(start, { zoom: LOOKUP_ZOOM, instant: true });
else if (CITY) {
  showCity();
  // the whole city, but no further out than where its neighborhood map shows (a big city's
  // edges are farmland; its middle is what the page is about)
  fitTo(CITY.bbox, { animate: false });
  if (map.getZoom() < CITY_ZOOM[1]) map.jumpTo({ zoom: CITY_ZOOM[1] });
} else locate({ initial: true });

// Handy in the console and used by the end-to-end test.
window.wnit = {
  go,
  map,
  get source() {
    return sourceId;
  },
  get answer() {
    return spot?.shown?.answer ?? null;
  },
  get report() {
    return spot?.shown?.report ?? null;
  },
  /** The outline's area (a GeoJSON Feature), or null. */
  get boundary() {
    return boundaryData.features[0] ?? null;
  },
  /** The pin's [lon, lat], or null. */
  pin: () => (marker ? marker.getLngLat().toArray() : null),
  hoods: hoodLayers,
  world,
  ads,
};

// ?debug: what the neighborhood map loaded, on the page (src/debug.js).
startDebug({ map, hoodData, hoodLayers, api: API, hoodsBase: hoodsBase() });
