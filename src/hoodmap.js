// WNIT's own neighborhood maps, one city at a time (data/hoods/index.json lists them).
//
// Shapes come from scripts/hoodmap/ (see docs/NEIGHBORHOOD-MAP.md): three
// nested levels, each covering the whole city, each shape inside exactly one
// shape of the level above:
//
//   1  areas           the City's planning areas, renamed where people use another name
//   2  neighborhoods   areas split into the well-known neighborhoods inside them
//   3  every label     one shape per OpenStreetMap neighborhood label
//
// They are drawn so the normal map stays the thing you read: a faint tint
// under the streets, buildings and water, thin edges, and quiet names in
// place of the basemap's own neighborhood labels. "auto" shows the level that
// suits the zoom.
//
// It's on by default. Settings (the pill in the corner; its map section shows
// when the map is near a city that has a map) picks a level or turns it off, and the choice is
// remembered on the device. A city's data downloads only once the map shows
// it up close.
//
// The maps come from data/hoods/ (a few, in this repo) and, once the AWS side
// in server/ is deployed, from CloudFront: the big cities ahead of time, any
// other city the first time someone looks at it ("Making a neighborhood map
// of this area…"; see docs/NEIGHBORHOOD-MAP.md).
import { emptyReport } from './answer.js';
import { bboxOf, pointInGeometry, sameName } from './hood.js';
import { isGround } from './mapstyle.js';

export const HOOD_MODES = ['auto', 'areas', 'neighborhoods', 'labels', 'off'];
export const MODE_INFO = {
  auto: { label: 'Auto', short: 'Auto', blurb: 'Bigger areas zoomed out, smaller ones zoomed in' },
  areas: { label: 'Areas', short: 'Areas', level: 1, blurb: 'The biggest shapes: districts and planning areas' },
  neighborhoods: { label: 'Neighborhoods', short: 'Hoods', level: 2, blurb: 'Areas split into neighborhoods' },
  labels: { label: 'Every label', short: 'Labels', level: 3, blurb: 'A shape for every neighborhood label' },
  off: { label: 'Off', short: 'Off', blurb: 'Just the normal map' },
};
/** Zoom range [from, to) in which "auto" shows each level. */
export const AUTO_ZOOM = { 1: [0, 11.8], 2: [11.8, 13.4], 3: [13.4, 24] };
const LEVELS = [1, 2, 3];
// The basemap's labels that our shapes replace where we have a map (towns and villages too:
// inside a city they're districts, like London's Camden Town).
const BASEMAP_HOOD_CLASSES = ['neighbourhood', 'suburb', 'quarter', 'town', 'village'];
// Only real neighborhood labels count as a sign that a place is worth a map.
const ASK_CLASSES = ['neighbourhood', 'suburb', 'quarter'];

// Tints: four well-separated hues for the colors neighbors use most (violet,
// pink, amber, teal), then coral and gray. They avoid park green, water blue
// and the orange of the answer outline. Same slot, same hue in both themes.
export const THEME = {
  light: {
    colors: ['#7950f2', '#f06595', '#fab005', '#12b886', '#ff6b6b', '#adb5bd'],
    fill: 0.2,
    line: 'rgba(52, 44, 40, 0.5)',
    text: 'rgba(60, 46, 40, 0.95)',
    halo: 'rgba(246, 247, 248, 0.92)',
  },
  // on the night basemap (src/mapstyle.js): blue-gray land, light streets
  dark: {
    colors: ['#9775fa', '#f783ac', '#ffd43b', '#38d9a9', '#ff8787', '#ced4da'],
    fill: 0.18,
    line: 'rgba(222, 230, 240, 0.4)',
    text: '#e9edf3',
    halo: 'rgba(27, 35, 48, 0.92)',
  },
};
/** The edges between shapes: thin dark lines (light ones at night), the same on a city's map and
 * around the world map's countries, states, counties and towns (src/worldmap.js). */
export const EDGE_WIDTH = ['interpolate', ['linear'], ['zoom'], 10, 0.6, 13, 1.1, 16, 1.8];
/** A line layer drawing the edges of a layer's shapes in theme `t`; `paint` adds to (or overrides) the edge's own. */
export function edgeLayer(t, { paint = {}, ...layer }) {
  return { type: 'line', ...layer, layout: { 'line-join': 'round' }, paint: { 'line-color': t.line, 'line-width': EDGE_WIDTH, ...paint } };
}
const TEXT_SIZE = {
  1: ['interpolate', ['linear'], ['zoom'], 9, 9.5, 12, 12.5],
  2: ['interpolate', ['linear'], ['zoom'], 11, 10, 14, 13],
  3: ['interpolate', ['linear'], ['zoom'], 13, 10.5, 16, 14],
};

/** The level "auto" shows at a zoom. */
export function levelForZoom(zoom) {
  return LEVELS.find((l) => zoom >= AUTO_ZOOM[l][0] && zoom < AUTO_ZOOM[l][1]) ?? 3;
}

