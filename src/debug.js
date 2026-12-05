// ?debug: a panel on the page that shows what the neighborhood map loaded, and any errors.
// For phones, which have no developer tools: open https://whatneighborhoodisthis.com/?debug
// and take a screenshot (or tap Copy and paste it somewhere).
//
// It only shows what this browser already has; nothing is sent anywhere.

export const DEBUG = (() => {
  try {
    return new URLSearchParams(globalThis.location?.search || '').has('debug');
  } catch {
    return false;
  }
})();

const events = []; // [time, text]
const t0 = Date.now();
const since = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const note = (text) => {
  events.push(`${since()} ${text}`);
  if (events.length > 60) events.splice(0, events.length - 60);
};
const short = (url) => {
  try {
    const u = new URL(url, location.href);
    return (u.host === location.host ? '' : u.host) + u.pathname + (u.search ? '?…' : '');
  } catch {
    return String(url).slice(0, 80);
  }
};
const WATCH = /hoods|cloudfront|lambda-url/;

// Start listening as early as possible: this module is imported before the app runs.
if (DEBUG) {
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input?.url;
    if (!WATCH.test(url || '')) return realFetch(input, init);
    const started = Date.now();
    note(`→ ${short(url)}`);
    try {
      const res = await realFetch(input, init);
      note(`← ${res.status} ${short(url)} (${Date.now() - started} ms)`);
      return res;
    } catch (err) {
      note(`✗ ${short(url)}: ${err?.name || 'Error'} ${err?.message || err} (${Date.now() - started} ms)`);
      throw err;
    }
  };
  for (const level of ['warn', 'error']) {
    const real = console[level].bind(console);
    console[level] = (...args) => {
      note(`${level}: ${args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`.slice(0, 300));
      real(...args);
    };
  }
  addEventListener('error', (e) => note(`page error: ${e.message} (${short(e.filename || '')}:${e.lineno || '?'})`));
  addEventListener('unhandledrejection', (e) => note(`unhandled: ${e.reason?.message || e.reason}`));
  document.addEventListener('visibilitychange', () => note(`page ${document.visibilityState}`));
}

