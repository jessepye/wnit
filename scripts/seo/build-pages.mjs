#!/usr/bin/env node
// Writes a page for every city with a neighborhood map, so a search for "neighborhoods in
// Austin" has a page to find: its name, every neighborhood (grouped by area, each a link that
// opens the live map on it) and a map of them as a picture. Plus a page listing the cities,
// and sitemap.xml with all of them. Plain HTML, no script: crawlers read it as people do.
//
//   node scripts/seo/build-pages.mjs                         # the city maps in data/hoods
//   node scripts/seo/build-pages.mjs --remote https://<cdn>/hoods/ --cache .cache/hoods
//
// --remote   the city maps built on AWS too (the wnit-hoods address in index.html)
// --cache    keep downloaded city maps here, by build date (as scripts/search/build.mjs does)
//
// Writes neighborhoods/<city id>/index.html and map.svg, neighborhoods/index.html and
// sitemap.xml. neighborhoods/pages.css is written by hand. A city folder whose city is gone
// (or now too thin for a page) is removed. The same maps make the same files, byte for byte.

import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { localMaps, mergeMaps, remoteMaps } from '../search/build.mjs';

export const SITE = 'https://whatneighborhoodisthis.com';
/** Fewer distinct names than this and a city gets no page: a list of five isn't worth a search result. */
export const MIN_NAMES = 10;
/** More of the smallest names than this and the list stops at neighborhoods (Kyoto's 4,569 blocks). */
export const MAX_LISTED = 2000;
/** The map picture: its longer side, in its own units, and how far a simplified edge may stray. */
const MAP_SIZE = 1000;
const TOLERANCE = 0.5;
const FONT = 12.5;

const log = (...a) => console.error(...a);

// ------------------------------------------------------------- cities

const PART = /-part\d+$/;

/**
 * One map per city: a city cut in parts (montreal-ca, montreal-ca-part2) is one page under the
 * first part's id. Cities with too few names are left out. Sorted by id.
 */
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
  return [...byId.values()].map(city).filter((c) => c.names >= MIN_NAMES);
}

/** Everything a page says about one city, from its map. */
export function city({ id, meta, props, features }) {
  const shapes = new Map();
  const points = new Map();
  for (const f of features) {
    const p = f.properties;
    if (!p?.id || !p.name) continue;
    if (f.geometry?.type === 'Point') points.set(p.id, { ...p, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] });
    else shapes.set(p.id, { ...p, geometry: f.geometry });
  }
  const at = (id) => points.get(id) || null;
  const level = (l) => [...shapes.values()].filter((s) => s.level === l);
  const kids = new Map();
  for (const s of shapes.values()) {
    if (!s.parent) continue;
    if (!kids.has(s.parent)) kids.set(s.parent, []);
    kids.get(s.parent).push(s);
  }
  const byName = (a, b) => cmp(a.name, b.name) || cmp(a.id, b.id);
  const item = (s) => ({ name: s.name, at: at(s.id) });
  const smallest = level(3).length;
  const listSmallest = smallest <= MAX_LISTED;

  // Areas, each with its neighborhoods, each with the smaller names inside it (not its own again).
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
  for (const p of points.values()) if (!distinct.has(norm(p.name))) distinct.set(norm(p.name), p.name);
  const names = [...distinct.values()].sort(cmp);
  const latin = names.filter((n) => /^\p{Script=Latin}/u.test(n));
  const ends = latin.length >= 2 ? [latin[0], latin.at(-1)] : names.length >= 2 ? [names[0], names.at(-1)] : null;

  return {
    id,
    name: meta.name || props.city,
    region: meta.region || props.region || null,
    country: meta.country || props.country || '',
    countryCode: meta.countryCode || props.countryCode || '',
    wikidata: meta.wikidata || props.wikidata || null,
    built: meta.built || props.built || null,
    attribution: props.attribution || 'Shapes by WNIT from OpenStreetMap (ODbL)',
    names: names.length,
    ends,
    counts: { 1: level(1).length, 2: level(2).length, 3: smallest },
    listSmallest,
    areas,
    center: center([...shapes.values()], at),
    shapes: { 1: level(1), 2: level(2) },
    labels: level(2).map((s) => at(s.id)).filter(Boolean),
  };
}

