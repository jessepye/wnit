// The neighborhood names printed on the basemap.
//
// They are OpenStreetMap place points (place=neighbourhood / quarter / suburb)
// shipped inside OpenFreeMap's vector tiles, the same tiles the map draws, so
// reading them usually costs nothing extra (the browser already has them
// cached). We decode just the "place" layer and pick the label nearest the pin.
// Bigger areas count as a little closer, so a suburb label 140 m away
// ("Third Ward") beats a small neighbourhood label 570 m away.
import { distanceKm, looksLikeAdminCode, sameName } from './hood.js';
import { defaultLanguages } from './nominatim.js';

export const LABEL_ZOOM = 14; // the only zoom whose tiles carry neighbourhood-level labels
/** Cities, towns and villages: every one of them is in the zoom 9 tiles (hamlets only from 11, read at 14). */
export const TOWN_ZOOM = 9;
const WEIGHT = { neighbourhood: 1, quarter: 0.8, suburb: 0.6 };
const MAX_KM = { neighbourhood: 1.5, quarter: 2, suburb: 3 };
const EDGE_KM = 1; // also read the neighboring tile when the pin is this close to an edge

// --------------------------------------------------------------- tile math

/** Fractional tile coordinates of a point (Web Mercator). */
export function tileOf(lat, lon, z) {
  const n = 2 ** z;
  const r = (lat * Math.PI) / 180;
  return { x: ((lon + 180) / 360) * n, y: ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n };
}

/** [lon, lat] of fractional tile coordinates. */
export function lonLatOf(tx, ty, z) {
  const n = 2 ** z;
  return [(tx / n) * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) * 180) / Math.PI];
}

/** The tiles to read for a pin: its own, plus neighbors when it sits near an edge. */
export function tilesFor(lat, lon, z = LABEL_ZOOM, edgeKm = EDGE_KM) {
  const n = 2 ** z;
  const { x, y } = tileOf(lat, lon, z);
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  const tileKm = (40075 * Math.cos((lat * Math.PI) / 180)) / n;
  const dxs = [0];
  const dys = [0];
  if ((x - tx) * tileKm < edgeKm) dxs.push(-1);
  if ((tx + 1 - x) * tileKm < edgeKm) dxs.push(1);
  if ((y - ty) * tileKm < edgeKm) dys.push(-1);
  if ((ty + 1 - y) * tileKm < edgeKm) dys.push(1);
  return dxs
    .flatMap((dx) => dys.map((dy) => ({ z, x: (tx + dx + n) % n, y: ty + dy })))
    .filter((t) => t.y >= 0 && t.y < n);
}

// ------------------------------------------------- minimal vector tile reader

/**
 * Reads one layer of a Mapbox Vector Tile (protobuf): its features' type,
 * properties and point geometry. Just enough for labels. Lines and polygons
 * keep their raw drawing commands in `geometry` (ringsOf below decodes a
 * polygon's; scripts/hoodmap/fetch.py has a Python twin of this reader).
 * Spec: https://github.com/mapbox/vector-tile-spec
 */
