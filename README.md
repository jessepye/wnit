# WNIT: What Neighborhood Is This?

Open the page and get a map with a pin where you are and the **name of the neighborhood you're standing in**. Out in the countryside it names the county instead, and at sea the ocean or sea. You can compare what five different data sources say about the same spot.

**Try it: [whatneighborhoodisthis.com](https://whatneighborhoodisthis.com/)** (also [wnit.app](https://wnit.app/))

<p>
  <img src="docs/screenshots/phone-seattle-why.jpg" width="250" alt="Seattle: the sources disagree. OpenStreetMap says Madison Valley, Zillow and the best guess say Capitol Hill">
  <img src="docs/screenshots/phone-panhandle.jpg" width="250" alt="Texas panhandle: You're in Oldham County, near Tascosa, with the county outlined">
  <img src="docs/screenshots/phone-pacific-dark.jpg" width="250" alt="Middle of the ocean: You're in the North Pacific Ocean">
</p>

- 📍 Asks for your location, drops a pin, names the neighborhood: by default, the name **printed on the map** nearest your pin ("Third Ward · Houston, Texas")
- 🪜 **Always an answer:** neighborhood → the town you're in → the county (with the nearest town) → state → country → ocean/sea
- ❓ The **?** button explains *why* that name, lists every level the spot belongs to, and **compares the sources** side by side. Pick one to switch.
- 🗺️ Outlines the area it names (neighborhood, town or county), using OpenStreetMap shapes plus Zillow's US boundaries
- ✋ Tap anywhere to move the pin (dragging always moves the map), or paste `lat, lon` in the search box. The × on the card (or Esc) clears it
- 🔎 **Search as you type:** neighborhoods, towns, counties, states and countries show up with the first letters, nearby ones first, from WNIT's own index (no server to wait for); addresses and streets join in from Photon a moment later. Arrow keys and Enter, or tap; the box remembers your last five places
- 🧭 **Open in…** on the card takes the spot to Google Maps, Street View, Apple Maps or OpenStreetMap, for businesses, photos and directions (plain links: nothing loads from them until you pick one)
- 🔗 Shareable links: `…/#30.30600,-97.72900` (add `?source=esri` to share a source choice)
- 🏙️ Every city with a neighborhood map has its own address, like a maps app's place link: [`/neighborhoods/austin-tx`](https://whatneighborhoodisthis.com/neighborhoods/austin-tx) opens the map on Austin, with all its neighborhoods listed in the card (each name drops the pin on it)
- 🎨 Familiar map colors, modeled on Google Maps: white streets, blue water, green parks and yellow highways by day; blue-gray land, light streets and navy water in dark mode
- 🌙 Follows your system's light/dark setting; the ☀/☾ button in the top bar flips it (and remembers)
- 📱 Phone + desktop layouts, no accounts, no API keys
- 🪧 One small banner below the map (never over it). The **Ads** switch in Settings turns it off for free, no account needed; so does a link with `?ads=off`. See [Ads](#ads).
- 🧩 **WNIT's own neighborhood map (Austin, Houston, Seattle, the Bay Area, Berlin and Paris here; any city once the AWS side is deployed):** nested shapes that follow the streets. You see areas when zoomed out, neighborhoods as you zoom in, then every label up close. **Settings** (the pill in the corner) picks the level or turns it off, and says so over the map while a new city's map is being made. See **[docs/NEIGHBORHOOD-MAP.md](docs/NEIGHBORHOOD-MAP.md)**.

**New here? Start with [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md)**, a plain-language walkthrough of the whole thing. Every piece and how they connect, on one page with a diagram: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**. Research behind it (similar sites, data sources, coverage tests, domains): **[docs/RESEARCH.md](docs/RESEARCH.md)**. What's next, including phone apps and Garmin / Galaxy Watch: **[docs/ROADMAP.md](docs/ROADMAP.md)**.

## Neighborhood map

<img src="docs/screenshots/hoodmap-areas-city.jpg" width="640" alt="Austin with WNIT's own neighborhood map at the 'areas' level">

Every spot in a covered city (Austin, Houston, Seattle, 16 Bay Area cities, Berlin and Paris in this repo; with the AWS side in `server/` deployed, about 500 cities ahead of time (the world's 160 biggest, plus every US city, town and suburb of 100,000 people) and any other city the first time someone looks at it) gets one shape per level, the shapes nest (Clarksville sits inside Old West Austin), and the edges run along streets, creeks and the river. They're built from OpenStreetMap labels and streets, official boundaries where a city has them, and Wikipedia (`scripts/hoodmap/add-city.sh <lat,lon>`, seconds per city once downloaded), and drawn faintly under the streets so the normal map stays in charge. It's on whenever the map shows one of those cities; Settings in the corner picks a level or turns it off, and your choice is remembered on your device. The "?" panel lists it as a data source too. How it works, the options and the known issues: [docs/NEIGHBORHOOD-MAP.md](docs/NEIGHBORHOOD-MAP.md).

<img src="docs/screenshots/worldmap-states.jpg" width="640" alt="The US with a faint color for each state">

**Everywhere else, the world map:** every country, every state or province, every county or district, and every town gets a faint color of its own (countries when zoomed far out, then states and provinces, then counties, then towns over their counties from zoom 9, so a suburb reads as Leander, not Williamson County), so the land is colored all over the earth, the middle of the desert included. States and counties have their names written on them, in the same bold capitals as a city's neighborhoods. Water stays plain blue. Where a city has its own neighborhood map, that map takes over inside the city from zoom 10 (further out the city is one town among its suburbs), and the counties stay colored all around it. Outside the cities Settings has "Map colors" with On and Off instead (the same setting as the neighborhood map's). It's one file of map tiles (PMTiles, about 380 MB, of which the map reads only the tiles on screen) built from geoBoundaries, OpenStreetMap's town limits (via Overture Maps) and the IHO sea areas by `scripts/worldmap/`; a GitHub Action puts it next to the city maps on CloudFront. The same file answers the card out of town and at sea, with the towns printed on the map, so those spots need no OpenStreetMap lookup at all: [docs/NEIGHBORHOOD-MAP.md](docs/NEIGHBORHOOD-MAP.md#the-rest-of-the-world).

<img src="docs/screenshots/worldmap-towns.jpg" width="640" alt="Austin's northern suburbs, each town in a color of its own over Williamson County">

## Data sources

| Source | Covers | Outlines | How it's used |
|---|---|---|---|
| **Best guess** (default) | Everywhere | Yes | WNIT's own neighborhood map where it has one (a few cities), naming the shape you see at that zoom; elsewhere the map label nearest the pin; outlines from OSM or Zillow boundaries with that name; without a label, OSM's address lookup (Zillow breaks ties); sea names at sea |
| Map labels (OpenStreetMap) | Cities worldwide | No (points) | Read from the same vector tiles the map draws, so usually no extra download |
| OpenStreetMap · Nominatim | Everywhere | Where mappers drew them | Public API, ≤ 1 request/s |
| OpenStreetMap · Photon (komoot) | Everywhere | No | Public API; also addresses and streets in search as you type |
| GeoNames | Towns of 1,000+ people worldwide | No | In WNIT's search index (`scripts/search/`), with the world map's countries, states and counties and the city maps' neighborhoods |
| Zillow neighborhoods (2015) | 6,957 neighborhoods in 151 US cities | Yes | Static files in `data/zillow/`, no API |
| Esri World Geocoder | Everywhere | No | Public endpoint without a key; experimental |
| IHO Sea Areas (Marine Regions) | All oceans and seas | (not drawn) | Static file `data/seas.json`, only used when nothing on land fits |
| WNIT neighborhood map | Austin, Houston, Seattle, the Bay Area, Berlin, Paris (any city with the AWS side) | Yes | Our own shapes in `data/hoods/` (built by `scripts/hoodmap/`), also drawn on the map |

## Run it

No build step and no dependencies to run.

```sh
npm start          # serves http://localhost:8000 (location works on localhost)
```

Any static file server works. Where to put it for real: **[docs/HOSTING.md](docs/HOSTING.md)**.

**On a phone, with no developer tools:** add `?debug` to the address (e.g. `https://whatneighborhoodisthis.com/?debug`). A panel at the bottom shows which city lists and maps loaded, the downloads, and any errors; **Copy** puts it on the clipboard. Nothing is sent anywhere. When the map is slow to fill in, its `tiles` line tells the network from the phone: slow tiles (seconds each) mean the connection; quick tiles but a late "map filled in … s after the last move" mean the phone is slow to draw.

## Getting found (search engines and link previews)

`index.html` carries what search engines and chat apps read: the title and description, a canonical address (so `wnit.app` and `?source=` links count as the same page), link-preview tags with a picture (`icons/share-card.jpg`, remade by `node scripts/make-share-card.mjs`), and structured data naming the site. `robots.txt` lets everything be crawled and points to `sitemap.xml`. The first card says in a sentence what the site does, since search engines can't share a location and only ever see that card.

One address can only be found for one thing, so each city's address (`/neighborhoods/austin-tx`) is what a search for "neighborhoods in Austin" finds: the same app, with the city's own title and description, and every neighborhood's name in the page. It's `neighborhoods/austin-tx.html`, a copy of `index.html` made by `node scripts/seo/build-cities.mjs --remote <wnit-hoods address> --cache .cache/hoods` (seconds, for about 200 cities with 10 or more names), which also writes `sitemap.xml`. **Actions → City pages** runs it after a merge that changes `index.html` and every Monday, and commits what changed.

<p>
  <img src="docs/screenshots/city-austin.jpg" width="560" alt="whatneighborhoodisthis.com/neighborhoods/austin-tx: the map on central Austin, and the card listing Austin's 246 neighborhoods by area">
  <img src="docs/screenshots/city-austin-phone.jpg" width="200" alt="The same page on a phone: the map on central Austin, the card says Neighborhoods in Austin, 246 neighborhoods">
</p>

A new site waits days to weeks for Google to find it on its own. To speed that up (once, from any browser):

1. **Google Search Console** ([search.google.com/search-console](https://search.google.com/search-console)): **Add property → Domain**, `whatneighborhoodisthis.com`. Prove you own it with the TXT record it shows, added in the domain's DNS settings at the registrar (it can take an hour to be seen).
2. **URL Inspection**: paste `https://whatneighborhoodisthis.com/`, then **Request indexing**.
3. **Sitemaps**: submit `sitemap.xml` (it lists every city's address too).
4. **Bing Webmaster Tools** ([bing.com/webmasters](https://www.bing.com/webmasters)) can import the site from Search Console. Bing also answers for DuckDuckGo and others.
5. Put the address in the GitHub repository's **About → Website**, and link to it wherever you talk about it: links are how search engines find and rank a site.

To check: search Google for `site:whatneighborhoodisthis.com`. To test a link preview, paste the address into a chat. Some apps keep an old preview for a while.

## Lookup cache (optional, AWS)

`server/` is a small AWS app (deployed by GitHub Actions after every merge to `main` that changes it, or with `server/deploy.sh`). Every visitor's OpenStreetMap lookups go through one shared cache and one polite 1-request-per-second limit, as Nominatim's policy asks, and repeat lookups come back in milliseconds (Lambda + DynamoDB). It also builds neighborhood maps for any city and serves them through CloudFront (SQS + a Python Lambda + S3), and has a cost breaker that switches it all off if it ever costs more than $1 an hour or $5 a day (**Actions → AWS breaker** switches it back on). To use it, deploy it ([server/README.md](server/README.md)) and paste its two URLs into `<meta name="wnit-api">` and `<meta name="wnit-hoods">` in `index.html`. Left empty, the site talks to the free services directly. To try it locally: `npm run api` and open `http://localhost:8000/?api=http://localhost:8787`.

## Ads

A banner along the bottom of the screen helps pay for the servers. The map shrinks to make room, so the banner never covers the map or the card: 50 px tall on phones (a 320×50 ad from 332 px wide), a 728×90 leaderboard on big screens. Code: `src/ads.js`.

- **The off switch is free and needs no account:** the **Ads** switch in Settings (the pill in the map's top corner; nothing sits next to the ad itself), or a link with `?ads=off`. It's remembered on the device (`localStorage`, `wnit.ads`). With ads off, no ad code loads at all. The same switch turns them back on, as does `?ads=on`.
- **Until an ad network is set up,** the banner is WNIT's own ("Support OpenStreetMap") and loads nothing from anyone else.
- **With an ad blocker,** the banner steps aside and the map gets the whole screen. Blockers hide anything named like an ad (WNIT's own banner too) or stop the ad network's code from loading; the banner checks that its contents actually show, as it appears and again a few seconds later, and otherwise goes away for the rest of the visit, rather than leaving an empty strip. Settings says "Ads are on, but this browser blocks them."
- **Privacy:** ad networks send the page's address along when they ask for an ad, and WNIT normally keeps the pin there (`#30.30600,-97.72900`). So while an ad network's code is on the page, the pin stays out of the address, and **Share** builds its link from the spot itself. [privacy.html](privacy.html) explains what goes where in plain language (AdSense requires a privacy page).

To show Google AdSense ads:

1. **Sign up** at [adsense.google.com](https://adsense.google.com/) with the site's address. You get a publisher id: `ca-pub-` and 16 digits.
2. **Prove you own the site.** Add `<meta name="google-adsense-account" content="ca-pub-…">` to the `<head>` of `index.html`, and an `ads.txt` file at the repository's root with one line, `google.com, pub-…, DIRECT, f08c47fec0942fa0` (your id without the `ca-`). Merge; GitHub Pages serves both.
3. **Wait for approval** (days to a few weeks). Google turns down sites it judges to have too little content, and a map with a small card is at some risk. If that happens, more written pages help, or try another ad network.
4. **Consent for Europe:** in AdSense, **Privacy & messaging → European regulations**, publish the consent message Google shows visitors in the EEA, the UK and Switzerland. It's required there.
5. **Make an ad unit:** **Ads → By ad unit → Display ads**, **Fixed** size (WNIT sets the size for each screen in its code). Copy its `data-ad-slot` number. And under **Ads → By site**, turn **Auto ads** off, or Google adds more ads around the page, over the map.
6. **Switch it on:** put both into `index.html`: `<meta name="wnit-ads" content="ca-pub-1234567890123456/1234567890">` (publisher id / ad unit). Merge. Empty again switches back to WNIT's own banner.

To try it locally without an account: `http://localhost:8000/?adClient=ca-pub-1234567890123456/1234567890` (a made-up id: Google shows a blank space, and the browser's network panel shows the ad request).

## Test it

```sh
npm test           # 179 unit tests (Node 18+, no installs): naming rules, every source, map labels, the fallback ladder, the cache, the cost breaker, the neighborhood map, the world map and its answers, map colors and contrast, the ads switch, search as you type and its index
npm run e2e        # 35 browser scenarios with recorded answers (needs Playwright, see below)
npm run e2e:live   # a few scenarios against the real services, gently
npm run test:py    # 67 tests of the map builders (Python with shapely + numpy; pyarrow for the towns): tiles, the city rule, the AWS builder, the world map and its towns, and the places search finds
```

Playwright, once per machine: `npm i -D playwright && npx playwright install chromium`

## How it works

```
pin ──► chosen source ──► Report {neighborhoods, town (in / near), county, state, country, water}
                               │
                               ├─► answerFor(): the first level that fits → "You're in · county: Oldham County"
                               ├─► explain():  plain-language reasons for the "?" panel
                               └─► findOutline(): Zillow / OSM polygon for that level → drawn on the map
```

- **`src/sources.js`**: one adapter per source, all returning the same report shape. It also holds the "best guess" merge and the outline finder. OSM checks whether you're actually *inside* a town or only near it, with one lookup at the town's zoom level whose polygon doubles as the outline.
- **`src/labels.js`**: reads the neighborhood labels out of the map's vector tiles (a ~100-line tile reader) and picks the one nearest the pin.
- **`src/answer.js`**: the fallback ladder, the explanations, and the "this spot is part of" list.
- **`src/hood.js`**: reads OSM's address levels, demotes admin codes ("Manhattan Community Board 7", "RW 05", "Kitazawa 2"), and does point-in-polygon geometry.
- **`src/nominatim.js`**: polite fetching: one request at a time, spaced out, cached, stale requests dropped.
- **`src/app.js`**: the map, card, "?" panel, search and share. **`src/ads.js`**: the banner and its off switch.
- **`src/search.js`**: search as you type: reads WNIT's search index a small file at a time (named by the first letters typed), ranks what matches by how well known and how near the map it is, asks Photon for addresses after a pause, and merges the two. The index is built by **`scripts/search/build.mjs`** from the world map's places (`scripts/worldmap/build.py --places`: countries, states, counties and GeoNames' towns) and every city map's neighborhoods; a daily GitHub Action (`search-index.yml`) puts it on CloudFront. [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md#search-as-you-type) has the details.
- **`src/mapstyle.js`**: the basemap style and its day and night palettes. **`src/theme.js`**: light/dark, following the system unless the top-bar button says otherwise.
- **`src/hoodmap.js`**: the neighborhood map: draws the cities in `data/hoods/` (listed in `index.json`) under the streets, picks the level by zoom, and answers "which shapes is this spot in?". Built by **`scripts/hoodmap/`** (`fetch.py` picks the city's area and downloads the inputs, `build.py` makes the shapes, `add-city.sh` does both for a new city; see [docs/NEIGHBORHOOD-MAP.md](docs/NEIGHBORHOOD-MAP.md)).
- **`scripts/build-data.mjs`**: rebuilds `data/` from npm packages:
  ```sh
  npm pack hoods@1.2.0 oceans-seas.geojson@0.5.0 && mkdir -p /tmp/hoods /tmp/seas
  tar xzf hoods-1.2.0.tgz -C /tmp/hoods && tar xzf oceans-seas.geojson-0.5.0.tgz -C /tmp/seas
  node scripts/build-data.mjs /tmp/hoods/package/data /tmp/seas/package/oceans-seas.geo.json
  ```

## Rules of the free services (please keep them)

- **Nominatim** ([policy](https://operations.osmfoundation.org/policies/nominatim/)): at most 1 request/second **for the whole app**, attribution shown, no search-as-you-type (suggestions come from WNIT's own index and Photon; Nominatim only answers Enter when no suggestion was picked). A lookup uses 1–3 requests, triggered by the user; the "?" comparison reuses them. If WNIT gets real traffic, put a caching API in front (Roadmap, Phase 3).
- **Photon** is asked for spots when you pick it or open the "?" comparison, and for search suggestions once three letters are typed: after a 150 ms pause in typing, at most one request every 250 ms, older ones cancelled, answers remembered. **Esri** is only queried when you pick it or open the comparison. Esri's keyless endpoint is undocumented territory for public apps, so it's labeled experimental.
- **Privacy:** no accounts, and no cookies of WNIT's own. The coordinates you look up go to the services above to get names (through the lookup cache, when it's deployed, which keeps answers, not who asked); Zillow, neighborhood-map and sea lookups happen in your browser. In plain language: [privacy.html](privacy.html).

## Credits and licenses

Map data and names © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors (ODbL). Tiles by [OpenFreeMap](https://openfreemap.org/) / [OpenMapTiles](https://openmaptiles.org/). Geocoding by [Nominatim](https://nominatim.org/), [Photon](https://photon.komoot.io/) (komoot) and [Esri](https://www.esri.com/). Towns and cities in search: [GeoNames](https://www.geonames.org/) (cities1000, March 2020), CC BY 4.0. Neighborhood boundaries © Zillow, [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) (via the [hoods](https://github.com/zeke/hoods) package), so `data/zillow/` is CC BY-SA 3.0 too. Sea areas: IHO Sea Areas v3, Flanders Marine Institute (2018), [marineregions.org](https://www.marineregions.org/), CC BY 4.0. The neighborhood map (`data/hoods/`) is derived from OpenStreetMap (ODbL), Wikidata (CC0) and, for the US cities, Zillow's neighborhood boundaries (CC BY-SA 3.0); see the licensing note in [docs/NEIGHBORHOOD-MAP.md](docs/NEIGHBORHOOD-MAP.md). Country, state, province, county and district boundaries (the world map): [geoBoundaries](https://www.geoboundaries.org/) CGAZ v6 (Runfola et al. 2020), CC BY 4.0; the ocean that trims its seas: [Natural Earth](https://www.naturalearthdata.com/), public domain. MapLibre GL JS and PMTiles (both BSD-3-Clause) are vendored in `vendor/`. The test fixtures are recorded responses from those services.