/** Where "open it on the map" goes: the area label nearest the middle of the city's shapes. */
function center(shapes, at) {
  const [w, s, e, n] = boxOf(shapes.map((x) => x.geometry));
  const mid = { lon: (w + e) / 2, lat: (s + n) / 2 };
  let best = null;
  for (const x of shapes) {
    const p = x.level === 1 && at(x.id);
    if (!p) continue;
    const d = (p.lon - mid.lon) ** 2 + (p.lat - mid.lat) ** 2;
    if (!best || d < best.d) best = { d, lat: p.lat, lon: p.lon };
  }
  return best ? { lat: best.lat, lon: best.lon } : mid;
}

/** "Austin, Texas", "Paris, France", "Washington, D.C.", "Tokyo, Japan". */
export function placeName(c) {
  if (/,/.test(c.name)) return c.name;
  const region = c.countryCode === 'us' && c.region && c.region !== c.name ? c.region : c.country;
  return region ? `${c.name}, ${region}` : c.name;
}

// ------------------------------------------------------------- map picture

const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (Math.max(-85, Math.min(85, lat)) * Math.PI) / 360));
const rad = (deg) => (deg * Math.PI) / 180;

function boxOf(geoms) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const g of geoms) {
    for (const ring of rings(g)) {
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

function rings(g) {
  if (g?.type === 'Polygon') return g.coordinates;
  if (g?.type === 'MultiPolygon') return g.coordinates.flat();
  return [];
}

/** Douglas-Peucker: the points of a line that keep it within `tol` of where it was. */
export function simplify(pts, tol) {
  if (pts.length <= 4) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  const t2 = tol * tol;
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = pts[a];
    const dx = pts[b][0] - ax;
    const dy = pts[b][1] - ay;
    const len2 = dx * dx + dy * dy;
    let max = 0;
    let idx = -1;
    for (let i = a + 1; i < b; i++) {
      const px = pts[i][0] - ax;
      const py = pts[i][1] - ay;
      const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      const d2 = (px - t * dx) ** 2 + (py - t * dy) ** 2;
      if (d2 > max) {
        max = d2;
        idx = i;
      }
    }
    if (max > t2) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

const num = (v) => String(Math.round(v * 10) / 10);

/** A ring as SVG path data, in relative steps to one decimal: "M12 3.4l5-1.2…z", or '' if it's a speck. */
function ringPath(ring, project) {
  const pts = simplify(ring.map(project), TOLERANCE).map(([x, y]) => [Math.round(x * 10) / 10, Math.round(y * 10) / 10]);
  if (pts.length < 4) return '';
  let area = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) area += (pts[j][0] + pts[i][0]) * (pts[j][1] - pts[i][1]);
  if (Math.abs(area / 2) < 1.5) return '';
  let d = `M${num(pts[0][0])} ${num(pts[0][1])}l`;
  const steps = [];
  for (let i = 1; i < pts.length - 1; i++) steps.push(`${num(pts[i][0] - pts[i - 1][0])} ${num(pts[i][1] - pts[i - 1][1])}`);
  d += steps.join(' ').replace(/ -/g, '-');
  return `${d}z`;
}

/** Text that fits: a long name on two lines, split at the space nearest its middle. */
function lines(name) {
  const up = name.toLocaleUpperCase('en');
  if (up.length <= 16 || !up.includes(' ')) return [up];
  let best = -1;
  for (let i = up.indexOf(' '); i >= 0; i = up.indexOf(' ', i + 1)) if (best < 0 || Math.abs(i - up.length / 2) < Math.abs(best - up.length / 2)) best = i;
  return [up.slice(0, best), up.slice(best + 1)];
}

/** The city's neighborhoods as an SVG picture: colored shapes, area edges, and the names that fit. */
export function mapSvg(c) {
  const all = [...c.shapes[1], ...c.shapes[2]].map((s) => s.geometry);
  const [w, s, e, n] = boxOf(all);
  const spanX = rad(e - w);
  const spanY = mercY(n) - mercY(s);
  const pad = 8;
  const scale = (MAP_SIZE - 2 * pad) / Math.max(spanX, spanY);
  const width = Math.round(spanX * scale + 2 * pad);
  const height = Math.round(spanY * scale + 2 * pad);
  const project = ([lon, lat]) => [pad + rad(lon - w) * scale, pad + (mercY(n) - mercY(lat)) * scale];

  const fills = new Map();
  for (const sh of [...c.shapes[2]].sort((a, b) => cmp(a.id, b.id))) {
    const d = rings(sh.geometry).map((r) => ringPath(r, project)).join('');
    if (!d) continue;
    const slot = (Number(sh.color) || 0) % 6;
    fills.set(slot, (fills.get(slot) || '') + d);
  }
  const edges = [...c.shapes[1]]
    .sort((a, b) => cmp(a.id, b.id))
    .flatMap((sh) => rings(sh.geometry).map((r) => ringPath(r, project)))
    .join('');

  // Names, biggest neighborhoods first, each only where it overlaps none already placed.
  const placed = [];
  const texts = [];
  const lh = FONT * 1.15;
  for (const p of [...c.labels].sort((a, b) => b.km2 - a.km2 || cmp(a.name, b.name))) {
    const [x, y] = project([p.lon, p.lat]);
    const ls = lines(p.name);
    const tw = Math.max(...ls.map((l) => l.length)) * FONT * 0.72 + 4;
    const th = ls.length * lh + 2;
    const box = [x - tw / 2, y - th / 2, x + tw / 2, y + th / 2];
    if (box[0] < 2 || box[1] < 2 || box[2] > width - 2 || box[3] > height - 2) continue;
    if (placed.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue;
    placed.push(box);
    const y0 = y - ((ls.length - 1) * lh) / 2 + FONT * 0.36;
    texts.push(
      ls.length === 1
        ? `<text x="${num(x)}" y="${num(y0)}">${esc(ls[0])}</text>`
        : `<text x="${num(x)}" y="${num(y0)}">${ls.map((l, i) => `<tspan x="${num(x)}"${i ? ` dy="${num(lh)}"` : ''}>${esc(l)}</tspan>`).join('')}</text>`,
    );
  }

  // The app's tints (src/hoodmap.js THEME), stronger here: there's no basemap under them.
  const light = ['#7950f2', '#f06595', '#fab005', '#12b886', '#ff6b6b', '#adb5bd'];
  const dark = ['#9775fa', '#f783ac', '#ffd43b', '#38d9a9', '#ff8787', '#ced4da'];
  const css =
    light.map((col, i) => `.c${i}{fill:${col}}`).join('') +
    `path{stroke-linejoin:round}.f{fill-opacity:.34;fill-rule:evenodd;stroke:#fff;stroke-width:.8}` +
    `.a{fill:none;stroke:rgba(52,44,40,.55);stroke-width:1.3}` +
    `text{font:700 ${FONT}px system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;letter-spacing:.05em;text-anchor:middle;` +
    `fill:rgba(60,46,40,.95);stroke:rgba(246,247,248,.92);stroke-width:3px;paint-order:stroke;stroke-linejoin:round}` +
    `@media (prefers-color-scheme:dark){${dark.map((col, i) => `.c${i}{fill:${col}}`).join('')}` +
    `.f{fill-opacity:.3;stroke:#1b2330}.a{stroke:rgba(222,230,240,.5)}text{fill:#e9edf3;stroke:rgba(27,35,48,.92)}}`;

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">` +
    `<title>Neighborhoods in ${esc(placeName(c))}</title><style>${css}</style>` +
    [...fills.keys()]
      .sort()
      .map((slot) => `<path class="f c${slot}" d="${fills.get(slot)}"/>`)
      .join('') +
    (edges ? `<path class="a" d="${edges}"/>` : '') +
    texts.join('') +
    `</svg>\n`
  );
}

// ------------------------------------------------------------- pages

const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const fmt = (n) => n.toLocaleString('en-US');
/** A link that opens the app with the pin there: the card names it and the map outlines it. */
const pin = (p, zoom) => `/#${p.lat.toFixed(5)},${p.lon.toFixed(5)}${zoom ? `,${zoom}` : ''}`;
const link = (x) => (x.at ? `<a href="${pin(x.at)}">${esc(x.name)}</a>` : esc(x.name));
const longDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });

