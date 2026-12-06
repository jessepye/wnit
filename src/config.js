// Where lookups go.
//
// Empty (the default): straight to the free public services (OpenStreetMap's
// Nominatim, komoot's Photon). Fine for light use.
//
// After deploying the lookup cache in server/ (see server/README.md), paste its
// URL into index.html:  <meta name="wnit-api" content="https://abc.lambda-url.us-east-1.on.aws/">
// Lookups then share one cache and one polite rate limit for all visitors.
//
// For local development, http://localhost:8000/?api=http://localhost:8787 overrides
// it (only on localhost, so nobody can hand out links that reroute your visitors).
export function apiBase(doc = globalThis.document, loc = globalThis.location) {
  const local = /^(localhost|127\.0\.0\.1)$/.test(loc?.hostname || '');
  const override = local ? new URLSearchParams(loc.search).get('api') : null;
  const meta = doc?.querySelector('meta[name="wnit-api"]')?.getAttribute('content')?.trim();
  return (override || meta || '').replace(/\/+$/, '');
}

// Neighborhood maps built on AWS (server/: S3 + CloudFront), on top of the few in
// data/hoods/. After deploying, paste the stack's HoodsUrl output into index.html:
//   <meta name="wnit-hoods" content="https://d123.cloudfront.net/hoods/">
// Empty: only the maps in data/hoods/. On localhost, ?hoodsBase=... overrides it.
export function hoodsBase(doc = globalThis.document, loc = globalThis.location) {
  const local = /^(localhost|127\.0\.0\.1)$/.test(loc?.hostname || '');
  const override = local ? new URLSearchParams(loc.search).get('hoodsBase') : null;
  const meta = doc?.querySelector('meta[name="wnit-hoods"]')?.getAttribute('content')?.trim();
  const base = override || meta || '';
  return base && !base.endsWith('/') ? `${base}/` : base;
}

// WNIT's search index (scripts/search/build.mjs), next to the city maps on CloudFront:
// ".../search/" beside ".../hoods/". Empty without the AWS side: search then asks Photon
// only. On localhost, ?searchBase=... overrides it (tests/e2e.mjs builds a small one).
export function searchBase(doc = globalThis.document, loc = globalThis.location) {
  const local = /^(localhost|127\.0\.0\.1)$/.test(loc?.hostname || '');
  const override = local ? new URLSearchParams(loc.search).get('searchBase') : null;
  if (override) return override.endsWith('/') ? override : `${override}/`;
  const hoods = hoodsBase(doc, loc);
  return /\/hoods\/$/.test(hoods) ? hoods.replace(/hoods\/$/, 'search/') : '';
}
