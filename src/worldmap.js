// The world map: faint tints for every country, state or province, county or
// district, and town, so the land is colored everywhere, not only in cities with a
// neighborhood map. Water stays the basemap's plain blue. It works like a city's
// neighborhood map one level up: colored shapes for the level that suits the zoom,
// each named on the map in the same capitals as a city's neighborhoods.
//
// It's one file of map tiles (PMTiles, of which the map reads only the few tiles
// on screen) built from geoBoundaries, OpenStreetMap's town limits (by way of
// Overture Maps) and the IHO sea areas by scripts/worldmap/ and served next to the
// city maps on CloudFront:
//
//   countries   zoomed far out (below zoom 4)
//   regions     states, provinces, oblasts… (zooms 4 to 6), named from zoom 3
//   districts   counties, districts, départements… from zoom 7 on, named from 7
//   towns       cities, towns and villages, over their county from zoom 9 on, so a
//               suburb (Leander, Cedar Park) has its own color, not its county's.
//               Not named: the basemap's town names are on them already.
//   seas        not drawn: the named seas, to name the water a pin lands in
//
// The names come from one point per shape ('region-labels', 'district-labels').
// They're drawn under the basemap's town names, so a town wins a tight spot, and
// the basemap's own state names are hidden while ours show. Countries keep the
// basemap's names.
//
// Inside a city with a neighborhood map, that map is the only one from zoom 10.5
// (it fades in over 10-10.5, src/hoodmap.js CITY_ZOOM): it cuts the city out of these
// tints ('hoods-mask') and the names here leave it out. Further out the city is one
// of the towns, among its suburbs. Around the city, the counties and towns stay.
//
// The same file answers "where is this?" without asking anyone (createWorldLookup):
// the shapes under the pin name its town, county, state and country, or its sea,
// and they outline a town, county or state on the map.
//
// Same palette as the city maps (src/hoodmap.js), a little fainter, and the same thin
// dark edges around every shape, so a suburb or a county reads like a neighborhood. Each shape
// has a color slot no neighbor shares (a town's isn't its county's either). The
// tints sit right on the land, under the basemap's water, parks and woods (a
// state's shape can reach into a lake or the sea, and those keep their own
// colors), the city cut-outs and the city maps. A town is drawn in its tint
// already mixed with the land's color, so it covers its county's tint rather than
// mixing with it, and a town inside another's limits covers that one.
//
// The switcher's "Off" turns it off too (src/hoodmap.js shows "Map colors" with
// just On and Off where there's no city map in view).
import { CITY_ZOOM, THEME, edgeLayer } from './hoodmap.js';
import { isGround } from './mapstyle.js';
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
/** The towns' own source: the same file, read to its last zoom (SOURCE stops where the rest do). */
const TOWN_SOURCE = 'world-town-tiles';
export const WORLD_LAYERS = [
  'world-countries',
  'world-regions',
  'world-districts',
  'world-towns',
  'world-country-edges',
  'world-region-edges',
  'world-district-edges',
  'world-town-edges',
  'world-district-labels',
  'world-region-labels',
];
const TINTS = ['world-countries', 'world-regions', 'world-districts', 'world-towns'];
/** Each tint's edges: drawn like a city map's (src/hoodmap.js edgeLayer), and showing when their tint does. */
const EDGES = {
  'world-countries': 'world-country-edges',
  'world-regions': 'world-region-edges',
  'world-districts': 'world-district-edges',
  'world-towns': 'world-town-edges',
};
const OPACITY = { symbol: 'text-opacity', line: 'line-opacity' };
const NAME_LAYERS = ['world-district-labels', 'world-region-labels'];
/** How strong the tints are: a little fainter than the city maps. */
export const WORLD_FILL = { light: { land: 0.14 }, dark: { land: 0.1 } };
/** Countries until zoom 3, states and provinces from 4 (fading over the zoom between). */
const SWAP = [3, 4];
/** States until zoom 6, counties and districts from 7. */
const DOWN = [6, 7];
/** Towns over their counties from zoom 9 (fading in over 9-9.6): zoomed out, most are a few pixels. */
export const TOWNS = [9, 9.6];
/** State names fade in over 3.3-3.7 and out over 6.6-7, then county names fade in over 7-7.3:
 * one level's names at a time, like a city map's. (The tiles carry state names to zoom 6,
 * county names from 7.) */