/** Show the panel (only with ?debug). */
export function startDebug({ map, hoodData, hoodLayers, api, hoodsBase }) {
  if (!DEBUG) return;
  const box = document.createElement('section');
  box.className = 'debug';
  box.setAttribute('aria-label', 'Debug information');
  const bar = document.createElement('div');
  bar.className = 'debug-bar';
  const title = document.createElement('strong');
  title.textContent = 'WNIT debug';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.textContent = 'Copy';
  const fold = document.createElement('button');
  fold.type = 'button';
  fold.textContent = 'Hide';
  bar.append(title, copy, fold);
  const pre = document.createElement('pre');
  box.append(bar, pre);
  document.body.append(box);
  fold.addEventListener('click', () => {
    box.toggleAttribute('data-folded');
    fold.textContent = box.hasAttribute('data-folded') ? 'Show' : 'Hide';
  });
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(pre.textContent);
      copy.textContent = 'Copied';
    } catch {
      copy.textContent = "Can't copy";
    }
    setTimeout(() => (copy.textContent = 'Copy'), 1500);
  });

  // Basemap tiles: how long each took to arrive and decode. When the map is slow to
  // fill in, this tells the network (slow tiles) from the phone (quick tiles, slow drawing).
  const tileStart = new Map(); // source:tile key -> { at, tile }
  const tilesDone = []; // { at, ms, id }, last 300
  const isBasemapTile = (e) => e.tile && e.sourceId !== 'hoods' && e.sourceId !== 'hood';
  const tileKey = (e) => `${e.sourceId}:${e.tile.tileID.key}`;
  map.on('sourcedataloading', (e) => {
    if (isBasemapTile(e) && !tileStart.has(tileKey(e))) tileStart.set(tileKey(e), { at: Date.now(), tile: e.tile });
  });
  map.on('sourcedata', (e) => {
    if (!isBasemapTile(e) || !tileStart.has(tileKey(e))) return;
    const { at } = tileStart.get(tileKey(e));
    tileStart.delete(tileKey(e));
    const c = e.tile.tileID.canonical;
    const done = { at: Date.now(), ms: Date.now() - at, id: `${c.z}/${c.x}/${c.y}` };
    tilesDone.push(done);
    if (tilesDone.length > 300) tilesDone.shift();
    if (done.ms >= 3000) note(`slow tile ${done.id}: ${(done.ms / 1000).toFixed(1)} s`);
  });
  let movedAt = null;
  map.on('moveend', () => (movedAt = Date.now()));
  map.on('idle', () => {
    if (movedAt && Date.now() - movedAt >= 2000) note(`map filled in ${((Date.now() - movedAt) / 1000).toFixed(1)} s after the last move`);
    movedAt = null;
  });
  function tileLine() {
    for (const [key, { tile }] of tileStart) if (tile.state !== 'loading' && tile.state !== 'reloading') tileStart.delete(key); // dropped
    const now = Date.now();
    const waiting = [...tileStart.values()].map((t) => now - t.at);
    const recent = tilesDone.filter((t) => now - t.at < 60_000).map((t) => t.ms).sort((a, b) => a - b);
    const s = (ms) => `${(ms / 1000).toFixed(1)} s`;
    const parts = [waiting.length ? `${waiting.length} loading (longest ${s(Math.max(...waiting))})` : 'none loading'];
    if (recent.length) parts.push(`last min: ${recent.length} loaded, median ${s(recent[recent.length >> 1])}, slowest ${s(recent.at(-1))}`);
    const proto = performance.getEntriesByType?.('resource').filter((r) => /openfreemap/.test(r.name)).at(-1)?.nextHopProtocol;
    if (proto) parts.push(proto);
    return parts.join('; ');
  }

  const ago = (ms) => (ms != null ? `${Math.round((Date.now() - ms) / 1000)} s ago` : 'never');
  function text() {
    const s = hoodData.status();
    const c = map.getCenter();
    const r = s.remote;
    const city = hoodLayers.cityInView?.();
    return [
      `time      ${new Date().toISOString().slice(11, 19)} UTC, page open ${since()}`,
      `browser   ${navigator.userAgent.replace(/^Mozilla\/5\.0 /, '').slice(0, 120)}`,
      `screen    ${innerWidth}×${innerHeight} @${devicePixelRatio}, ${navigator.onLine ? 'online' : 'OFFLINE'}, ${document.visibilityState}`,
      `api       ${api || '(none: OSM directly)'}`,
      `maps      ${hoodsBase || '(none: this site only)'}`,
      `lists     this site: ${s.local ?? 'not loaded'}, AWS: ${r ? (r.ok ? `${r.cities} cities, read ${ago(r.at)}` : r.loading ? 'loading…' : `FAILED (${r.error || 'not read yet'}), ${ago(r.at)}`) + `, tries ${r.tries}` : 'off'}`,
      `cities    ${s.cities ?? 'not loaded'} in all; loaded: ${s.loaded.join(', ') || 'none'}${s.loading.length ? `; loading: ${s.loading.join(', ')}` : ''}`,
      `view      ${c.lat.toFixed(4)}, ${c.lng.toFixed(4)} zoom ${map.getZoom().toFixed(1)}${map.getBearing() || map.getPitch() ? `, turned ${Math.round(map.getBearing())}°, tilted ${Math.round(map.getPitch())}°` : ''}; city in view: ${city?.id || 'none'}`,
      `layers    mode ${hoodLayers.mode}, level ${hoodLayers.level ?? '-'}, nearby ${hoodLayers.nearby()}, drawn ${Boolean(map.getSource('hoods'))}, style ${map.isStyleLoaded() ? 'ready' : 'loading'}`,
      `tiles     ${tileLine()}`,
      `request   ${hoodLayers.request ? JSON.stringify(hoodLayers.request).slice(0, 120) : 'none'}`,
      '',
      ...events,
    ].join('\n');
  }
  const render = () => {
    try {
      pre.textContent = text();
    } catch (err) {
      pre.textContent = `debug panel error: ${err.message}\n\n${events.join('\n')}`;
    }
  };
  render();
  setInterval(render, 1000);
}
