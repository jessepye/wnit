# The neighborhood map

WNIT draws its **own neighborhood map** on top of the normal map. Every spot in a covered city belongs to exactly one shape, the shapes follow real streets, creeks and rivers, and they nest (Clarksville sits inside Old West Austin). This repo has **Austin, Houston, Seattle, the Bay Area (16 cities), Berlin and Paris**; with the AWS side deployed ([server/README.md](../server/README.md)), **160 big cities are built ahead of time and any other city the first time someone looks at it** ([Worldwide](#worldwide)). It's **on by default** wherever the map shows a covered city:

- On the live site: <https://whatneighborhoodisthis.com/#30.28050,-97.76000> (Austin), `#52.49860,13.40330` (Berlin), `#48.85900,2.36220` (Paris), `#47.66870,-122.38420` (Seattle), `#29.74749,-95.39020` (Houston), `#37.75990,-122.41480` (San Francisco)
- Locally: `npm start`, then open <http://localhost:8000/#30.28050,-97.76000>

<p>
  <img src="screenshots/hoodmap-san-francisco.jpg" width="49%" alt="San Francisco, neighborhoods level: the Mission District outlined">
  <img src="screenshots/hoodmap-houston.jpg" width="49%" alt="Houston, neighborhoods level: Third Ward, in Zillow's Southeast, outlined">
</p>

**Settings**, a small pill in the corner, opens a panel whose first section (while the map is near a covered city) picks one of the options below, or turns the layer off; the ads switch is under it. It starts folded, so the map comes first. (While a new city's map is being made, a note over the map says so, then says when it's in.) Both choices are remembered on your device. The "?" panel also lists **"WNIT neighborhood map"** as a data source, so you can tap around and compare its answers with the others.

<p>
  <img src="screenshots/hoodmap-areas.jpg" width="32%" alt="Central Austin, areas level: about 90 shapes">
  <img src="screenshots/hoodmap-neighborhoods.jpg" width="32%" alt="Central Austin, neighborhoods level: about 125 shapes">
  <img src="screenshots/hoodmap-every-label.jpg" width="32%" alt="Central Austin, every-label level: about 245 shapes">
</p>

## The options: three levels of detail

Austin's numbers as an example (Berlin: 97 / 306 / 632; Paris: 20 / 62 / 82; Seattle: 78 / 98 / 141):

| Level | Shapes (Austin) | What it is | Feels like |
|---|---|---|---|
| **Areas** | ~94 | The City's 61 planning areas, renamed where people use another name, plus groups of subdivisions where the City drew nothing | A city-wide overview |
| **Neighborhoods** | ~125 | Areas split into the well-known neighborhoods inside them (Old West Austin → Clarksville, Bryker Woods, Old West Austin) | The poster on your wall |
| **Every label** | ~245 | One shape for every neighborhood label OpenStreetMap has, down to small subdivisions | A local's map |
| **Auto** | all three | Areas when zoomed out, neighborhoods in the middle, every label up close | My recommendation |

"Well-known" has a precise meaning here: **the name has an English Wikipedia article** (found through Wikidata). It's a blunt test, but it works anywhere in the world, and it's what separates Travis Heights from "Spice Forest".

## What I recommend: nested, one level on screen at a time

Neighborhoods overlap in people's heads. Clarksville is part of Old West Austin, which is part of Central Austin. A map can't show all of that at once without becoming a mess, so:

1. **Store the nesting.** Each small shape knows which bigger shape it belongs to. The card says so: *"Clarksville · in Old West Austin"*. It always names the shape you can see at the current zoom: tap the area labeled "Chestnut" and the card says "Chestnut". Zoom in and it switches to the smaller shape under your pin, and the "?" panel lists the smaller names too.
2. **Draw one complete level at a time.** Each level covers the whole city with no gaps and no overlaps, so it reads like a normal map.
3. **Let the zoom pick the level ("Auto").** Zoomed out you see ~90 areas, which is about as many names as fit. As you zoom in, areas split into neighborhoods, then into every label. Because the levels nest, nothing jumps around: shapes only split.

Auto switches at zoom 11.8 and 13.4 (`AUTO_ZOOM` in `src/hoodmap.js`). Phones and desktops use the same numbers.

A city's map fades in over zooms 10 to 10.5 (`CITY_ZOOM`). Further out the city is one shape on the world map, a town among its suburbs (Austin next to Round Rock and Pflugerville): at zoom 8, where it used to start, Austin is about 150 pixels across and its 90 areas were specks. Inside the city, the basemap's suburb and village names and the world map's county names leave from zoom 10, as the city's own come in.

## Keeping the normal map in charge

People find their way by the usual landmarks (streets, the river, parks, highway shields), so the neighborhood layer stays quiet:

- **A tint (20% in light mode, 18% in dark mode).** It sits *under* streets, buildings and water, so only land is colored and every street stays crisp. The four main tints are well-separated hues (violet, pink, amber, teal; then coral and gray). None of them is park green, water blue or the orange of your answer's outline. The basemap uses day and night palettes modeled on Google Maps (`src/mapstyle.js`).
- **Thin edges, drawn just above the roads.** Most edges run along a street, so the edge and the street line up.
- **Quiet names in small capitals,** drawn under town and city names. The basemap's own neighborhood labels are hidden, but only inside the area we cover, so other cities look exactly as before.
- **No two touching shapes share a color.** Five soft colors cover it: in theory four always suffice, and the quick method used here needs one more only twice.

<p>
  <img src="screenshots/hoodmap-phone.jpg" width="30%" alt="Phone: Rainey Street, in Downtown, with the shape outlined">
  <img src="screenshots/hoodmap-dark.jpg" width="66%" alt="Dark mode, neighborhoods level">
</p>

## Where the levels come from, city by city

The same build runs on every city. What makes a good top level differs, so it picks the best source the city has:

| The city has… | Then the levels are… | Example |
|---|---|---|
| Official neighborhood boundaries (Zillow's, in 151 US cities) | 1: those areas, under the names people use · 2: split by well-known names · 3: every label | Austin (the City's planning areas), Seattle |
| OpenStreetMap labels in classes ("suburb" above "quarter" above "neighbourhood") | 1: the suburb labels (or the official districts, if those are labeled: "11th Arrondissement") · 2: quarters and well-known names · 3: every label | Berlin (its 96 Ortsteile), Paris (its 20 arrondissements) |
| Neither | 3: every label · 2 and 1: neighbors grouped by size, named after the best-known member | Austin's suburbs |

Official district lines from the map tiles (admin levels 9–10: Berlin's Ortsteile, Paris's arrondissements and quartiers) also count as "big" cuts, so top-level edges follow them exactly.

## What counts as a city

A map covers one city, so the first question for any point is *which area is the city*. OpenStreetMap's answer at "city" zoom is right for Austin, Berlin and Paris, but not everywhere. `city_at()` in `scripts/hoodmap/fetch.py` decides, in this order:

| Rule | Example |
|---|---|
| Start with OpenStreetMap's city at the point (Nominatim, zoom 10) | Austin, Paris, Los Angeles, São Paulo |
| A district steps up to the city named in its address | Manhattan → **New York**, Myeong-dong → **Seoul** |
| A "city" inside a bigger city steps up to it | City of Westminster → **Greater London** |
| From the big-city list, the boundary tagged with the city's Wikidata item (or its name) wins | Shinjuku → **Tokyo** (a prefecture), Beyoğlu → **Istanbul**, → **Chongqing** (all whole provinces) |
| Bigger than 1,500 km²: keep only the part within 30 km of the point | Tokyo, Istanbul, Chongqing, Sydney, Cairo, São Paulo |
| No boundary at all: a box around the point | Mumbai (OpenStreetMap has no city limits there) |
| A listed city whose boundary is far too small for its population: a box sized by the population | Santiago (its 23 km² center, for 6 million people, is one of 32 municipalities) |
| Leave out what other cities' maps already cover | maps never overlap |

On the 160 listed cities, these rules give:
- 142 cities their own boundary (126 by Wikidata id, 16 by name);
- 3 OpenStreetMap's city at the point;
- 7 with no city limits on OpenStreetMap a 40 km box (Copenhagen, Riyadh, Lagos…);
- 8 a box sized by their population (Santiago, Lima, Dhaka…).

Without the list, Tokyo would be mapped ward by ward (Shinjuku, then Shibuya…), which still works, just as many small maps. That's why the biggest cities are on a list: `scripts/hoodmap/cities.json`, 160 cities from 98 countries, made by `make-city-list.py` from Wikidata (cities with at least 600,000 people, most famous first, at most 10 per country). Cities picked by hand go in `scripts/hoodmap/cities-extra.json`, which the script never overwrites: today the Bay Area (San Francisco, San Jose, Oakland, Berkeley, Palo Alto and 17 more) and Houston, which reaches 40 km instead of 30 so Kingwood and Clear Lake are in. And `scripts/hoodmap/cities-us.json` has every other US city, town and suburb of 100,000 people (336 of them, from Phoenix down to Roanoke), made by `make-us-list.py` from Wikidata. Neighbors keep their own maps there (Plano, Irving and Arlington next to Dallas), and so do unincorporated places like Paradise, Nevada (the Las Vegas Strip) and towns like Hempstead, New York, whose map is Long Island's hamlets. A listed city's own boundary counts even if its point misses it by a little (Wikidata puts Daly City in Broadmoor, an unincorporated pocket inside it), and a listed city is never mapped as its county.

Inside the city, three more rules keep the map honest:

- **Land more than 3 km from every label stays off the map** (and outside planning areas), so the farmland, forest and desert inside big city limits or a cropped province don't get made-up neighborhoods.
- **Too few names, no map.** A city with fewer than 5 neighborhood names on OpenStreetMap (and no official areas) gets none: a few huge shapes would mislead more than they help. Santa Clara, Sunnyvale, Mountain View, Cupertino, Redwood City and Napa are like that today, and so are many US suburbs and smaller cities (Plano, Metairie, Springfield, Missouri); adding a few neighborhood labels on OpenStreetMap fixes it. The builder tries a listed city like that again half a year later.
- **Towns and villages inside a city are districts of it.** London grew around Camden Town, Hampstead and Greenwich, which OpenStreetMap still labels as towns.
- **Numbered blocks join their neighborhood.** Japan's map labels every chōme ("Eifuku 2-chome", "鳩ヶ谷本町四丁目"), so Tokyo's 5,800 labels become 1,583 neighborhood names. Numbers that *are* the name stay ("Sector 15", "District 1").

## How the shapes are made

Two Python scripts do it: `scripts/hoodmap/fetch.py` works out the city's area and downloads its inputs, and `scripts/hoodmap/build.py` ([Shapely](https://shapely.readthedocs.io/)) turns them into `data/hoods/<city>.json` and updates `data/hoods/index.json`, the list of cities the site knows. Once downloaded, Austin takes about 7 seconds, Berlin 11 and Tokyo 50 (the download: 25 seconds for Paris, 45 for Tokyo).

**Inputs** (Austin's numbers)
- **City limits** (one Nominatim lookup).
- **Neighborhood labels:** 230 inside Austin, read from the same map tiles the site draws. Mappers placed these points where they think each neighborhood is.
- **Streets, rail, the river, named creeks and lakes:** also from the map tiles.
- **The City's planning areas:** Zillow's 2015 copy, already in `data/zillow/`.
- **Wikidata:** every item in the city's box that has an English Wikipedia article, with its type ("neighborhood", "railway station"…), so "Highland" the station doesn't make the Highland neighborhood famous. A label whose only match is a building ("Romanisches Café" in Berlin) isn't a neighborhood and is dropped.
- **Official district lines,** where a city has them (from the map tiles).

**Step 1: cut the city into blocks.** Every street, rail line, creek and shoreline is a cut. This happens three times: *big* blocks are cut only by highways, the river and rail, *medium* blocks also by main streets and named creeks, and *small* blocks by every street. About 1,400 big, 5,700 medium and 11,400 small blocks.

**Step 2: give each small block to the nearest label.** This is a [Voronoi diagram](https://en.wikipedia.org/wiki/Voronoi_diagram) made of whole blocks instead of straight lines, so every edge lands on a street. Well-known labels reach 1.5× as far as plain ones.

**Step 3: snap edges to bigger roads.** If one label already owns 60% of a big or medium block, it gets the whole block. Edges then move onto the highway or main street nearby instead of zig-zagging through side streets.

**Step 4: repair.** Any piece cut off from its own label (for example across the river) goes to the neighbor it shares the longest edge with.

**Which name wins, at each level:**

| Situation | Rule | Example |
|---|---|---|
| A planning area whose name people also use (a map label or a Wikipedia article has it) | Keep the City's name | Hyde Park, Govalle, North Loop |
| A planning area named something nobody says | Rename it after the famous label that covers at least 25% of it | RMMA → **Mueller**, Riverside → **East Riverside-Oltorf** |
| Two areas end up with the same name | Merge them | Windsor Road + Old West Austin → **Old West Austin** |
| Inside an area (level 2) | Split among the famous labels inside, plus the area's own name | Downtown → Downtown + Rainey Street |
| Level 3 | Split among every label inside | Hancock → Hancock, Eastwoods, Ideal Place, … |
| Outside planning areas (the west side, the far north, the far south) | Every label gets a shape (level 3). Small neighbors are grouped until shapes are big enough for level 2 (2.5 km²) and level 1 (6 km²). Each group is named after its best-known member. | Avery Ranch, Oak Hill, Circle C Ranch |
| A Wikipedia neighborhood with no map label | Only used outside planning areas, where names are scarce (they're often historic: "Wheatville" is West Campus today) | Circle C Ranch, Oak Hill, Onion Creek |

The only hand-written part is Austin's spelling table for the City's names ("Saint Edwards" → "St. Edward's", "Mlk" → "MLK"), in `scripts/hoodmap/cities/austin-us.json`. Every *decision* comes from the rules above.

**Output:** edges are simplified once, where two neighbors share them, so they still fit together exactly. Small ponds and slivers are filled in. Each shape gets a color and a label point at its "pole of inaccessibility", the spot farthest from any edge. A city's file is 0.3 to 2.5 MB (a quarter of that compressed) and downloads only once the map shows that city up close (zoom 9 or more, a step before it shows at 10), so visitors elsewhere never download it.

## Known issues (good candidates for a follow-up)

These came out of the automatic rules, and I left them as they are so you can see what the rules do on their own:

- **Outer areas have subdivision names** (Duval Springs, Tomanet Estates, Daffan Gin Park). OpenStreetMap has nothing better there. Most of Austin's land is outside the City's planning areas.
- **Upper Boggy Creek became "Blackland".** Most people would say Cherrywood, but Cherrywood has no Wikipedia article. West University keeps the City's name; people say West Campus.
- **"Westfield" covers much of south Tarrytown.** OSM's Westfield label sits in the middle of an area with few other labels, so it reaches far.
- **South River City, Travis Heights and SoCo overlap in real life.** All three are famous, so the map splits one area three ways, and Travis Heights comes out pinched in the middle.
- **West Lake Hills, Rollingwood and Sunset Valley are holes.** That's correct: they're separate cities surrounded by Austin.
- **Berlin and Paris:** a few big "areas" are named after the official district ("1st Arrondissement") because nothing better-known sits inside them, and OpenStreetMap labels some very broad areas ("Rive Gauche") as neighborhoods.
- **Tokyo's top level is grouped labels, not its 23 wards.** The wards are boundaries (admin level 7), not labels, so the build doesn't see them yet. Using a city's own districts as the top level, wherever it has them, would help Tokyo, Seoul and London alike.
- **Unincorporated areas get their county's map.** Built on demand, a spot that isn't in any city (Broadmoor, near Daly City; much of Harris County around Houston) is mapped as part of its county, cropped to 30 km, minus the cities that already have maps.
- **Cropped giants:** a big city's map covers 30 km around its center. Farther out (Hachiōji, Penrith), the on-demand builder maps that town separately, or the rest of the city as `<id>-part2`.
- **The data is a snapshot.** Rerun `add-city.sh` to refresh a city.

Each of these is a one-line instruction away ("call Upper Boggy Creek Cherrywood", "let Tarrytown own everything south to Lake Austin Blvd"). The clean way to apply them is a small overrides file the build reads, so the rules stay automatic and your corrections stay visible.

## Add or rebuild a city (on your computer)

```sh
pip install -r scripts/hoodmap/requirements.txt           # once: shapely + numpy
scripts/hoodmap/add-city.sh 52.5200,13.4050              # any point inside the city (this is Berlin)
scripts/hoodmap/add-city.sh 35.6897,139.6922 --name Tokyo --wikidata Q1490   # a big city, like the list does
npm test && npm run test:py                               # checks every city file, and the pipeline
```

`add-city.sh` downloads the inputs (only the map tiles over the city: 66 for Paris, 377 for Tokyo, 1,030 for London; four Nominatim lookups; a few Wikidata queries; reruns resume) and builds `data/hoods/<city>.json`. Other options go to `fetch.py` (`python3 scripts/hoodmap/fetch.py -h`), e.g. `--zoom 8` if OpenStreetMap's boundary at that point is the wrong one. Files in `data/hoods/` ship with the site, so keep that to a few cities; the rest belong on AWS.

## Worldwide

This repo can't hold maps of every city (they're 0.3–6 MB each), so the rest are built and stored on AWS (all of it is in `server/template.yaml`; deploy guide in [server/README.md](../server/README.md)). Here are Tokyo and London, built by the same code:

<p>
  <img src="screenshots/hoodmap-tokyo.jpg" width="49%" alt="Tokyo around Shibuya, neighborhoods level: 1,426 shapes in all">
  <img src="screenshots/hoodmap-london.jpg" width="49%" alt="London around Camden Town, neighborhoods level: 716 shapes">
</p>

| City | Download | Build | Shapes (areas / neighborhoods / labels) | File |
|---|---|---|---|---|
| Paris | 25 s | 3 s | 20 / 62 / 82 | 0.3 MB |
| Tokyo (30 km around the center) | 45 s | 50 s | 93 / 216 / 1,426 | 3.3 MB |
| London | about 4 min (Wikidata is the slow part) | 25 s | 493 / 716 / 855 | 5.7 MB |

```
city lists (cities*.json) ──daily, 10 at a time───► SQS queue ──┐
                                                                  ▼
visitor zooms in on a city   GET /hoods/at ──── starts it right away ──► builder Lambda (Python: fetch.py + build.py)
with no map ──► API Lambda ──┘   one build per                   │  ~1–2 minutes, about 1 cent
      ▲            │             0.1° cell                        ▼
      │            └── DynamoDB: that cell's status ◄────── S3: hoods/<city>.json + hoods/index.json
      │                (queued, building, ready…)                 │
      └──────────── CloudFront (cached, compressed) ◄──────────────┘
```

1. **Ahead of time:** every day a schedule sends the builder `{"seed": true}`. It queues a few (10) listed cities that have no map yet, or any map more than half a year old (the ones built on demand too, found by their Wikidata id): missing ones first, then the oldest. The lists are the world's big cities (`cities.json`), the hand-picked ones (`cities-extra.json`), then every US town of 100,000 people (`cities-us.json`), 517 cities in all. A listed city that came out with no map (too few names) is passed over for half a year, and one whose build failed for a month, so they never hold up the rest. (To build everything at once, invoke it by hand with `{"seed": true, "batch": 1000}`: a few hours, two builds at a time.)
2. **On demand:** when you zoom in (zoom 11+) on a place with neighborhood names but no WNIT map, the site asks `GET /hoods/at`. The names are the ones the basemap shows, or, over a town on the world map, the ones in the map's street-level tiles around the middle of the view: a suburb's (Leander's "Northside Meadow") only show from zoom 14, so zoomed out over Leander the site counts them instead (`namesAround` in `src/app.js`; nine zoom 14 tiles, read once per 0.1° cell). The API starts one build for that 0.1° cell (about 11 km) right away (directly, not through the big-city queue, so it never waits behind it), and a note over the map says *"Making a neighborhood map of this area…"* (Settings says so too). The site checks back every 15 seconds and draws the map when it's ready. The answer is remembered per cell, so the next visitor gets it straight away (or "nothing to map here").
3. **The site** reads two lists of cities: `data/hoods/index.json` here, and `hoods/index.json` on CloudFront (`<meta name="wnit-hoods">` in `index.html`). Where both have a city, the newer map wins.

Guard rails: at most 40 on-demand builds a day (`DailyBuilds`), the listed cities two at a time, Nominatim at one request per second for the whole app (the same slot counter as the lookup cache), and maps never overlap. Each build downloads that city's map tiles once (40–400 MB for a big city), which is polite at this scale. If WNIT ever builds thousands of cities, it should switch to OpenStreetMap's full data instead (below).

Things that still matter at world scale:

- **Label coverage varies by country.** OpenStreetMap is rich in Europe, North America and Japan and thinner elsewhere. Where a city has few labels, the map has few shapes, and where it has none the builder says so ("nothing to map here") and the site falls back to what it does today.
- **Packaging:** one JSON file per city is fine for hundreds of cities. Beyond that, vector tiles ([PMTiles](https://docs.protomaps.com/pmtiles/)) let MapLibre load only what's on screen. This is Phase 4 in the [roadmap](ROADMAP.md).
- **Better inputs:** OpenStreetMap's full data (from Geofabrik extracts) has each label's own Wikidata link and any neighborhood outlines mappers drew. That beats matching by name, and it suits a batch build better than tiles.
- **Licensing:** shapes derived from OpenStreetMap must be shared under the ODbL, and Zillow's boundaries are CC BY-SA. Mixing two share-alike licenses in one file is murky. Before going big in the US, use cities' own planning-area files from their open data portals (check each license) instead of Zillow's copy.

## The rest of the world

Outside the cities with a neighborhood map, the map still gets color: every country, every state or province, every county or district, and every town has a faint tint of its own, and states and counties have their names on them. Water stays the basemap's plain blue. The same shapes answer the card out there, with no lookup at all (below). It's the same idea one level up, and it looks the same: nested shapes, each with a color none of its neighbors has, drawn under the streets, the level that suits the zoom, named in the same bold capitals as a city's neighborhoods.

| Zoom | Shows | Names |
|---|---|---|
| below 3 | countries | the basemap's |
| 3 to 4 | countries fading into states and provinces | states' |
| 4 to 6 | states and provinces (Texas, Bayern, Ontario, Región de Coquimbo…) | states' |
| 6 to 7 | states fading into counties and districts | states', until 7 |
| 7 and closer | counties and districts (Oldham County, Eure-et-Loir, Orleans Parish…) | counties' |
| 9 and closer | towns over their counties (Leander, Cedar Park, Round Rock; Montreuil; every commune in France), each in a color of its own; a city with a map too (Austin, Paris), as one shape | counties', and the basemap's town names |
| 10.5 and closer, inside a city with a map | the city's neighborhoods instead, fading in from 10 (with the counties and towns all around it) | the neighborhoods' |

**Towns.** From zoom 9, every city, town and village with limits on OpenStreetMap gets a color of its own over its county's, so the suburbs around Austin read as Leander, Cedar Park, Round Rock and Pflugerville rather than one Williamson County. A town's color is none of its neighbors' and not its county's. It's drawn solid, its tint mixed with the land's color ahead of time (`mixColors`), so it covers the county's tint instead of mixing with it, and where two towns' limits overlap (a village inside a bigger place's), the smaller is drawn on top. Towns aren't named by us: the basemap's town names are right on them. The file's tiles from zoom 9 hold only towns, so the map reads the towns as a source of their own and the rest no deeper than zoom 8, stretched past it (`SHAPES_MAXZOOM`): from the deeper tiles, the counties would vanish between the towns. Unincorporated suburbs get a color only where OpenStreetMap has their limits (Wells Branch, Texas, does; many US "census-designated places" don't), and countries where mappers drew few limits get few towns.

<img src="screenshots/worldmap-towns.jpg" width="640" alt="Austin's northern suburbs: Leander, Cedar Park, Round Rock, Georgetown and Pflugerville each in a color of its own over Williamson County">

The basemap shades built-up areas a touch darker than the land (Positron's `landuse_residential`, at 60%). It used to be drawn over the world map's colors, so they washed out wherever people live: suburbs looked half-colored. It's now right on the land, under the colors, parks and water (`withGroundFirst` in `src/mapstyle.js`).

**Names.** States and counties are named like a city's neighborhoods: bold capitals in the same colors ("TEXAS", "WILLIAMSON COUNTY"), one level at a time. Our state names replace the basemap's (which only start at zoom 5); countries keep the basemap's names. Where two don't fit, the bigger place is named first, and a town always wins a tight spot: these names are drawn under the basemap's town names, and when a town sits on a county's name point, the name moves just below or above it, or beside it, but only as far as it stays inside its own state or county. (A name moved beside its point shifts by half its own width, which used to carry LOUISIANA over East Texas and SCHLEICHER COUNTY onto Menard County.) Each name point carries the room it has: how far its shape goes all around it, and to the east and west; the map guesses each name's size from its letters and, at each zoom, allows only the moves that fit (`nameMoves` in `src/worldmap.js`). Where there's still no room, it waits for the next zoom.

**Cities.** A city with a neighborhood map is cut out of the county and town tints (`hoods-mask` in `src/hoodmap.js`: the city's outline, in the land's own color, just above the world map's tints and under everything else), and the county and state names inside it are left out. So inside the city, its neighborhoods are the only colors and names; around it, the counties and towns carry on at every zoom. The tints sit right on the land, under the basemap's water, parks and woods, which keep their own colors.

Out in the country, the map section of Settings is "Map colors", with just On and Off. It's one setting: Off turns off both maps.

**Where it comes from.** `scripts/worldmap/build.py` makes one [PMTiles](https://docs.protomaps.com/pmtiles/) file (about 380 MB) with seven layers:

- `countries`, `regions` and `districts` from **geoBoundaries CGAZ v6** (CC BY 4.0): one consistent world set, so states fit inside their country and counties inside their state, with no gaps or overlaps along shared borders. 218 countries, 3,223 states and provinces, 49,617 counties and districts.
- `region-labels` and `district-labels`: one point per state and per county, where its name goes, with its size in km² (bigger places are named first). It's the point inside the shape farthest from its edges (its biggest part's, for one in pieces), so a long, thin or C-shaped county still gets its name inside it. One point rather than the shape, so a county cut across several tiles is still named once. Each also has the room around it, in screen pixels at zoom 8: `room`, the distance to the nearest edge, and `east` and `west`, how far the shape goes beside the point in a band that tall; the map moves a name out of a town's way only within that room. State names are in the tiles of zooms 3 to 6, county names in those of 7 and 8; together about 6 MB of the file.
- `towns` from **Overture Maps' divisions** (its "localities": OpenStreetMap's town limits, ODbL), in the tiles of zooms 9 and 10: 553,000 cities, towns and villages, a few meters simplified, without the specks under 0.01 km². Each has its name as it's written there, its English one if that's another (`en`), a color slot and its bounding box. The tiles put the bigger of two overlapping towns first, so the smaller is drawn on top (tippecanoe's `--order-largest-first`).
- `seas` from the IHO sea areas WNIT already uses for its answers (`data/seas.json`), trimmed to Natural Earth's ocean. Not drawn (water stays plain): they're there so the card can name the sea a pin lands in. 101 seas.

Each shape gets a color slot (0–4) none of its neighbors has, the same five tints as the city maps (and a town, where five allow, not its county's). Each carries its country's name and code; a county, its state's name (the state it overlaps most); states and counties, their bounding box, for outlines. US county names get their "County" ("Parish" in Louisiana) the way people say them; geoBoundaries has just "Oldham". Alaska's boroughs, the territories, and the independent cities (Richmond, Baltimore, St. Louis) keep their bare names.

```sh
pip install -r scripts/worldmap/requirements.txt   # once: shapely, numpy, and pyarrow for the towns
scripts/worldmap/fetch.sh                  # the inputs, once: about 6 GB, each checked by its SHA-256
python3 scripts/worldmap/build.py          # about 15 minutes -> scripts/worldmap/out/world.pmtiles
python3 scripts/worldmap/build.py --bbox=-107,25,-93,37 --out tests/fixtures/world/world-test.pmtiles   # a small one for tests
```

Cutting the shapes into tiles is [tippecanoe](https://github.com/felt/tippecanoe)'s job (`apt install tippecanoe` or `brew install tippecanoe`).

**Where it lives.** GitHub Actions builds it after every merge to `main` that changes `scripts/worldmap/` (`.github/workflows/world-map.yml`, or run it by hand from the Actions tab) and uploads it to the city maps' S3 bucket as `world/world.pmtiles`. The site looks for it next to the city maps: `<meta name="wnit-hoods">` ends in `/hoods/`, the world map is at `/world/world.pmtiles`. Until it's there, the site just shows no world map. On localhost, `?world=<file>` points the site at another one (`?world=scripts/worldmap/out/world.pmtiles` after a local build; `npm start` serves byte ranges, which PMTiles needs).

**Answers from the shapes.** Out of town and at sea, the card answers from this file alone (`createWorldLookup` in `src/worldmap.js`, used by Best guess in `src/sources.js`). The zoom 8 tile under the pin (a few KB in the countryside) names the county, state and country, or the sea and the nearest coast ("Gulf of Mexico, off Texas"). Whether you're in a town comes from the towns printed on the map (the zoom 9 tiles around the pin, which list every city, town and village) and the towns' limits (the zoom 10 tile under the pin): inside a town's limits, you're in it; close to a town's point, you're in it; well away from all of them, you're near the nearest and the card names the county. The town's, county's or state's outline is put together from the file's tiles too. Nominatim is asked only where these can't settle it: at the edge of a town with no limits in the file, on a lake (only the country's shape is there), and for the city a neighborhood label belongs to. With the world map uploaded, a pin in the Texas panhandle or the Gulf makes no Nominatim request (it used to make two or three).

**Known issues:**

- **The borders are geoBoundaries', not OpenStreetMap's**, so up close a tint's edge can sit a little off the basemap's border line. geoBoundaries' world set is simplified, coarsely in places (China's counties), so near a border an answer can be off by a few hundred meters.
- **Some countries' "districts" are big.** geoBoundaries' second level is whatever each country uses: Germany's is its 38 Regierungsbezirke ("Niederbayern"), not its 400 Kreise.
- **States across the 180° line** (Alaska, Chukotka, Fiji) have no outline from the file (their bounding box spans the world); Nominatim's is used.
- tippecanoe 2.49 dropped some big shapes (Texas, the US, most of Europe) when the features of one run carried their own zoom ranges, so each layer is tiled on its own and the three are joined with `tile-join`.
- About 30 state names in geoBoundaries are garbled the classic way ("RegiÃ³n de Atacama": UTF-8 read as Latin-1 somewhere upstream). The build puts them back.

- **Town limits are OpenStreetMap's, and patchy outside Europe and North America.** Where mappers drew none, a town has no color of its own (its county's shows) and the card goes by how far the town's point is, as before.

**Fresh data.** geoBoundaries publishes a new version every year or two, Overture Maps every month. Once a month a GitHub Action (`.github/workflows/data-freshness.yml`) compares the versions `fetch.sh` pins with the latest and opens an issue when there's a newer one; updating is a new version and SHA-256 in `fetch.sh`, and the merge rebuilds the map. Overture keeps only its last two releases, so once the pinned one is gone, `fetch.sh` takes the newest (unchecked, with a warning) rather than break the build.