const STORAGE_KEY = 'wnit.hoods';
/** A city's map fades in over these zooms, from its biggest areas. Further out the world map
 * has the city as one shape among its suburbs (its towns, from zoom 9: src/worldmap.js); at
 * zoom 8, Austin's 90 areas were specks. The first is a whole zoom: the basemap's and the world
 * map's names leave the city there, and a filter reads the zoom in whole steps. */
export const CITY_ZOOM = [10, 10.5];
/** Below this zoom the map is too far out for neighborhoods. */
export const MIN_ZOOM = CITY_ZOOM[0];
/** A city's map is downloaded from this zoom, a little before it shows, so it's there to fade in. */
export const LOAD_ZOOM = MIN_ZOOM - 1;
/** An opacity that fades in with the city maps: 0 below CITY_ZOOM, `to` from its end. */
export const cityFade = (to) => ['interpolate', ['linear'], ['zoom'], CITY_ZOOM[0], 0, CITY_ZOOM[1], to];

/** The mode this device chose last time, or "auto". */
export function initialMode(storage) {
  try {
    const saved = storage?.getItem(STORAGE_KEY);
    if (HOOD_MODES.includes(saved)) return saved;
  } catch {
    /* storage blocked: use the default */
  }
  return 'auto';
}

export function rememberMode(mode, storage) {
  try {
    storage?.setItem(STORAGE_KEY, mode);
  } catch {
    /* storage blocked: fine, it just won't be remembered */
  }
}

// ------------------------------------------------------------------ data

export const INDEX_URL = 'data/hoods/index.json';
const INDEX_TIMEOUT_MS = 20_000; // a city list that hasn't come by then counts as failed
const REMOTE_RETRY_MS = 20_000; // after the AWS list failed, read it again this soon (on the next move)
const REMOTE_FRESH_MS = 10 * 60_000; // and when it's this old, for the cities built since

const inBox = ([[w, s], [e, n]], lon, lat) => lon >= w && lon <= e && lat >= s && lat <= n;
const boxesOverlap = ([[w, s], [e, n]], west, south, east, north) => east >= w && west <= e && north >= s && south <= n;

/** One list of cities from several indexes: where two maps are the same city (same id, or
 * the same OpenStreetMap boundary), the newer one wins. */
export function mergeCities(...lists) {
  const out = new Map();
  for (const c of lists.flat()) {
    const twin = out.get(c.id) || [...out.values()].find((o) => o.osm?.id && o.osm.id === c.osm?.id && o.osm.type === c.osm?.type);
    if (!twin) out.set(c.id, c);
    else if ((c.built || '') > (twin.built || '')) {
      out.delete(twin.id);
      out.set(c.id, c);
    }
  }
  return [...out.values()];
}

/**
 * Every city with a neighborhood map. data/hoods/index.json lists the ones in
 * this repo, `remoteBase` + index.json the ones built on AWS (a few hundred
 * bytes each); a city's own file downloads only when the map shows it, or a
 * lookup lands in it.
 */
