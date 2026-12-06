# WNIT roadmap

## Where things stand

**v0.1, the MVP:** open the page and it asks for your location, drops a pin, and says **"You're in Hyde Park · Austin, Texas"**. You can drag the pin, tap the map, search, share a link, and use dark mode. Outlines appear where OpenStreetMap has them, and a "Wrong? Tell OSM" link goes to OpenStreetMap.

**v0.2, "neighborhood is messy":**

- **Always an answer:** neighborhood → the town you're *in* → the county ("near Tascosa") → state → country → ocean or sea (IHO sea areas).
- **"?" panel:** why this name, every level the spot belongs to, and what each of 5 sources says (best guess, OSM Nominatim, OSM Photon, Zillow, Esri). Tap one to switch; the choice is remembered and shareable with `?source=`.
- **More outlines:** Zillow's 2015 boundaries for 6,957 neighborhoods in 151 US cities ship with the site. Towns and counties get outlined when they're the answer.

**v0.4, WNIT's own neighborhood map and familiar map colors:** Austin first, then Seattle, Berlin and Paris to prove the build works anywhere (any city: `scripts/hoodmap/add-city.sh <lat,lon>`). On by default wherever the map shows a covered city, with a switcher to pick the level or turn it off. Three nested levels (about 94 areas, 125 neighborhoods and 245 label shapes), with edges along streets and creeks, drawn faintly under the normal map. It's also a data source in the "?" panel. Built from OSM labels and streets, the City's planning areas and Wikipedia; see [NEIGHBORHOOD-MAP.md](NEIGHBORHOOD-MAP.md). This is the first piece of Phase 4. The basemap is also recolored with day and night palettes modeled on Google Maps (white streets, blue water, green parks, yellow highways by day; blue-gray land and light labels at night).

**v0.5, neighborhood maps for any city:** the builder is all Python now and decides what counts as a city (Manhattan → New York, Westminster → Greater London, Tokyo as a whole), and it runs on AWS: 160 famous big cities are built ahead of time, and any other city gets its map the first time someone zooms in on it ("Making a neighborhood map for this area"). Maps live in S3 behind CloudFront; `server/README.md` has the deploy steps. Also: the pin can't be dragged by accident anymore (dragging always moves the map).

**v0.6, the whole US, and deploys from a phone:** every US city, town and suburb of 100,000 people (336 more, Phoenix to Roanoke, suburbs and unincorporated places included) is built ahead of time, 10 a day. Merging a pull request deploys the AWS side (GitHub Actions; no AWS keys stored in GitHub). On the map: a compass when it's turned or tilted (tap it for north-up), state lines at every zoom, and a double-tap zoom that leaves the pin where it was. `?debug` times the map's tiles. The API runs on Node.js 24.

**v0.7, a banner with a free off switch:** a small banner below the map (never over it) helps pay for the servers. The **Ads** switch in Settings or `?ads=off` turns it off on the device, free and with no account; with ads off, no ad code loads. It's WNIT's own banner ("Support OpenStreetMap") until Google AdSense is set up (README, "Ads"). While an ad network is on the page, the pin stays out of the page's address. Plain-language privacy page: `privacy.html`.

## Phase 1: put it online (an evening, about $10–15)

