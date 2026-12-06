// The basemap. Both themes start from OpenFreeMap's Positron style (same
// layers, so everything we add sits in the same place) and recolor it as it
// loads, with palettes modeled on Google Maps' day and night colors. These
// are the conventions people navigate by:
//
//   - streets are LIGHTER than the land, so they read as lit lines
//     (white on light gray by day, blue-gray on dark blue-gray at night)
//   - highways are warm (yellow by day, tan at night)
//   - water is blue, parks are green
//   - every label passes the WCAG contrast bar (tests/mapstyle.test.mjs)
//
// Applied with MapLibre's setStyle(url, { transformStyle }).

export const STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';

/** Light mode. Names say what each color paints. */
export const DAY = {
  land: '#eef0f2',
  residential: '#eceef1',
  park: '#c6e7cc',
  wood: '#d3eacf',
  ice: '#ffffff',
  water: '#9ecdf3',
  building: '#e3e6ea',
  buildingEdge: '#d5d9de',
  airport: '#e3e6ea',
  runway: '#ffffff',
  path: '#dadde2',
  street: '#ffffff',
  mainRoad: '#ffffff',
  majorSubtle: '#d0d4da', // main roads when zoomed far out
  casing: '#d0d4da',
  highway: '#fde293',
  highwayTunnel: '#fdeec4',
  highwaySubtle: '#eebd5f',
  highwayCasing: '#eebd5f',
  rail: '#c5c9cf',
  boundary: '#9aa0a6',
  roadText: '#5f6368',
  waterText: '#1e4e82',
  placeText: '#202124',
  minorPlaceText: '#5f6368', // hamlets and the basemap's own neighborhood names
  regionText: '#5f6368',
  countryText: '#3c4043',
  halo: '#ffffff',
};

/** Dark mode. */
export const NIGHT = {
  land: '#242f3e',
  residential: '#273343',
  park: '#263c3f',
  wood: '#25393b',
  ice: '#2e3b4c',
  water: '#17263c',
  building: '#2c3747',
  buildingEdge: '#344152',
  airport: '#2b3646',
  runway: '#3e4a5b',
  path: '#3f4959',
  street: '#3a4352',
  mainRoad: '#4b5669',
  majorSubtle: '#4b5669',
  casing: '#1d2531',
  highway: '#746855',
  highwayTunnel: '#5a5246',
  highwaySubtle: '#746855',
  highwayCasing: '#1c2430',
  rail: '#3f4959',
  boundary: '#5f6c82',
  roadText: '#9ca5b3',
  waterText: '#7d93b5',
  placeText: '#d59563', // towns and cities: warm
  minorPlaceText: '#aab3c1',
  regionText: '#9ca5b3',
  countryText: '#c3cad5',
  halo: '#1b2330',
};

// Positron's layers, one by one (ids as of 2026).
const byId = (P) => ({
  background: { 'background-color': P.land },
  park: { 'fill-color': P.park },
  water: { 'fill-color': P.water },
  landcover_ice_shelf: { 'fill-color': P.ice },
  landcover_glacier: { 'fill-color': P.ice },
  landuse_residential: { 'fill-color': P.residential },
  landcover_wood: { 'fill-color': P.wood },
  waterway: { 'line-color': P.water },
  building: { 'fill-color': P.building, 'fill-outline-color': P.buildingEdge },
  tunnel_motorway_casing: { 'line-color': P.highwayCasing },
  tunnel_motorway_inner: { 'line-color': P.highwayTunnel },
  'aeroway-taxiway': { 'line-color': P.runway },
  'aeroway-runway-casing': { 'line-color': P.airport },
  'aeroway-area': { 'fill-color': P.airport },
  'aeroway-runway': { 'line-color': P.runway },
  road_area_pier: { 'fill-color': P.land },
  road_pier: { 'line-color': P.land },
  highway_path: { 'line-color': P.path },
  highway_minor: { 'line-color': P.street },
  highway_major_casing: { 'line-color': P.casing },
  highway_major_inner: { 'line-color': P.mainRoad },
  highway_major_subtle: { 'line-color': P.majorSubtle },
  highway_motorway_casing: { 'line-color': P.highwayCasing },
  highway_motorway_inner: { 'line-color': P.highway },
  highway_motorway_subtle: { 'line-color': P.highwaySubtle },
  highway_motorway_bridge_casing: { 'line-color': P.highwayCasing },
  highway_motorway_bridge_inner: { 'line-color': P.highway },
});