export function createHoodData({
  indexUrl = INDEX_URL,
  remoteBase = '',
  fetchImpl = (...a) => globalThis.fetch(...a),
  now = () => Date.now(),
} = {}) {
  const page = globalThis.location?.href || 'http://localhost/';
  const base = new URL(indexUrl, page);
  const remote = remoteBase ? new URL(remoteBase, page) : null;
  const getJson = async (url, init) => {
    const res = await fetchImpl(url.toString(), init);
    if (!res.ok) throw new Error(`Neighborhood map HTTP ${res.status}`);
    return res.json();
  };
  // An index that never answers would stall every lookup: give up after a while (and try again later).
  const timeout = () => (globalThis.AbortSignal?.timeout ? { signal: AbortSignal.timeout(INDEX_TIMEOUT_MS) } : undefined);
  const withUrls = (list, from) => (list || []).map((c) => ({ ...c, url: new URL(c.file, from).toString() }));
  let mine = null; // promise of this repo's list (data/hoods/)
  let ownCount = null; // how many cities it has
  let cities = null; // the merged list, once loaded
  const added = []; // maps that were built while this page was open
  const loaded = new Map(); // city id -> {meta, data, shapes}
  const pending = new Map(); // city id -> promise
  const listeners = new Set();
  let merged = null;
  let coverage = null;
  // The AWS list: read with the page, read again when it failed (after a short wait) or got
  // old (new cities are built all the time, and a phone keeps a tab open for days).
  const aws = { list: [], at: null, ok: false, error: null, promise: null, tries: 0 };

  function fetchRemote() {
    aws.tries += 1;
    aws.promise = getJson(new URL('index.json', remote), timeout())
      .then((j) => {
        aws.list = withUrls(j.cities, remote);
        aws.ok = true;
        aws.error = null;
      })
      .catch((err) => {
        aws.error = err.name === 'TimeoutError' ? `no answer in ${INDEX_TIMEOUT_MS / 1000} s` : err.message;
        console.warn('[hoods] maps on AWS:', aws.error); // the site still has its own
      })
      .finally(() => {
        aws.at = now();
        aws.promise = null;
        if (cities) {
          const before = cities;
          cities = mergeCities(cities, aws.list);
          if (cities.length !== before.length || cities.some((c, i) => c !== before[i])) for (const fn of listeners) fn();
        }
      });
    return aws.promise;
  }

  function remoteDue() {
    if (!remote || aws.promise) return false;
    if (aws.at === null) return true;
    return now() - aws.at >= (aws.ok ? REMOTE_FRESH_MS : REMOTE_RETRY_MS);
  }

  async function list() {
    mine ||= getJson(base, timeout())
      .then((j) => withUrls(j.cities, base))
      .catch((err) => {
        mine = null;
        throw err;
      });
    const first = remote && aws.at === null;
    if (remoteDue()) fetchRemote();
    // The first time, wait for both, so the first draw has every city. Later reads of the AWS
    // list happen in the background, and listeners hear when they bring something new.
    const [own] = await Promise.all([mine, first ? aws.promise : null]);
    ownCount = own.length;
    cities = mergeCities(own, aws.list, added, cities || []);
    return cities;
  }

  function rebuild() {
    const all = [...loaded.values()];
    merged = { type: 'FeatureCollection', features: all.flatMap((c) => c.data.features) };
    // Where the map has shapes: the outer edges of each city's top level.
    coverage = {
      type: 'MultiPolygon',
      coordinates: all
        .flatMap((c) => c.shapes)
        .filter(({ f }) => f.properties.level === 1)
        .flatMap(({ f }) => (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates))
        .map((rings) => [rings[0]]),
    };
  }

  function loadCity(meta) {
    if (!pending.has(meta.id)) {
      const job = getJson(meta.url || new URL(meta.file, base))
        .then((data) => {
          const shapes = data.features.filter((f) => f.geometry.type !== 'Point').map((f) => ({ f, box: bboxOf(f.geometry) }));
          loaded.set(meta.id, { meta, data, shapes });
          rebuild();
          return data;
        })
        .catch((err) => {
          pending.delete(meta.id);
          throw err;
        });
      pending.set(meta.id, job);
    }
    return pending.get(meta.id);
  }

  function findIn(city, lat, lon) {
    const hit = {};
    for (const { f, box } of city.shapes) {
      const [[w, s], [e, n]] = box;
      if (lon < w || lon > e || lat < s || lat > n) continue;
      if (pointInGeometry(lon, lat, f.geometry)) hit[f.properties.level] = f;
    }
    return hit[1] || hit[2] || hit[3] ? hit : null;
  }

  return {
    list,
    /** Load every city that overlaps a view (west, south, east, north). */
    async loadIn(west, south, east, north) {
      await list();
      const metas = cities.filter((m) => boxesOverlap(m.bbox, west, south, east, north)); // (with maps added since)
      await Promise.all(metas.map(loadCity));
      return metas;
    },
    /** The shapes around a point, with the city they belong to, or null. */
    async lookup(lat, lon) {
      await list();
      for (const meta of cities.filter((m) => inBox(m.bbox, lon, lat))) {
        await loadCity(meta);
        const hit = findIn(loaded.get(meta.id), lat, lon);
        if (hit) return { city: meta, hit };
      }
      return null;
    },
    // Quick checks that need only the index (false until it has loaded).
    overlaps: (west, south, east, north) => Boolean(cities?.some((m) => boxesOverlap(m.bbox, west, south, east, north))),
    /** The city at a point: the one whose loaded map covers it, else the first whose box does. */
    cityAt(lat, lon) {
      for (const c of loaded.values()) if (inBox(c.meta.bbox, lon, lat) && findIn(c, lat, lon)) return c.meta;
      return cities?.find((m) => inBox(m.bbox, lon, lat)) || null;
    },
    /** Does a loaded map cover this point? */
    covers(lat, lon) {
      for (const c of loaded.values()) if (inBox(c.meta.bbox, lon, lat) && findIn(c, lat, lon)) return true;
      return false;
    },
    /** Read the AWS list again if it failed or got old (a tab coming back after a while). */
    refresh() {
      if (cities && remoteDue()) fetchRemote();
      return aws.promise || Promise.resolve();
    },
    /** Call fn when the list gains cities after the first read. Returns a function that stops it. */
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    /** What has loaded so far, for ?debug. */
    status() {
      return {
        local: ownCount,
        remote: remote ? { base: remote.href, cities: aws.list.length, ok: aws.ok, error: aws.error, at: aws.at, tries: aws.tries, loading: Boolean(aws.promise) } : null,
        cities: cities?.length ?? null,
        loaded: [...loaded.keys()],
        loading: [...pending.keys()].filter((id) => !loaded.has(id)),
      };
    },
    /** A map that was just built (its line in the AWS index, from GET /hoods/at). */
    add(entry) {
      if (!remote) return;
      const [c] = withUrls([entry], remote);
      added.push(c);
      if (cities) cities = mergeCities(cities, [c]);
    },
    /** Are the AWS-built maps switched on? */
    get remote() {
      return Boolean(remote);
    },
    get cities() {
      return cities;
    },
    get data() {
      return merged;
    },
    /** The city maps loaded so far: [{meta, data}] (search finds their names). */
    get maps() {
      return [...loaded.values()].map(({ meta, data }) => ({ meta, data }));
    },
    get coverage() {
      return coverage;
    },
  };
}