const REGION_NAMES = [3.3, 3.7, 6.6, 7];
const DISTRICT_NAMES = [7, 7.3];
const ZOOM = ['interpolate', ['linear'], ['zoom']];
/** Name sizes: states a little bigger than counties; counties like a city map's biggest areas. */
const REGION_SIZE = [...ZOOM, 3, 10, 5, 12, 7, 13];
const DISTRICT_SIZE = [...ZOOM, 7, 9.5, 10, 11, 12, 12.5];
/** Each level's names: when they show, their size and letter spacing, and the space kept clear around them. */
export const NAMES = {
  region: { minzoom: REGION_NAMES[0], maxzoom: REGION_NAMES[3], size: REGION_SIZE, spacing: 0.12, padding: 8 },
  district: { minzoom: DISTRICT_NAMES[0], size: DISTRICT_SIZE, spacing: 0.08, padding: 6 },
};
/** How far a name moves off its point to get out of a town's way, in ems (as text-radial-offset). */
const NUDGE = 1.2;
/** The ways a name can move off its point, as MapLibre's anchors: 'top' puts the name's top edge
 * under the point (the name below it), 'left' its left edge (the name east of it). */
const MOVES = { top: [0, NUDGE], bottom: [0, -NUDGE], left: [NUDGE, 0], right: [-NUDGE, 0] };
/** Where a name may go, in the order tried (text-variable-anchor-offset: anchor, [x, y] in ems, ...). */
export const spots = (moves = []) => ['center', [0, 0], ...moves.flatMap((m) => [m, MOVES[m]])];
export const ON_POINT = spots();
export const UP_DOWN = spots(['top', 'bottom']);
export const ANY_WAY = spots(['top', 'bottom', 'left', 'right']);
/** Roughly how wide a capital is, in ems, before letter spacing (Noto Sans Bold, rounded up). */
const CAPITAL = 0.6;
/** The zooms each layer's tiles carry (scripts/worldmap/build.py). */
const ZOOMS = { countries: [0, 3], regions: [3, 8], districts: [6, 8], towns: [9, 10], seas: [0, 8] };
/** The last zoom of every layer but the towns: past it the map stretches these tiles, as the
 * file's deeper tiles (from 9) hold only towns, and read from there the counties would vanish. */
export const SHAPES_MAXZOOM = Math.max(...Object.entries(ZOOMS).filter(([k]) => k !== 'towns').map(([, z]) => z[1]));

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

/** fill-opacity for each tint, line-opacity for its edges and text-opacity for each level's names:
 * which level shows at which zoom. */
export function opacities(t) {
  const [a, b, c, d] = REGION_NAMES;
  const tints = (land) => ({
    'world-countries': [...ZOOM, SWAP[0], land, SWAP[1], 0],
    'world-regions': [...ZOOM, SWAP[0], 0, SWAP[1], land, DOWN[0], land, DOWN[1], 0],
    'world-districts': [...ZOOM, DOWN[0], 0, DOWN[1], land],
    'world-towns': [...ZOOM, TOWNS[0], 0, TOWNS[1], 1],
  });
  // the edges fade in and out with their tints, all the way in (their color has its own alpha)
  const edges = Object.entries(tints(1)).map(([id, o]) => [EDGES[id], o]);
  return {
    ...tints(t.land),
    ...Object.fromEntries(edges),
    'world-region-labels': [...ZOOM, a, 0, b, 1, c, 1, d, 0],
    'world-district-labels': [...ZOOM, DISTRICT_NAMES[0], 0, DISTRICT_NAMES[1], 1],
  };
}

/**
 * A level's names (states' or counties'), styled like a city map's (src/hoodmap.js): bold
 * capitals in the same colors. Bigger places get theirs first where two don't fit.
 */
export function nameLayer(id, sourceLayer, { minzoom, maxzoom, size, spacing, padding }, t) {
  return {
    id,
    type: 'symbol',
    source: SOURCE,
    'source-layer': sourceLayer,
    minzoom,
    ...(maxzoom ? { maxzoom } : {}),
    layout: {
      'text-field': ['get', 'name'],
      'text-font': ['Noto Sans Bold'],
      'text-size': size,
      'text-transform': 'uppercase',
      'text-letter-spacing': spacing,
      'text-max-width': 8,
      'text-padding': padding,
      'symbol-sort-key': ['-', ['to-number', ['get', 'area']]],
      'text-variable-anchor-offset': nameMoves(size, spacing, minzoom, maxzoom),
    },
    paint: { 'text-color': t.text, 'text-halo-color': t.halo, 'text-halo-width': 1.4, 'text-halo-blur': 0.5 },
  };
}

