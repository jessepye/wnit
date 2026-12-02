// Downloads everything scripts/hoodmap/build.py needs for one city into a
// folder. Polite and one-off: ~520 map tiles from OpenFreeMap (the same tiles
// the site draws), one Nominatim lookup and one Wikidata query.
//
//   node scripts/hoodmap/fetch.mjs <out dir>
//
// Writes:
//   limits.json    the city limits (Nominatim, OpenStreetMap boundary)
//   labels.json    neighborhood labels (map tiles, zoom 14, "place" layer)
//   lines.json     roads, rail and rivers (zoom 13, "transportation" + "waterway")
//   streams.json   creeks (zoom 13, "waterway")
//   water.json     lakes and rivers as areas (zoom 13, "water")
//   wikidata.json  every Wikidata item in the box with an English Wikipedia article
//
// Data © OpenStreetMap contributors (ODbL); Wikidata is CC0.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lonLatOf, readLayer, tileOf } from '../../src/labels.js';

const CITY = {
  name: 'Austin',
  center: { lat: 30.2672, lon: -97.7431 },
  box: { w: -97.94, s: 30.1, e: -97.56, n: 30.52 },
};
const UA = { 'User-Agent': 'wnit-hoodmap/0.1 (neighborhood map build; https://github.com/jessepye/wnit)' };
const ROADS = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'rail']);

const out = process.argv[2];
if (!out) {
  console.error('usage: node scripts/hoodmap/fetch.mjs <out dir>');
  process.exit(1);
}
mkdirSync(out, { recursive: true });
const save = (name, data) => {
  writeFileSync(join(out, name), JSON.stringify(data));
  console.log(`wrote ${name}`);
};
const fc = (features) => ({ type: 'FeatureCollection', features });

async function getJson(url, init) {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${res.status} from ${url}`);
  return res.json();
}

// --------------------------------------------------------------- geometry

/** Decodes a line or polygon feature's drawing commands into tile-space paths. */
function paths(f) {
  const out = [];
  let x = 0;
  let y = 0;
  let path = null;
  const g = f.geometry;
  const zz = (n) => (n % 2 ? -(n + 1) / 2 : n / 2);
  for (let i = 0; i < g.length; ) {
    const cmd = g[i] & 7;
    const count = g[i++] >> 3;
    if (cmd === 7) {
      if (path) path.push(path[0]);
      continue;
    }
    for (let c = 0; c < count; c++) {
      x += zz(g[i++]);
      y += zz(g[i++]);
      if (cmd === 1) out.push((path = [[x, y]]));
      else path.push([x, y]);
    }
  }
  return out;
}

const signedArea = (ring) => ring.reduce((a, [x1, y1], i) => {
  const [x2, y2] = ring[(i + 1) % ring.length];
  return a + x1 * y2 - x2 * y1;
}, 0);

/** GeoJSON geometry for a decoded feature of a tile. */
function toGeometry(f, extent, { x, y, z }) {
  const ll = (path) => path.map(([px, py]) => lonLatOf(x + px / extent, y + py / extent, z).map((n) => +n.toFixed(6)));
  const ps = paths(f).filter((p) => p.length > 1);
  if (f.type === 2) return ps.length === 1 ? { type: 'LineString', coordinates: ll(ps[0]) } : { type: 'MultiLineString', coordinates: ps.map(ll) };
  // polygons: a ring with positive area (y down) starts a new polygon, negative ones are its holes
  const polys = [];
  for (const ring of ps) {
    if (ring.length < 4) continue;
    if (signedArea(ring) > 0 || !polys.length) polys.push([ll(ring)]);
    else polys.at(-1).push(ll(ring));
  }
  return { type: 'MultiPolygon', coordinates: polys };
}

// ------------------------------------------------------------------ tiles

async function eachTile(z, layers, onLayer) {
  const { tiles } = await getJson('https://tiles.openfreemap.org/planet');
  const a = tileOf(CITY.box.n, CITY.box.w, z);
  const b = tileOf(CITY.box.s, CITY.box.e, z);
  const jobs = [];
  for (let x = Math.floor(a.x); x <= Math.floor(b.x); x++) for (let y = Math.floor(a.y); y <= Math.floor(b.y); y++) jobs.push({ x, y, z });
  let bytes = 0;
  const worker = async () => {
    for (let t = jobs.shift(); t; t = jobs.shift()) {
      const res = await fetch(tiles[0].replace('{z}', z).replace('{x}', t.x).replace('{y}', t.y), { headers: UA });
      if (!res.ok) throw new Error(`tile ${z}/${t.x}/${t.y}: ${res.status}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      bytes += buf.length;
      for (const name of layers) {
        const layer = readLayer(buf, name);
        if (layer) onLayer(name, layer, t);
      }
    }
  };
  const n = jobs.length;
  await Promise.all([worker(), worker(), worker(), worker()]);
  console.log(`read ${n} zoom-${z} tiles (${(bytes / 1e6).toFixed(1)} MB)`);
}

