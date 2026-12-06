// Search as you type (src/app.js puts it under the search box).
//
// Two kinds of suggestions, the fast one first:
//
//  - WNIT's own index of places, searched in the browser: every country, state and county
//    (the world map's shapes), GeoNames' towns of 1,000 people or more, and the neighborhoods
//    of every city map. scripts/search/build.mjs cuts it into small files by the first letters
//    of each name ("au", "aus", ...) on CloudFront next to the city maps. The first time a pair
//    of letters is typed, one small file comes; from then on each key is a lookup in memory.
//    The city maps already on the page are searched too, so a new city's names show at once.
//  - Photon (komoot's search over OpenStreetMap, made for search as you type): addresses,
//    streets and places of every kind. Asked straight from the browser a moment after typing
//    stops, favoring what's on screen; its answers join below the instant ones.
//
// Pressing Enter with nothing suggested still asks Nominatim, as before.
//
// This file is shared with the index build (scripts/search/build.mjs), so both cut names
// the same way: normalize(), fileFor() and cityMapEntries().

// ------------------------------------------------------------------ names

const FOLD = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ı: 'i', ħ: 'h' };

/** A name as search compares it: lowercase, no accents, no punctuation, single spaces ("São Paulo" -> "sao paulo"). */
export function normalize(s) {
  return String(s ?? '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[ßæœøłđðþıħ]/g, (c) => FOLD[c])
    .replace(/['’`´]/g, '') // O'Hare -> ohare
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** The file a prefix's names are in: letters and digits as they are, a space as "-", anything else as "_" and its code. */
export function fileFor(key) {
  return [...key].map((c) => (/[a-z0-9]/.test(c) ? c : c === ' ' ? '-' : `_${c.codePointAt(0).toString(16)}`)).join('');
}

// Other ways to write the start of a name ("St. Louis", "Saint Louis"): each finds the place.
const VARIANTS = [
  ['st ', 'saint '],
  ['ste ', 'sainte '],
  ['mt ', 'mount '],
  ['ft ', 'fort '],
];

/** The keys a name is found by: its own, and its "St."/"Saint" twin. */
export function keysFor(name, { city = '' } = {}) {
  const key = normalize(name);
  const keys = [key];
  for (const [a, b] of VARIANTS) {
    if (key.startsWith(a)) keys.push(b + key.slice(a.length));
    else if (key.startsWith(b)) keys.push(a + key.slice(b.length));
  }
  // Also by the word people start with: "Le Marais" by "marais", "Las Vegas" by "vegas", and on
  // a city's map, "Berlin-Mitte" by "mitte".
  const first = key.split(' ', 1)[0];
  const rest = key.slice(first.length + 1);
  if (rest.length >= 3 && (ARTICLES.has(first) || (city && first === normalize(city)))) keys.push(rest);
  return keys;
}

const ARTICLES = new Set(['the', 'le', 'la', 'les', 'el', 'los', 'las', 'il', 'lo', 'gli', 'der', 'die', 'das', 'het', 'de']);

// ------------------------------------------------------------ entries

// An index entry, as stored (compact, for small files):
//   [name, where, kind, lon, lat, score, bbox or 0, key?]
// kind: country | state | county | city | town | hood. score: how well known, 0-100.
// key: what it's found by, when that isn't normalize(name); "=nyc" matches only exactly.
export const KINDS = ['country', 'state', 'county', 'city', 'town', 'hood'];

const HOOD_SCORE = { 1: 50, 2: 52, 3: 36 };

/** The names on a city map (its label points), as index entries: each name once, its biggest shape. */
export function cityMapEntries(data, meta = {}) {
  const props = data?.properties || {};
  const city = meta.name || props.city || '';
  const region = meta.region || props.region || '';
  const country = meta.country || props.country || '';
  const us = (meta.countryCode || props.countryCode) === 'us';
  const where = [city, us ? region : country].filter(Boolean).join(', ');
  const boxes = new Map();
  for (const f of data?.features || []) {
    if (f.geometry?.type === 'Point' || !f.properties?.id) continue;
    boxes.set(f.properties.id, bboxOf(f.geometry));
  }
  const best = new Map(); // name -> its point with the biggest shape (lowest level)
  for (const f of data?.features || []) {
    if (f.geometry?.type !== 'Point' || !f.properties?.name) continue;
    const key = normalize(f.properties.name);
    const had = best.get(key);
    if (!had || f.properties.level < had.properties.level) best.set(key, f);
  }
  const out = [];
  for (const f of best.values()) {
    const p = f.properties;
    const [lon, lat] = f.geometry.coordinates;
    // A name the map shows as an area or a neighborhood is one people know (Hyde Park, Mueller);
    // one only among the smallest labels, much less (Berkley Square - Headway). On the same
    // scale as towns (scripts/search/build.mjs): about a city of 100,000 people, or a town.
    const score = HOOD_SCORE[p.level] ?? HOOD_SCORE[3];
    for (const key of keysFor(p.name, { city })) {
      out.push(entry(p.name, where, 'hood', lon, lat, score, boxes.get(p.id) || 0, key));
    }
  }
  return out;
}

/** An entry as stored: the key only when it isn't the name's own. */
export function entry(name, where, kind, lon, lat, score, bbox, key) {
  const e = [name, where, kind, round(lon, 4), round(lat, 4), Math.round(score), bbox ? bbox.map((v) => round(v, 3)) : 0];
  if (key && key !== normalize(name)) e.push(key);
  return e;
}

function round(v, digits) {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function bboxOf(geometry) {
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  const walk = (c) => {
    if (typeof c[0] === 'number') {
      w = Math.min(w, c[0]);
      e = Math.max(e, c[0]);
      s = Math.min(s, c[1]);
      n = Math.max(n, c[1]);
    } else c.forEach(walk);
  };
  walk(geometry.coordinates);
  return Number.isFinite(w) ? [w, s, e, n] : null;
}

// ------------------------------------------------------------ matching

// Short forms people add after a name ("paris tx", "portland or"): US states, and a few countries.
const US_STATES = {
  alabama: 'al', alaska: 'ak', arizona: 'az', arkansas: 'ar', california: 'ca', colorado: 'co', connecticut: 'ct',
  delaware: 'de', 'district of columbia': 'dc', florida: 'fl', georgia: 'ga', hawaii: 'hi', idaho: 'id', illinois: 'il',
  indiana: 'in', iowa: 'ia', kansas: 'ks', kentucky: 'ky', louisiana: 'la', maine: 'me', maryland: 'md',
  massachusetts: 'ma', michigan: 'mi', minnesota: 'mn', mississippi: 'ms', missouri: 'mo', montana: 'mt', nebraska: 'ne',
  nevada: 'nv', 'new hampshire': 'nh', 'new jersey': 'nj', 'new mexico': 'nm', 'new york': 'ny', 'north carolina': 'nc',
  'north dakota': 'nd', ohio: 'oh', oklahoma: 'ok', oregon: 'or', pennsylvania: 'pa', 'rhode island': 'ri',
  'south carolina': 'sc', 'south dakota': 'sd', tennessee: 'tn', texas: 'tx', utah: 'ut', vermont: 'vt', virginia: 'va',
  washington: 'wa', 'west virginia': 'wv', wisconsin: 'wi', wyoming: 'wy', 'puerto rico': 'pr',
};
const COUNTRY_SHORT = { 'united states': ['us', 'usa'], 'united kingdom': ['uk', 'gb'], 'united arab emirates': ['uae'] };

/** The words of a place's "where", with the short forms people type for them. */
function whereWords(where) {
  const words = new Set();
  for (const part of where.split(',')) {
    const n = normalize(part);
    if (!n) continue;
    for (const w of n.split(' ')) words.add(w);
    if (US_STATES[n]) words.add(US_STATES[n]);
    for (const s of COUNTRY_SHORT[n] || []) words.add(s);
  }
  return [...words];
}

/**
 * How an entry matches a typed query (normalized), or 0:
 * 3 the whole name, 2 the start of it, 2.5 the whole name then words of where it is ("paris tx"),
 * 1 the start of a later word ("square" in Berkley Square).
 */
export function matchQuality(e, q) {
  const key = e[7] ?? (e.key ??= normalize(e[0]));
  // ("NYC": a short name, exactly; no bonus, since some are only airport codes, like Dolisie's "DIS")
  if (key[0] === '=') return key.slice(1) === q ? 2 : 0;
  if (key === q) return 3;
  if (key.startsWith(q)) return 2;
  if (q.startsWith(`${key} `)) {
    const rest = q.slice(key.length + 1).split(' ');
    const words = (e.words ??= whereWords(e[1]));
    if (rest.every((r) => words.some((w) => w.startsWith(r)))) return 2.5;
  }
  // a later word of the name ("square" in Berkley Square), from four letters
  if (q.length >= 4 && key.includes(` ${q}`)) return 1;
  return 0;
}

// How far a place's pull on nearby searches reaches (km), and how strong it is.
const REACH = { hood: 40, town: 120, city: 400, county: 300, state: 1500, country: 4000 };
const PULL = { hood: 40, town: 30, city: 30, county: 25, state: 20, country: 15 };
const NEAR_WORLD = 10;
const NEAR_WORLD_KM = 2000;

export function kmBetween(a, b) {
  const rad = Math.PI / 180;
  const x = (b.lon - a.lon) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
  const y = (b.lat - a.lat) * rad;
  return Math.sqrt(x * x + y * y) * 6371;
}

/** Score an entry for a query near a spot (the map's center): better known, closer and fuller matches first. */
export function scoreOf(e, quality, center) {
  let score = e[5] + { 3: 15, 2.5: 10, 2: 0, 1: -20 }[quality];
  if (center) {
    const km = kmBetween(center, { lon: e[3], lat: e[4] });
    // a little-known neighborhood pulls less: nearby, it shows, but not ahead of Berkeley
    const weight = e[2] === 'hood' ? Math.min(1, Math.max(0.5, (e[5] - 30) / 15)) : 1;
    score += (PULL[e[2]] ?? 20) * weight * Math.exp(-km / (REACH[e[2]] ?? 300));
    // and, for every kind, a little for being on this side of the world (Berkeley over Berkane)
    score += NEAR_WORLD * Math.exp(-km / NEAR_WORLD_KM);
  }
  return score;
}

/** The best entries for a query, as suggestions: each place once. */
export function rank(entries, q, { center, limit = 6 } = {}) {
  const hits = [];
  for (const e of entries) {
    const quality = matchQuality(e, q);
    if (quality) hits.push({ e, score: scoreOf(e, quality, center) });
  }
  hits.sort((a, b) => b.score - a.score);
  const out = [];
  const seen = new Set();
  for (const { e, score } of hits) {
    const id = `${e[2]}|${e[0]}|${e[3]}|${e[4]}`; // (a "St."/"Saint" twin is the same place)
    if (seen.has(id)) continue;
    seen.add(id);
    const s = suggestionOf(e);
    if (out.some((o) => samePlace(o, s))) continue; // Berlin the city and Berlin the state: once
    out.push({ ...s, score });
    if (out.length >= limit) break;
  }
  return out;
}

/** An index entry as a suggestion the page shows and goes to. */
export function suggestionOf(e) {
  const [name, where, kind, lon, lat, , bbox] = e;
  return { name, where, kind, lat, lon, bbox: bbox || null, from: 'wnit' };
}

// ------------------------------------------------------- the index

/**
 * WNIT's own index (scripts/search/build.mjs), read a small file at a time.
 * `base`: where its index.json is (".../search/"). Empty: no index (only Photon).
 */
export function createPlaceIndex({ base = '', fetchImpl = (...a) => globalThis.fetch(...a), now = Date.now, retryMs = 30_000 } = {}) {
  // (a path like /tests/fixtures/search/out/ is on this site)
  const root = base ? new URL(base, globalThis.location?.href || 'http://localhost/').href : '';
  let manifest = null; // Promise of {v, nodes}
  let quietUntil = 0; // after a failed try, not again for a while (not once per letter typed)
  const files = new Map(); // version/prefix -> Promise of entries

  async function getJson(url) {
    const res = await fetchImpl(url);
    if (!res.ok) throw Object.assign(new Error(`search index HTTP ${res.status}`), { status: res.status });
    return res.json();
  }

  function load() {
    if (!root || (!manifest && now() < quietUntil)) return Promise.resolve(null);
    manifest ??= getJson(new URL('index.json', root).href).catch((err) => {
      manifest = null;
      quietUntil = now() + retryMs;
      throw err;
    });
    return manifest;
  }

  function node(m, prefix) {
    const path = `${m.v}/${fileFor(prefix)}.json`;
    if (!files.has(path)) {
      const job = getJson(new URL(path, root).href).catch((err) => {
        files.delete(path);
        // gone: a newer index replaced this one (a page left open for days), so read its list again
        if (err.status === 403 || err.status === 404) manifest = null;
        throw err;
      });
      files.set(path, job);
    }
    return files.get(path);
  }

  /** The prefixes whose files can hold matches for a query, from the first two letters down. */
  function path(m, q) {
    let key = q.slice(0, 2);
    if (!m.nodes[key]) return [];
    const keys = [key];
    while (m.nodes[key] === 2 && key.length < q.length) {
      const next = q.slice(0, key.length + 1);
      if (!m.nodes[next]) break;
      keys.push((key = next));
    }
    return keys;
  }

  return {
    /** Read the index's list of files ahead of time (the search box got focus). */
    prefetch() {
      return load().catch(() => null);
    },
    /** The best suggestions for what's typed, near a spot. [] when there's no index. */
    async search(text, { center, limit = 6 } = {}) {
      const q = normalize(text);
      if (q.length < 2) return [];
      const m = await load();
      if (!m) return [];
      const lists = await Promise.all(path(m, q).map((p) => node(m, p)));
      return rank(lists.flat(), q, { center, limit });
    },
  };
}

// ------------------------------------------------------------ Photon

const PHOTON_KIND = {
  house: 'address',
  street: 'street',
  city: 'city',
  district: 'hood',
  locality: 'hood',
  county: 'county',
  state: 'state',
  country: 'country',
};
const HOOD_VALUES = new Set(['neighbourhood', 'suburb', 'quarter', 'borough', 'city_block']);
const TOWN_VALUES = new Set(['town', 'village', 'hamlet']);
// Where the house number goes first ("123 Main St"), not after ("Hauptstraße 5").
const NUMBER_FIRST = new Set(['us', 'ca', 'gb', 'ie', 'au', 'nz', 'ph', 'za', 'in', 'my', 'sg']);

/** One Photon result (a GeoJSON feature) as a suggestion. */
export function fromPhoton(f) {
  const p = f?.properties || {};
  const [lon, lat] = f?.geometry?.coordinates || [];
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  const cc = (p.countrycode || '').toLowerCase();
  const address = p.street
    ? p.housenumber
      ? NUMBER_FIRST.has(cc)
        ? `${p.housenumber} ${p.street}`
        : `${p.street} ${p.housenumber}`
      : p.street
    : null;
  // (a house with a name is a shop, an office, a church: a place)
  let kind = p.type === 'house' && p.name ? 'place' : PHOTON_KIND[p.type] || 'place';
  if (p.osm_key === 'place' && HOOD_VALUES.has(p.osm_value)) kind = 'hood';
  if (p.osm_key === 'place' && TOWN_VALUES.has(p.osm_value)) kind = 'town';
  const name = p.name || (kind === 'address' || kind === 'street' ? address : null) || p.city || p.county || p.state;
  if (!name) return null;
  const parts = [];
  if (p.name && address && kind !== 'street') parts.push(address); // a shop: its address first
  for (const part of [p.district, p.locality, p.city, p.state, p.country]) parts.push(part);
  const seen = new Set([normalize(name)]);
  const where = parts.filter((x) => x && !seen.has(normalize(x)) && seen.add(normalize(x))).join(', ');
  // extent: [west, north, east, south]
  const x = p.extent;
  const bbox = Array.isArray(x) && x.length === 4 ? [x[0], x[3], x[2], x[1]] : null;
  return { name, where, kind, lat, lon, bbox, from: 'photon' };
}

/** komoot's Photon, asked straight from the browser (it allows that: CORS). */
export function createPhotonSearch({
  baseUrl = 'https://photon.komoot.io',
  fetchImpl = (...a) => globalThis.fetch(...a),
  language = () => globalThis.navigator?.language || 'en',
} = {}) {
  return {
    baseUrl,
    async search(text, { center, zoom, limit = 6, signal } = {}) {
      const url = new URL('api', baseUrl.replace(/\/?$/, '/'));
      url.searchParams.set('q', text.trim());
      url.searchParams.set('limit', String(limit));
      const lang = language().slice(0, 2).toLowerCase();
      url.searchParams.set('lang', ['en', 'de', 'fr'].includes(lang) ? lang : 'default');
      if (center) {
        // where the map is, to about a kilometer: enough to prefer nearby places
        url.searchParams.set('lat', center.lat.toFixed(2));
        url.searchParams.set('lon', center.lon.toFixed(2));
        if (Number.isFinite(zoom)) url.searchParams.set('zoom', String(Math.round(Math.max(zoom, 4))));
        url.searchParams.set('location_bias_scale', '0.4');
      }
      const res = await fetchImpl(url.href, { signal });
      if (!res.ok) throw new Error(`Photon HTTP ${res.status}`);
      const body = await res.json();
      return (body.features || []).map(fromPhoton).filter(Boolean);
    },
  };
}

// ------------------------------------------------- putting them together

/** The same place twice (WNIT's and Photon's)? Same name, close together. */
function samePlace(a, b) {
  if (normalize(a.name) !== normalize(b.name)) return false;
  const near = ['city', 'county', 'state', 'country', 'town'].includes(a.kind) || ['city', 'county', 'state', 'country', 'town'].includes(b.kind) ? 25 : 3;
  return kmBetween(a, b) < near;
}

/** WNIT's suggestions, then Photon's that add something, up to `limit`. */
export function merge(local, remote, limit = 8) {
  const out = [...local];
  for (const r of remote) {
    if (out.length >= limit) break;
    if (!out.some((l) => samePlace(l, r))) out.push(r);
  }
  return out;
}

/**
 * Suggestions as you type: `input(text)` whenever the box changes; `onUpdate({text, items,
 * waiting})` hears each new list (WNIT's at once, then again with Photon's).
 *
 * `index`: createPlaceIndex(). `photon`: createPhotonSearch() or null. `extra()`: entries to
 * search along with the index (the city maps on the page). `view()`: {center, zoom} of the map.
 * Photon is asked from 3 letters on, `delayMs` after typing stops, at most once per `gapMs`;
 * an older question still on its way is dropped, and answers are remembered.
 */
export function createSuggester({
  index,
  photon = null,
  extra = () => [],
  view = () => ({}),
  onUpdate = () => {},
  delayMs = 150,
  gapMs = 250,
  minPhoton = 3,
  limit = 8,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (t) => clearTimeout(t),
  now = () => Date.now(),
} = {}) {
  let current = '';
  let timer = null;
  let inflight = null; // AbortController
  let lastAsked = -Infinity;
  const answers = new Map(); // Photon, by question
  let localItems = [];

  const questionOf = (text, center) => `${normalize(text)}|${center ? `${center.lat.toFixed(1)},${center.lon.toFixed(1)}` : ''}`;

  async function localFor(text, center) {
    const q = normalize(text);
    const fromIndex = await index.search(text, { center, limit }).catch(() => []);
    const fromPage = q.length >= 2 ? rank(extra(), q, { center, limit }) : [];
    // one list, best first, each place once
    const all = [...fromPage, ...fromIndex].sort((a, b) => b.score - a.score);
    const out = [];
    for (const s of all) {
      if (!out.some((o) => samePlace(o, s))) out.push(s);
      if (out.length >= 6) break;
    }
    return out;
  }

  async function askPhoton(text) {
    timer = null;
    if (text !== current) return;
    const { center, zoom } = view();
    const key = questionOf(text, center);
    let found = answers.get(key);
    if (!found) {
      const wait = lastAsked + gapMs - now();
      if (wait > 0) {
        timer = setTimer(() => askPhoton(text), wait);
        return;
      }
      inflight?.abort();
      const ctrl = new AbortController();
      inflight = ctrl;
      lastAsked = now();
      try {
        found = await photon.search(text, { center, zoom, signal: ctrl.signal });
        answers.set(key, found);
        if (answers.size > 200) answers.delete(answers.keys().next().value);
      } catch (err) {
        if (err.name === 'AbortError') return;
        found = [];
      } finally {
        if (inflight === ctrl) inflight = null;
      }
    }
    if (text !== current) return;
    onUpdate({ text, items: merge(localItems, found, limit), waiting: false });
  }

  return {
    async input(text) {
      current = text;
      if (timer) clearTimer(timer);
      timer = null;
      const q = normalize(text);
      if (!q) {
        inflight?.abort();
        localItems = [];
        onUpdate({ text, items: [], waiting: false });
        return;
      }
      const wantsPhoton = Boolean(photon) && q.length >= minPhoton;
      const { center } = view();
      const cached = wantsPhoton ? answers.get(questionOf(text, center)) : null;
      const items = await localFor(text, center);
      if (text !== current) return; // typed on meanwhile
      localItems = items;
      if (cached) {
        onUpdate({ text, items: merge(items, cached, limit), waiting: false });
        return;
      }
      onUpdate({ text, items, waiting: wantsPhoton });
      if (wantsPhoton) timer = setTimer(() => askPhoton(text), delayMs);
    },
    /** Stop: the box was closed or a place chosen. */
    cancel() {
      current = '';
      if (timer) clearTimer(timer);
      timer = null;
      inflight?.abort();
    },
    get current() {
      return current;
    },
  };
}

// ------------------------------------------------------------ recent

const RECENT_KEY = 'wnit.recent';
const RECENT_MAX = 5;

/** Places chosen lately on this device (shown when the empty box gets focus). */
export function recentPlaces(storage) {
  try {
    const list = JSON.parse(storage?.getItem(RECENT_KEY) || '[]');
    return Array.isArray(list) ? list.filter((s) => s && s.name && Number.isFinite(s.lat) && Number.isFinite(s.lon)) : [];
  } catch {
    return [];
  }
}

export function rememberPlace(storage, s) {
  const keep = { name: s.name, where: s.where || '', kind: s.kind || 'place', lat: s.lat, lon: s.lon, bbox: s.bbox || null };
  const list = [keep, ...recentPlaces(storage).filter((r) => !(r.name === keep.name && kmBetween(r, keep) < 1))].slice(0, RECENT_MAX);
  try {
    storage?.setItem(RECENT_KEY, JSON.stringify(list));
  } catch {
    /* storage blocked: fine */
  }
  return list;
}

export function forgetPlaces(storage) {
  try {
    storage?.removeItem(RECENT_KEY);
  } catch {
    /* fine */
  }
}

// ------------------------------------------------------------ going there

/** Where the map goes for a suggestion: its box, or a zoom by kind. */
export function cameraFor(s) {
  if (s.bbox && s.bbox.every(Number.isFinite) && (s.bbox[2] > s.bbox[0] || s.bbox[3] > s.bbox[1])) {
    return { bbox: [[s.bbox[0], s.bbox[1]], [s.bbox[2], s.bbox[3]]] };
  }
  return { zoom: { address: 17, place: 17, street: 16, hood: 14, town: 13, city: 11, county: 9, state: 6, country: 4 }[s.kind] ?? 15 };
}

const KIND_LABEL = {
  country: 'Country',
  state: 'State',
  county: 'County',
  city: 'City',
  town: 'Town',
  hood: 'Neighborhood',
  address: 'Address',
  street: 'Street',
  place: 'Place',
};

/** "Neighborhood", "County" ... (outside the US: "Region", "District"), for the line under a name. */
export function kindLabel(s) {
  const us = /United States$/.test(s.where || '') || / (County|Parish)$/.test(s.name);
  if (s.kind === 'state' && !us) return 'Region';
  if (s.kind === 'county' && !us) return 'District';
  return KIND_LABEL[s.kind] || 'Place';
}