/** Paint changes for one layer: by id, else by what the layer draws (so new layers still get recolored). */
function paintFor(layer, P, known) {
  if (known[layer.id]) return known[layer.id];
  const id = layer.id;
  const src = layer['source-layer'] || '';
  switch (layer.type) {
    case 'background':
      return { 'background-color': P.land };
    case 'fill': {
      const fill = { water: P.water, park: P.park, landcover: P.wood, landuse: P.residential, building: P.building, aeroway: P.airport }[src];
      return { 'fill-color': fill || P.land, ...(src === 'building' ? { 'fill-outline-color': P.buildingEdge } : {}) };
    }
    case 'line': {
      if (src === 'waterway') return { 'line-color': P.water };
      if (src === 'boundary') return { 'line-color': P.boundary };
      if (src === 'aeroway') return { 'line-color': P.runway };
      if (/casing/.test(id)) return { 'line-color': /motorway/.test(id) ? P.highwayCasing : P.casing };
      if (/rail/.test(id)) return { 'line-color': /dash/.test(id) ? P.land : P.rail };
      if (/motorway/.test(id)) return { 'line-color': /tunnel/.test(id) ? P.highwayTunnel : P.highway };
      if (/path/.test(id)) return { 'line-color': P.path };
      if (/pier/.test(id)) return { 'line-color': P.land };
      if (/minor|service|track/.test(id)) return { 'line-color': P.street };
      return { 'line-color': P.mainRoad };
    }
    case 'symbol': {
      const layout = layer.layout || {};
      // No text, or a road shield (dark text on a light sign): leave it.
      if (!layout['text-field'] || (layout['icon-image'] && /shield/.test(id))) return {};
      let text = P.minorPlaceText;
      if (src === 'transportation_name') text = P.roadText;
      else if (src === 'water_name' || src === 'waterway') text = P.waterText;
      else if (src === 'aerodrome_label') text = P.placeText;
      else if (src === 'place') {
        if (/country/.test(id)) text = P.countryText;
        else if (/state/.test(id)) text = P.regionText;
        else if (/city|town|village/.test(id)) text = P.placeText;
      }
      return { 'text-color': text, 'text-halo-color': P.halo, 'text-halo-width': Math.max(1, layer.paint?.['text-halo-width'] ?? 1) };
    }
    default:
      return {};
  }
}

/**
 * State and province lines at every zoom, like Google Maps. Positron draws admin
 * levels 3-6 only from zoom 8 (dashed), but the tiles carry level 4 (US states,
 * Canadian provinces, Mexican states…) from zoom 3. States get a thin solid line
 * of their own; counties and the like keep Positron's dashed one from zoom 8.
 * Returns a new style (the input is not modified); unchanged if Positron changes.
 */
export function withStateLines(style) {
  const at = style.layers.findIndex((l) => l.id === 'boundary_3');
  if (at < 0) return style;
  const lower = style.layers[at];
  const level4 = ['==', ['get', 'admin_level'], 4];
  const states = {
    id: 'boundary_state',
    type: 'line',
    source: lower.source,
    'source-layer': 'boundary',
    minzoom: 3,
    filter: ['all', level4, ['!=', ['get', 'maritime'], 1], ['!=', ['get', 'disputed'], 1], ['!', ['has', 'claimed_by']]],
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: {
      'line-color': lower.paint?.['line-color'] ?? '#b3b3b3',
      'line-width': ['interpolate', ['linear'], ['zoom'], 3, 0.6, 6, 1, 10, 1.5, 14, 2.2],
      'line-opacity': ['interpolate', ['linear'], ['zoom'], 3, 0.6, 6, 1],
    },
  };
  const rest = { ...lower, filter: ['all', lower.filter, ['!', level4]] };
  return { ...style, layers: [...style.layers.slice(0, at), states, rest, ...style.layers.slice(at + 1)] };
}

/** The land's own layers: the background and the faint shade of built-up areas (Positron's landuse_residential). */
export const isGround = (layer) => layer.type === 'background' || (layer.type === 'fill' && layer['source-layer'] === 'landuse');

/**
 * The built-up areas' shade right on the land, under the parks and water rather than over them,
 * so WNIT's colors can go between it and the rest (src/worldmap.js, src/hoodmap.js). Over the
 * colors, at 60%, it washed them out wherever people live, and suburbs looked half-colored.
 * Returns a new style (the input is not modified).
 */
export function withGroundFirst(style) {
  const ground = style.layers.filter(isGround);
  return { ...style, layers: [...ground, ...style.layers.filter((l) => !isGround(l))] };
}

/** A copy of a Positron-like style, recolored with a palette (the input is not modified). */
export function recolor(style, palette) {
  const next = structuredClone(withGroundFirst(withStateLines(style)));
  const known = byId(palette);
  for (const layer of next.layers) {
    const change = paintFor(layer, palette, known);
    if (Object.keys(change).length) layer.paint = { ...(layer.paint || {}), ...change };
  }
  return next;
}

export const dayStyle = (style) => recolor(style, DAY);
export const nightStyle = (style) => recolor(style, NIGHT);