// ------------------------------------------------------------------- main

// 1. City limits: Nominatim's reverse lookup at city zoom returns the boundary.
const q = new URLSearchParams({ format: 'jsonv2', lat: CITY.center.lat, lon: CITY.center.lon, zoom: 10, polygon_geojson: 1, polygon_threshold: 0.0003 });
const city = await getJson(`https://nominatim.openstreetmap.org/reverse?${q}`, { headers: UA });
save('limits.json', { type: 'Feature', properties: { name: city.name }, geometry: city.geojson });

// 2. Neighborhood labels (zoom 14 is the only zoom that has them all).
const labels = new Map();
await eachTile(14, ['place'], (_, layer, t) => {
  for (const f of layer.features) {
    const p = f.properties;
    if (f.type !== 1 || !['neighbourhood', 'suburb', 'quarter'].includes(p.class)) continue;
    const [px, py] = f.points[0];
    const [lon, lat] = lonLatOf(t.x + px / layer.extent, t.y + py / layer.extent, t.z);
    const name = p['name:en'] || p.name_en || p.name;
    const key = `${name}|${lon.toFixed(4)}|${lat.toFixed(4)}`;
    labels.set(key, { type: 'Feature', properties: { name, cls: p.class, rank: p.rank }, geometry: { type: 'Point', coordinates: [+lon.toFixed(6), +lat.toFixed(6)] } });
  }
});
save('labels.json', fc([...labels.values()]));

// 3. Streets, rail, rivers, creeks and water areas (zoom 13 has every street).
const lines = [];
const streams = [];
const water = [];
await eachTile(13, ['transportation', 'waterway', 'water'], (name, layer, t) => {
  for (const f of layer.features) {
    const p = f.properties;
    if (p.brunnel === 'tunnel') continue;
    if (name === 'transportation' && f.type === 2 && ROADS.has(p.class)) {
      lines.push({ type: 'Feature', properties: { cls: p.class }, geometry: toGeometry(f, layer.extent, t) });
    } else if (name === 'waterway' && f.type === 2 && p.class === 'river') {
      lines.push({ type: 'Feature', properties: { cls: 'river' }, geometry: toGeometry(f, layer.extent, t) });
    } else if (name === 'waterway' && f.type === 2 && (p.class === 'stream' || p.class === 'canal')) {
      streams.push({ type: 'Feature', properties: { cls: p.class, name: p.name || '' }, geometry: toGeometry(f, layer.extent, t) });
    } else if (name === 'water' && f.type === 3 && ['lake', 'river', 'ocean'].includes(p.class)) {
      water.push({ type: 'Feature', properties: { cls: p.class }, geometry: toGeometry(f, layer.extent, t) });
    }
  }
});
save('lines.json', fc(lines));
save('streams.json', fc(streams));
save('water.json', fc(water));

// 4. Wikidata: which places have an English Wikipedia article (and of what kind).
const { w, s, e, n } = CITY.box;
const sparql = `SELECT ?item ?itemLabel ?article ?lat ?lon ?links (GROUP_CONCAT(DISTINCT ?classLabel; separator="|") AS ?classes) WHERE {
  SERVICE wikibase:box { ?item wdt:P625 ?loc .
    bd:serviceParam wikibase:cornerWest "Point(${w} ${n})"^^geo:wktLiteral .
    bd:serviceParam wikibase:cornerEast "Point(${e} ${s})"^^geo:wktLiteral . }
  ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
  ?item wikibase:sitelinks ?links .
  BIND(geof:latitude(?loc) AS ?lat) BIND(geof:longitude(?loc) AS ?lon)
  OPTIONAL { ?item wdt:P31 ?class . ?class rdfs:label ?classLabel . FILTER(LANG(?classLabel) = "en") }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
} GROUP BY ?item ?itemLabel ?article ?lat ?lon ?links`;
const wd = await getJson(`https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`, {
  headers: { ...UA, Accept: 'application/sparql-results+json' },
});
save(
  'wikidata.json',
  wd.results.bindings.map((b) => ({
    id: b.item.value.split('/').pop(),
    name: b.itemLabel.value,
    wikipedia: b.article.value,
    lat: +b.lat.value,
    lon: +b.lon.value,
    links: +b.links.value,
    classes: (b.classes?.value || '').split('|').filter(Boolean),
  })),
);
