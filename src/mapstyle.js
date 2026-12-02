// The basemap. Both themes use OpenFreeMap's Positron style (same layers, so
// everything we add sits in the same place). In dark mode it is recolored
// with a "night" palette modeled on Google Maps' night mode, because what
// makes a dark map readable is the same everywhere:
//
//   - land is a dark blue-gray, not black, so there is room for darker water
//     and lighter streets
//   - streets are LIGHTER than the land (they read as lit lines), highways warm
//   - water is a distinct navy, parks a dark teal-green
//   - every label is light, on a halo darker than the land
//
// nightStyle() is applied with MapLibre's setStyle(url, { transformStyle }).

export const STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';

/** Night colors. Names are what they paint, not where they came from. */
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
  casing: '#1d2531',
  highway: '#746855',
  highwayTunnel: '#5a5246',
  highwayCasing: '#1c2430',
  rail: '#3f4959',
  boundary: '#5f6c82',
  roadText: '#9ca5b3',
  waterText: '#7d93b5',
  placeText: '#d59563', // towns and cities: warm, like Google's localities
  minorPlaceText: '#aab3c1', // hamlets and the basemap's own neighborhood names
  regionText: '#9ca5b3',
  countryText: '#c3cad5',
  halo: '#1b2330',
};

const N = NIGHT;

// Positron's layers, one by one (ids as of 2026).
const BY_ID = {
  background: { 'background-color': N.land },
  park: { 'fill-color': N.park },
  water: { 'fill-color': N.water },
  landcover_ice_shelf: { 'fill-color': N.ice },
  landcover_glacier: { 'fill-color': N.ice },
  landuse_residential: { 'fill-color': N.residential },
  landcover_wood: { 'fill-color': N.wood },
  waterway: { 'line-color': N.water },
  building: { 'fill-color': N.building, 'fill-outline-color': N.buildingEdge },
  tunnel_motorway_casing: { 'line-color': N.highwayCasing },
  tunnel_motorway_inner: { 'line-color': N.highwayTunnel },
  'aeroway-taxiway': { 'line-color': N.runway },
  'aeroway-runway-casing': { 'line-color': N.airport },
  'aeroway-area': { 'fill-color': N.airport },
  'aeroway-runway': { 'line-color': N.runway },
  road_area_pier: { 'fill-color': N.land },
  road_pier: { 'line-color': N.land },
  highway_path: { 'line-color': N.path },
  highway_minor: { 'line-color': N.street },
  highway_major_casing: { 'line-color': N.casing },
  highway_major_inner: { 'line-color': N.mainRoad },
  highway_major_subtle: { 'line-color': N.mainRoad },
  highway_motorway_casing: { 'line-color': N.highwayCasing },
  highway_motorway_inner: { 'line-color': N.highway },
  highway_motorway_subtle: { 'line-color': N.highway },
  highway_motorway_bridge_casing: { 'line-color': N.highwayCasing },
  highway_motorway_bridge_inner: { 'line-color': N.highway },
};

/** Paint changes for one layer: by id, else by what the layer draws (so new layers don't stay light). */
function nightPaint(layer) {
  if (BY_ID[layer.id]) return BY_ID[layer.id];
  const id = layer.id;
  const src = layer['source-layer'] || '';
  switch (layer.type) {
    case 'background':
      return { 'background-color': N.land };
    case 'fill': {
      const fill = { water: N.water, park: N.park, landcover: N.wood, landuse: N.residential, building: N.building, aeroway: N.airport }[src];
      return { 'fill-color': fill || N.land, ...(src === 'building' ? { 'fill-outline-color': N.buildingEdge } : {}) };
    }
    case 'line': {
      if (src === 'waterway') return { 'line-color': N.water };
      if (src === 'boundary') return { 'line-color': N.boundary };
      if (src === 'aeroway') return { 'line-color': N.runway };
      if (/casing/.test(id)) return { 'line-color': /motorway/.test(id) ? N.highwayCasing : N.casing };
      if (/rail/.test(id)) return { 'line-color': /dash/.test(id) ? N.land : N.rail };
      if (/motorway/.test(id)) return { 'line-color': /tunnel/.test(id) ? N.highwayTunnel : N.highway };
      if (/path/.test(id)) return { 'line-color': N.path };
      if (/minor|service|track|pier/.test(id)) return { 'line-color': /pier/.test(id) ? N.land : N.street };
      return { 'line-color': N.mainRoad };
    }
    case 'symbol': {
      const paint = layer.paint || {};
      const layout = layer.layout || {};
      if (!layout['text-field']) return {};
      let text = N.minorPlaceText;
      if (src === 'transportation_name') text = N.roadText;
      else if (src === 'water_name' || src === 'waterway') text = N.waterText;
      else if (src === 'aerodrome_label') text = N.placeText;
      else if (src === 'place') {
        if (/country/.test(id)) text = N.countryText;
        else if (/state/.test(id)) text = N.regionText;
        else if (/city|town|village/.test(id)) text = N.placeText;
      }
      // Shields draw their text on a light sign: leave those dark.
      if (layout['icon-image'] && /shield/.test(id)) return {};
      return { 'text-color': text, 'text-halo-color': N.halo, 'text-halo-width': Math.max(1, paint['text-halo-width'] ?? 1) };
    }
    default:
      return {};
  }
}

/** A night version of a Positron-like style (the input is not modified). */
export function nightStyle(style) {
  const next = structuredClone(style);
  for (const layer of next.layers) {
    const change = nightPaint(layer);
    if (Object.keys(change).length) layer.paint = { ...(layer.paint || {}), ...change };
  }
  return next;
}