// ------------------------------------------------------- as a data source

const KEYS = { 3: 'hood-label', 2: 'hood-neighborhood', 1: 'hood-area' };

/** A source for the "?" comparison: what WNIT's own map says about a spot. */
export function createHoodMapSource(hoods) {
  return {
    id: 'hoodmap',
    async lookup(lat, lon) {
      const found = await hoods.lookup(lat, lon);
      if (!found) {
        const names = (hoods.cities || []).map((c) => c.name);
        const where = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] || 'a few cities';
        const note = names.length > 8
          ? "WNIT's own neighborhood map doesn't cover this spot yet."
          : `WNIT's own neighborhood map only covers ${where} so far.`;
        return emptyReport('hoodmap', { note });
      }
      const { city, hit } = found;
      const rows = [3, 2, 1]
        .filter((l) => hit[l])
        .map((l) => ({ key: KEYS[l], name: hit[l].properties.name, adminCode: false, weak: false, why: hit[l].properties.why }))
        .filter((row, i, all) => all.findIndex((r) => sameName(r.name, row.name)) === i);
      const finest = hit[3] || hit[2] || hit[1];
      return emptyReport('hoodmap', {
        neighborhoods: rows,
        settlement: { name: city.name, kind: 'city' },
        settlementStatus: 'in',
        region: city.region || null,
        country: city.country || null,
        countryCode: city.countryCode || null,
        outline: { name: finest.properties.name, geometry: finest.geometry, from: 'hoodmap' },
        hoodmap: { city: city.name, names: { 1: hit[1]?.properties.name, 2: hit[2]?.properties.name, 3: hit[3]?.properties.name }, shapes: hit },
      });
    },
  };
}

/**
 * The same report, told at one level of the map: the shape you can see at
 * this zoom is the answer, the bigger ones it sits in come after it, and its
 * outline is drawn. Smaller names stay in `hoodmap.smaller` for the "?" panel.
 */
export function atLevel(report, level) {
  const shapes = report?.hoodmap?.shapes;
  if (!shapes || !level) return report;
  const from = [level, level - 1, level - 2].find((l) => shapes[l]) ?? [3, 2, 1].find((l) => shapes[l]);
  if (!from) return report;
  const names = [];
  for (let l = from; l >= 1; l--) {
    const name = shapes[l]?.properties.name;
    if (name && !names.some((n) => sameName(n.name, name))) {
      names.push({ key: KEYS[l], name, adminCode: false, weak: false, why: shapes[l].properties.why });
    }
  }
  const smaller = [3, 2].filter((l) => l > from && shapes[l] && !names.some((n) => sameName(n.name, shapes[l].properties.name)))
    .map((l) => shapes[l].properties.name);
  const shape = shapes[from];
  return {
    ...report,
    neighborhoods: names,
    outline: { name: shape.properties.name, geometry: shape.geometry, from: 'hoodmap' },
    hoodmap: { ...report.hoodmap, level: from, smaller: [...new Set(smaller)] },
  };
}

// ------------------------------------------------------------- map layers

/** Asking for a new map: only this close in, and only where there are neighborhood names. */
export const ASK_ZOOM = 11;
const ASK_MIN_LABELS = 3;
// tests/e2e.mjs only: {pollMs, askWithoutLabels} (its basemap is blank, and it can't wait 15 s)
const TEST = globalThis.WNIT_HOODS_TEST || {};

/**
 * Draws the shapes on a MapLibre map and keeps them there across style
 * changes (dark mode). setMode() switches level; "off" restores the basemap.
 *
 * `requestMap(lat, lon)`, when the AWS side is deployed, asks GET /hoods/at
 * for a map of a place that has none. It's asked for the middle of the view,
 * one place at a time, and only where there are a few neighborhood names (no
 * maps of oceans or farmland); then polled until the map is ready. The names are
 * the ones the basemap shows, or, where it shows too few (a suburb's only show
 * from zoom 14), `namesAround(lat, lon)`: how many the map has around the middle
 * of the view (0 where it shouldn't look, src/app.js).
 */