1. Merge this branch into `main`.
2. In the GitHub repo, go to **Settings → Pages → Deploy from a branch → `main` / root**. It's then live at `https://jessepye.github.io/wnit/`.
3. ✅ Done: `whatneighborhoodisthis.com` is the site (the `CNAME` file in the repo), and `wnit.app` redirects to it (`scripts/redirect-site/`). Buy the domain (see [RESEARCH.md](RESEARCH.md#4-domains)). Add a `CNAME` file containing the domain. At the registrar, create:
   - apex `A` records → `185.199.108.153`, `185.199.109.153`, `185.199.110.153`, `185.199.111.153`
   - `www` `CNAME` → `jessepye.github.io`

   Then tick **Enforce HTTPS**. `.app` only works over HTTPS, and GitHub Pages issues the certificate for you.
4. Try it on your phone while walking around. That's the real test.

## Phase 2: small web upgrades

- **Follow-me mode** (`watchPosition`). Re-check only after moving ~75 m and at most every ~10 s, to stay polite to the free geocoder. Toast "You just entered Montrose".
- **"Hoods I've been in"** history, kept on the device (`localStorage`).
- **PWA offline shell** (service worker), so it opens instantly and can be installed. The manifest and icons are already in place.
- **Search-as-you-type** using Photon, which allows it. The public Nominatim forbids autocomplete.
- **Lakes:** add Natural Earth's public-domain lakes, so mid–Lake Michigan says "Lake Michigan" instead of "Michigan".
- **More outlines:**
  - Who's On First neighbourhood polygons (global, CC BY)
  - Overpass `is_in`, which lists *every* OSM area containing the pin, not just the nearest point
  - the 2017 Zillow set, once its license is clear
- **"Best guess" tuning:** use the "?" comparisons you collect to decide which source should win where. A small "this one's right" button could log your vote locally.
- **City pages, for search:** one page per city with a WNIT map (`/austin/`), with its neighborhoods listed in plain text, the map, and links to the neighbors. People search for "Austin neighborhoods map" far more than for "what neighborhood is this", and one map page alone won't rank. Generated from `data/hoods/` and the AWS builds, listed in `sitemap.xml`. Written pages also help an ad network approve the site.

## Phase 3: a tiny API (when traffic or the apps need it)

**Built (v0.3): the lookup cache in `server/`.** It runs on AWS (Lambda + DynamoDB, deploy with SAM; see [server/README.md](../server/README.md)) instead of a Cloudflare Worker, so this phase doubles as AWS practice. Still to do here: the compact `/v1/hood` answer for watches. The notes below are the original plan.

Why: Nominatim's 1 request/second limit applies to the whole app, not per user. A shared cache helps everyone, gives one place to merge better data, and lets watches get a tiny JSON answer.

- `GET /v1/hood?lat=30.306&lon=-97.729` returns `{"neighborhood":"Hyde Park","broader":[],"settlement":"Austin","region":"Texas","country":"United States","outline":true}`
- Run it as a **Cloudflare Worker** with its cache. The free plan allows 100k requests/day.
- `src/hood.js` is plain JavaScript with no browser code, so the same naming rules run in the Worker unchanged.
- Upstream: the public Nominatim with a real User-Agent, LocationIQ's free tier (Nominatim-compatible, 5k/day) as overflow, and later our own polygon index from Phase 4.

## Phase 4: the visual map of neighborhoods

The goal: see every neighborhood drawn and labeled, tap any of them, and look it up instantly and offline, with no geocoder at all.

**Started:** Austin ([NEIGHBORHOOD-MAP.md](NEIGHBORHOOD-MAP.md)) tests the hardest part, which is deciding where the lines go and what each shape is called. It uses nested levels picked by zoom, block-snapped Voronoi shapes from map labels, the City's planning areas renamed to names people use, and Wikipedia articles as the test for "well-known". The plan below is about doing that for every city.

**Started too: color for the rest of the world.** Wherever there's no city map, the map should still be colored, down to the middle of the desert or the ocean, and those spots shouldn't need a lookup at all. In three steps:

1. ✅ **Countries, states and provinces** as faint tints on all the land (water stays plain) ([NEIGHBORHOOD-MAP.md](NEIGHBORHOOD-MAP.md#the-rest-of-the-world)): one PMTiles file built by a GitHub Action from geoBoundaries (CC BY) and the IHO sea areas, on CloudFront next to the city maps.
2. ✅ **Counties and districts** (geoBoundaries' next level down, 49,617 shapes), and **answers from the shapes**: the card names the county, state, country or sea at the pin from the world map's tiles, and whether you're in a town from the towns printed on the map, so a spot in the desert or at sea answers with no Nominatim lookup, outline included. Nominatim is left for a town's edge, lakes, and the city a neighborhood belongs to.
3. ✅ **Towns.** From zoom 9 every city, town and village with limits on OpenStreetMap (553,000, from Overture Maps' divisions) has its own color over its county's, so suburbs read as Leander and Cedar Park, not Williamson County. Their limits also settle the edge of a town for the card, and outline it. Patchy where mappers drew few limits (outside Europe and North America); Who's On First (CC BY) or the US Census's places could fill in.

1. **Collect polygons** in a monthly GitHub Action:
   - OSM areas tagged `place=neighbourhood|quarter|suburb` plus city sub-district boundaries (`admin_level` 9–10). Get them from Geofabrik extracts, or from Overture's `division_area` (`neighborhood` / `macrohood` / `microhood`) with DuckDB.
   - US gap-fillers: Zillow 2017 (about 17k US neighborhoods, CC BY-SA), Who's On First neighbourhoods, city open-data portals.
   - Neighborhoods that are only a point in OSM get an approximate area: Voronoi cells clipped to the city limits, drawn dashed and labeled "approximate".
2. **Merge** by name and overlap, then tile with `tippecanoe` into one **PMTiles** file.
3. **Host** it on Cloudflare R2 (10 GB free, no bandwidth fees) or GitHub Releases. MapLibre reads PMTiles directly.
4. **In the app:** draw all neighborhoods, and do the point-in-polygon check locally (`pointInGeometry()` already exists). Fall back to Nominatim where we have no polygon.
5. **Licensing:** OSM-derived tiles are ODbL (share-alike), so publish them openly with credit. Zillow-derived data is CC BY-SA. Keep a sources page.
6. **Later, crowdsourcing:** a "what do *you* call this spot?" vote, like Bostonography or Hoodmaps. That needs a small database and some moderation.

## Phase 5: phone apps

Cheapest first:

1. **PWA (free):** after Phase 2, "Add to Home Screen" gives an app icon on iPhone and Android with no app stores involved.
2. **Wrap the web app:**
   - Android: a Trusted Web Activity (Google's Bubblewrap tool) puts the PWA in the Play Store. Google Play costs $25 once.
   - iOS: Capacitor. The Apple Developer Program costs $99/yr. Apple sometimes rejects thin web wrappers (guideline 4.2), so add something native, such as a home-screen widget.
3. **Native** (most work, best results):
   - **iOS** (SwiftUI + MapKit): the built-in `CLGeocoder` returns `subLocality`, Apple's neighborhood name, free on the device. Add a WidgetKit lock-screen widget ("Hyde Park") and region monitoring for "you entered a new neighborhood" alerts.
   - **Android** (Kotlin + Compose + MapLibre Native): the built-in `Geocoder` returns `subLocality`, free. Add a home-screen widget.
   - Either app can also call the WNIT API, so names and outlines match the website.

## Phase 6: watches

- **Samsung Galaxy Watch.** Galaxy Watch4 and newer run Google's Wear OS, so check your model: older Galaxy watches run Tizen, which is a dead end.
  - Build a Kotlin Wear OS app with a **Tile** (swipe to "You're in Hyde Park") and a **complication** for watch faces.
  - Location comes from the watch's GPS or the phone. Names come from the WNIT API over Wi-Fi/LTE or through the phone; don't count on a geocoder being on the watch.
  - It ships through Google Play, covered by the same $25 account.
- **Garmin** (Connect IQ, Monkey C language, VS Code extension):
  - Build a **widget/glance**. GPS comes from `Position.enableLocationEvents`.
  - Internet goes through `Communications.makeWebRequest`, which relays through the Garmin Connect app on your phone over Bluetooth.
  - Watch memory is tight, so the API's ~100-byte JSON matters here.
  - There's already an open-source "Where Am I" Connect IQ app that shows your address via Nominatim, which is a useful reference.
  - Publishing to the Connect IQ Store is free.
- **Apple Watch** (if you ever get one): a WidgetKit complication that comes almost free with a native iOS app.

## Costs at hobby scale

| Item | Cost |
|---|---|
| GitHub Pages hosting | $0 |
| Domains (`whatneighborhoodisthis.com` + `wnit.app`) | ~$20 first year, then ~$34/yr |
| Map tiles (OpenFreeMap) + geocoding (Nominatim) | $0 (with attribution, polite usage) |
| Cloudflare Worker + R2 (Phases 3–4) | $0 within free tiers |
| Google Play (Android + Wear OS) | $25 once |
| Apple Developer Program | $99/yr, only to ship on the App Store |
| Garmin Connect IQ Store | $0 |

## If it goes viral: what breaks first, and the fixes

Nothing crashes, and AWS stays cheap. These are the limits millions of visitors would hit, in order:

1. **Address lookups: about 86,000 new ones a day, for everyone.** Nominatim allows one request a second per app, and the lookup cache (`server/`) holds the whole site to that. A lookup that would wait more than 10 seconds gets a quick "busy", and the card says it couldn't look that up. The site never goes around the cache, so WNIT fails politely instead of getting banned. Spots within about 11 m share a cached answer. In a city with a WNIT neighborhood map (about 500 ahead of time), the answer comes from the map in the browser with no lookup at all, so big cities keep working and suburbs and small towns mostly don't.
   - **Fix:** a Nominatim-compatible paid geocoder (LocationIQ, Geoapify, OpenCage…), or our own Nominatim server. Roughly $100–300 a month either way; check current prices. More pre-built cities also help, since each one removes its lookups entirely.
2. **GitHub Pages: about 100 GB a month.** That's a soft limit, and each new visitor downloads roughly 0.5–1 MB of app and data from Pages, so it arrives around 100,000–200,000 visitors a month. GitHub emails first and may throttle.
   - **Fix:** Cloudflare Pages (free, no bandwidth limit) or S3 + CloudFront ([HOSTING.md](HOSTING.md), Option 3). A few hours.
3. **Map tiles: about 1–3 MB per visitor from OpenFreeMap.** It's free, needs no key, runs on donations, and holds up, but WNIT would be one of its biggest users.
   - **Fix:** sponsor it, or host the tiles ourselves: one planet PMTiles file on Cloudflare R2 costs a few dollars a month, with free egress.
4. **Abuse, not popularity, is the AWS risk.** The API is a public URL, and CORS only stops other websites' pages, not scripts. AWS itself costs about $1–2 per million lookups (Lambda + DynamoDB). At most about 10 uncached lookups wait at once, so a flood of new spots is refused cheaply. Neighborhood maps through CloudFront are free up to 1 TB a month (a few million visitors), then about $85 a TB. The map builder is capped at 40 on-demand builds a day, so it doesn't grow with traffic. Someone scripting 100 million requests would cost $100–200, and the $5 budget alert only emails.
   - **Fix:** set `MaxConcurrency` on the API, and add AWS WAF rate limits (about $6 a month, with CloudFront in front of the API) if it's ever attacked.

With all four fixes, a few million visitors a month would cost roughly $150–400 a month, almost all of it the geocoder.
