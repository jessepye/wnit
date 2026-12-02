# The neighborhood map

WNIT draws its **own neighborhood map** on top of the normal map. Every spot in a covered city belongs to exactly one shape, the shapes follow real streets, creeks and rivers, and they nest (Clarksville sits inside Old West Austin). So far it covers **Austin, Seattle, Berlin and Paris**, and it's **on by default** wherever the map shows one of them:

- On the live site: <https://www.jessepye.com/wnit/#30.28050,-97.76000> (Austin), `#52.49860,13.40330` (Berlin), `#48.85900,2.36220` (Paris), `#47.66870,-122.38420` (Seattle)
- Locally: `npm start`, then open <http://localhost:8000/#30.28050,-97.76000>

A small switcher in the corner (shown only while the map is near a covered city) picks one of the options below, or turns the layer off. It folds into a "Neighborhoods" pill (folded by default on phones). Both choices are remembered on your device. The "?" panel also lists **"WNIT neighborhood map"** as a data source, so you can tap around and compare its answers with the others.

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

## How the shapes are made

Two Python scripts do it: `scripts/hoodmap/fetch.py` works out the city's area and downloads its inputs, and `scripts/hoodmap/build.py` ([Shapely](https://shapely.readthedocs.io/)) turns them into `data/hoods/<city>.json` and updates `data/hoods/index.json`, the list of cities the site knows. Austin takes about 7 seconds, Berlin about 11.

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

**Output:** edges are simplified once, where two neighbors share them, so they still fit together exactly. Small ponds and slivers are filled in. Each shape gets a color and a label point at its "pole of inaccessibility", the spot farthest from any edge. A city's file is 0.3 to 2.5 MB (a quarter of that compressed) and downloads only once the map shows that city up close (zoom 8 or more), so visitors elsewhere never download it.

## Known issues (good candidates for a follow-up)

These came out of the automatic rules, and I left them as they are so you can see what the rules do on their own:

- **Outer areas have subdivision names** (Duval Springs, Tomanet Estates, Daffan Gin Park). OpenStreetMap has nothing better there. Most of Austin's land is outside the City's planning areas.
- **Upper Boggy Creek became "Blackland".** Most people would say Cherrywood, but Cherrywood has no Wikipedia article. West University keeps the City's name; people say West Campus.
- **"Westfield" covers much of south Tarrytown.** OSM's Westfield label sits in the middle of an area with few other labels, so it reaches far.
- **South River City, Travis Heights and SoCo overlap in real life.** All three are famous, so the map splits one area three ways, and Travis Heights comes out pinched in the middle.
- **West Lake Hills, Rollingwood and Sunset Valley are holes.** That's correct: they're separate cities surrounded by Austin.
- **Berlin and Paris:** a few big "areas" are named after the official district ("1st Arrondissement") because nothing better-known sits inside them, and OpenStreetMap labels some very broad areas ("Rive Gauche") as neighborhoods.
- **The data is a snapshot.** Rerun `add-city.sh` to refresh a city.

Each of these is a one-line instruction away ("call Upper Boggy Creek Cherrywood", "let Tarrytown own everything south to Lake Austin Blvd"). The clean way to apply them is a small overrides file the build reads, so the rules stay automatic and your corrections stay visible.

## Add or rebuild a city

```sh
pip install -r scripts/hoodmap/requirements.txt           # once: shapely + numpy
scripts/hoodmap/add-city.sh 52.5200,13.4050              # any point inside the city (this is Berlin)
npm test                                                  # tests/hoodmap.test.mjs checks every city file
```

`add-city.sh` downloads the inputs (100–900 map tiles, one Nominatim lookup, one Wikidata query; reruns resume) and builds `data/hoods/<city>.json`. If Nominatim picks the wrong boundary at that point (a county, or a single district), pass a zoom: `add-city.sh <lat,lon> 8`.

## Going worldwide

The build now works on any city with a point inside it, and the site loads whichever cities are on screen. What's left is **how to cover the whole world**, which comes down to where the shapes get built and stored:

1. **A list of cities, built ahead of time** (what happens today, scaled up). A scheduled GitHub Action rebuilds, say, the 300 biggest cities every month, and GitHub Pages serves the files: roughly 300 MB, under Pages' 1 GB limit. It's free, but only those cities get maps, and rebuilding them all means about 150,000 tile downloads a month from OpenFreeMap.
2. **On demand, for anywhere** (this is where the AWS account pays off). The first visitor to a city with no map triggers a build in AWS Lambda. That takes about a minute and is then cached in S3 behind CloudFront for everyone after. Until it's ready, the site shows what it does today (labels and OpenStreetMap). It costs pennies, only builds cities people actually visit, and is polite to the free services for the same reason.
3. **Both (recommended):** pre-build the biggest cities so most visitors never wait, and build the rest on demand.

Other things that matter at world scale:

- **What a "city" is varies.** Nominatim's city-level boundary is right for Austin, Berlin and Paris. For Tokyo it's a single ward, for London a borough, and for some places a whole county. The fix is a short per-country rule for which boundary level counts as a city, plus the zoom option for odd cases.
- **Label coverage varies by country.** OpenStreetMap is rich in Europe and North America and thinner elsewhere. Where a city has few labels, the map has few shapes (and the site falls back to what it does today).
- **Packaging:** one JSON file per city is fine for hundreds of cities. Beyond that, vector tiles ([PMTiles](https://docs.protomaps.com/pmtiles/)) let MapLibre load only what's on screen. This is Phase 4 in the [roadmap](ROADMAP.md).
- **Better inputs:** OpenStreetMap's full data (from Geofabrik extracts) has each label's own Wikidata link and any neighborhood outlines mappers drew. That beats matching by name, and it suits a batch build better than tiles.
- **Licensing:** shapes derived from OpenStreetMap must be shared under the ODbL, and Zillow's boundaries are CC BY-SA. Mixing two share-alike licenses in one file is murky. Before going big in the US, use cities' own planning-area files from their open data portals (check each license) instead of Zillow's copy.