export function readLayer(bytes, wanted) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const utf8 = new TextDecoder();
  let pos = 0;

  const varint = () => {
    let value = 0;
    let mul = 1;
    let b;
    do {
      b = buf[pos++];
      value += (b & 0x7f) * mul;
      mul *= 128;
    } while (b & 0x80);
    return value;
  };
  const zigzag = (n) => (n % 2 ? -(n + 1) / 2 : n / 2);
  const string = () => {
    const len = varint();
    const s = utf8.decode(buf.subarray(pos, pos + len));
    pos += len;
    return s;
  };
  const skip = (wire) => {
    if (wire === 0) varint();
    else if (wire === 1) pos += 8;
    else if (wire === 2) pos += varint();
    else if (wire === 5) pos += 4;
    else throw new Error(`Unsupported protobuf wire type ${wire}`);
  };
  const fields = (end, onField) => {
    while (pos < end) {
      const key = varint();
      if (!onField(Math.floor(key / 8), key & 7)) skip(key & 7);
    }
  };

  const value = (end) => {
    let v = null;
    fields(end, (field, wire) => {
      if (field === 1 && wire === 2) v = string();
      else if (field === 2 && wire === 5) (v = view.getFloat32(pos, true)), (pos += 4);
      else if (field === 3 && wire === 1) (v = view.getFloat64(pos, true)), (pos += 8);
      else if ((field === 4 || field === 5) && wire === 0) v = varint();
      else if (field === 6 && wire === 0) v = zigzag(varint());
      else if (field === 7 && wire === 0) v = varint() === 1;
      else return false;
      return true;
    });
    return v;
  };

  const feature = (end, layer) => {
    const geometry = [];
    const f = { type: 0, properties: {}, points: [], geometry };
    fields(end, (field, wire) => {
      if (field === 2 && wire === 2) {
        const stop = varint() + pos;
        while (pos < stop) {
          const k = varint();
          const v = varint();
          f.properties[layer.keys[k]] = layer.values[v];
        }
      } else if (field === 3 && wire === 0) f.type = varint();
      else if (field === 4 && wire === 2) {
        const stop = varint() + pos;
        while (pos < stop) geometry.push(varint());
      } else return false;
      return true;
    });
    if (f.type === 1) {
      // POINT / MULTIPOINT: MoveTo(count) followed by count zigzag (dx, dy) pairs
      let x = 0;
      let y = 0;
      for (let i = 0; i < geometry.length; ) {
        const cmd = geometry[i++];
        if ((cmd & 7) !== 1) break;
        for (let c = cmd >> 3; c > 0; c--) {
          x += zigzag(geometry[i++]);
          y += zigzag(geometry[i++]);
          f.points.push([x, y]);
        }
      }
    }
    return f;
  };

  const layer = (end) => {
    const l = { name: '', extent: 4096, keys: [], values: [], features: [] };
    const ranges = [];
    fields(end, (field, wire) => {
      if (field === 1 && wire === 2) l.name = string();
      else if (field === 2 && wire === 2) {
        const len = varint();
        ranges.push([pos, pos + len]);
        pos += len;
      } else if (field === 3 && wire === 2) l.keys.push(string());
      else if (field === 4 && wire === 2) l.values.push(value(varint() + pos));
      else if (field === 5 && wire === 0) l.extent = varint();
      else return false;
      return true;
    });
    if (l.name === wanted) {
      for (const [start, stop] of ranges) {
        pos = start;
        l.features.push(feature(stop, l));
      }
    }
    pos = end;
    return l;
  };

  while (pos < buf.length) {
    const key = varint();
    if (Math.floor(key / 8) === 3 && (key & 7) === 2) {
      const end = varint() + pos;
      const l = layer(end);
      if (l.name === wanted) return l;
    } else skip(key & 7);
  }
  return null;
}

// ------------------------------------------------- shapes in tile coordinates

const unzigzag = (n) => (n % 2 ? -(n + 1) / 2 : n / 2);

/** A polygon feature's rings ([[x, y], ...], not repeating the first point), from its drawing commands. */
export function ringsOf(geometry) {
  const rings = [];
  let ring = null;
  let x = 0;
  let y = 0;
  for (let i = 0; i < geometry.length; ) {
    const cmd = geometry[i++];
    const id = cmd & 7;
    if (id === 7) {
      // ClosePath
      if (ring?.length > 2) rings.push(ring);
      ring = null;
      continue;
    }
    for (let c = cmd >> 3; c > 0; c--) {
      x += unzigzag(geometry[i++]);
      y += unzigzag(geometry[i++]);
      if (id === 1) ring = [[x, y]];
      else ring?.push([x, y]);
    }
  }
  return rings;
}

/** Twice the ring's area, by the surveyor's formula: positive for an outer ring in tile coordinates (y down). */
export function ringArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  return a;
}

/** Rings grouped into polygons: [[outer, ...holes], ...] (the vector tile spec's rule: each outer ring starts one). */
export function polygonsOf(rings) {
  const polygons = [];
  for (const r of rings) {
    const a = ringArea(r);
    if (a > 0) polygons.push([r]);
    else if (a < 0 && polygons.length) polygons.at(-1).push(r);
  }
  return polygons;
}

/** Is the point inside the rings (holes and all)? */
export function inRings(rings, x, y) {
  let inside = false;
  for (const r of rings) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [xi, yi] = r[i];
      const [xj, yj] = r[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** How far the point is from the rings' nearest edge, in tile units. */
export function distanceToRings(rings, x, y) {
  let best = Infinity;
  for (const r of rings) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [ax, ay] = r[j];
      const [bx, by] = r[i];
      const dx = bx - ax;
      const dy = by - ay;
      const t = dx || dy ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))) : 0;
      best = Math.min(best, Math.hypot(x - (ax + t * dx), y - (ay + t * dy)));
    }
  }
  return best;
}

