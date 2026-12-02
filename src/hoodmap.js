// WNIT's own neighborhood maps, one city at a time (data/hoods/index.json lists them).
//
// Shapes come from scripts/hoodmap/ (see docs/NEIGHBORHOOD-MAP.md): three
// nested levels, each covering the whole city, each shape inside exactly one
// shape of the level above:
//
//   1  areas           the City's planning areas, renamed where people use another name
//   2  neighborhoods   areas split into the well-known neighborhoods inside them
//   3  every label     one shape per OpenStreetMap neighborhood label
//
// They are drawn so the normal map stays the thing you read: a faint tint
// under the streets, buildings and water, thin edges, and quiet names in
// place of the basemap's own neighborhood labels. "auto" shows the level that
// suits the zoom.
//
// It's on by default. A small switcher (shown only when the map is near a
// city that has a map) picks a level or turns it off, and the choice is
// remembered on the device. A city's data downloads only once the map shows
// it up close.
import { emptyReport } from './answer.js';
import { bboxOf, pointInGeometry, sameName } from './hood.js';

export const HOOD_MODES = ['auto', 'areas', 'neighborhoods', 'labels', 'off'];
export const MODE_INFO = {
  auto: { label: 'Auto', short: 'Auto', blurb: 'Bigger areas when zoomed out, smaller ones as you zoom in' },
  areas: { label: 'Areas', short: 'Areas', level: 1, blurb: 'The biggest shapes: official districts or planning areas, under the names people use' },
  neighborhoods: { label: 'Neighborhoods', short: 'Hoods', level: 2, blurb: 'Areas split into the well-known neighborhoods inside them' },
  labels: { label: 'Every label', short: 'Labels', level: 3, blurb: 'One shape for every neighborhood label on OpenStreetMap' },
  off: { label: 'Off', short: 'Off', blurb: 'Just the normal map' },
};
/** Zoom range [from, to) in which "auto" shows each level. */
export const AUTO_ZOOM = { 1: [0, 11.8], 2: [11.8, 13.4], 3: [13.4, 24] };
const LEVELS = [1, 2, 3];
const BASEMAP_HOOD_CLASSES = ['neighbourhood', 'suburb', 'quarter'];

// Tints: four well-separated hues for the colors neighbors use most (violet,
// pink, amber, teal), then coral and gray. They avoid park green, water blue
// and the orange of the answer outline. Same slot, same hue in both themes.
export const THEME = {
  light: {
    colors: ['#7950f2', '#f06595', '#fab005', '#12b886', '#ff6b6b', '#adb5bd'],
    fill: 0.2,
    line: 'rgba(52, 44, 40, 0.5)',
    text: 'rgba(60, 46, 40, 0.95)',
    halo: 'rgba(246, 247, 248, 0.92)',
  },
  // on the night basemap (src/mapstyle.js): blue-gray land, light streets
  dark: {
    colors: ['#9775fa', '#f783ac', '#ffd43b', '#38d9a9', '#ff8787', '#ced4da'],
    fill: 0.18,
    line: 'rgba(222, 230, 240, 0.4)',
    text: '#e9edf3',
    halo: 'rgba(27, 35, 48, 0.92)',
  },
};
const TEXT_SIZE = {
  1: ['interpolate', ['linear'], ['zoom'], 9, 9.5, 12, 12.5],
  2: ['interpolate', ['linear'], ['zoom'], 11, 10, 14, 13],
  3: ['interpolate', ['linear'], ['zoom'], 13, 10.5, 16, 14],
};

/** The level "auto" shows at a zoom. */
export function levelForZoom(zoom) {
  return LEVELS.find((l) => zoom >= AUTO_ZOOM[l][0] && zoom < AUTO_ZOOM[l][1]) ?? 3;
}

const STORAGE_KEY = 'wnit.hoods';
/** Below this zoom the map is too far out for neighborhoods (and their data isn't downloaded). */
export const MIN_ZOOM = 8;

/** The mode this device chose last time, or "auto". */
export function initialMode(storage) {
  try {
    const saved = storage?.getItem(STORAGE_KEY);
    if (HOOD_MODES.includes(saved)) return saved;
  } catch {
    /* storage blocked: use the default */
  }
  return 'auto';
}

export function rememberMode(mode, storage) {
  try {
    storage?.setItem(STORAGE_KEY, mode);
  } catch {
    /* storage blocked: fine, it just won't be remembered */
  }
}