export function createHoodLayers(map, hoods, { isDark = () => false, onUpdate = () => {}, requestMap = null, namesAround = null } = {}) {
  let mode = 'off';
  let styleReady = false;
  const originalFilters = new Map();
  const asked = new Map(); // map cell (0.1°) -> {status, cell}
  const counted = new Map(); // map cell -> Promise of namesAround() for the first place looked at in it
  let request = null; // the ask for the place in view, if any

  const ids = (l) => ({ fill: `hoods-fill-${l}`, line: `hoods-line-${l}`, label: `hoods-label-${l}` });

  const world = (l) => String(l.source).startsWith('world');
  function anchors(layers) {
    const at = (pred) => layers.find(pred)?.id;
    const lastRoad = layers.findLastIndex((l) => l['source-layer'] === 'transportation' && l.type === 'line');
    return {
      // the city's cut-out: right over the world map's tints (src/worldmap.js, its sources 'world' and
      // 'world-town-tiles'), under all of the basemap but the land
      mask: at((l) => !isGround(l) && !world(l)),
      // under water lines, buildings and roads: only land gets tinted
      // (not the world map's edges, under the cut-out)
      fill: at((l) => l['source-layer'] === 'waterway') || at((l) => l['source-layer'] === 'building') || at((l) => l.type === 'line' && !world(l)),
      // edges just above the roads, so an edge that follows a street stays visible
      line: layers[lastRoad + 1]?.id,
      // names just under the town and city names
      label: at((l) => l.type === 'symbol' && l['source-layer'] === 'place'),
    };
  }

  function install() {
    if (!hoods.data || !styleReady) return;
    const existing = map.getSource('hoods');
    if (existing) {
      // another city arrived: same layers, more shapes
      if (existing._wnitData !== hoods.data) {
        existing.setData(hoods.data);
        existing._wnitData = hoods.data;
        originalFilters.size && basemapLabels(mode !== 'off');
      }
      return;
    }
    const t = isDark() ? THEME.dark : THEME.light;
    const where = anchors(map.getStyle().layers);
    map.addSource('hoods', { type: 'geojson', data: hoods.data, attribution: 'Neighborhood shapes: WNIT' });
    map.getSource('hoods')._wnitData = hoods.data;
    const shape = (l) => ['all', ['==', ['get', 'level'], l], ['!=', ['geometry-type'], 'Point']];
    const point = (l) => ['all', ['==', ['get', 'level'], l], ['==', ['geometry-type'], 'Point']];
    const palette = ['match', ['%', ['get', 'color'], t.colors.length], ...t.colors.flatMap((c, i) => [i, c]), t.colors[0]];
    // The city cut out of the world map's county tints, in the land's own color: inside the
    // city, its neighborhoods are the only colors (the basemap's parks, water and streets are
    // drawn over it as usual). (No antialiasing: it would let the tint through along the seams.)
    const land = map.getStyle().layers.find((l) => l.type === 'background')?.paint?.['background-color'] ?? '#000000';
    map.addLayer(
      { id: 'hoods-mask', type: 'fill', source: 'hoods', filter: shape(1), paint: { 'fill-color': land, 'fill-opacity': cityFade(1), 'fill-antialias': false } },
      where.mask,
    );
    for (const l of LEVELS) {
      const id = ids(l);
      map.addLayer({ id: id.fill, type: 'fill', source: 'hoods', filter: shape(l), paint: { 'fill-color': palette, 'fill-opacity': cityFade(t.fill) } }, where.fill);
      map.addLayer(edgeLayer(t, { id: id.line, source: 'hoods', filter: shape(l), paint: { 'line-opacity': cityFade(1) } }), where.line);
      map.addLayer(
        {
          id: id.label,
          type: 'symbol',
          source: 'hoods',
          filter: point(l),
          layout: {
            'text-field': ['get', 'name'],
            'text-font': ['Noto Sans Bold'],
            'text-size': TEXT_SIZE[l],
            'text-transform': 'uppercase',
            'text-letter-spacing': 0.08,
            'text-max-width': 8,
            'text-padding': 3,
            'symbol-sort-key': ['get', 'rank'],
          },
          paint: { 'text-color': t.text, 'text-halo-color': t.halo, 'text-halo-width': 1.4, 'text-halo-blur': 0.5, 'text-opacity': cityFade(1) },
        },
        where.label,
      );
    }
    originalFilters.clear();
    apply();
  }

  /** Hide the basemap's own neighborhood labels where we draw ours (and only there, once the
   * city's map is in: further out its suburbs and villages keep their names). */
  function basemapLabels(hide) {
    for (const layer of map.getStyle().layers) {
      if (layer.type !== 'symbol' || layer['source-layer'] !== 'place') continue;
      if (!originalFilters.has(layer.id)) originalFilters.set(layer.id, layer.filter ?? null);
      const original = originalFilters.get(layer.id);
      const ours = ['all', ['match', ['get', 'class'], BASEMAP_HOOD_CLASSES, true, false], ['within', hoods.coverage]];
      const keep = ['any', ['<', ['zoom'], CITY_ZOOM[0]], ['!', ours]];
      map.setFilter(layer.id, hide ? (original ? ['all', original, keep] : keep) : original);
    }
  }

  function apply() {
    if (!map.getSource('hoods')) return;
    map.setLayoutProperty('hoods-mask', 'visibility', mode === 'off' ? 'none' : 'visible');
    // Nothing of a city's map below MIN_ZOOM, even once it's downloaded: zoomed out, its
    // areas are specks, and further out all of its names sit on one spot and the top one would
    // stand for the whole country (Austin's "Del Valle" over the US). The world map has the
    // city as one town there, and the names.
    map.setLayerZoomRange('hoods-mask', MIN_ZOOM, 24);
    const fixed = MODE_INFO[mode]?.level;
    for (const l of LEVELS) {
      const visible = mode === 'auto' || fixed === l;
      const [from, to] = mode === 'auto' ? AUTO_ZOOM[l] : [0, 24];
      for (const id of Object.values(ids(l))) {
        map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
        map.setLayerZoomRange(id, Math.max(from, MIN_ZOOM), to);
      }
    }
    basemapLabels(mode !== 'off');
  }

  map.on('style.load', () => {
    styleReady = true;
    originalFilters.clear();
    install();
  });

  /** Is the map on a city with a neighborhood map, zoomed in to `zoom` or more? */
  function onCity(zoom) {
    if (map.getZoom() < zoom) return false;
    const b = map.getBounds();
    return hoods.overlaps(b.getWest(), b.getSouth(), b.getEast(), b.getNorth());
  }
  /** Is the map showing a city with a neighborhood map, close enough to draw it? */
  const nearby = () => onCity(MIN_ZOOM);

  /** Download what's on screen the first time it's needed, then draw it. */
  async function ensure() {
    if (map.getZoom() < LOAD_ZOOM) {
      request = null;
      return;
    }
    await hoods.list(); // a few hundred bytes per city
    onUpdate();
    if (mode === 'off') return;
    if (onCity(LOAD_ZOOM)) {
      const b = map.getBounds();
      await hoods.loadIn(b.getWest(), b.getSouth(), b.getEast(), b.getNorth());
      install();
    }
    await maybeAsk();
    onUpdate();
  }
  map.on('moveend', () => ensure().catch((err) => console.warn('[hoods]', err.message)));
  // Cities that arrived later (the AWS list read again): draw them if they're in view.
  hoods.onChange?.(() => ensure().catch((err) => console.warn('[hoods]', err.message)));

  /** Neighborhood names the basemap is showing right now (outside our maps). */
  function basemapNames() {
    if (!styleReady) return 0;
    const layers = map.getStyle().layers.filter((l) => l.type === 'symbol' && l['source-layer'] === 'place').map((l) => l.id);
    const seen = new Set();
    for (const f of map.queryRenderedFeatures({ layers })) {
      if (ASK_CLASSES.includes(f.properties?.class)) seen.add(f.properties.name);
    }
    return seen.size;
  }

  /** Are there enough neighborhood names here to make a map of? On screen, else around the middle of the view. */
  async function namesHere(c, cell) {
    if (basemapNames() >= ASK_MIN_LABELS || TEST.askWithoutLabels) return true;
    if (!namesAround) return false;
    if (!counted.has(cell)) {
      const job = Promise.resolve(namesAround(c.lat, c.lng)).catch(() => 0);
      counted.set(cell, job);
    }
    return (await counted.get(cell)) >= ASK_MIN_LABELS;
  }

  async function maybeAsk() {
    const c = map.getCenter();
    const cell = `${Math.floor(c.lat * 10)}_${Math.floor(c.lng * 10)}`;
    if (!requestMap || !hoods.remote || map.getZoom() < ASK_ZOOM || hoods.covers(c.lat, c.lng)) {
      request = null;
      return;
    }
    if (asked.has(cell)) {
      request = asked.get(cell);
      return;
    }
    const busy = () => [...asked.values()].some((r) => r.status === 'asking' || r.status === 'queued' || r.status === 'building');
    if (busy() || !(await namesHere(c, cell))) {
      request = null;
      return;
    }
    // (the map may have moved on while the names were counted)
    const now = map.getCenter();
    if (`${Math.floor(now.lat * 10)}_${Math.floor(now.lng * 10)}` !== cell || map.getZoom() < ASK_ZOOM || asked.has(cell) || busy()) return;
    request = { status: 'asking', cell, tries: 0 };
    asked.set(cell, request);
    poll(request, c.lat, c.lng);
  }

  async function poll(r, lat, lon) {
    try {
      const res = await requestMap(lat, lon);
      r.status = res.status;
      if (res.status === 'ready' && res.city) {
        hoods.add(res.city);
        await ensure();
      } else if ((res.status === 'queued' || res.status === 'building') && r.tries++ < 60) {
        setTimeout(() => poll(r, lat, lon), TEST.pollMs || 15000);
      }
    } catch (err) {
      r.status = 'error';
      console.warn('[hoods] asking for a map:', err.message);
    }
    onUpdate();
  }

  return {
    get mode() {
      return mode;
    },
    /** The level on screen right now (null when off). */
    get level() {
      return mode === 'off' ? null : MODE_INFO[mode].level || levelForZoom(map.getZoom());
    },
    nearby,
    /** The ask for a new map of the place in view: {status: 'asking' | 'queued' | 'building' | 'ready' | 'none' | 'busy' | 'failed' | 'error'}, or null. */
    get request() {
      return request;
    },
    /** The city in the middle of the map, if it has a neighborhood map. */
    cityInView() {
      const c = map.getCenter();
      return hoods.cityAt(c.lat, c.lng);
    },
    async setMode(next) {
      mode = HOOD_MODES.includes(next) ? next : 'auto';
      await ensure();
      apply();
    },
  };
}

