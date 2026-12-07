#!/usr/bin/env node
// Gives every city with a neighborhood map an address of its own, the way a maps app has one
// for every place: whatneighborhoodisthis.com/neighborhoods/austin-tx is the app itself,
// opened on Austin. Each file is index.html with the city's title, description and address,
// and its card in the "city" state, which lists every neighborhood (each a link that drops the
// pin on it). With no pin in the link, src/app.js frames the city instead of asking where you
// are. Search engines get a page per city to show for "neighborhoods in Austin"; people get
// the map.
//
//   node scripts/seo/build-cities.mjs                         # the city maps in data/hoods
//   node scripts/seo/build-cities.mjs --remote https://<cdn>/hoods/ --cache .cache/hoods
//
// --remote   the city maps built on AWS too (the wnit-hoods address in index.html)
// --cache    keep downloaded city maps here, by build date (as scripts/search/build.mjs does)
//
// Writes neighborhoods/<city>.html (GitHub Pages serves it at /neighborhoods/<city>) and
// sitemap.xml; removes the file of a city that's gone. Run it again after changing
// index.html: each city's page is a copy of it (Actions -> City pages does both).

import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { localMaps, mergeMaps, remoteMaps } from '../search/build.mjs';

export const SITE = 'https://whatneighborhoodisthis.com';
/** Fewer distinct names than this and a city gets no page of its own. */
export const MIN_NAMES = 10;
/** More of the smallest names than this and the list stops at neighborhoods (Kyoto's 4,569 blocks). */
export const MAX_LISTED = 2000;
const NEARBY = 6;

const log = (...a) => console.error(...a);

// ------------------------------------------------------------- cities

const PART = /-part\d+$/;

/** A city's maps as one (montreal-ca + montreal-ca-part2), each with its address; thin ones left out. */
export function cityPages(maps) {
  const byId = new Map();
  for (const m of [...maps].sort((a, b) => cmp(a.meta.id, b.meta.id))) {
    const id = m.meta.id.replace(PART, '');
    const had = byId.get(id);
    if (!had) byId.set(id, { id, meta: { ...m.meta, id }, props: m.data.properties || {}, features: [...m.data.features] });
    else {
      had.features.push(...m.data.features);
      if (String(m.meta.built || '') > String(had.meta.built || '')) had.meta.built = m.meta.built;
    }
  }
  const all = [...byId.values()].map(city).filter((c) => c.names >= MIN_NAMES);
  const taken = new Set();
  for (const c of all) {
    c.slug = taken.has(slugFor(c)) ? c.id : slugFor(c);
    taken.add(c.slug);
  }
  return all;
}

/** What a city's page says, from its map: areas, each with its neighborhoods, each with the smaller names inside. */
export function city({ id, meta, props, features }) {
  const shapes = new Map();
  const points = new Map();
  for (const f of features) {
    const p = f.properties;
    if (!p?.id || !p.name) continue;
    if (f.geometry?.type === 'Point') points.set(p.id, { lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] });
    else shapes.set(p.id, { ...p, geometry: f.geometry });
  }
  const level = (l) => [...shapes.values()].filter((s) => s.level === l);
  const kids = new Map();
  for (const s of shapes.values()) {
    if (!s.parent) continue;
    if (!kids.has(s.parent)) kids.set(s.parent, []);
    kids.get(s.parent).push(s);
  }
  const byName = (a, b) => cmp(a.name, b.name) || cmp(a.id, b.id);
  const item = (s) => ({ name: s.name, at: points.get(s.id) || null });
  const listSmallest = level(3).length <= MAX_LISTED;
  const areas = level(1)
    .sort(byName)
    .map((a) => {
      let hoods = (kids.get(a.id) || []).sort(byName).map((h) => ({
        ...item(h),
        parts: listSmallest ? (kids.get(h.id) || []).filter((c) => norm(c.name) !== norm(h.name)).sort(byName).map(item) : [],
      }));
      // An area that is one neighborhood of the same name: its smaller names are the area's list.
      if (hoods.length === 1 && norm(hoods[0].name) === norm(a.name)) hoods = hoods[0].parts.map((p) => ({ ...p, parts: [] }));
      return { ...item(a), hoods };
    });

  const distinct = new Map();
  for (const s of shapes.values()) if (!distinct.has(norm(s.name))) distinct.set(norm(s.name), s.name);
  const names = [...distinct.values()].sort(cmp);
  const latin = names.filter((n) => /^\p{Script=Latin}/u.test(n));
  const [w, s, e, n] = boxOf(level(1).map((x) => x.geometry));

  return {
    id,
    name: meta.name || props.city,
    region: meta.region || props.region || null,
    country: meta.country || props.country || '',
    countryCode: meta.countryCode || props.countryCode || '',
    built: meta.built || props.built || null,
    names: names.length,
    ends: latin.length >= 2 ? [latin[0], latin.at(-1)] : null,
    areas,
    smaller: listSmallest ? 0 : level(3).length,
    bbox: [w, s, e, n].map((v) => Math.round(v * 1e5) / 1e5),
  };
}

