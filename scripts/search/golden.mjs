#!/usr/bin/env node
// How well search ranks places: searches with the answer a person most likely means, from
// where they're looking. Run it against a built search index after changing how places are
// scored (src/search.js, build.mjs), to see what got better and what got worse.
//
//   node scripts/search/golden.mjs --index out/search --maps data/hoods --maps .cache/hoods
//   node scripts/search/golden.mjs --index https://<cdn>/search/ -v
//
// --index   a built index (a folder, or the URL it's served from)
// --maps    folders of city maps (*.json): the ones whose box holds the spot are searched too,
//           as the page searches the city maps it has loaded (src/app.js pageEntries)
// -v        every search, not only the misses
//
// Prints one line per miss and a total; exits 0 either way (it's a measure, not a gate).

import { readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { cityMapEntries, createPlaceIndex, kmBetween, rank } from '../../src/search.js';

const AUSTIN = [30.298, -97.705]; // Mueller
const CHICAGO = [41.88, -87.63];
const BERLIN = [52.52, 13.4];
const NYC = [40.73, -73.99];
const LONDON = [51.51, -0.12];
const SF = [37.77, -122.42];
const TOKYO = [35.68, 139.76];
const PARIS = [48.857, 2.35];

// [from, typed, the name (or part of it) meant, where it is (part of it), at most this far down]
export const GOLDEN = [
  [AUSTIN, 'berk', 'Berkeley', 'California', 1], // not Berkley Square, a small label nearby
  [AUSTIN, 'ber', 'Berlin', 'Germany', 1],
  [AUSTIN, 'hy', 'Hyde Park', 'Austin', 1],
  [AUSTIN, 'hyde', 'Hyde Park', 'Austin', 1],
  [AUSTIN, 'zil', 'Zilker', 'Austin', 1],
  [AUSTIN, 'mue', 'Mueller', 'Austin', 1],
  [AUSTIN, 'mu', 'Mueller', 'Austin', 3],
  [AUSTIN, 'au', 'Austin', 'Texas', 1],
  [AUSTIN, 'par', 'Paris', 'France', 1],
  [AUSTIN, 'san', 'San Antonio', 'Texas', 1],
  [AUSTIN, 'dal', 'Dallas', 'Texas', 1],
  [AUSTIN, 'hou', 'Houston', 'Texas', 1],
  [AUSTIN, 'round', 'Round Rock', 'Texas', 1],
  [AUSTIN, 'pf', 'Pflugerville', 'Texas', 1],
  [AUSTIN, 'new', 'New York City', 'New York', 1],
  [AUSTIN, 'lon', 'London', 'England', 1],
  [AUSTIN, 'cla', 'Clarksville', 'Austin', 2],
  [AUSTIN, 'bou', 'Bouldin', 'Austin', 2],
  [AUSTIN, 'tex', 'Texas', '', 1],
  [AUSTIN, 'cal', 'California', '', 1],
  [AUSTIN, 'me', 'Mexico', '', 3],
  [AUSTIN, 'tok', 'Tokyo', '', 1],
  [AUSTIN, 'chi', 'Chicago', 'Illinois', 2], // or China
  [AUSTIN, 'sea', 'Seattle', 'Washington', 1],
  [AUSTIN, 'tra', 'Travis Heights', 'Austin', 3],
  [CHICAGO, 'hyde', 'Hyde Park', 'Chicago', 1],
  [CHICAGO, 'wick', 'Wicker Park', 'Chicago', 1],
  [CHICAGO, 'pil', 'Pilsen', 'Chicago', 1],
  [CHICAGO, 'lin', 'Lincoln Park', 'Chicago', 2],
  [CHICAGO, 'mil', 'Milwaukee', 'Wisconsin', 2],
  [CHICAGO, 'ber', 'Berlin', 'Germany', 2],
  [CHICAGO, 'au', 'Austin', 'Texas', 4], // Chicago has an Austin of its own
  [BERLIN, 'kreuz', 'Kreuzberg', 'Berlin', 1],
  [BERLIN, 'neu', 'Neukölln', 'Berlin', 2],
  [BERLIN, 'pa', 'Paris', 'France', 2], // Pankow is fair too
  [BERLIN, 'mi', 'Mitte', 'Berlin', 3],
  [BERLIN, 'mü', 'Munich', '', 2],
  [NYC, 'will', 'Williamsburg', 'New York', 1],
  [NYC, 'bro', 'Brooklyn', '', 1],
  [NYC, 'soho', 'SoHo', 'New York', 1],
  [NYC, 'harl', 'Harlem', 'New York', 1],
  [NYC, 'ber', 'Berlin', 'Germany', 2],
  [LONDON, 'cam', 'Camden Town', 'London', 3],
  [LONDON, 'brix', 'Brixton', 'London', 1],
  [LONDON, 'par', 'Paris', 'France', 1],
  [LONDON, 'man', 'Manchester', 'England', 1],
  [SF, 'berk', 'Berkeley', 'California', 1],
  [SF, 'mis', 'Mission', 'San Francisco', 1],
  [SF, 'oak', 'Oakland', 'California', 1],
  [SF, 'pal', 'Palo Alto', 'California', 1],
  [TOKYO, 'shib', 'Shibuya', '', 1],
  [TOKYO, 'ky', 'Kyoto', '', 1],
  [PARIS, 'mar', 'Marais', '', 3],
  [PARIS, 'lon', 'London', 'England', 1],
];

function args(argv) {
  const a = { maps: [], v: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '-v') a.v = true;
    else if (argv[i] === '--index') a.index = argv[++i];
    else if (argv[i] === '--maps') a.maps.push(argv[++i]);
    else throw new Error(`what's ${argv[i]}?`);
  }
  return a;
}