function head({ title, description, path, extra = '' }) {
  return `<!doctype html>
<html lang="en">
  <head>
    <!-- Made by scripts/seo/build-pages.mjs: change that, not this. -->
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${esc(title)}</title>
    <meta name="description" content="${esc(description)}" />
    <link rel="canonical" href="${SITE}${path}" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="What Neighborhood Is This?" />
    <meta property="og:title" content="${esc(title)}" />
    <meta property="og:description" content="${esc(description)}" />
    <meta property="og:url" content="${SITE}${path}" />
    <meta property="og:image" content="${SITE}/icons/share-card.jpg" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="theme-color" content="#e8590c" />
    <link rel="icon" href="/icons/icon.svg" type="image/svg+xml" />
    <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />
    <link rel="stylesheet" href="/neighborhoods/pages.css" />
    <script>
      try {
        var t = localStorage.getItem('wnit.theme');
        if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
      } catch (e) {}
    </script>${extra}
  </head>
  <body>
    <header class="top">
      <a class="brand" href="/"><img src="/icons/icon.svg" width="28" height="28" alt="" />What Neighborhood Is This?</a>
      <a class="btn" href="/">Find my neighborhood</a>
    </header>
    <main>
`;
}

function foot(attribution) {
  return `    </main>
    <footer>
      <p>${esc(attribution)}. © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors.</p>
      <p><a href="/">What Neighborhood Is This?</a> · <a href="/neighborhoods/">Neighborhood maps</a> · <a href="/privacy.html">Privacy</a></p>
    </footer>
  </body>
</html>
`;
}

