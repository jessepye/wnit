#!/usr/bin/env node
// Builds WNIT's search index, the instant part of search as you type (src/search.js):
// every country, state and county, GeoNames' towns of 1,000 people or more, and the
// neighborhoods of every city map, cut into small files by the first letters of each name.
//
//   node scripts/search/build.mjs --places scripts/worldmap/out/places.json --out out/search
//   node scripts/search/build.mjs --places https://<cdn>/world/places.json.gz \
//        --remote https://<cdn>/hoods/ --cache .cache/hoods --out out/search
//
// --places   what scripts/worldmap/build.py --places wrote (a path or URL; .gz is fine)
// --hoods    the city maps in this repository (default data/hoods)
// --remote   the city maps built on AWS (their index.json and files), if any
// --cache    keep downloaded city maps here, by build date, so a rebuild only gets new ones
// --out      the index: index.json (which prefixes have files, and the build's version)
//            and <version>/<prefix>.json. A new version gets a new folder, so browsers can
//            keep the files for good and only index.json needs to be fresh.
//
// Each file holds every name starting with its prefix, up to LEAF_MAX names; a prefix with
// more is split by its next letter, and keeps the TOP best known of all of them (and the
// names that are exactly it), for when that's all that's typed.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { cityMapEntries, entry, fileFor, keysFor, normalize } from '../../src/search.js';

export const LEAF_MAX = 400;
export const TOP = 24;
const MAX_DEPTH = 24;

const log = (...a) => console.error(...a);

// ------------------------------------------------------------- entries

const BONUS = { PPLC: 10, PPLA: 5, PPLA2: 2 };
let regionNames = null;
const countryName = (cc) => {
  try {
    regionNames ??= new Intl.DisplayNames(['en'], { type: 'region' });
    return (cc && regionNames.of(cc.toUpperCase())) || '';
  } catch {
    return '';
  }
};

/** A box around a point, `km` each way: [w, s, e, n]. */
function around([lon, lat], km) {
  const dy = km / 111.32;
  const dx = km / (111.32 * Math.max(Math.cos((lat * Math.PI) / 180), 0.05));
  return [lon - dx, lat - dy, lon + dx, lat + dy];
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const log10 = (v) => Math.log10(Math.max(v, 1));

// How well known a place is, on one scale for every kind (about 30-100): people, 10 points per
// tenfold, and for towns also fame: how many other names GeoNames has for it, its names in
// other languages and old spellings (Paris 107, Berkeley 32, Pflugerville 7). Capitals get a
// little more. Paris 94, New York City 89, Austin 82, Berkeley 66, a town of 1,000 30.
const fame = (alts) => 3 * Math.log2(1 + (alts || 0));
export const townScore = (t) => 10 * log10(Math.max(t.pop || 0, 1000)) + (BONUS[t.fc] || 0) + fame(t.alts);
// Countries and states by the people in their towns (Pakistan 90, Texas 79, New Zealand 77),
// counties a good deal lower (rarely what's meant). Without those counts (an older places
// file), by size.
export const areaScore = (kind, p) => {
  if (p.pop === undefined) return { country: 50 + 4 * log10(p.km2), state: 42 + 3 * log10(p.km2), county: 30 + 3 * log10(p.km2) }[kind];
  return 10 * log10(Math.max(p.pop, 1000)) + { country: 10, state: 5, county: -15 }[kind];
};

/**
 * A town's short names, the way people type them ("nyc", "la", "nola"). GeoNames lists airport
 * codes the same way, and nearly all of its three-letter ones are codes: "CAN" for Guangzhou,
 * "LOS" for Lagos, "DIS" for Dolisie, which put those towns ahead of Canada, Los Angeles and
 * anything else starting with those letters. So three letters only when they're the town's own
 * initials ("NYC", "SLC", "PAP" for Port-au-Prince).
 */
export function shortNames(t) {
  const initials = (s) => normalize(s).split(' ').map((w) => w[0]).join('');
  const own = new Set([initials(t.name), initials(t.ascii || t.name)]);
  return (t.alias || []).map(normalize).filter((a) => a.length !== 3 || own.has(a));
}

/** Index entries for the world map's places (scripts/worldmap/build.py --places). */
export function placeEntries(places) {
  const out = [];
  const add = (name, where, kind, [lon, lat], score, bbox, keys = keysFor(name)) => {
    for (const key of keys) out.push(entry(name, where, kind, lon, lat, score, bbox, key));
  };
  for (const c of places.countries || []) add(c.name, '', 'country', c.ll, areaScore('country', c), c.bbox);
  for (const r of places.regions || []) add(r.name, r.country, 'state', r.ll, areaScore('state', r), r.bbox);
  for (const d of places.districts || []) {
    add(d.name, [d.region, d.country].filter(Boolean).join(', '), 'county', d.ll, areaScore('county', d), d.bbox);
  }
  for (const t of places.towns || []) {
    const country = t.country || countryName(t.cc);
    const pop = Math.max(t.pop || 0, 1000);
    if (t.fc === 'PPLX') {
      // a part of a city (Harlem, Hyde Park): a neighborhood
      const where = [t.district, t.region, country].filter(Boolean).join(', ');
      add(t.name, where, 'hood', t.ll, townScore(t) - 8, around(t.ll, clamp(Math.sqrt(pop) / 60, 0.8, 4)));
      continue;
    }
    const kind = pop >= 100_000 || t.fc === 'PPLC' || t.fc === 'PPLA' ? 'city' : 'town';
    const where = [t.region, country].filter(Boolean).join(', ');
    const keys = new Set(keysFor(t.name));
    if (t.ascii) for (const k of keysFor(t.ascii)) keys.add(k);
    for (const a of shortNames(t)) keys.add(`=${a}`); // "NYC": only when that's all that's typed
    add(t.name, where, kind, t.ll, townScore(t), around(t.ll, clamp(Math.sqrt(pop) / 40, 1.5, 30)), [...keys]);
  }
  return out;
}

/** Leave out GeoNames' neighborhood when a city map has the same name close by. */
function dropTwins(fromMaps, others) {
  const grid = new Map();
  const cell = (lon, lat) => `${Math.round(lon * 20)},${Math.round(lat * 20)}`;
  for (const e of fromMaps) {
    const k = `${normalize(e[0])}@${cell(e[3], e[4])}`;
    grid.set(k, true);
  }
  return others.filter((e) => {
    if (e[2] !== 'hood') return true;
    const n = normalize(e[0]);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        if (grid.has(`${n}@${Math.round(e[3] * 20) + dx},${Math.round(e[4] * 20) + dy}`)) return false;
      }
    }
    return true;
  });
}