// ------------------------------------------------------------------ data

export const INDEX_URL = 'data/hoods/index.json';

const inBox = ([[w, s], [e, n]], lon, lat) => lon >= w && lon <= e && lat >= s && lat <= n;
const boxesOverlap = ([[w, s], [e, n]], west, south, east, north) => east >= w && west <= e && north >= s && south <= n;

/**
 * Every city with a neighborhood map. data/hoods/index.json lists them (a
 * few hundred bytes each); a city's own file downloads only when the map
 * shows it, or a lookup lands in it.
 */
export function createHoodData({ indexUrl = INDEX_URL, fetchImpl = (...a) => globalThis.fetch(...a) } = {}) {
  const base = new URL(indexUrl, globalThis.location?.href || 'http://localhost/');
  const getJson = async (url) => {
    const res = await fetchImpl(url.toString());
    if (!res.ok) throw new Error(`Neighborhood map HTTP ${res.status}`);
    return res.json();
  };
  let indexPromise = null;
  let cities = null; // the list, once loaded
  const loaded = new Map(); // city id -> {meta, data, shapes}
  const pending = new Map(); // city id -> promise
  let merged = null;
  let coverage = null;

  function list() {
    indexPromise ||= getJson(base)
      .then((j) => (cities = j.cities))
      .catch((err) => {
        indexPromise = null;
        throw err;
      });
    return indexPromise;
  }

  function rebuild() {
    const all = [...loaded.values()];
    merged = { type: 'FeatureCollection', features: all.flatMap((c) => c.data.features) };
    // Where the map has shapes: the outer edges of each city's top level.
    coverage = {
      type: 'MultiPolygon',
      coordinates: all
        .flatMap((c) => c.shapes)
        .filter(({ f }) => f.properties.level === 1)
        .flatMap(({ f }) => (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates))
        .map((rings) => [rings[0]]),
    };
  }

  function loadCity(meta) {
    if (!pending.has(meta.id)) {
      const job = getJson(new URL(meta.file, base))
        .then((data) => {
          const shapes = data.features.filter((f) => f.geometry.type !== 'Point').map((f) => ({ f, box: bboxOf(f.geometry) }));
          loaded.set(meta.id, { meta, data, shapes });
          rebuild();
          return data;
        })
        .catch((err) => {
          pending.delete(meta.id);
          throw err;
        });
      pending.set(meta.id, job);
    }
    return pending.get(meta.id);
  }

  function findIn(city, lat, lon) {
    const hit = {};
    for (const { f, box } of city.shapes) {
      const [[w, s], [e, n]] = box;
      if (lon < w || lon > e || lat < s || lat > n) continue;
      if (pointInGeometry(lon, lat, f.geometry)) hit[f.properties.level] = f;
    }
    return hit[1] || hit[2] || hit[3] ? hit : null;
  }

  return {
    list,
    /** Load every city that overlaps a view (west, south, east, north). */
    async loadIn(west, south, east, north) {
      const metas = (await list()).filter((m) => boxesOverlap(m.bbox, west, south, east, north));
      await Promise.all(metas.map(loadCity));
      return metas;
    },
    /** The shapes around a point, with the city they belong to, or null. */
    async lookup(lat, lon) {
      for (const meta of (await list()).filter((m) => inBox(m.bbox, lon, lat))) {
        await loadCity(meta);
        const hit = findIn(loaded.get(meta.id), lat, lon);
        if (hit) return { city: meta, hit };
      }
      return null;
    },
    // Quick checks that need only the index (false until it has loaded).
    overlaps: (west, south, east, north) => Boolean(cities?.some((m) => boxesOverlap(m.bbox, west, south, east, north))),
    cityAt: (lat, lon) => cities?.find((m) => inBox(m.bbox, lon, lat)) || null,
    get cities() {
      return cities;
    },
    get data() {
      return merged;
    },
    get coverage() {
      return coverage;
    },
  };
}

// ------------------------------------------------------- as a data source

const KEYS = { 3: 'hood-label', 2: 'hood-neighborhood', 1: 'hood-area' };