const jsonLd = (data) => `\n    <script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;

/** Up to `n` other cities, nearest first. */
function nearby(c, all, n = 8) {
  const d = (o) => {
    const dy = o.center.lat - c.center.lat;
    const dx = (o.center.lon - c.center.lon) * Math.cos(rad(c.center.lat));
    return dx * dx + dy * dy;
  };
  return all
    .filter((o) => o.id !== c.id)
    .sort((a, b) => d(a) - d(b) || cmp(a.id, b.id))
    .slice(0, n);
}

export function cityPage(c, all) {
  const place = placeName(c);
  const path = `/neighborhoods/${c.id}/`;
  const shown = c.counts[2];
  const title = `Neighborhoods in ${place}: Map and List of All ${fmt(c.names)}`;
  const span = c.ends ? `, from ${c.ends[0]} to ${c.ends[1]}` : '';
  const description = `All ${fmt(c.names)} neighborhoods in ${place}, listed by area and on one map${span}. Tap a name to see its outline.`;
  const ld = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'What Neighborhood Is This?', item: `${SITE}/` },
          { '@type': 'ListItem', position: 2, name: 'Neighborhood maps', item: `${SITE}/neighborhoods/` },
          { '@type': 'ListItem', position: 3, name: c.name, item: `${SITE}${path}` },
        ],
      },
      {
        '@type': 'WebPage',
        name: title,
        url: `${SITE}${path}`,
        ...(c.built ? { dateModified: c.built } : {}),
        about: { '@type': 'City', name: place, ...(c.wikidata ? { sameAs: `https://www.wikidata.org/wiki/${c.wikidata}` } : {}) },
        primaryImageOfPage: `${SITE}${path}map.svg`,
      },
    ],
  };

  const areas = c.areas
    .map((a) => {
      const list = a.hoods.length
        ? `\n          <ul>\n${a.hoods
            .map((h) => `            <li>${link(h)}${h.parts.length ? ` <span class="parts">${h.parts.map(link).join(' · ')}</span>` : ''}</li>`)
            .join('\n')}\n          </ul>`
        : '';
      return `        <section>\n          <h3>${link(a)}</h3>${list}\n        </section>`;
    })
    .join('\n');
  const more = c.listSmallest ? '' : `\n      <p class="note">Plus ${fmt(c.counts[3])} smaller named places, on <a href="${pin(c.center, 12)}">the live map</a>.</p>`;
  const others = nearby(c, all);

  return (
    head({ title, description, path, extra: jsonLd(ld) }) +
    `      <nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> › <a href="/neighborhoods/">Neighborhood maps</a> › ${esc(c.name)}</nav>
      <h1>Neighborhoods in ${esc(place)}</h1>
      <p class="lead">${fmt(c.names)} named neighborhoods${esc(span)}, in ${fmt(c.counts[1])} areas. Tap a name to see it outlined on the live map.</p>
      <p class="ctas"><a class="btn" href="${pin(c.center, 12)}">Open ${esc(c.name)} on the map</a></p>
      <figure class="map">
        <a href="map.svg"><img src="map.svg" alt="Map of ${esc(c.name)}'s ${fmt(shown)} neighborhoods, each outlined in its own color" /></a>
        <figcaption>${fmt(shown)} neighborhoods. Colors only tell neighbors apart. <a href="map.svg">Full size</a></figcaption>
      </figure>
      <h2>All neighborhoods in ${esc(c.name)}, by area</h2>
      <div class="areas">
${areas}
      </div>${more}
      <h2>Where the names come from</h2>
      <p>The names people use: OpenStreetMap's neighborhood labels, ${c.countryCode === 'us' ? "the City's own areas where it has them, " : 'official districts where they exist, '}and the streets and rivers their edges follow. Nobody owns the word "neighborhood", so edges are a best guess. A name missing or wrong? Add it on <a href="https://www.openstreetmap.org/">OpenStreetMap</a> and the next build picks it up.${c.built ? ` Built ${longDate(c.built)}.` : ''}</p>
      <h2>More neighborhood maps</h2>
      <ul class="cities">
${others.map((o) => `        <li><a href="/neighborhoods/${o.id}/">${esc(placeName(o))}</a></li>`).join('\n')}
      </ul>
      <p><a href="/neighborhoods/">All ${fmt(all.length)} cities</a></p>
` +
    foot(c.attribution)
  );
}

