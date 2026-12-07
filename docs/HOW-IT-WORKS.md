# How WNIT works: a walkthrough

This explains the whole project, from "you open a web page" down to how a single neighborhood name gets picked. It assumes you're comfortable with ideas but not with any particular technology. New terms are explained as they show up; there's a [glossary](#glossary) at the end and [experiments](#try-it-yourself) you can run.

---

## The one-paragraph version

WNIT is a web page. When you open it, your browser downloads a handful of files and runs them; **there is no WNIT server doing work for you**. The page asks your phone where you are (latitude and longitude). It draws a map from free map data, then asks several free sources the same question: *what is this place called?* It applies a few rules to pick the best answer ("You're in Third Ward"), draws that neighborhood's outline when one exists, and can show you why it chose that name and what each source said. An optional piece, the *lookup cache*, runs on Amazon's cloud and remembers answers so everyone shares them.

---

## 1. The big picture

(Every box on one page, the AWS side included: [ARCHITECTURE.md](ARCHITECTURE.md).)

```mermaid
flowchart LR
  you["Your browser<br/>(phone or laptop)"]
  pages["GitHub Pages<br/>the app's files + Zillow and sea data"]
  tiles["OpenFreeMap<br/>map tiles (shapes + labels)"]
  nom["Nominatim<br/>OpenStreetMap address lookups"]
  photon["Photon (komoot)"]
  esri["Esri geocoder"]
  cache["Optional: WNIT cache on AWS<br/>(Lambda + DynamoDB)"]
  cdn["WNIT's maps on AWS<br/>(S3 + CloudFront): neighborhood maps,<br/>world map of countries, states, counties, seas"]
  you -->|"1 download the app"| pages
  you -->|"2 draw the map, read labels"| tiles
  you -->|"2 colors + names from our own maps"| cdn
  you -->|"3 look up what our maps can't tell"| nom
  you -.->|"only when comparing"| photon
  you -.->|"only when comparing"| esri
  you -.->|"if configured, instead of 3"| cache
  cache --> nom
```

Some vocabulary for that picture:

- **Your browser** (Chrome, Safari, Firefox) is a program that downloads files from the internet and runs them. Web pages are made of three kinds of files: **HTML** (the structure: "there's a search box, a card, a map"), **CSS** (the looks: colors, sizes, rounded corners), and **JavaScript** (the behavior: "when the pin is dragged, look up the new spot"). WNIT is mostly JavaScript.
- **A server** is a computer on the internet that answers requests. When your browser wants something, it sends an **HTTP request** to a URL; the server sends back a **response**, a web page, an image, or **data**.
- **An API** is a URL that answers with data instead of a web page. For example, `https://nominatim.openstreetmap.org/reverse?lat=30.306&lon=-97.729&format=jsonv2` answers "what's at this coordinate?" in **JSON**, a simple text format for data that looks like `{"suburb": "Hyde Park", "city": "Austin"}`.
- **A static site** is a website whose server only hands out files and never runs code for you. WNIT is one, hosted on **GitHub Pages** for free. All the thinking happens in *your* browser.

---

## 2. What happens when you open the page

### Step 1: the browser downloads the app

`index.html` is the page itself. It pulls in `style.css`, a mapping library (`vendor/maplibre-gl-5.24.0/`), and the app's own code in `src/`. Nothing is compiled or "built"; the files in the repository are exactly the files your browser runs.

### Step 2: "where am I?"

The app calls the browser's **Geolocation API** (`navigator.geolocation`). Your phone answers from GPS, Wi-Fi or cell towers and gives back a latitude, a longitude, and an accuracy ("±25 m"). Browsers only allow this on secure (HTTPS) sites, and only after you tap "Allow". If you say no, the app asks you to search or tap the map instead.

**Latitude/longitude** are the world's address system: degrees north/south of the equator and east/west of Greenwich. `30.30600, -97.72900` is a spot in Austin. Five decimal places is about one meter.

The app writes the spot into the page's address: `whatneighborhoodisthis.com/#30.30600,-97.72900`. The part after `#` is a **hash**. The browser doesn't send it to any server, but the app reads it, so a copied link opens the same spot. That's the "Share this spot" button.

### Step 3: drawing the map

The map uses **MapLibre GL JS**, an open-source library that draws maps with your device's graphics chip (WebGL). The map data comes from **OpenFreeMap**, a free service that serves map **tiles**.

**What's a tile?** Imagine the whole world as a square picture. At **zoom 0** it's one tile. At zoom 1 you cut it into 2×2 tiles, at zoom 2 into 4×4, and so on: zoom *z* has 2^z × 2^z tiles. The map only downloads the few tiles you're looking at. At zoom 14 (the most detailed level OpenFreeMap has), one tile covers about 2 km on a side.

These are **vector tiles**: instead of a picture, each tile holds *data* (shapes of roads, buildings, water, and labels with their positions), and your browser draws them. That matters a lot, because **we can read the labels out of the same tiles** (step 4).

How the data looks (colors, line widths, fonts) comes from a separate **style** file. We use OpenFreeMap's "Positron" style, and `src/mapstyle.js` recolors it as it loads with a day or a night palette modeled on Google Maps. In both, streets are *lighter* than the land, highways are warm, water is blue and parks are green, because those are the cues people find their way by. The tests check that every label passes the standard readability bar (WCAG contrast 4.5:1).

On top of the basemap, WNIT draws faint colors of its own, under the streets: each city's neighborhood map ([NEIGHBORHOOD-MAP.md](NEIGHBORHOOD-MAP.md)) and, everywhere else, the **world map**, a color for every country far out, every state or province closer in, every county or district closer still, and every town over its county from zoom 9 (water stays plain). The world map is a single **PMTiles** file: all its tiles packed into one file of about 380 MB on CloudFront. The browser never downloads the whole file; it asks for just the bytes of the tiles on screen ("bytes 1,204,000 to 1,260,000, please"), a standard web feature called a *range request*.

### Step 4: what is this place called?

This is the heart of WNIT. It asks several **sources**, each turning a coordinate into place names. Turning a coordinate into a name or address is called **reverse geocoding**; turning an address into a coordinate, like the search box does, is **forward geocoding**.

| Source | What it is | Where it lives |
|---|---|---|
| **WNIT's world map** | Every country, state and county (geoBoundaries), and the named seas | The world map file from step 3, on CloudFront |
| **Map labels** | The neighborhood and town names printed on the map, from OpenStreetMap | Inside the map tiles from step 3 |
| **Nominatim** | OpenStreetMap's official geocoder | Free public API, max **1 request per second** |
| **Zillow** | 6,957 neighborhood *boundaries* in 151 US cities (2015) | Files shipped with this site in `data/zillow/` |
| **Photon** | A different geocoder built on the same OpenStreetMap data | Free public API (komoot) |
| **Esri** | A commercial geocoder | Free endpoint, only used when you open the comparison |
| **IHO Sea Areas** | Official names of oceans and seas | A file shipped with the site, `data/seas.json` |

**OpenStreetMap (OSM)** is the "Wikipedia of maps": millions of volunteers draw roads, buildings, parks and places. A neighborhood can be mapped two ways:

- as a **point** (a single dot tagged `place=neighbourhood` with a name). This is easy to add and very common in the US.
- as an **area** (a polygon tracing its boundary). This is more work and common in Europe and Latin America.

That one fact explains a lot of WNIT's behavior. Points give us *names*, areas give us *outlines*.

#### How each source answers

- **Map labels** (`src/labels.js`): the app takes the tile(s) under your pin and reads the `place` layer, a list of labels with positions and a class (`neighbourhood`, `quarter`, `suburb`). Then it picks the **nearest** one. Bigger areas count as a little closer: a *suburb* label 140 m away beats a small *neighbourhood* label 570 m away, which is how Houston's "Third Ward" wins. It reads the tile format itself (protobuf, a compact binary format) with about 100 lines of code, checked against Mapbox's official decoder.
- **Nominatim** (`src/nominatim.js`, `src/sources.js`): the app asks for the address at the coordinate and gets back levels like `neighbourhood`, `suburb`, `city`, `county`, `state`, `country`. In `src/hood.js` it throws out things that are boundaries but not names people use: "Manhattan Community Board 7", "RW 05" (an Indonesian admin unit), "Kitazawa 2" (a Tokyo block number).
- **Zillow** (`data/zillow/`): the US is cut into a grid of 1°×1° squares, one file per square that has data. The app downloads only the square your pin is in (from under 1 KB to about 250 KB), then checks which neighborhood shape contains the pin. That check is called **point-in-polygon**, and the trick is cute: draw a line from the point straight to the right and count how many times it crosses the shape's edge. Odd means inside, even means outside.
- **World map** (`src/worldmap.js`, `createWorldLookup`): the same test against the shapes in the world map's tile under the pin: one tile of the file, about the size of a photo thumbnail, names the county, state and country, or the sea (and the nearest coast: "off Texas"). The tiles are read with the same code as the map labels; their shapes are drawn as a list of moves ("move to here, line to there…"), which `ringsOf` in `src/labels.js` turns back into polygons.
- **Seas**: without the world map, and only when nothing on land fits, the app does the point-in-polygon test against 101 ocean and sea shapes in `data/seas.json`.

### Step 5: the answer ladder

Neighborhoods are fuzzy, and plenty of places have none: a ranch, a highway, the Pacific. So the answer walks down a ladder (`src/answer.js`) and takes the **first rung that fits**:

1. **Neighborhood**: "You're in · neighborhood: Third Ward"
2. **The town you're actually in**: "You're in · city: Plano"
3. **Named water**: "You're in · ocean: North Pacific Ocean"
4. **County**: "You're in · county: Oldham County, near Vega"
5. **State**, then **country**

Rung 2 has a subtle trap. Out in the country, sources happily say "town: Tascosa" because it's the *nearest* town, even if it's miles away. So the app checks. First with the towns printed on the map (`settle` in `src/labels.js`): within a couple of km of where the map marks a town (5 km for a city), you're in it; well away from every town, you're near the nearest one ("near Vega") and the answer drops to the county. Only in between, at the edge of a town, where only its real limits can tell, does it ask Nominatim for that town's boundary and test whether the pin is inside it.

The **Best guess** source (the default) combines the others:

- where **WNIT's own neighborhood map** has the spot (Austin, Houston, Seattle, the Bay Area, Berlin and Paris so far), it answers, with no outside lookup at all. The card names the shape you can see at the current zoom, so a tap on the area labeled "Chestnut" says "Chestnut";
- otherwise the **nearest map label** names the spot, because those are the names people use, printed right on the map;
- the **outline** comes from an OSM or Zillow boundary *with the same name*, or else from a differently named boundary around the pin, clearly labeled ("Zillow's boundary, which it calls “Rmma”");
- **out of town and at sea, WNIT's own data answers alone**: the world map names the county, state and country (or the sea), and the towns on the map say whether you're in one. No Nominatim lookup at all, and the outline comes from the world map too;
- otherwise (a town's edge, a lake, or the city a neighborhood label belongs to, which a point can't tell), Nominatim's answer is used, with Zillow breaking ties in US cities, and the world map filling in anything it lacks.

### Step 6: the outline

`createOutlineFinder` in `src/sources.js` looks for a shape to draw, cheapest option first:

1. A shape the source already has (Zillow's polygons are in the file we downloaded).
2. Zillow's shape, if the name matches (for US answers from other sources).
3. For a county or state, the world map's shape. A county can span a few tiles, so the app reads the tiles it covers (each shape carries its bounding box, so the app knows which ones, at a zoom where that's at most six), cuts each piece to its tile's square, and draws them together. The line around it leaves out the tiles' own edges, so no seams show.
4. Ask Nominatim for the area at the right zoom: 15 and 14 for neighborhoods, 10–14 for towns, 8 for counties, 5 for states. It then checks that the returned shape really contains the pin, since Nominatim sometimes returns a neighbor.

If it finds one, the map draws it in orange and zooms to fit.

### Step 7: the "?" panel

Tap **?** and the app shows:

- **why** it chose the name (`explain()` in `src/answer.js`),
- who can fix it if it's **wrong**,
- every level the spot belongs to,
- what **every source** says.

Each source is asked once per spot and its answer remembered, so switching sources is instant. Your choice is saved in the browser and can be shared with `?source=zillow` in the link.

The card's **Wrong?** button opens the same panel at its "Wrong?" part, which goes by where the name came from (`nameFrom()` in `src/answer.js`). Only OpenStreetMap's mappers can fix a name from OpenStreetMap, so for those it offers a note to paste into OpenStreetMap's note form at the spot. The note says what WNIT shows and where that came from; the person adds what locals call the place. (The form can't be filled in from a link, so the button copies the note as it opens the form.) Everything else goes to a GitHub issue, already filled in: names from WNIT's own maps and rules of thumb, Zillow's boundaries, geoBoundaries' counties and states, and the IHO's seas. Telling OpenStreetMap about those would only leave its volunteers notes they can't act on. Esri's names go nowhere: only Esri can fix them.