/** A source for the "?" comparison: what WNIT's own map says about a spot. */
export function createHoodMapSource(hoods) {
  return {
    id: 'hoodmap',
    async lookup(lat, lon) {
      const found = await hoods.lookup(lat, lon);
      if (!found) {
        const names = (hoods.cities || []).map((c) => c.name);
        const where = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] || 'a few cities';
        return emptyReport('hoodmap', { note: `WNIT's own neighborhood map only covers ${where} so far.` });
      }
      const { city, hit } = found;
      const rows = [3, 2, 1]
        .filter((l) => hit[l])
        .map((l) => ({ key: KEYS[l], name: hit[l].properties.name, adminCode: false, weak: false, why: hit[l].properties.why }))
        .filter((row, i, all) => all.findIndex((r) => sameName(r.name, row.name)) === i);
      const finest = hit[3] || hit[2] || hit[1];
      return emptyReport('hoodmap', {
        neighborhoods: rows,
        settlement: { name: city.name, kind: 'city' },
        settlementStatus: 'in',
        region: city.region || null,
        country: city.country || null,
        countryCode: city.countryCode || null,
        outline: { name: finest.properties.name, geometry: finest.geometry, from: 'hoodmap' },
        hoodmap: { city: city.name, names: { 1: hit[1]?.properties.name, 2: hit[2]?.properties.name, 3: hit[3]?.properties.name }, shapes: hit },
      });
    },
  };
}

/**
 * The same report, told at one level of the map: the shape you can see at
 * this zoom is the answer, the bigger ones it sits in come after it, and its
 * outline is drawn. Smaller names stay in `hoodmap.smaller` for the "?" panel.
 */
export function atLevel(report, level) {
  const shapes = report?.hoodmap?.shapes;
  if (!shapes || !level) return report;
  const from = [level, level - 1, level - 2].find((l) => shapes[l]) ?? [3, 2, 1].find((l) => shapes[l]);
  if (!from) return report;
  const names = [];
  for (let l = from; l >= 1; l--) {
    const name = shapes[l]?.properties.name;
    if (name && !names.some((n) => sameName(n.name, name))) {
      names.push({ key: KEYS[l], name, adminCode: false, weak: false, why: shapes[l].properties.why });
    }
  }
  const smaller = [3, 2].filter((l) => l > from && shapes[l] && !names.some((n) => sameName(n.name, shapes[l].properties.name)))
    .map((l) => shapes[l].properties.name);
  const shape = shapes[from];
  return {
    ...report,
    neighborhoods: names,
    outline: { name: shape.properties.name, geometry: shape.geometry, from: 'hoodmap' },
    hoodmap: { ...report.hoodmap, level: from, smaller: [...new Set(smaller)] },
  };
}

// ------------------------------------------------------------- map layers

/**
 * Draws the shapes on a MapLibre map and keeps them there across style
 * changes (dark mode). setMode() switches level; "off" restores the basemap.
 */