/** A color ('#rgb', '#rrggbb' or 'rgb(r, g, b)') as [r, g, b], or null. */
export function parseColor(c) {
  const s = String(c ?? '').trim();
  let m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m) return [...m[1]].map((h) => parseInt(h + h, 16));
  m = /^#([0-9a-f]{6})$/i.exec(s);
  if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
  m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(s);
  return m ? m.slice(1, 4).map(Number) : null;
}

/** `tint` laid over `ground` at `opacity`, as one solid color ('#rrggbb'); the tint itself if `ground` can't be read. */
export function mixColors(ground, tint, opacity) {
  const a = parseColor(ground);
  const b = parseColor(tint);
  if (!a || !b) return tint;
  return `#${a.map((v, i) => Math.round(v + (b[i] - v) * opacity).toString(16).padStart(2, '0')).join('')}`;
}

/** A zoom-interpolated size ([...ZOOM, z, size, ...]), or a plain number, at one zoom. */
export function sizeAt(size, z) {
  if (typeof size === 'number') return size;
  const stops = size.slice(ZOOM.length);
  if (z <= stops[0]) return stops[1];
  for (let i = 2; i < stops.length; i += 2) {
    if (z <= stops[i]) return stops[i - 1] + ((stops[i + 1] - stops[i - 1]) * (z - stops[i - 2])) / (stops[i] - stops[i - 2]);
  }
  return stops.at(-1);
}

/**
 * Where each name may go, by zoom: a town sitting on a name's point moves it just below or above
 * the point, or beside it, but only as far as the name stays inside its own state or county.
 * Moved too far, "LOUISIANA" lands on East Texas and "SCHLEICHER COUNTY" on Menard County,
 * where they read as the neighbor's names (and MapLibre tries a name's last spot first, so a
 * move made for a moment while zooming stays). Where it can't move, it waits for the next zoom.
 *
 * Each name's point carries the room around it (scripts/worldmap/build.py, in pixels at zoom 8):
 * `room`, the radius of the biggest circle around the point inside the shape, and `east` and
 * `west`, how far the shape goes beside the point in a band as tall as that radius. With the
 * name's size guessed from its letters, a move beside the point is allowed at a zoom when the
 * whole moved name stays in the circle or along the band; a move below or above, when the moved
 * name, top to bottom, stays within the circle's radius (its width counts no more than on the
 * point: a name can be wider than a small county). MapLibre works this out once per tile zoom,
 * so a step per whole zoom, each with the smaller room and the bigger size of its zoom band.
 * An older file without the room: just below or above, never beside.
 */
export function nameMoves(size, spacing, minzoom, maxzoom = 15) {
  const char = CAPITAL + spacing;
  const perLine = Math.floor(8 / char); // ('text-max-width': 8 ems)
  const letters = ['length', ['get', 'name']];
  const width = ['*', ['min', letters, perLine], char];
  const height = ['*', ['ceil', ['/', letters, perLine]], 1.2];
  // how far the moved name reaches from the point, in ems: below (or above) it, its bottom
  // (top) edge; beside it, its far corner
  const upDown = ['+', NUDGE, height];
  const beside = ['sqrt', ['+', ['^', ['+', NUDGE, width], 2], ['^', ['/', height, 2], 2]]];
  // every set of moves, by number: 1 below and above, 2 beside to the east, 4 to the west
  const sets = Array.from({ length: 8 }, (_, i) =>
    spots([...(i & 1 ? ['top', 'bottom'] : []), ...(i & 2 ? ['left'] : []), ...(i & 4 ? ['right'] : [])]));
  const at = (z) => {
    const ems = (key) => ['/', ['*', ['to-number', ['get', key]], 2 ** (z - 8)], sizeAt(size, z + 1)];
    const room = ems('room');
    // beside the point: in the circle, or along the band (the name no taller than the band)
    const side = (key) => ['any', ['>=', room, beside], ['all', ['>=', room, height], ['>=', ems(key), ['+', NUDGE, width]]]];
    const set = ['+', ['case', ['>=', room, upDown], 1, 0], ['case', side('east'), 2, 0], ['case', side('west'), 4, 0]];
    return ['case',
      ['!', ['has', 'room']], ['literal', UP_DOWN],
      ['match', set, ...sets.flatMap((s, i) => [i, ['literal', s]]), ['literal', ON_POINT]]];
  };
  const first = Math.floor(minzoom);
  const steps = [at(first)];
  for (let z = first + 1; z < maxzoom; z++) steps.push(z, at(z));
  return ['step', ['zoom'], ...steps];
}