// ------------------------------------------------------------ the files

/** What an entry is filed under: its key without the "exactly" mark. */
const fileKey = (e) => (e[7] ?? normalize(e[0])).replace(/^=/, '');
// (fully ordered, so the same names always make the same files, and the same version)
const byScore = (a, b) => b[5] - a[5] || cmp(a[0], b[0]) || cmp(a[1], b[1]) || a[3] - b[3] || a[4] - b[4] || cmp(a[7] ?? '', b[7] ?? '');
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** {nodes: {prefix: 1 (every name under it) | 2 (split: the best known, and exact)}, files: Map(prefix -> entries)} */
export function shard(entries, { leafMax = LEAF_MAX, top = TOP } = {}) {
  const nodes = {};
  const files = new Map();
  const groups = new Map();
  for (const e of entries) {
    const k = fileKey(e);
    if (k.length < 2) continue;
    const p = k.slice(0, 2);
    if (!groups.has(p)) groups.set(p, []);
    groups.get(p).push(e);
  }
  const split = (prefix, list) => {
    if (list.length <= leafMax || prefix.length >= MAX_DEPTH) {
      nodes[prefix] = 1;
      files.set(prefix, list.sort(byScore));
      return;
    }
    nodes[prefix] = 2;
    const exact = list.filter((e) => fileKey(e) === prefix);
    const best = [...list].sort(byScore).slice(0, top);
    files.set(prefix, [...new Set([...exact, ...best])].sort(byScore));
    const next = new Map();
    for (const e of list) {
      const k = fileKey(e);
      if (k.length === prefix.length) continue;
      const p = k.slice(0, prefix.length + 1);
      if (!next.has(p)) next.set(p, []);
      next.get(p).push(e);
    }
    for (const [p, l] of next) split(p, l);
  };
  for (const [p, l] of groups) split(p, l);
  return { nodes, files };
}

/** The whole index: {manifest, files: Map(path -> JSON text)}. */
export function buildIndex({ places = null, cityMaps = [], built = new Date().toISOString(), leafMax, top } = {}) {
  // (in a fixed order, however they were downloaded)
  const maps = [...cityMaps].sort((a, b) => cmp(String(a.meta?.id ?? ''), String(b.meta?.id ?? '')));
  const fromMaps = maps.flatMap(({ meta, data }) => cityMapEntries(data, meta));
  const fromPlaces = places ? dropTwins(fromMaps, placeEntries(places)) : [];
  const all = [...fromPlaces, ...fromMaps];
  const { nodes, files } = shard(all, { leafMax, top });
  const texts = new Map([...files].map(([p, list]) => [p, JSON.stringify(list)]));
  const hash = createHash('sha256');
  for (const p of [...texts.keys()].sort()) hash.update(p).update('\0').update(texts.get(p)).update('\0');
  const v = hash.digest('hex').slice(0, 12);
  const out = new Map([...texts].map(([p, text]) => [`${v}/${fileFor(p)}.json`, text]));
  const count = (kind) => all.filter((e) => e[2] === kind && !e[7]).length;
  const manifest = {
    v,
    built,
    names: all.length,
    counts: Object.fromEntries(['country', 'state', 'county', 'city', 'town', 'hood'].map((k) => [k, count(k)])),
    cities: cityMaps.length,
    nodes,
  };
  return { manifest, files: out };
}