export function indexPage(all) {
  const title = `Neighborhood Maps of ${fmt(all.length)} Cities: Every Neighborhood, Named and Outlined`;
  const description = `Maps and lists of every neighborhood in ${fmt(all.length)} cities, from ${['Austin', 'London', 'Tokyo'].filter((n) => all.some((c) => c.name === n)).join(', ') || 'around the world'} and more. Free, no sign-up.`;
  const countries = new Map();
  for (const c of all) {
    const key = c.country || 'Elsewhere';
    if (!countries.has(key)) countries.set(key, []);
    countries.get(key).push(c);
  }
  // The US first (most searches are from there), then the rest by name.
  const order = [...countries.keys()].sort((a, b) => (b === 'United States') - (a === 'United States') || cmp(a, b));
  const cityLink = (c) => `<a href="/neighborhoods/${c.id}/">${esc(c.name)}</a> <span class="n">${fmt(c.names)}</span>`;
  const sections = order.map((country) => {
    const cs = countries.get(country).sort((a, b) => cmp(a.name, b.name));
    if (country !== 'United States') return `      <section>\n        <h2>${esc(country)}</h2>\n        <ul class="cities">\n${cs.map((c) => `          <li>${cityLink(c)}</li>`).join('\n')}\n        </ul>\n      </section>`;
    const states = new Map();
    for (const c of cs) {
      const st = c.region || '';
      if (!states.has(st)) states.set(st, []);
      states.get(st).push(c);
    }
    const rows = [...states.keys()]
      .sort(cmp)
      .map((st) => `          <li>${st && !/,/.test(states.get(st)[0].name) ? `<b>${esc(st)}:</b> ` : ''}${states.get(st).map(cityLink).join(' · ')}</li>`)
      .join('\n');
    return `      <section>\n        <h2>${esc(country)}</h2>\n        <ul class="states">\n${rows}\n        </ul>\n      </section>`;
  });
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'What Neighborhood Is This?', item: `${SITE}/` },
      { '@type': 'ListItem', position: 2, name: 'Neighborhood maps', item: `${SITE}/neighborhoods/` },
    ],
  };
  return (
    head({ title, description, path: '/neighborhoods/', extra: jsonLd(ld) }) +
    `      <nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> › Neighborhood maps</nav>
      <h1>Neighborhood maps</h1>
      <p class="lead">Every neighborhood in ${fmt(all.length)} cities, named and outlined. The number is how many neighborhoods each has.</p>
${sections.join('\n')}
` +
    foot('Shapes by WNIT from OpenStreetMap (ODbL), Wikidata (CC0) and, in the US, Zillow neighborhood boundaries (CC BY-SA 3.0)')
  );
}

export function sitemap(all) {
  const url = (loc, lastmod) => `  <url>\n    <loc>${SITE}${loc}</loc>${lastmod ? `\n    <lastmod>${lastmod}</lastmod>` : ''}\n  </url>`;
  const newest = all.map((c) => c.built || '').sort().at(-1);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Made by scripts/seo/build-pages.mjs: change that, not this. -->
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${[url('/'), url('/neighborhoods/', newest), ...all.map((c) => url(`/neighborhoods/${c.id}/`, c.built))].join('\n')}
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
  const all = cityPages(maps);
  const dir = join(root, 'neighborhoods');
  await mkdir(dir, { recursive: true });
  let changed = 0;
  for (const c of all) {
    await mkdir(join(dir, c.id), { recursive: true });
    changed += await writeIfChanged(join(dir, c.id, 'index.html'), cityPage(c, all));
    changed += await writeIfChanged(join(dir, c.id, 'map.svg'), mapSvg(c));
  }
  changed += await writeIfChanged(join(dir, 'index.html'), indexPage(all));
  changed += await writeIfChanged(join(root, 'sitemap.xml'), sitemap(all));
  // city folders this build didn't write
  const keep = new Set(all.map((c) => c.id));
  let removed = 0;
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    if (ent.isDirectory() && !keep.has(ent.name)) {
      await rm(join(dir, ent.name), { recursive: true, force: true });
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
  log(`city pages: ${r.cities} cities, ${r.changed} files changed, ${r.removed} old city folders removed`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.stack || err.message);
    process.exit(1);
  });
}