export function createHoodLayers(map, hoods, { isDark = () => false, onUpdate = () => {} } = {}) {
  let mode = 'off';
  let styleReady = false;
  const originalFilters = new Map();

  const ids = (l) => ({ fill: `hoods-fill-${l}`, line: `hoods-line-${l}`, label: `hoods-label-${l}` });

  function anchors(layers) {
    const at = (pred) => layers.find(pred)?.id;
    const lastRoad = layers.findLastIndex((l) => l['source-layer'] === 'transportation' && l.type === 'line');
    return {
      // under water lines, buildings and roads: only land gets tinted
      fill: at((l) => l['source-layer'] === 'waterway') || at((l) => l['source-layer'] === 'building') || at((l) => l.type === 'line'),
      // edges just above the roads, so an edge that follows a street stays visible
      line: layers[lastRoad + 1]?.id,
      // names just under the town and city names
      label: at((l) => l.type === 'symbol' && l['source-layer'] === 'place'),
    };
  }

  function install() {
    if (!hoods.data || !styleReady) return;
    const existing = map.getSource('hoods');
    if (existing) {
      // another city arrived: same layers, more shapes
      if (existing._wnitData !== hoods.data) {
        existing.setData(hoods.data);
        existing._wnitData = hoods.data;
        originalFilters.size && basemapLabels(mode !== 'off');
      }
      return;
    }
    const t = isDark() ? THEME.dark : THEME.light;
    const where = anchors(map.getStyle().layers);
    map.addSource('hoods', { type: 'geojson', data: hoods.data, attribution: 'Neighborhood shapes: WNIT' });
    map.getSource('hoods')._wnitData = hoods.data;
    const shape = (l) => ['all', ['==', ['get', 'level'], l], ['!=', ['geometry-type'], 'Point']];
    const point = (l) => ['all', ['==', ['get', 'level'], l], ['==', ['geometry-type'], 'Point']];
    const palette = ['match', ['%', ['get', 'color'], t.colors.length], ...t.colors.flatMap((c, i) => [i, c]), t.colors[0]];
    for (const l of LEVELS) {
      const id = ids(l);
      map.addLayer({ id: id.fill, type: 'fill', source: 'hoods', filter: shape(l), paint: { 'fill-color': palette, 'fill-opacity': t.fill } }, where.fill);
      map.addLayer(
        {
          id: id.line,
          type: 'line',
          source: 'hoods',
          filter: shape(l),
          layout: { 'line-join': 'round' },
          paint: { 'line-color': t.line, 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.6, 13, 1.1, 16, 1.8] },
        },
        where.line,
      );
      map.addLayer(
        {
          id: id.label,
          type: 'symbol',
          source: 'hoods',
          filter: point(l),
          layout: {
            'text-field': ['get', 'name'],
            'text-font': ['Noto Sans Bold'],
            'text-size': TEXT_SIZE[l],
            'text-transform': 'uppercase',
            'text-letter-spacing': 0.08,
            'text-max-width': 8,
            'text-padding': 3,
            'symbol-sort-key': ['get', 'rank'],
          },
          paint: { 'text-color': t.text, 'text-halo-color': t.halo, 'text-halo-width': 1.4, 'text-halo-blur': 0.5 },
        },
        where.label,
      );
    }
    originalFilters.clear();
    apply();
  }

  /** Hide the basemap's own neighborhood labels where we draw ours (and only there). */
  function basemapLabels(hide) {
    for (const layer of map.getStyle().layers) {
      if (layer.type !== 'symbol' || layer['source-layer'] !== 'place') continue;
      if (!originalFilters.has(layer.id)) originalFilters.set(layer.id, layer.filter ?? null);
      const original = originalFilters.get(layer.id);
      const ours = ['all', ['match', ['get', 'class'], BASEMAP_HOOD_CLASSES, true, false], ['within', hoods.coverage]];
      map.setFilter(layer.id, hide ? (original ? ['all', original, ['!', ours]] : ['!', ours]) : original);
    }
  }

  function apply() {
    if (!map.getSource('hoods')) return;
    const fixed = MODE_INFO[mode]?.level;
    for (const l of LEVELS) {
      const visible = mode === 'auto' || fixed === l;
      const [from, to] = mode === 'auto' ? AUTO_ZOOM[l] : [0, 24];
      for (const id of Object.values(ids(l))) {
        map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
        map.setLayerZoomRange(id, from, to);
      }
    }
    basemapLabels(mode !== 'off');
  }

  map.on('style.load', () => {
    styleReady = true;
    originalFilters.clear();
    install();
  });

  /** Is the map showing a city with a neighborhood map, close enough to draw it? */
  function nearby() {
    if (map.getZoom() < MIN_ZOOM) return false;
    const b = map.getBounds();
    return hoods.overlaps(b.getWest(), b.getSouth(), b.getEast(), b.getNorth());
  }

  /** Download what's on screen the first time it's needed, then draw it. */
  async function ensure() {
    if (map.getZoom() < MIN_ZOOM) return;
    await hoods.list(); // a few hundred bytes per city
    onUpdate();
    if (mode === 'off' || !nearby()) return;
    const b = map.getBounds();
    await hoods.loadIn(b.getWest(), b.getSouth(), b.getEast(), b.getNorth());
    install();
    onUpdate();
  }
  map.on('moveend', () => ensure().catch((err) => console.warn('[hoods]', err.message)));

  return {
    get mode() {
      return mode;
    },
    /** The level on screen right now (null when off). */
    get level() {
      return mode === 'off' ? null : MODE_INFO[mode].level || levelForZoom(map.getZoom());
    },
    nearby,
    /** The city in the middle of the map, if it has a neighborhood map. */
    cityInView() {
      const c = map.getCenter();
      return hoods.cityAt(c.lat, c.lng);
    },
    async setMode(next) {
      mode = HOOD_MODES.includes(next) ? next : 'auto';
      await ensure();
      apply();
    },
  };
}