/** A ring cut to the tile's square (0..extent): map tiles carry a margin beyond it. */
export function clipRing(ring, extent) {
  let pts = ring;
  for (const [axis, limit, below] of [[0, 0, false], [0, extent, true], [1, 0, false], [1, extent, true]]) {
    const inside = (p) => (below ? p[axis] <= limit : p[axis] >= limit);
    const cross = (a, b) => {
      const t = (limit - a[axis]) / (b[axis] - a[axis]);
      const q = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
      q[axis] = limit;
      return q;
    };
    const next = [];
    for (let i = 0; i < pts.length; i++) {
      const cur = pts[i];
      const prev = pts[(i + pts.length - 1) % pts.length];
      if (inside(cur)) {
        if (!inside(prev)) next.push(cross(prev, cur));
        next.push(cur);
      } else if (inside(prev)) next.push(cross(prev, cur));
    }
    pts = next;
    if (pts.length < 3) return [];
  }
  return pts;
}

/**
 * The lines of a ring cut to the tile's square, leaving out the stretches along the tile's
 * own edges (where the shape goes on into the next tile): [[[x, y], ...], ...].
 */
export function ringLines(ring, extent) {
  const along = (a, b) =>
    (a[0] === b[0] && (a[0] === 0 || a[0] === extent)) || (a[1] === b[1] && (a[1] === 0 || a[1] === extent));
  const n = ring.length;
  const start = ring.findIndex((p, i) => along(ring[(i + n - 1) % n], p)); // a line can't start mid-way
  const lines = [];
  let line = null;
  for (let k = 0; k < n; k++) {
    const i = (Math.max(start, 0) + k) % n;
    const a = ring[i];
    const b = ring[(i + 1) % n];
    if (along(a, b)) {
      line = null;
      continue;
    }
    if (!line) lines.push((line = [a]));
    line.push(b);
  }
  return lines;
}

/** Place points of a decoded tile as {cls, props, lon, lat}. */
export function placesInTile(bytes, { x, y, z }) {
  const layer = readLayer(bytes, 'place');
  if (!layer) return [];
  return layer.features
    .filter((f) => f.type === 1 && f.points.length)
    .map((f) => {
      const [px, py] = f.points[0];
      const [lon, lat] = lonLatOf(x + px / layer.extent, y + py / layer.extent, z);
      return { cls: f.properties.class, props: f.properties, lon, lat };
    });
}

// ------------------------------------------------------------ picking names

/** The label text in the viewer's language when the map has it. */
export function labelName(props, lang = 'en') {
  return (
    props[`name:${lang}`] ||
    (lang === 'en' && (props['name:en'] || props.name_en)) ||
    props.name ||
    props['name:latin'] ||
    null
  );
}

