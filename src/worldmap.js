// The world map: faint tints for every country, state or province, and county or
// district, so the land is colored everywhere, not only in cities with a
// neighborhood map. Water stays the basemap's plain blue.
//
// It's one file of map tiles (PMTiles, of which the map reads only the few tiles
// on screen) built from geoBoundaries and the IHO sea areas by scripts/worldmap/
// and served next to the city maps on CloudFront:
//
//   countries   zoomed far out (below zoom 4)
//   regions     states, provinces, oblasts… (zooms 4 to 6)
//   districts   counties, districts, départements… closer in, until a city's
//               own neighborhood map takes over (from zoom 8 to 9)
//   seas        not drawn: the named seas, to name the water a pin lands in
//
// Counties get their names written on the map too (one point each, from the
// 'district-labels' layer), from zoom 8 on: small, pale and thin, and under the
// basemap's town names, so towns always read first and win a tight spot. The
// basemap already names countries and states.
//
// The same file answers "where is this?" without asking anyone (createWorldLookup):
// the shapes under the pin name its county, state and country, or its sea, and
// they outline a county or state on the map.
//
// Same palette as the city maps (src/hoodmap.js), a little fainter. Each shape
// has a color slot no neighbor shares. The basemap's water is drawn again on
// top of the land tints (a state's shape can reach into a lake or the sea), and
// the city maps' tints go on top of everything here.
//
// The switcher's "Off" turns it off too (src/hoodmap.js shows "Map colors" with
// just On and Off where there's no city map in view).
import { THEME } from './hoodmap.js';
import {
  clipRing,
  distanceToRings,
  inRings,
  lonLatOf,
  polygonsOf,
  readLayer,
  ringArea,
  ringLines,
  ringsOf,
  tileOf,
} from './labels.js';

const PMTILES_SCRIPT = new URL('../vendor/pmtiles-4.5.0/pmtiles.js', import.meta.url).href;
const SOURCE = 'world';
export const WORLD_LAYERS = ['world-countries', 'world-regions', 'world-districts', 'world-water', 'world-district-labels'];
const TINTS = ['world-countries', 'world-regions', 'world-districts'];
/** How strong the tints are: a little fainter than the city maps. */
export const WORLD_FILL = { light: { land: 0.14 }, dark: { land: 0.1 } };
/** Countries until zoom 3, states and provinces from 4 (fading over the zoom between). */
const SWAP = [3, 4];
/** States until zoom 6, counties and districts from 7. */
const DOWN = [6, 7];
/** Where a city's neighborhood map is in view, the county tint fades out over these zooms. */
const HAND_OVER = [8, 9];
/** County names fade in over these zooms (the tiles carry them from 7), once the counties are big enough to name. */
const NAMES = [7.8, 8.1];
/** County names: the quietest text on the map, so town and city names (src/mapstyle.js placeText:
 * near-black by day, warm orange at night) always read first. Thin, pale, small, spaced out. */
export const WORLD_TEXT = {
  light: { color: 'rgba(95, 99, 104, 0.62)', halo: 'rgba(255, 255, 255, 0.85)' },
  dark: { color: 'rgba(170, 179, 193, 0.55)', halo: 'rgba(27, 35, 48, 0.85)' },
};
const NAME_SIZE = ['interpolate', ['linear'], ['zoom'], 7.5, 9, 10, 10.5, 13, 12];
/** The zooms each layer's tiles carry (scripts/worldmap/build.py). */
const ZOOMS = { countries: [0, 3], regions: [3, 8], districts: [6, 8], seas: [0, 8] };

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

/** fill-opacity for each layer (text-opacity for the county names): which level shows at which
 * zoom, and the hand-over to a city map. */
export function opacities(t, { dimmed = false } = {}) {
  const zoom = ['interpolate', ['linear'], ['zoom']];
  return {
    'world-district-labels': dimmed
      ? [...zoom, NAMES[0], 0, NAMES[1], 1, HAND_OVER[1], 0]
      : [...zoom, NAMES[0], 0, NAMES[1], 1],
    'world-countries': [...zoom, SWAP[0], t.land, SWAP[1], 0],
    'world-regions': [...zoom, SWAP[0], 0, SWAP[1], t.land, DOWN[0], t.land, DOWN[1], 0],
    'world-districts': dimmed
      ? [...zoom, DOWN[0], 0, DOWN[1], t.land, HAND_OVER[0], t.land, HAND_OVER[1], 0]
      : [...zoom, DOWN[0], 0, DOWN[1], t.land],
  };
}