// ------------------------------------------------------------- inputs

async function readMaybeGz(source) {
  const buf = /^https?:/.test(source) ? Buffer.from(await (await fetchOk(source)).arrayBuffer()) : await readFile(source);
  return JSON.parse((buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf).toString('utf8'));
}

async function fetchOk(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      return res;
    } catch (err) {
      if (attempt >= 4) throw err;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
}

/** The city maps in this repository: [{meta, data}]. */
export async function localMaps(dir) {
  const index = await readMaybeGz(join(dir, 'index.json'));
  return Promise.all(index.cities.map(async (meta) => ({ meta, data: await readMaybeGz(join(dir, meta.file)) })));
}

/** The city maps on AWS: [{meta, data}], each downloaded once per build date (with --cache). */
const cacheName = (meta) => `${meta.id}@${(meta.built || 'x').replace(/[^\w.-]/g, '')}.json`.replace(/[/\\]/g, '_');

export async function remoteMaps(base, cache) {
  const index = await (await fetchOk(new URL('index.json', base))).json();
  if (cache) await mkdir(cache, { recursive: true });
  const out = [];
  let fetched = 0;
  const queue = [...index.cities];
  const worker = async () => {
    for (let meta; (meta = queue.shift()); ) {
      const file = cache && join(cache, cacheName(meta));
      let data;
      if (file && existsSync(file)) data = JSON.parse(await readFile(file, 'utf8'));
      else {
        const text = await (await fetchOk(new URL(meta.file, base))).text();
        data = JSON.parse(text);
        fetched++;
        if (file) await writeFile(file, text);
      }
      out.push({ meta, data });
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  let dropped = 0;
  if (cache) {
    // older builds of a city, and cities no longer listed: so the cache doesn't only grow
    const keep = new Set(out.map(({ meta }) => cacheName(meta)));
    for (const name of await readdir(cache)) {
      if (!keep.has(name)) {
        await rm(join(cache, name), { force: true });
        dropped++;
      }
    }
  }
  log(`AWS city maps: ${out.length} (${fetched} downloaded, the rest from the cache${dropped ? `; ${dropped} old ones dropped from it` : ''})`);
  return out;
}

/** One list, the newer build of a city that's in both. */
export function mergeMaps(a, b) {
  const by = new Map();
  for (const m of [...a, ...b]) {
    const had = by.get(m.meta.id);
    if (!had || String(m.meta.built || '') >= String(had.meta.built || '')) by.set(m.meta.id, m);
  }
  return [...by.values()];
}

export async function writeIndex(dir, { manifest, files }) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(join(dir, manifest.v), { recursive: true });
  for (const [path, text] of files) await writeFile(join(dir, path), text);
  await writeFile(join(dir, 'index.json'), JSON.stringify(manifest));
}

function args(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([\w-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!m) throw new Error(`what's ${argv[i]}?`);
    a[m[1]] = m[2] ?? argv[++i];
  }
  return a;
}

async function main() {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const a = args(process.argv.slice(2));
  if (!a.out) throw new Error('--out is needed');
  const places = a.places ? await readMaybeGz(a.places) : null;
  const local = await localMaps(resolve(root, a.hoods || 'data/hoods'));
  const remote = a.remote ? await remoteMaps(a.remote, a.cache) : [];
  const index = buildIndex({ places, cityMaps: mergeMaps(local, remote) });
  await writeIndex(resolve(a.out), index);
  const sizes = [...index.files.values()].map((t) => t.length);
  log(
    `search index ${index.manifest.v}: ${index.manifest.names} names (${JSON.stringify(index.manifest.counts)}), ` +
      `${index.manifest.cities} city maps, ${sizes.length} files, biggest ${(Math.max(...sizes) / 1e3).toFixed(0)} kB, ` +
      `all ${(sizes.reduce((x, y) => x + y, 0) / 1e6).toFixed(1)} MB, index.json ${(JSON.stringify(index.manifest).length / 1e3).toFixed(0)} kB`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