// --------------------------------------------------------------- switcher

const WORLD_BLURB = 'A faint color for each country, state, county and town';

const ICON = {
  layers: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 2.5 8 12 13l9.5-5L12 3Z"/><path d="m2.5 12.5 9.5 5 9.5-5"/><path d="m2.5 17 9.5 5 9.5-5"/></svg>',
  // sliders: settings
  settings: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>',
  collapse: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 15 6-6 6 6"/></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
};

/** Statuses of an ask for a new map (createHoodLayers' `request`) while it's being made. */
const MAKING = new Set(['queued', 'building']);
const NOTE_READY_MS = 5000;
const NOTE_FAILED_MS = 8000;

/**
 * Settings: a "Settings" pill in the corner that opens a small panel (open or
 * folded is remembered on the device).
 *
 * Its first section is the map's colors. Near a city with a map, that's the
 * neighborhood map and its levels. Everywhere else, with the world map (`world`,
 * src/worldmap.js), it's "Map colors" with just On and Off (the same setting:
 * Off turns off both). The page adds its own `sections` below (the ads switch).
 *
 * While a new city's map is being made, a note says so over the map, where it's
 * seen (bottom middle on computers, under the top bar on phones), then says
 * when the map is in.
 */
export function mountSwitcher(layers, { onChange = () => {}, storage = null, world = null, sections = [] } = {}) {
  const box = document.createElement('div');
  box.className = 'hoodbar';
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', 'Settings');

  const pill = document.createElement('button');
  pill.type = 'button';
  pill.className = 'hoodbar-pill';
  pill.innerHTML = ICON.settings;
  const pillText = document.createElement('span');
  pillText.textContent = 'Settings';
  pill.append(pillText);
  pill.setAttribute('aria-controls', 'hoodbar-panel');
  pill.setAttribute('aria-expanded', 'false');
  pill.title = 'Map colors and ads';

  const panel = document.createElement('div');
  panel.id = 'hoodbar-panel';
  panel.className = 'hoodbar-panel';
  const head = document.createElement('div');
  head.className = 'hoodbar-head';
  const heading = document.createElement('p');
  heading.className = 'hoodbar-heading';
  heading.textContent = 'Settings';
  const fold = document.createElement('button');
  fold.type = 'button';
  fold.className = 'hoodbar-fold';
  fold.innerHTML = ICON.collapse;
  fold.setAttribute('aria-label', 'Close settings');
  fold.title = 'Close';
  head.append(heading, fold);
  // the map's section: its name, the levels, and what's showing
  const mapSection = document.createElement('section');
  mapSection.className = 'hoodbar-section hoodbar-map';
  const title = document.createElement('p');
  title.className = 'hoodbar-title';
  const where = document.createElement('span');
  const titleText = document.createTextNode('Neighborhood map ');
  title.append(titleText, where);

  let folded = (() => {
    try {
      // (a new name: browsers that remembered "open" under the old one, from when the box
      // started open on computers, start folded once too)
      const saved = storage?.getItem('wnit.switcher');
      if (saved) return saved === 'folded';
    } catch {
      /* storage blocked */
    }
    return true; // the normal map comes first: options only when asked for
  })();
  const setFolded = (value, remember = true) => {
    folded = value;
    box.toggleAttribute('data-folded', folded);
    pill.setAttribute('aria-expanded', String(!folded));
    if (remember) {
      try {
        storage?.setItem('wnit.switcher', folded ? 'folded' : 'open');
      } catch {
        /* storage blocked: fine */
      }
    }
  };
  pill.addEventListener('click', () => setFolded(false));
  fold.addEventListener('click', () => {
    setFolded(true);
    pill.focus();
  });
  setFolded(folded, false);

  const row = document.createElement('div');
  row.className = 'hoodbar-modes';
  const status = document.createElement('p');
  status.className = 'hoodbar-status';
  const buttons = HOOD_MODES.map((m) => {
    const b = document.createElement('button');
    b.type = 'button';
    const long = document.createElement('span');
    long.className = 'long';
    long.textContent = MODE_INFO[m].label;
    const short = document.createElement('span');
    short.className = 'short';
    short.textContent = MODE_INFO[m].short;
    short.setAttribute('aria-hidden', 'true');
    b.append(long, short);
    b.title = MODE_INFO[m].blurb;
    b.dataset.mode = m;
    b.addEventListener('click', async () => {
      // "On" for the world map: already on at any level
      if (box.hasAttribute('data-world') && m === 'auto' && layers.mode !== 'off') return sync();
      try {
        await layers.setMode(m);
        onChange(m);
        sync();
      } catch {
        sync();
        status.textContent = "Couldn't load the neighborhood map. Check your connection and try again.";
      }
    });
    return b;
  });
  row.append(...buttons);
  mapSection.append(title, row, status);
  for (const section of sections) section.hidden = false;
  panel.append(head, mapSection, ...sections);
  box.append(pill, panel);

  // the note over the map while a new map is being made
  const note = document.createElement('div');
  note.className = 'map-note';
  note.setAttribute('role', 'status');
  note.hidden = true;
  const noteText = document.createElement('p');
  const noteClose = document.createElement('button');
  noteClose.type = 'button';
  noteClose.className = 'map-note-close';
  noteClose.innerHTML = ICON.close;
  noteClose.setAttribute('aria-label', 'Hide this note');
  note.append(noteText, noteClose);
  document.body.append(box, note);
  let watching = null; // the ask the note is about
  let noteTimer = null;
  const dismissed = new WeakSet();
  function showNote(kind, line = '', more = '', ms = 0) {
    clearTimeout(noteTimer);
    note.hidden = !kind;
    note.dataset.kind = kind || '';
    noteText.textContent = line;
    if (more) noteText.append(Object.assign(document.createElement('small'), { textContent: more }));
    if (ms) noteTimer = setTimeout(() => showNote(null), ms);
  }
  noteClose.addEventListener('click', () => {
    if (watching) dismissed.add(watching);
    showNote(null);
  });
  /** Being made -> "Making a neighborhood map…"; done -> ready (or why not) for a few seconds. */
  function syncNote(city) {
    const r = layers.request;
    if (watching && !MAKING.has(watching.status)) {
      const done = watching;
      watching = null;
      if (done.status === 'ready') showNote('ready', city ? `The neighborhood map of ${city.name} is in.` : 'The neighborhood map is in.', '', NOTE_READY_MS);
      else if (ASKING[done.status]) showNote('failed', ASKING[done.status], '', NOTE_FAILED_MS);
      else showNote(null);
      return;
    }
    if (r && MAKING.has(r.status) && !city) {
      if (watching !== r) {
        watching = r;
        if (!dismissed.has(r)) showNote('making', 'Making a neighborhood map of this area…', 'Usually a minute or two.');
      }
    } else if (watching) {
      // moved on before it was done: it keeps going, the note goes
      watching = null;
      showNote(null);
    }
  }

  const LEVEL_MODE = { 1: 'areas', 2: 'neighborhoods', 3: 'labels' };
  const ASKING = {
    asking: 'Making a neighborhood map of this area. Usually a minute or two.',
    queued: 'Making a neighborhood map of this area. Usually a minute or two.',
    building: 'Making a neighborhood map of this area. Almost there…',
    busy: 'Too many new maps today. Try again tomorrow.',
    failed: "Couldn't make a map of this area.",
    error: "Couldn't ask for a map of this area. Check your connection.",
  };
  function sync() {
    const asking = ASKING[layers.request?.status] || '';
    const hoodsHere = layers.nearby() || Boolean(asking);
    const worldOnly = !hoodsHere && Boolean(world?.available);
    // (no colors to set here: no city map, no world map)
    mapSection.hidden = !hoodsHere && !worldOnly;
    box.toggleAttribute('data-asking', Boolean(asking));
    box.toggleAttribute('data-world', worldOnly);
    titleText.textContent = worldOnly ? 'Map colors ' : 'Neighborhood map ';
    for (const b of buttons) {
      const m = b.dataset.mode;
      b.hidden = worldOnly && m !== 'auto' && m !== 'off';
      const on = worldOnly && m === 'auto';
      b.querySelector('.long').textContent = on ? 'On' : MODE_INFO[m].label;
      b.querySelector('.short').textContent = on ? 'On' : MODE_INFO[m].short;
      b.title = on ? WORLD_BLURB : MODE_INFO[m].blurb;
      b.setAttribute('aria-pressed', String(worldOnly && m === 'auto' ? layers.mode !== 'off' : m === layers.mode));
    }
    if (worldOnly) {
      const place = world.nameInView?.();
      where.textContent = place ? `· ${place.name}` : '';
      syncNote(null);
      status.textContent = layers.mode === 'off' ? MODE_INFO.off.blurb : `${WORLD_BLURB}.`;
      return;
    }
    const city = layers.cityInView();
    where.textContent = city ? `· ${city.name}` : asking ? '· new' : '';
    syncNote(city);
    const l = layers.level;
    if (asking && !layers.cityInView()) status.textContent = asking;
    else if (!l) status.textContent = MODE_INFO.off.blurb;
    else {
      const info = MODE_INFO[LEVEL_MODE[l]];
      const count = city?.counts?.[l] ? ` (${city.counts[l]} in ${city.name})` : '';
      status.textContent = layers.mode === 'auto' ? `At this zoom: ${info.label.toLowerCase()}${count}. ${info.blurb}.` : `${info.blurb}${count}.`;
    }
  }
  sync();
  return {
    sync,
    element: box,
    get folded() {
      return folded;
    },
  };
}