/** The name the tint under a point stands for at a zoom: a country far out, then a state, then a county. */
export function pickName(features, zoom) {
  const of = (layer) => features.find((f) => f.layer?.id === layer)?.properties;
  const order =
    zoom < (SWAP[0] + SWAP[1]) / 2
      ? ['world-countries', 'world-regions']
      : zoom < (DOWN[0] + DOWN[1]) / 2
        ? ['world-regions', 'world-countries', 'world-districts']
        : ['world-districts', 'world-regions'];
  const p = order.map(of).find((q) => q?.name);
  return p ? { name: p.name, country: p.country || null } : null;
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

const opened = new Map();
/** The world map file, opened once per address: {pm, archive, header}. Rejects when it isn't there (yet). */
export function openWorld(url) {
  if (!opened.has(url)) {
    const job = loadPmtiles().then(async (pm) => {
      const archive = new pm.PMTiles(url);
      return { pm, archive, header: await archive.getHeader() };
    });
    opened.set(url, job);
    job.catch(() => opened.delete(url)); // try again next time
  }
  return opened.get(url);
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
    ? openWorld(url)
        .then(({ pm, archive }) => {
          if (!protocol) {
            protocol = new pm.Protocol({ metadata: true });
            lib.addProtocol('pmtiles', protocol.tile);
          }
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
    map.addLayer(fill('world-regions', 'regions', { minzoom: SWAP[0], maxzoom: DOWN[1] }), before);
    map.addLayer(fill('world-districts', 'districts', { minzoom: DOWN[0] }), before);
    if (water) {
      const { id: _id, ...copy } = water;
      map.addLayer({ ...structuredClone(copy), id: 'world-water' }, before);
    }
    // names under the city maps' names and the basemap's town names, so those win a tight spot
    const names = layers.find((l) => l.id.startsWith('hoods-label-'))?.id
      || layers.find((l) => l.type === 'symbol' && l['source-layer'] === 'place')?.id;
    const text = WORLD_TEXT[theme()];
    map.addLayer(
      {
        id: 'world-district-labels',
        type: 'symbol',
        source: SOURCE,
        'source-layer': 'district-labels',
        minzoom: NAMES[0],
        layout: {
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Regular'],
          'text-size': NAME_SIZE,
          'text-transform': 'uppercase',
          'text-letter-spacing': 0.14,
          'text-max-width': 7,
          'text-padding': 14, // room around each name: fewer of them, an uncluttered map
          // a town's name on the county's point: try just above or below it, then beside it
          'text-variable-anchor': ['center', 'top', 'bottom', 'left', 'right'],
          'text-radial-offset': 1.4,
        },
        paint: { 'text-color': text.color, 'text-halo-color': text.halo, 'text-halo-width': 1, 'text-halo-blur': 0.5 },
      },
      names,
    );
    apply();
  }

  function apply() {
    if (!map.getSource(SOURCE)) return;
    const o = opacities(WORLD_FILL[theme()], { dimmed });
    for (const id of WORLD_LAYERS) {
      const layer = map.getLayer(id);
      if (!layer) continue;
      map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
      if (o[id] !== undefined) map.setPaintProperty(id, layer.type === 'symbol' ? 'text-opacity' : 'fill-opacity', o[id]);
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
    /** Fade the county tints out up close (a city's neighborhood map is in view). */
    setDimmed(on) {
      if (dimmed === Boolean(on)) return;
      dimmed = Boolean(on);
      apply();
    },
    /** The country, state or county in the middle of the map, as tinted at this zoom: {name, country}, or null. */
    nameInView() {
      if (!ready || !visible || !map.getLayer('world-regions')) return null;
      const layers = TINTS.filter((id) => map.getLayer(id));
      const c = map.project(map.getCenter());
      return pickName(map.queryRenderedFeatures([c.x, c.y], { layers }), map.getZoom());
    },
  };
}

// ------------------------------------------------------------ the lookup

/** Tiles of zoom z covering a bounding box: {z, x0, x1, y0, y1} (x may run past the antimeridian). */
export function tilesOver([w, s, e, n], z) {
  const clampLat = (lat) => Math.max(-85.05, Math.min(85.05, lat));
  const a = tileOf(clampLat(n), w, z);
  const b = tileOf(clampLat(s), e, z);
  const last = 2 ** z - 1;
  return { z, x0: Math.floor(a.x), x1: Math.min(Math.floor(b.x), last), y0: Math.floor(a.y), y1: Math.min(Math.floor(b.y), last) };
}

const count = (t) => (t.x1 - t.x0 + 1) * (t.y1 - t.y0 + 1);

/**
 * The world map as an answer: which county, state and country a point is in, or
 * which sea, read from the same file the map draws (createWorldLayers). Each
 * question costs one map tile of the file (about the size of a photo thumbnail),
 * so OpenStreetMap is only asked about what this can't tell (src/sources.js).
 * null without a file address.
 */
export function createWorldLookup({ url, open = openWorld } = {}) {
  if (!url) return null;
  const cache = new Map();
  const tile = (z, x, y) => {
    const key = `${z}/${x}/${y}`;
    if (!cache.has(key)) {
      const job = open(url)
        .then(({ archive }) => archive.getZxy(z, x, y))
        .then((r) => (r?.data ? new Uint8Array(r.data) : null)); // (no tile: nothing there)
      cache.set(key, job);
      job.catch(() => cache.delete(key));
      if (cache.size > 48) cache.delete(cache.keys().next().value);
    }
    return cache.get(key);
  };
  /** One layer's shapes in a tile: [{props, rings, extent}]. */
  const shapes = async (layer, z, x, y) => {
    const bytes = await tile(z, ((x % 2 ** z) + 2 ** z) % 2 ** z, y);
    const l = bytes && readLayer(bytes, layer);
    if (!l) return [];
    return l.features.filter((f) => f.type === 3).map((f) => ({ props: f.properties, rings: ringsOf(f.geometry), extent: l.extent }));
  };
  /** The shape of a layer under a point (at the deepest zoom it has), and the others in that tile. */
  const under = async (layer, lat, lon, z) => {
    const t = tileOf(lat, lon, z);
    const x = Math.floor(t.x);
    const y = Math.floor(t.y);
    const all = await shapes(layer, z, x, y);
    const at = (sh) => [(t.x - x) * sh.extent, (t.y - y) * sh.extent];
    return { hit: all.find((sh) => inRings(sh.rings, ...at(sh))) || null, all, at };
  };
  const deepest = async (layer) => Math.min(ZOOMS[layer][1], (await open(url)).header.maxZoom);

  return {
    /**
     * {district, region, country, iso, land, sea, coast}: names (or null), the
     * country's ISO 3166 alpha-3 code, whether the point is on land, the sea it's in,
     * and, over water, the state or province on the nearest coast in view ({region, country}).
     */
    async at(lat, lon) {
      const z = await deepest('districts');
      const [d, r, s] = await Promise.all(['districts', 'regions', 'seas'].map((l) => under(l, lat, lon, z)));
      let c = null;
      if (!d.hit && !r.hit) c = (await under('countries', lat, lon, await deepest('countries'))).hit;
      const land = d.hit || r.hit || c;
      const p = land?.props || {};
      let coast = null;
      if (!land && s.hit && r.all.length) {
        const near = r.all.map((sh) => ({ sh, d: distanceToRings(sh.rings, ...r.at(sh)) })).sort((a, b) => a.d - b.d)[0];
        coast = { region: near.sh.props.name, country: near.sh.props.country || null };
      }
      return {
        district: d.hit?.props.name || null,
        region: r.hit?.props.name || d.hit?.props.region || null,
        country: (c ? c.props.name : p.country) || null,
        iso: p.iso || null,
        land: Boolean(land),
        sea: s.hit?.props.name || null,
        coast,
      };
    },

    /**
     * The outline of the county ('districts') or state ('regions') a point is in:
     * {name, geometry (MultiPolygon), edges (MultiLineString), from: 'world'}, or null.
     * Put together from the tiles it spans, at the most detailed zoom that covers it in
     * a few tiles; `edges` leaves out the seams between tiles.
     */
    async outline(layer, lat, lon) {
      const { hit } = await under(layer, lat, lon, await deepest(layer));
      const bbox = hit?.props.bbox?.split(',').map(Number);
      if (!bbox || bbox.length !== 4) return null;
      let tiles = null;
      for (let z = await deepest(layer); z >= ZOOMS[layer][0] && !tiles; z--) {
        const t = tilesOver(bbox, z);
        if (count(t) <= 6 || (z === ZOOMS[layer][0] && count(t) <= 12)) tiles = t;
      }
      if (!tiles) return null; // too big to put together here (half of Siberia)
      const same = (p) => p.name === hit.props.name && p.bbox === hit.props.bbox;
      const jobs = [];
      for (let x = tiles.x0; x <= tiles.x1; x++) {
        for (let y = tiles.y0; y <= tiles.y1; y++) jobs.push(shapes(layer, tiles.z, x, y).then((all) => ({ x, y, all })));
      }
      const polygons = [];
      const lines = [];
      for (const { x, y, all } of await Promise.all(jobs)) {
        for (const sh of all.filter((q) => same(q.props))) {
          const lonLat = ([px, py]) => lonLatOf(x + px / sh.extent, y + py / sh.extent, tiles.z);
          for (const polygon of polygonsOf(sh.rings)) {
            const cut = polygon.map((ring) => clipRing(ring, sh.extent));
            if (!cut[0].length || ringArea(cut[0]) <= 0) continue;
            const rings = cut.filter((ring) => ring.length >= 3);
            polygons.push(rings.map((ring) => [...ring, ring[0]].map(lonLat)));
            for (const ring of rings) for (const line of ringLines(ring, sh.extent)) lines.push(line.map(lonLat));
          }
        }
      }
      if (!polygons.length) return null;
      return {
        name: hit.props.name,
        geometry: { type: 'MultiPolygon', coordinates: polygons },
        edges: { type: 'MultiLineString', coordinates: lines },
        from: 'world',
      };
    },
  };
}