/** Neighborhood-level labels near a point, best first. */
export function rankLabels(places, lat, lon, lang = 'en') {
  const seen = new Set();
  return places
    .filter((p) => WEIGHT[p.cls] !== undefined)
    .map((p) => ({ name: labelName(p.props, lang), cls: p.cls, km: distanceKm(lat, lon, p.lat, p.lon) }))
    .filter((p) => p.name && p.km <= MAX_KM[p.cls] && !looksLikeAdminCode(p.name))
    .map((p) => ({ ...p, score: p.km * WEIGHT[p.cls] }))
    .sort((a, b) => a.score - b.score)
    .filter((p) => {
      const key = p.name.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** The label to name the spot by, plus the nearest larger area (a suburb) around it. */
export function pickLabels(ranked = []) {
  const primary = ranked[0] || null;
  if (!primary) return { primary: null, broader: [] };
  const around = primary.cls === 'suburb' ? null : ranked.find((p) => p.cls === 'suburb' && !sameName(p.name, primary.name));
  return { primary, broader: around ? [around] : [] };
}

// ------------------------------------------------------------ towns around

/** Within this distance of where the map marks a town, you're in it (towns are bigger than that, mostly). */
export const IN_KM = { city: 5, town: 2.5, village: 1.5, hamlet: 0.8 };
/** Beyond IN_KM but within this, you may or may not be: worth asking OpenStreetMap, which knows the limits. */
export const UNSURE_KM = { city: 12, town: 4, village: 2.25, hamlet: 0.8 };
/** "near <town>" up to this far. */
export const NEAR_KM = 30;

/** Cities, towns, villages and hamlets near a point, nearest first ({name, cls, km}). */
export function rankTowns(places, lat, lon, lang = 'en') {
  const seen = new Set();
  return places
    .filter((p) => IN_KM[p.cls] !== undefined)
    .map((p) => ({ name: labelName(p.props, lang), cls: p.cls, km: distanceKm(lat, lon, p.lat, p.lon) }))
    .filter((p) => p.name && p.km <= NEAR_KM)
    .sort((a, b) => a.km - b.km)
    .filter((p) => {
      const key = `${p.cls}:${p.name.toLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/**
 * Is the pin in a town, from where the map marks them? {status: 'in', town} close to
 * one; 'near' with the nearest town when every one is well away; 'none' when none is
 * within NEAR_KM; 'unsure' in between (the edge of a town: only its limits can tell).
 */
export function settle(towns = []) {
  const inside = towns
    .filter((t) => t.km <= IN_KM[t.cls])
    .sort((a, b) => a.km / IN_KM[a.cls] - b.km / IN_KM[b.cls])[0];
  if (inside) return { status: 'in', town: inside };
  if (towns.some((t) => t.km <= UNSURE_KM[t.cls])) return { status: 'unsure', town: null };
  const near = towns.find((t) => t.cls !== 'hamlet');
  return near ? { status: 'near', town: near } : { status: 'none', town: null };
}

// ------------------------------------------------------------------ source

export function createLabelSource({
  tilejsonUrl = 'https://tiles.openfreemap.org/planet',
  fetchImpl = (...a) => globalThis.fetch(...a),
  languages = defaultLanguages,
} = {}) {
  let template = null;
  const tiles = new Map();

  const tileUrl = async (t) => {
    template ||= fetchImpl(tilejsonUrl)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`TileJSON HTTP ${r.status}`))))
      .then((tj) => tj.tiles[0])
      .catch((err) => {
        template = null;
        throw err;
      });
    return (await template).replace('{z}', t.z).replace('{x}', t.x).replace('{y}', t.y);
  };

  const places = (t) => {
    const key = `${t.z}/${t.x}/${t.y}`;
    if (!tiles.has(key)) {
      const job = (async () => {
        const res = await fetchImpl(await tileUrl(t));
        if (res.status === 204 || res.status === 404) return []; // empty tile (open sea)
        if (!res.ok) throw new Error(`tile HTTP ${res.status}`);
        let bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
          // still gzipped (served without Content-Encoding): unzip it here
          bytes = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
        }
        return placesInTile(bytes, t);
      })();
      tiles.set(key, job);
      job.catch(() => tiles.delete(key));
      if (tiles.size > 40) tiles.delete(tiles.keys().next().value);
    }
    return tiles.get(key);
  };

  const lang = () => languages().split(',')[0].slice(0, 2).toLowerCase();
  return {
    id: 'labels',
    /** Neighborhood-level labels near the point, best first ({name, cls, km, score}). */
    async nearby(lat, lon) {
      const found = await Promise.all(tilesFor(lat, lon).map(places));
      return rankLabels(found.flat(), lat, lon, lang());
    },
    /**
     * How many neighborhood names the map has around a point: in the zoom 14 tile under it
     * and the eight around that (about 6 km across in Texas). The map only shows a suburb's
     * names from zoom 14, so this is how a zoomed-out view knows they're there.
     */
    async around(lat, lon) {
      const n = 2 ** LABEL_ZOOM;
      const { x, y } = tileOf(lat, lon, LABEL_ZOOM);
      const tiles = [];
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const ty = Math.floor(y) + dy;
          if (ty >= 0 && ty < n) tiles.push({ z: LABEL_ZOOM, x: (Math.floor(x) + dx + n) % n, y: ty });
        }
      }
      const found = (await Promise.all(tiles.map(places))).flat();
      return new Set(found.filter((p) => WEIGHT[p.cls] !== undefined).map((p) => labelName(p.props, lang()))).size;
    },
    /**
     * Cities, towns and villages within NEAR_KM (the zoom 9 tiles around the pin: small
     * out in the country), and hamlets right by the pin (the zoom 14 tiles nearby() reads).
     */
    async towns(lat, lon) {
      const tiles = [...tilesFor(lat, lon, TOWN_ZOOM, NEAR_KM / 2), ...tilesFor(lat, lon)];
      const found = await Promise.all(tiles.map(places));
      return rankTowns(found.flat(), lat, lon, lang());
    },
  };
}