// --------------------------------------------------------------- switcher

const ICON = {
  layers: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 2.5 8 12 13l9.5-5L12 3Z"/><path d="m2.5 12.5 9.5 5 9.5-5"/><path d="m2.5 17 9.5 5 9.5-5"/></svg>',
  collapse: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 15 6-6 6 6"/></svg>',
};

/**
 * The small "Neighborhood map" control. It shows only while the map is near
 * the covered city, and folds into a "Neighborhoods" pill (remembered on the
 * device; folded by default on phones).
 */
export function mountSwitcher(layers, { onChange = () => {}, storage = null, narrow = false } = {}) {
  const box = document.createElement('div');
  box.className = 'hoodbar';
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', 'Neighborhood map');
  box.hidden = true;

  const pill = document.createElement('button');
  pill.type = 'button';
  pill.className = 'hoodbar-pill';
  pill.innerHTML = `${ICON.layers}<span>Neighborhoods</span>`;
  pill.setAttribute('aria-controls', 'hoodbar-panel');
  pill.setAttribute('aria-expanded', 'false');
  pill.title = 'Show the neighborhood map options';

  const panel = document.createElement('div');
  panel.id = 'hoodbar-panel';
  panel.className = 'hoodbar-panel';
  const head = document.createElement('div');
  head.className = 'hoodbar-head';
  const title = document.createElement('p');
  title.className = 'hoodbar-title';
  const where = document.createElement('span');
  title.append('Neighborhood map ', where);
  const fold = document.createElement('button');
  fold.type = 'button';
  fold.className = 'hoodbar-fold';
  fold.innerHTML = ICON.collapse;
  fold.setAttribute('aria-label', 'Hide these options');
  fold.title = 'Hide';
  head.append(title, fold);

  let folded = (() => {
    try {
      const saved = storage?.getItem('wnit.hoodbar');
      if (saved) return saved === 'folded';
    } catch {
      /* storage blocked */
    }
    return narrow;
  })();
  const setFolded = (value, remember = true) => {
    folded = value;
    box.toggleAttribute('data-folded', folded);
    pill.setAttribute('aria-expanded', String(!folded));
    if (remember) {
      try {
        storage?.setItem('wnit.hoodbar', folded ? 'folded' : 'open');
      } catch {
        /* storage blocked: fine */
      }
    }
  };
  pill.addEventListener('click', () => setFolded(false));
  fold.addEventListener('click', () => {
    setFolded(true);
    pill.focus();
  });
  setFolded(folded, false);

  const row = document.createElement('div');
  row.className = 'hoodbar-modes';
  const status = document.createElement('p');
  status.className = 'hoodbar-status';
  const buttons = HOOD_MODES.map((m) => {
    const b = document.createElement('button');
    b.type = 'button';
    const long = document.createElement('span');
    long.className = 'long';
    long.textContent = MODE_INFO[m].label;
    const short = document.createElement('span');
    short.className = 'short';
    short.textContent = MODE_INFO[m].short;
    short.setAttribute('aria-hidden', 'true');
    b.append(long, short);
    b.title = MODE_INFO[m].blurb;
    b.dataset.mode = m;
    b.addEventListener('click', async () => {
      try {
        await layers.setMode(m);
        onChange(m);
        sync();
      } catch {
        sync();
        status.textContent = "Couldn't load the neighborhood map. Check your connection and try again.";
      }
    });
    return b;
  });
  row.append(...buttons);
  panel.append(head, row, status);
  box.append(pill, panel);
  document.body.append(box);

  const LEVEL_MODE = { 1: 'areas', 2: 'neighborhoods', 3: 'labels' };
  function sync() {
    box.hidden = !layers.nearby();
    const city = layers.cityInView();
    where.textContent = city ? `· ${city.name}` : '';
    for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.mode === layers.mode));
    const l = layers.level;
    if (!l) status.textContent = MODE_INFO.off.blurb;
    else {
      const info = MODE_INFO[LEVEL_MODE[l]];
      const count = city?.counts?.[l] ? ` (${city.counts[l]} in ${city.name})` : '';
      status.textContent = layers.mode === 'auto' ? `At this zoom: ${info.label.toLowerCase()}${count}. ${info.blurb}.` : `${info.blurb}${count}.`;
    }
  }
  sync();
  return {
    sync,
    element: box,
    get folded() {
      return folded;
    },
  };
}