/** "Austin, Texas", "Paris, France", "Washington, D.C.": how the description names it. */
export function placeName(c) {
  if (/,/.test(c.name)) return c.name;
  const region = c.countryCode === 'us' && c.region && c.region !== c.name ? c.region : c.country;
  return region ? `${c.name}, ${region}` : c.name;
}

/** The card's line under the name, like an answer's: "Texas, United States", "Île-de-France, France". */
export function whereLine(c) {
  return [c.region !== c.name && !/,/.test(c.name) ? c.region : null, c.country].filter(Boolean).join(', ');
}

const US_STATES = {
  Alabama: 'al', Alaska: 'ak', Arizona: 'az', Arkansas: 'ar', California: 'ca', Colorado: 'co', Connecticut: 'ct',
  Delaware: 'de', 'District of Columbia': 'dc', Florida: 'fl', Georgia: 'ga', Hawaii: 'hi', Idaho: 'id', Illinois: 'il',
  Indiana: 'in', Iowa: 'ia', Kansas: 'ks', Kentucky: 'ky', Louisiana: 'la', Maine: 'me', Maryland: 'md',
  Massachusetts: 'ma', Michigan: 'mi', Minnesota: 'mn', Mississippi: 'ms', Missouri: 'mo', Montana: 'mt', Nebraska: 'ne',
  Nevada: 'nv', 'New Hampshire': 'nh', 'New Jersey': 'nj', 'New Mexico': 'nm', 'New York': 'ny', 'North Carolina': 'nc',
  'North Dakota': 'nd', Ohio: 'oh', Oklahoma: 'ok', Oregon: 'or', Pennsylvania: 'pa', 'Puerto Rico': 'pr',
  'Rhode Island': 'ri', 'South Carolina': 'sc', 'South Dakota': 'sd', Tennessee: 'tn', Texas: 'tx', Utah: 'ut',
  Vermont: 'vt', Virginia: 'va', Washington: 'wa', 'West Virginia': 'wv', Wisconsin: 'wi', Wyoming: 'wy',
};

const slugify = (s) =>
  String(s)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’.]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** The city's address: austin-tx (US state), paris-fr (country), washington-dc; else the map's id. */
export function slugFor(c) {
  const name = slugify(c.name);
  if (!name) return c.id;
  if (/,/.test(c.name)) return name;
  const tail = c.countryCode === 'us' ? US_STATES[c.region] : c.countryCode;
  return tail ? `${name}-${tail}` : c.id;
}

function boxOf(geoms) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const g of geoms) {
    const rings = g?.type === 'Polygon' ? g.coordinates : g?.type === 'MultiPolygon' ? g.coordinates.flat() : [];
    for (const ring of rings) {
      for (const [x, y] of ring) {
        if (x < w) w = x;
        if (x > e) e = x;
        if (y < s) s = y;
        if (y > n) n = y;
      }
    }
  }
  return [w, s, e, n];
}

// ------------------------------------------------------------- the page

const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const fmt = (n) => n.toLocaleString('en-US');
/** A name that drops the pin on it (the page's own hash link: the app's #lat,lon). */
const link = (x) => (x.at ? `<a href="#${x.at.lat.toFixed(5)},${x.at.lon.toFixed(5)}">${esc(x.name)}</a>` : esc(x.name));

/** Up to `n` other cities, nearest first. */
function nearby(c, all, n = NEARBY) {
  const mid = (o) => [(o.bbox[0] + o.bbox[2]) / 2, (o.bbox[1] + o.bbox[3]) / 2];
  const [x0, y0] = mid(c);
  const k = Math.cos((y0 * Math.PI) / 180);
  const d = (o) => {
    const [x, y] = mid(o);
    return ((x - x0) * k) ** 2 + (y - y0) ** 2;
  };
  return all
    .filter((o) => o.id !== c.id)
    .sort((a, b) => d(a) - d(b) || cmp(a.id, b.id))
    .slice(0, n);
}

/** The card's city block: how many, then every one of them, folded. */
function cityBlock(c, all) {
  const areas = c.areas
    .map((a) => {
      const hoods = a.hoods
        .map((h) => `${link(h)}${h.parts.length ? ` <span class="parts">(${h.parts.map(link).join(', ')})</span>` : ''}`)
        .join(' · ');
      return `            <section><h2>${link(a)}</h2>${hoods ? `<p>${hoods}</p>` : ''}</section>`;
    })
    .join('\n');
  const smaller = c.smaller ? `\n          <p class="city-more">Plus ${fmt(c.smaller)} smaller named places, on the map up close.</p>` : '';
  const others = nearby(c, all)
    .map((o) => `<a href="/neighborhoods/${o.slug}">${esc(o.name)}</a>`)
    .join(' · ');
  return `<div id="city" class="city" data-bbox="${c.bbox.join(',')}">
        <p class="city-count">${fmt(c.names)} neighborhoods. Tap the map to see which one a spot is in.</p>
        <details class="city-all">
          <summary>All ${fmt(c.names)}, by area</summary>
          <div class="city-list">
${areas}
          </div>${smaller}
          <p class="city-more">Other cities: ${others}</p>
        </details>
      </div>`;
}

