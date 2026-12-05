// The world map: faint tints for every country, state or province, and named sea,
// so the map is colored everywhere, not only in cities with a neighborhood map.
//
// It's one file of map tiles (PMTiles, about 20 MB, of which the map reads only
// the few tiles on screen) built from geoBoundaries and the IHO sea areas by
// scripts/worldmap/ and served next to the city maps on CloudFront:
//
//   countries   zoomed far out (below zoom 4)
//   regions     states, provinces, oblasts… closer in, until a city's own
//               neighborhood map takes over (from zoom 8 to 9)
//   seas        the named seas, bays and gulfs, trimmed to the coast
//
// Same palette as the city maps (src/hoodmap.js), a little fainter. Each shape
// has a color slot no neighbor shares. The basemap's water is drawn again on
// top of the land tints (a state's shape can reach into a lake or the sea), and
// the city maps' tints go on top of everything here.
//
// The switcher's "Off" turns it off too (src/hoodmap.js shows "Map colors" with
// just On and Off where there's no city map in view).
import { THEME } from './hoodmap.js';

const PMTILES_SCRIPT = new URL('../vendor/pmtiles-4.5.0/pmtiles.js', import.meta.url).href;
const SOURCE = 'world';
export const WORLD_LAYERS = ['world-countries', 'world-regions', 'world-water', 'world-seas'];
const TINTS = ['world-countries', 'world-regions', 'world-seas'];
/** How strong the tints are: land a little fainter than the city maps, the sea fainter still. */
export const WORLD_FILL = { light: { land: 0.14, sea: 0.1 }, dark: { land: 0.1, sea: 0.08 } };
/** Countries until zoom 3, states and provinces from 4 (fading over the zoom between). */
const SWAP = [3, 4];
/** Where a city's neighborhood map is in view, the state tint fades out over these zooms. */
const HAND_OVER = [8, 9];

/**
 * Where the world map file is: next to the city maps (wnit-hoods in index.html,
 * https://<cdn>/hoods/ -> https://<cdn>/world/world.pmtiles). On localhost,
 * ?world=<url> overrides it (tests use a small one), and ?world= turns it off.
 */
export function worldUrl(hoodsBase = '', loc = globalThis.location) {
  const page = loc?.href || 'http://localhost/';
  const local = /^(localhost|127\.0\.0\.1)$/.test(loc?.hostname || '');
  const override = local ? new URLSearchParams(loc.search).get('world') : null;
  try {
    if (override !== null) return override ? new URL(override, page).href : '';
    return hoodsBase ? new URL('../world/world.pmtiles', new URL(hoodsBase, page)).href : '';
  } catch {
    return ''; // a broken address: no world map, rather than no site
  }
}

/** fill-opacity for each layer: which level shows at which zoom, and the hand-over to a city map. */
export function opacities(t, { dimmed = false } = {}) {
  const zoom = ['interpolate', ['linear'], ['zoom']];
  return {
    'world-countries': [...zoom, SWAP[0], t.land, SWAP[1], 0],
    'world-regions': dimmed
      ? [...zoom, SWAP[0], 0, SWAP[1], t.land, HAND_OVER[0], t.land, HAND_OVER[1], 0]
      : [...zoom, SWAP[0], 0, SWAP[1], t.land],
    'world-seas': t.sea,
  };
}

/** The name the tint under a point stands for at a zoom: a country far out, a state closer in, else a sea. */
export function pickName(features, zoom) {
  const of = (layer) => features.find((f) => f.layer?.id === layer)?.properties;
  const land = zoom < (SWAP[0] + SWAP[1]) / 2 ? of('world-countries') || of('world-regions') : of('world-regions') || of('world-countries');
  const p = land || of('world-seas');
  return p?.name ? { name: p.name, country: p.country || null } : null;
}

let loading = null;
/** pmtiles.js, loaded once, the first time a world map is drawn. */
function loadPmtiles(doc = globalThis.document) {
  if (globalThis.pmtiles) return Promise.resolve(globalThis.pmtiles);
  loading ||= new Promise((ok, fail) => {
    const s = doc.createElement('script');
    s.src = PMTILES_SCRIPT;
    s.onload = () => ok(globalThis.pmtiles);
    s.onerror = () => {
      loading = null;
      fail(new Error("couldn't load pmtiles.js"));
    };
    doc.head.append(s);
  });
  return loading;
}