/** The name the tint under a point stands for at a zoom: a country far out, then a state, a county, a town. */
export function pickName(features, zoom) {
  const of = (layer) => features.find((f) => f.layer?.id === layer)?.properties;
  const order =
    zoom < (SWAP[0] + SWAP[1]) / 2
      ? ['world-countries', 'world-regions']
      : zoom < (DOWN[0] + DOWN[1]) / 2
        ? ['world-regions', 'world-countries', 'world-districts']
        : zoom < (TOWNS[0] + TOWNS[1]) / 2
          ? ['world-districts', 'world-regions']
          : ['world-towns', 'world-districts', 'world-regions'];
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
/** The world map file, opened once per address: {pm, archive, header, layers}. Rejects when it isn't there (yet). */
export function openWorld(url) {
  if (!opened.has(url)) {
    const job = loadPmtiles().then(async (pm) => {
      const archive = new pm.PMTiles(url);
      const header = await archive.getHeader();
      // which layers it has (an older file has no state names: the basemap's stay then)
      const meta = await Promise.resolve(archive.getMetadata?.()).catch(() => null);
      return { pm, archive, header, layers: new Set((meta?.vector_layers || []).map((l) => l.id)) };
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
  let coverage = null; // where the city maps are (src/hoodmap.js): no names of ours there
  let fileLayers = new Set();

  const start = url
    ? openWorld(url)
        .then(({ pm, archive, layers }) => {
          fileLayers = layers || new Set();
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
    // right on the land (and its built-up areas' shade): under the basemap's water, parks and
    // woods, a city's cut-out ('hoods-mask', src/hoodmap.js) and everything else
    const land = layers.findIndex((l) => l.type === 'background');
    const before = layers.find((l) => l.id === 'hoods-mask')?.id || layers.find((l) => !isGround(l))?.id;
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
    map.addSource(SOURCE, { type: 'vector', url: `pmtiles://${url}`, maxzoom: SHAPES_MAXZOOM });
    const tints = [
      fill('world-countries', 'countries', { maxzoom: SWAP[1] }),
      fill('world-regions', 'regions', { minzoom: SWAP[0], maxzoom: DOWN[1] }),
      fill('world-districts', 'districts', { minzoom: DOWN[0] }),
    ];
    if (fileLayers.has('towns')) {
      // solid: each tint as it looks on the land, so a town covers its county's tint, and the
      // smaller of two overlapping towns (drawn last) covers the bigger one
      const ground = layers[land]?.paint?.['background-color'];
      const solid = t.colors.map((c) => mixColors(ground, c, WORLD_FILL[theme()].land));
      const towns = ['match', ['%', ['get', 'color'], solid.length], ...solid.flatMap((c, i) => [i, c]), solid[0]];
      map.addSource(TOWN_SOURCE, { type: 'vector', url: `pmtiles://${url}`, minzoom: ZOOMS.towns[0] });
      tints.push({ ...fill('world-towns', 'towns', { minzoom: TOWNS[0] }), source: TOWN_SOURCE, paint: { 'fill-color': towns } });
    }
    for (const tint of tints) map.addLayer(tint, before);
    // the edges over all of the tints (a county's line shows through the towns on it), and like
    // them under the basemap's water and a city's cut-out: inside a city, its own edges are the ones
    for (const { id, type, paint, ...shapes } of tints) map.addLayer(edgeLayer(t, { ...shapes, id: EDGES[id] }), before);
    // names under the city maps' names and the basemap's town names, so those win a tight spot;
    // states' over counties' (placed first while both show)
    const names = layers.find((l) => l.id.startsWith('hoods-label-'))?.id
      || layers.find((l) => l.type === 'symbol' && l['source-layer'] === 'place')?.id;
    map.addLayer(nameLayer('world-district-labels', 'district-labels', NAMES.district, t), names);
    map.addLayer(nameLayer('world-region-labels', 'region-labels', NAMES.region, t), names);
    apply();
    applyCoverage();
  }

  /** The basemap's state names: hidden while ours show (the file has them), back when ours are off. */
  function basemapStates() {
    const ours = visible && map.getLayer('world-region-labels') && fileLayers.has('region-labels');
    for (const l of map.getStyle().layers) {
      if (l.type === 'symbol' && l['source-layer'] === 'place' && /state/.test(l.id)) {
        map.setLayoutProperty(l.id, 'visibility', ours ? 'none' : 'visible');
      }
    }
  }

  function apply() {
    if (!map.getSource(SOURCE)) return;
    const o = opacities(WORLD_FILL[theme()]);
    for (const id of WORLD_LAYERS) {
      const layer = map.getLayer(id);
      if (!layer) continue;
      map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
      if (o[id] !== undefined) map.setPaintProperty(id, OPACITY[layer.type] || 'fill-opacity', o[id]);
    }
    basemapStates();
  }

  /** Our names stay out of the cities with a neighborhood map from the zoom it comes in at: theirs
   * are the names there. */
  function applyCoverage() {
    if (!map.getSource(SOURCE)) return;
    const outside = coverage?.coordinates?.length ? ['any', ['<', ['zoom'], CITY_ZOOM[0]], ['!', ['within', coverage]]] : null;
    for (const id of NAME_LAYERS) if (map.getLayer(id)) map.setFilter(id, outside);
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
    /** Where the city maps are (a MultiPolygon, src/hoodmap.js `coverage`): our names leave those parts out. */
    setCoverage(geometry) {
      if (coverage === (geometry || null)) return;
      coverage = geometry || null;
      applyCoverage();
    },
    /** Is this point, on screen, in one of the towns the map tints? */
    townAt(lat, lon) {
      if (!ready || !visible || !map.getLayer('world-towns')) return false;
      const p = map.project([lon, lat]);
      return map.queryRenderedFeatures([p.x, p.y], { layers: ['world-towns'] }).length > 0;
    },
    /** The country, state, county or town in the middle of the map, as tinted at this zoom: {name, country}, or null. */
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
  /** The shape of a layer under a point (at the deepest zoom it has), and the others in that tile.
   * (Of two towns there, the one drawn last, on top: the smaller.) */
  const under = async (layer, lat, lon, z) => {
    const t = tileOf(lat, lon, z);
    const x = Math.floor(t.x);
    const y = Math.floor(t.y);
    const all = await shapes(layer, z, x, y);
    const at = (sh) => [(t.x - x) * sh.extent, (t.y - y) * sh.extent];
    const hits = all.filter((sh) => inRings(sh.rings, ...at(sh)));
    return { hit: (layer === 'towns' ? hits.at(-1) : hits[0]) || null, all, at };
  };
  const deepest = async (layer) => Math.min(ZOOMS[layer][1], (await open(url)).header.maxZoom);

  return {
    /**
     * {town, district, region, country, iso, land, sea, coast}: names (or null), the
     * country's ISO 3166 alpha-3 code, whether the point is on land, the sea it's in,
     * and, over water, the state or province on the nearest coast in view ({region, country}).
     * `town` is the town whose limits the point is in, where the file has them
     * ({name, en: its English name if that's another}); a town without limits isn't there.
     */
    async at(lat, lon) {
      const z = await deepest('districts');
      const [d, r, s, tw] = await Promise.all([
        ...['districts', 'regions', 'seas'].map((l) => under(l, lat, lon, z)),
        deepest('towns').then((zt) => under('towns', lat, lon, zt)),
      ]);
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
        town: tw.hit?.props.name ? { name: tw.hit.props.name, en: tw.hit.props.en || null } : null,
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
     * The outline of the town ('towns'), county ('districts') or state ('regions') a point
     * is in: {name, en, geometry (MultiPolygon), edges (MultiLineString), from: 'world'}, or null.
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
        en: hit.props.en || null,
        geometry: { type: 'MultiPolygon', coordinates: polygons },
        edges: { type: 'MultiLineString', coordinates: lines },
        from: 'world',
      };
    },
  };
}