async function main() {
  const a = args(process.argv.slice(2));
  if (!a.index) throw new Error('--index is needed');
  const remote = /^https?:/.test(a.index);
  const base = remote ? a.index.replace(/\/?$/, '/') : pathToFileURL(resolve(a.index)).href.replace(/\/?$/, '/');
  const index = createPlaceIndex({
    base,
    fetchImpl: remote
      ? undefined
      : async (url) => {
          try {
            const text = await readFile(fileURLToPath(url), 'utf8');
            return { ok: true, json: async () => JSON.parse(text) };
          } catch {
            return { ok: false, status: 404 };
          }
        },
  });
  const maps = a.maps.flatMap((dir) =>
    readdirSync(dir)
      .filter((f) => f.endsWith('.json') && f !== 'index.json')
      .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8'))),
  );
  const pageEntries = ({ lat, lon }) =>
    maps
      .filter(({ properties: p }) => p?.bbox && lon >= p.bbox[0][0] && lon <= p.bbox[1][0] && lat >= p.bbox[0][1] && lat <= p.bbox[1][1])
      .flatMap((d) => cityMapEntries(d));

  let pass = 0;
  for (const [[lat, lon], q, name, where, within] of GOLDEN) {
    const center = { lat, lon };
    // as the search box does (createSuggester): the index and the loaded maps, best first, each place once
    const all = [...rank(pageEntries(center), q, { center, limit: 6 }), ...(await index.search(q, { center, limit: 6 }))];
    const list = [];
    for (const s of all.sort((x, y) => y.score - x.score)) {
      if (!list.some((o) => o.name === s.name && kmBetween(o, s) < 3)) list.push(s);
      if (list.length >= 6) break;
    }
    const at = list.findIndex((s) => s.name.includes(name) && s.where.includes(where)) + 1;
    const ok = at > 0 && at <= within;
    pass += ok;
    if (!ok || a.v) {
      const got = list.slice(0, 4).map((s) => `${s.name} (${s.where.split(',')[0] || s.kind})`).join(' | ');
      console.log(`${ok ? 'ok  ' : 'MISS'} "${q}" from ${lat},${lon}: wanted ${name} (${where || 'any'}) in the top ${within}, got #${at || '-'}: ${got}`);
    }
  }
  console.log(`${pass}/${GOLDEN.length} golden searches`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