```mermaid
sequenceDiagram
  participant B as Your browser
  participant T as Map tiles (OpenFreeMap)
  participant N as Nominatim (OSM)
  participant Z as data/zillow (static file)
  B->>B: GPS says 29.72437, -95.35760
  par ask at the same time
    B->>N: reverse geocode (zoom 18)
    B->>Z: load this spot's 1°×1° grid file
    B->>T: read the zoom-14 tile(s) under the pin
  end
  N-->>B: suburb=Third Ward, city=Houston, ...
  Z-->>B: inside Zillow's "Southeast"
  T-->>B: nearest label "Third Ward" (140 m)
  B->>B: answer ladder → "You're in Third Ward"
  B->>N: is there an area named "Third Ward" here? (zoom 15, 14)
  N-->>B: yes, here is its outline
  B->>B: draw outline, fill in the card
```

### Search as you type

Type "hy" over Austin and Hyde Park is the first suggestion before you've lifted your finger. No server is asked for that. The answer comes from a list of places that the browser downloads in small pieces, as you need them.

- **The index.** About 240,000 names: every country, state and county (from the world map's shapes), GeoNames' towns of 1,000 people or more, and every neighborhood on WNIT's city maps. `scripts/search/build.mjs` files them by their first letters, so `au.json` holds the names starting with "au". A busy prefix like "sa" would make a huge file, so it's split again ("san", "sao", …), and the split file keeps the 24 best-known names for when only two letters are typed. A short list, `index.json` (about 17 kB), says which files exist. Typing "hyde park" downloads a few small files at most, each once, and each answers every longer search that starts the same way. A search takes a few milliseconds.
- **Ranking.** Each name has a score for how well known it is, on one scale for every kind of place:
  - **Towns and cities:** their people (10 points for every tenfold), plus fame: how many other names GeoNames has for them, their names in other languages. Paris has 107 and Berkeley 32; Pflugerville, a bigger town, has 7.
  - **States and countries:** the people in their towns. Counties count for less, since they're rarely what's meant.
  - **Neighborhoods:** a name a city map shows as an area or a neighborhood counts as well known (Hyde Park, Mueller). A name that's only among its smallest labels counts for much less (Berkley Square - Headway).

  Being near the middle of the map adds to that, an amount that fades with distance: fast for a neighborhood, slowly for a country, and less for a little-known name. A little more goes to anything on this side of the world. Matching the whole name, or the name and its state ("paris tx"), adds a little more; matching a later word ("square") counts for less. So over Austin, "hy" gives Hyde Park ahead of Hyderabad, and "berk" gives Berkeley, California ahead of the small Berkley Square nearby.
- **How we check it.** `scripts/search/golden.mjs` runs 54 searches whose best answer is clear ("berk" over Austin should be Berkeley; "wick" over Chicago, Wicker Park) and counts the hits. The daily build reports the count. A change to the scores should raise it, not lower it.
- **Photon for the rest.** Addresses and streets are too many to list. From the third letter on, once typing pauses for 150 ms, the page asks komoot's Photon, a search engine built for this, telling it roughly where the map is so nearby answers come first. Its answers join the list, minus places already in it. Typing on cancels the question still in flight.
- **Enter** picks the highlighted suggestion. With nothing to pick, it asks Nominatim, once (its rules don't allow search as you type).
- **Recent places:** the last five you picked show up when the box is empty. They're kept only in your browser.
- **Fresh every day.** A GitHub Action (`search-index.yml`) rebuilds the index daily, so a city whose map was made yesterday has its neighborhoods in search today. Each build goes in a new folder named after its contents, so browsers can keep those files for good; only `index.json` is re-checked every few minutes. Neighborhoods of the city maps the page has already loaded are searched too, so they're found even before that.

```mermaid
sequenceDiagram
  participant B as Your browser
  participant C as CloudFront (search index)
  participant P as Photon (komoot)
  B->>C: index.json (once, when you tap the search box)
  Note over B: you type "hy"
  B->>C: <version>/hy.json
  C-->>B: every name starting with "hy" (or the best known)
  B->>B: rank → Hyde Park (Austin), Hyderabad, …
  Note over B: "hyd", "hyde": the same file, no download
  Note over B: typing pauses 150 ms
  B->>P: q=hyde, near the map's center
  P-->>B: streets, addresses, places
  B->>B: merge, drop duplicates
```

---

## 3. Why the sources disagree (and why that's fine)

"Neighborhood" isn't an official thing in most places. Each source reflects who made it:

- **OpenStreetMap labels**: placed by local volunteers, so they're usually the names people say: Mueller, Third Ward, Capitol Hill.
- **City planning areas** (what Zillow used in Austin): official, sometimes odd. "RMMA" is the Robert Mueller Municipal Airport planning area.
- **Real-estate boundaries** (Zillow): drawn for listings; some are coarse ("Southeast" Houston).
- **Commercial geocoders** (Esri): their own data mix. Esri calls the Gulf of Mexico the "Gulf of America".

A good lesson came from Houston. A rule meant to hide admin codes treated any name containing "ward" as one, so "Third Ward" got thrown out. Rules that look sensible on a few examples can break on real names. Now the rule only rejects *numbered* wards, and a test makes sure "Third Ward" and "Fifth Ward" survive.

---

## 4. Being a good guest on free services

Most of WNIT runs on services that are free because they're generous, so it follows their rules:

- **Rate limits.** Nominatim allows at most one request per second for the *whole app*, all visitors combined. `createPoliteFetcher` in `src/nominatim.js` sends requests one at a time, at least 1.1 s apart, remembers answers, and cancels stale ones (when you drag the pin again before the last answer arrives).
- **Search as you type** never asks Nominatim. Suggestions come from WNIT's own index, and from Photon only after a pause in typing, at most one question every 250 ms, with answers remembered.
- **Attribution.** Data licenses require credit: © OpenStreetMap contributors (ODbL), Zillow (CC BY-SA), Marine Regions (CC BY), geoBoundaries and GeoNames (CC BY). That's the small print on the card and the map.
- **No scraping.** Nothing ever pre-fetches or sweeps an area. Only lookups that real people make are sent. Esri's terms forbid storing its answers, so the app never does.

---

## 5. The lookup cache (the AWS part)

**The problem:** the 1-per-second limit is shared by everyone. Picture a librarian who can answer one question per second for the whole school; if 30 students ask at once, most must wait or get turned away.

**The fix:** keep a notebook of answers already given. Before bothering the librarian, check the notebook. That notebook is a **cache**, and `server/` is a tiny program that keeps one in the cloud.

The cloud pieces, all on **Amazon Web Services (AWS)**:

- **Lambda**: a function that runs only when a request arrives. There's no computer to rent or maintain, and you pay per request; the first million a month are free. Ours is `server/src/handler.mjs`, with the logic in `server/src/core.mjs`.
- **Function URL**: the public web address that triggers the function.
- **DynamoDB**: a database that stores items by key. The key is the normalized question, the value is the zipped answer, and each answer expires after 90 days so map fixes show up.
- **SAM template** (`server/template.yaml`): a text file that *describes* all of the above. One command, `sam deploy`, creates everything, and `sam delete` removes it. This idea is called **infrastructure as code**.

Two neat details:

- **Nearby pins share answers.** The cache rounds coordinates (about 11 m at street level, 110 m for towns, 1 km for counties), so two people on the same block hit the same notebook entry.
- **One global queue, even with many copies running.** Lambda may run several copies of the function at once, and they must still take turns with Nominatim. Each copy reads the "next free second" from DynamoDB and tries to move it 1.1 s later, *but only if nobody else moved it in the meantime* (a **conditional write**). If someone did, it reads again and retries. It's like taking a ticket at a deli counter. Computer scientists call this **optimistic locking**.

The site uses the cache only if you put its URL in `index.html` (`<meta name="wnit-api">`). Otherwise it talks to the free services directly.

**A circuit breaker for the bill.** AWS charges for whatever gets used, and the cache's address is public, so someone could hammer it. Like the breaker in a fuse box, a small function (`server/src/breaker.mjs`) checks the usage meters every 5 minutes and cuts the power when they run too fast: past about $1 in an hour or $5 in a day, it switches the cache, the map builder and CloudFront off and sends an email. The site keeps working from its own files, just without new OpenStreetMap lookups or the colored maps. Flipping it back on is a button in GitHub (**Actions → AWS breaker**). How it works and what to do when it trips: [server/README.md](../server/README.md#the-cost-breaker).

### How fresh is it?

WNIT leans on its own stored copies (the maps on S3, the answers in DynamoDB) and checks the sources now and then:

| What | Kept for | Then |
|---|---|---|
| Nominatim answers in the cache | 90 days (`CacheDays` in `server/deploy.sh`) | asked again the next time someone looks there |
| A city's neighborhood map | half a year (`RebuildDays`) | rebuilt from OpenStreetMap by the daily schedule, a few cities a day; the ones visitors asked for too |
| The world map | until its data changes | geoBoundaries updates every year or two. Once a month a GitHub Action (`.github/workflows/data-freshness.yml`) checks for a newer version and opens an issue if there is one |
| Map tiles and labels | OpenFreeMap's own schedule (weekly) | nothing to do |

Neighborhoods and borders change slowly, so these are generous; shorter means more lookups and builds for little gain.

---

## 6. Where everything lives (the code map)

| Path | What it is |
|---|---|
| `index.html`, `style.css` | The page and its looks; `privacy.html`, what goes where, in plain language |
| `src/app.js` | The conductor: map, pin, search, card, "?" panel |
| `src/sources.js` | One adapter per data source; Best guess; outline finder |
| `src/labels.js` | Reads labels and shapes out of map tiles; nearest-label rules; in a town or near one |
| `src/answer.js` | The answer ladder and the plain-English explanations |
| `src/hood.js` | OSM address parsing, admin-code filter, geometry (point-in-polygon) |
| `src/nominatim.js` | Polite networking (queue, spacing, cache) |
| `src/config.js` | Where to send lookups (direct, or your cache) |
| `src/mapstyle.js` | The basemap style and its day and night palettes |
| `src/theme.js` | Light or dark: your system's setting, unless the top-bar button picked the other one |
| `src/ads.js` | The banner below the map, and its free off switch (the Ads switch in Settings, `?ads=off`) |
| `src/hoodmap.js` | The neighborhood map: which cities have one (`data/hoods/index.json`), drawing, levels by zoom, Settings and the "Making a map" note, lookups |
| `src/search.js` | Search as you type: the index, read a file at a time; ranking; Photon; merging; recent places |
| `src/worldmap.js` | The world map: a faint color for every country, state and county, and each county's name, from one PMTiles file on CloudFront, and the lookup that names the county, state, country or sea under a pin from it |
| `data/` | Zillow grid files and ocean shapes, built by `scripts/build-data.mjs`; `data/hoods/` holds the neighborhood map, built by `scripts/hoodmap/` ([how](NEIGHBORHOOD-MAP.md)) |
| `vendor/` | Third-party code we ship as-is (MapLibre, and PMTiles for the world map) |
| `server/` | The AWS side (code + template + deploy guide): the lookup cache (`src/core.mjs`), `GET /hoods/at`, which asks for a city's neighborhood map (`src/hoods.mjs`), and the cost breaker (`src/breaker.mjs`) |
| `scripts/hoodmap/` | The neighborhood map builder, in Python: `fetch.py` (which area is the city; downloads its inputs), `build.py` (the shapes), `aws_builder.py` (the same, run by AWS Lambda for any city), `cities.json` (the big cities built ahead of time) |
| `scripts/worldmap/` | The world map builder: `fetch.sh` (the shapes, the towns' limits and GeoNames' towns, about 6 GB), `build.py` (colors, which state each county is in, sea names for answers, then tiles; with `--places`, the places search finds) |
| `scripts/search/` | `build.mjs`: the search index, from those places and every city map's neighborhoods |
| `tests/` | Automated tests and recorded answers ("fixtures") |
| `docs/` | This walkthrough, the architecture on one page (`ARCHITECTURE.md`), research, roadmap, hosting options |

Most of `src/` is **pure functions**: give them data and they return data, without touching the screen or the network. That makes them easy to test and lets the same code run in the browser, in tests, and on the server.

---

## 7. How we know it works: tests

A **test** is code that runs other code and checks the result, like `assert.equal(answer.title, 'Third Ward')`. There are two kinds here.

- **Unit tests** (`npm test`, 170 of them): small checks of individual functions. They run on **Node.js**, which is JavaScript outside the browser, using its built-in test runner. They use **fixtures**: real answers recorded once from Nominatim, Photon, Esri and OpenFreeMap and saved in `tests/fixtures/`. Tests never touch the internet, so they're fast, repeatable, and don't burden the free services.
- **End-to-end tests** (`npm run e2e`, 35 scenarios): a real browser (Chromium, driven by a tool called **Playwright**) opens the actual page, fakes a GPS position, clicks things, and checks what's on screen. For example: open the Texas panhandle and expect "Oldham County, near Vega", outlined, with no Nominatim lookup; open "?" and expect six sources to answer. During testing, network requests are intercepted and answered from the fixtures.

There's also a "live" mode (`npm run e2e:live`) that uses the real services, used sparingly to check reality hasn't drifted from the recordings.

---

## 8. How it gets onto the internet

- **git** records the project's history as a series of **commits** (snapshots with a message). **GitHub** hosts that history online.
- A **branch** is a line of work. `main` is the official version. Claude works on `ccr-c978b714-fpli2j` and proposes changes through **pull requests** (PRs), which you review and merge into `main`.
- **GitHub Pages** publishes `main` as a website. Every merge redeploys it within a minute or so, at `https://whatneighborhoodisthis.com/` (the `CNAME` file in the repo tells GitHub Pages which domain to answer for; the old `www.jessepye.com/wnit/` address redirects there). The short `wnit.app` is a separate tiny site that forwards to it (`scripts/redirect-site/`).
- The AWS side (the cache, and the map builder with its S3 bucket and CloudFront) deploys separately: GitHub Actions runs `server/deploy.sh` after every merge to `main` that changes `server/` or `scripts/hoodmap/` (`.github/workflows/deploy-aws.yml`). No AWS keys are stored in GitHub; each run borrows an AWS role for an hour. It also runs by hand, from GitHub or from a computer signed in to AWS (see `server/README.md`).
- The cost breaker's switch is a GitHub Action too: **Actions → AWS breaker → Run workflow** shows what the last hour and day cost, or switches the AWS side off or back on (`.github/workflows/aws-breaker.yml`).
- The world map is built by another GitHub Action (`.github/workflows/world-map.yml`) after a merge that changes `scripts/worldmap/`, and uploaded next to the city maps. It takes about fifteen minutes. Until it's there, the site asks Nominatim as before.

---

## Try it yourself

1. **Watch the network.** Open the site, open your browser's developer tools (`F12`, or `Cmd+Option+I` on a Mac), and choose the **Network** tab. Tap somewhere new and watch the requests: tiles (`.pbf`), `nominatim…/reverse`, Zillow cells (`data/zillow/cells/…`).
2. **Poke the data.** In the **Console** tab, type `wnit.answer` or `wnit.report` to see what the app decided, as data.
3. **Switch sources from the link:** add `?source=zillow`, `?source=labels` or `?source=esri` before the `#`.
4. **Run it locally:** with Node.js installed, run `npm start`, then open `http://localhost:8000`.
5. **Break something on purpose.** In `src/labels.js`, change `suburb: 0.6` to `suburb: 1`, run `npm test`, and see which tests fail and why. (Then change it back.)

---

## Glossary

- **API**: a URL that returns data (usually JSON) instead of a web page.
- **Attribution**: the credit a data license requires you to show.
- **Cache**: saved answers, reused instead of asking again.
- **CORS**: the browser rule deciding which websites may read responses from another site's server. The cache's `AllowedOrigins` setting lists who may.
- **Fixture**: a recorded input or answer used by tests.
- **Geocoding**: address → coordinates. **Reverse geocoding**: coordinates → address or names.
- **HTTP request / response**: the browser asking a server for something, and the reply.
- **JSON**: a text format for structured data: `{"name": "Hyde Park"}`.
- **Lambda**: AWS's run-a-function-on-demand service.
- **ODbL**: OpenStreetMap's data license (share-alike: derived databases must stay open).
- **Point-in-polygon**: deciding whether a point is inside a shape (count edge crossings).
- **Rate limit**: the maximum request speed a service allows.
- **Static site**: a site whose server only serves files; all code runs in the browser.
- **Tile / vector tile**: one square piece of the map at one zoom level; "vector" means it holds shapes and labels as data, not a picture.
- **Zoom level**: how far in the map is; each level splits every tile into four.