/** index.html, `from` swapped for `to` exactly once: if index.html changes shape, say so rather than write a broken page. */
function swap(html, from, to) {
  const at = html.indexOf(from);
  if (at < 0 || html.indexOf(from, at + 1) >= 0) throw new Error(`index.html: expected exactly one ${JSON.stringify(from.slice(0, 60))}`);
  return html.slice(0, at) + to + html.slice(at + from.length);
}

function setAttr(html, tag, value) {
  const re = new RegExp(`(${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} content=")[^"]*(")`);
  if (!re.test(html)) throw new Error(`index.html: no ${tag}`);
  return html.replace(re, `$1${esc(value)}$2`);
}

/** The app's page, opened on one city. */
export function cityPage(template, c, all) {
  const place = placeName(c);
  const url = `${SITE}/neighborhoods/${c.slug}`;
  const title = `${c.name} Neighborhoods Map – What Neighborhood Is This?`;
  const span = c.ends ? `, from ${c.ends[0]} to ${c.ends[1]}` : '';
  const description = `All ${fmt(c.names)} neighborhoods in ${place} on one map${span}. Tap anywhere to see which one it is.`;
  let html = template;
  html = html.replace(/<title>[^<]*<\/title>/, `<title>${esc(title)}</title>`);
  html = setAttr(html, '<meta name="description"', description);
  html = setAttr(html, '<meta property="og:title"', title);
  html = setAttr(html, '<meta property="og:description"', description);
  html = setAttr(html, '<meta property="og:url"', url);
  html = html.replace(/(<link rel="canonical" href=")[^"]*(")/, `$1${url}$2`);
  // From /neighborhoods/, the page's own files are one folder up: name them from the top.
  html = html.replace(/(\s(?:href|src)=")(?![a-z][a-z0-9+.-]*:|\/|#)/g, '$1/');
  html = swap(html, '<!-- For search engines and link previews', `<!-- Made by scripts/seo/build-cities.mjs from index.html: change those, not this. -->\n    <!-- For search engines and link previews`);
  // the card as the app shows it on a city's page (src/app.js showCity)
  html = swap(html, 'data-state="welcome"', 'data-state="city"');
  html = swap(html, '<span id="eyebrow">What neighborhood is this?</span>', '<span id="eyebrow">Neighborhoods in</span>');
  html = swap(html, '<h1 id="hood">Finding you…</h1>', `<h1 id="hood">${esc(c.name)}</h1>`);
  html = swap(html, '<p id="where" class="where" hidden></p>', `<p id="where" class="where">${esc(whereLine(c))}</p>`);
  html = swap(html, '<p id="via" class="via" hidden></p>', `<p id="via" class="via" hidden></p>\n      ${cityBlock(c, all)}`);
  return html;
}

export function sitemap(all) {
  const url = (loc, lastmod) => `  <url>\n    <loc>${SITE}${loc}</loc>${lastmod ? `\n    <lastmod>${lastmod}</lastmod>` : ''}\n  </url>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Made by scripts/seo/build-cities.mjs: change that, not this. -->
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${[url('/'), ...[...all].sort((a, b) => cmp(a.slug, b.slug)).map((c) => url(`/neighborhoods/${c.slug}`, c.built))].join('\n')}
</urlset>
`;
}

// ------------------------------------------------------------- helpers

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
function cmp(a, b) {
  return collator.compare(String(a ?? ''), String(b ?? '')) || (a < b ? -1 : a > b ? 1 : 0);
}
const norm = (s) => String(s).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// ------------------------------------------------------------- main

async function writeIfChanged(file, text) {
  if (existsSync(file) && (await readFile(file, 'utf8')) === text) return false;
  await writeFile(file, text);
  return true;
}

export async function build({ root, maps }) {
  const template = await readFile(join(root, 'index.html'), 'utf8');
  const all = cityPages(maps);
  const dir = join(root, 'neighborhoods');
  await mkdir(dir, { recursive: true });
  let changed = 0;
  for (const c of all) changed += await writeIfChanged(join(dir, `${c.slug}.html`), cityPage(template, c, all));
  changed += await writeIfChanged(join(root, 'sitemap.xml'), sitemap(all));
  const keep = new Set(all.map((c) => `${c.slug}.html`));
  let removed = 0;
  for (const name of await readdir(dir)) {
    if (name.endsWith('.html') && !keep.has(name)) {
      await rm(join(dir, name), { force: true });
      removed++;
    }
  }
  return { cities: all.length, changed, removed };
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
  const local = await localMaps(resolve(root, a.hoods || 'data/hoods'));
  const remote = a.remote ? await remoteMaps(a.remote, a.cache) : [];
  const r = await build({ root, maps: mergeMaps(local, remote) });
  log(`city pages: ${r.cities} cities, ${r.changed} files changed, ${r.removed} removed`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.stack || err.message);
    process.exit(1);
  });
}