let protocol = null;

/**
 * Draws the world map on a MapLibre map and keeps it there across style changes
 * (dark mode). Nothing is drawn until the file answers; `onReady` is called then,
 * and never if it doesn't (no file yet: the site looks as it did before).
 */
export function createWorldLayers(map, { url, isDark = () => false, onReady = () => {}, lib = globalThis.maplibregl } = {}) {
  let ready = false; // the file answered
  let styleReady = false; // (false while a new style loads, e.g. on a light/dark switch)
  let visible = true;
  let dimmed = false;

  const start = url
    ? loadPmtiles()
        .then(async (pm) => {
          if (!protocol) {
            protocol = new pm.Protocol({ metadata: true });
            lib.addProtocol('pmtiles', protocol.tile);
          }
          const archive = new pm.PMTiles(url);
          await archive.getHeader(); // throws when the file isn't there (yet)
          protocol.add(archive);
          ready = true;
          install();
          onReady();
        })
        .catch((err) => console.warn('[world]', err.message))
    : Promise.resolve();

  const theme = () => (isDark() ? 'dark' : 'light');

  function install() {
    if (!ready || !styleReady || map.getSource(SOURCE)) return;
    const layers = map.getStyle().layers;
    const water = layers.find((l) => l.type === 'fill' && l['source-layer'] === 'water');
    // under the city maps' tints, water lines, buildings and roads (like the city maps)
    const before = layers.find((l) => l.id.startsWith('hoods-fill-'))?.id
      || layers.find((l) => l['source-layer'] === 'waterway')?.id
      || layers.find((l) => l['source-layer'] === 'building')?.id
      || layers.find((l) => l.type === 'line')?.id;
    const t = THEME[theme()];
    const palette = ['match', ['%', ['get', 'color'], t.colors.length], ...t.colors.flatMap((c, i) => [i, c]), t.colors[0]];
    const fill = (id, sourceLayer, extra = {}) => ({
      id,
      type: 'fill',
      source: SOURCE,
      'source-layer': sourceLayer,
      paint: { 'fill-color': palette, 'fill-antialias': false },
      ...extra,
    });
    map.addSource(SOURCE, { type: 'vector', url: `pmtiles://${url}` });
    map.addLayer(fill('world-countries', 'countries', { maxzoom: SWAP[1] }), before);
    map.addLayer(fill('world-regions', 'regions', { minzoom: SWAP[0] }), before);
    if (water) {
      const { id: _id, ...copy } = water;
      map.addLayer({ ...structuredClone(copy), id: 'world-water' }, before);
    }
    map.addLayer(fill('world-seas', 'seas'), before);
    apply();
  }

  function apply() {
    if (!map.getSource(SOURCE)) return;
    const o = opacities(WORLD_FILL[theme()], { dimmed });
    for (const id of WORLD_LAYERS) {
      if (!map.getLayer(id)) continue;
      map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
      if (o[id] !== undefined) map.setPaintProperty(id, 'fill-opacity', o[id]);
    }
  }

  map.on('styledataloading', () => {
    styleReady = false;
  });
  map.on('style.load', () => {
    styleReady = true;
    install();
  });

  return {
    /** Resolves once the file answered (or didn't). */
    loaded: start,
    /** Is there a world map to show? */
    get available() {
      return ready;
    },
    get visible() {
      return visible;
    },
    setVisible(on) {
      if (visible === Boolean(on)) return;
      visible = Boolean(on);
      apply();
    },
    /** Fade the state tints out up close (a city's neighborhood map is in view). */
    setDimmed(on) {
      if (dimmed === Boolean(on)) return;
      dimmed = Boolean(on);
      apply();
    },
    /** The country, state or sea in the middle of the map, as tinted at this zoom: {name, country}, or null. */
    nameInView() {
      if (!ready || !visible || !map.getLayer('world-regions')) return null;
      const layers = TINTS.filter((id) => map.getLayer(id));
      const c = map.project(map.getCenter());
      return pickName(map.queryRenderedFeatures([c.x, c.y], { layers }), map.getZoom());
    },
  };
}
