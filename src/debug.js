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
      `view      ${c.lat.toFixed(4)}, ${c.lng.toFixed(4)} zoom ${map.getZoom().toFixed(1)}; city in view: ${city?.id || 'none'}`,
      `layers    mode ${hoodLayers.mode}, level ${hoodLayers.level ?? '-'}, nearby ${hoodLayers.nearby()}, drawn ${Boolean(map.getSource('hoods'))}, style ${map.isStyleLoaded() ? 'ready' : 'loading'}`,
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
