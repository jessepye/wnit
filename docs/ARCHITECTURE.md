# Architecture

What runs where, and how the pieces talk to each other. This page is the map. For the full story of one lookup, step by step, read [HOW-IT-WORKS.md](HOW-IT-WORKS.md). For running the AWS side (deploys, settings, costs, the breaker), read [server/README.md](../server/README.md).

## The diagram

```mermaid
flowchart TB
  subgraph device["Your phone or laptop"]
    app["WNIT app<br/>HTML + JavaScript in the browser"]
  end

  subgraph github["GitHub"]
    repo["Repository<br/>code, Zillow + sea data,<br/>a few city maps"]
    pages["GitHub Pages<br/>whatneighborhoodisthis.com"]
    actions["GitHub Actions<br/>tests, deploys, world map,<br/>search index, data check,<br/>breaker switch"]
  end

  subgraph public["Free public services"]
    ofm["OpenFreeMap<br/>map tiles + place labels"]
    nom["Nominatim<br/>OpenStreetMap lookups"]
    photon["Photon"]
    esri["Esri"]
    wikidata["Wikidata"]
    sources["geoBoundaries,<br/>Natural Earth, GeoNames"]
  end

  subgraph aws["AWS us-east-1: one stack, server/template.yaml"]
    api["API<br/>Lambda function URL (Node)"]
    table[("DynamoDB<br/>cached answers, build status,<br/>breaker state")]
    builder["Map builder<br/>Lambda (Python), one city per run"]
    queue["SQS queue<br/>+ dead letters"]
    daily["EventBridge<br/>daily city list"]
    bucket[("S3<br/>hoods/*.json, search/*.json,<br/>world/world.pmtiles")]
    cdn["CloudFront<br/>serves the maps"]
    breaker["Cost breaker<br/>Lambda, every 5 minutes"]
    watch["CloudWatch<br/>usage counters, logs"]
    budget["AWS Budgets<br/>$5 alert, $20 breaker"]
  end

  app -->|"1 the page + data files"| pages
  app -->|"2 tiles and labels"| ofm
  app -->|"3 city + world maps, search index"| cdn
  app -->|"4 what our maps can't answer"| api
  app -.->|"search suggestions, comparing"| photon
  app -.->|"only when comparing"| esri

  api <-->|"hit or save"| table
  api -->|"miss: one per second"| nom
  api -->|"miss"| photon
  api -->|"a new city: build it"| builder

  daily -->|"queue 10 cities"| builder
  builder -->|"jobs"| queue
  queue -->|"two at a time"| builder
  builder -->|"tiles, lookups, names"| ofm
  builder --> nom
  builder --> wikidata
  builder -->|"city maps"| bucket
  builder -->|"status"| table
  cdn -->|"reads"| bucket

  watch -->|"usage"| breaker
  budget -->|"bill over limit"| breaker
  breaker -.->|"switches off"| api
  breaker -.->|"switches off"| builder
  breaker -.->|"switches off"| cdn

  repo --> actions
  actions -->|"publish the site"| pages
  actions -->|"deploy the stack"| aws
  sources -->|"world map build"| actions
  actions -->|"world.pmtiles, search index"| bucket
  cdn -->|"city maps, for the search index"| actions
```

Solid arrows happen in normal use. Dotted ones happen only sometimes: when someone types in the search box (Photon fills in addresses), opens the "?" panel to compare sources, or when the breaker trips.

## The pieces

| Piece | Runs on | What it does | Code |
|---|---|---|---|
| **The app** | your browser, served by GitHub Pages | Draws the map, finds your spot, works out the neighborhood name, outlines it, explains its answer | `index.html`, `src/` |
| **Static data** | GitHub Pages | Zillow's US neighborhoods, cut into 1° squares; the sea areas; a few city maps | `data/`, built by `scripts/build-data.mjs` |
| **Basemap** | OpenFreeMap | The map itself, and the place labels the app reads names from | not ours (credited on the map) |
| **API** | AWS Lambda behind a function URL | A shared cache and rate limit in front of Nominatim and Photon, so all visitors together ask at most once a second. Also starts a city's map build | `server/src/core.mjs`, `hoods.mjs`, `handler.mjs` |
| **Cache table** | DynamoDB | Answers (90 days), the rate-limit clock, each city's build status, the breaker's on/off state | `server/template.yaml` |
| **Map builder** | AWS Lambda (Python), fed by SQS and a daily EventBridge schedule | Builds one city's neighborhood map from OpenStreetMap, official boundaries and Wikidata, and uploads it | `scripts/hoodmap/` |
| **Map storage** | S3 + CloudFront | City maps (`hoods/index.json`, `hoods/<city>.json`), the world map (`world/world.pmtiles`) and the search index (`search/`), cached at the edge | `server/template.yaml` |
| **World map** | GitHub Actions (build), CloudFront (serve) | Countries, states, counties and towns for the whole earth, plus the seas: the faint colors outside cities, and answers without asking OpenStreetMap | `scripts/worldmap/`, `.github/workflows/world-map.yml` |
| **Search index** | GitHub Actions (build, daily), CloudFront (serve) | Every country, state, county, town of 1,000+ and city-map neighborhood, in small files by first letters, so the search box suggests places as you type without a server; Photon, asked from the browser, adds addresses | `scripts/search/`, `src/search.js`, `.github/workflows/search-index.yml` |
| **Cost breaker** | AWS Lambda, SNS, AWS Budgets | Prices the last hour's and day's usage every 5 minutes; switches the API, the builder and CloudFront off when it's over the limits | `server/src/breaker.mjs`, `.github/workflows/aws-breaker.yml` |
| **Deploys** | GitHub Actions, with a role AWS trusts only for `main` | Tests, then `sam deploy` with the settings in `server/deploy.sh`. No AWS keys stored anywhere | `.github/workflows/deploy-aws.yml`, `server/github-deploy-role.yaml` |
| **Data check** | GitHub Actions, monthly | Opens an issue when the world map's sources publish a newer version | `.github/workflows/data-freshness.yml` |

## Three flows

### Answering "where am I?"

1. The browser downloads the app from GitHub Pages and gets a GPS fix.
2. It draws the map from OpenFreeMap's tiles and reads the place labels near the pin. In a city, those labels usually name the neighborhood.
3. It loads the city's map and the world map from CloudFront (only the tiles it needs) and checks which shapes the pin is in.
4. If those answer the question (a neighborhood, or out of town: a county and the nearest town, or a sea), that's the answer. **No lookup leaves the browser.**
5. Only if they can't (no labels nearby, a pin at a town's edge, a lake) does it ask the API. The API answers from DynamoDB if anyone asked about that spot in the last 90 days, and otherwise waits its turn and asks Nominatim.

The answer ladder that picks between sources, and why they disagree: [HOW-IT-WORKS.md](HOW-IT-WORKS.md#step-5-the-answer-ladder).

### Building a city's map

1. A city gets queued in one of two ways. The daily schedule queues 10 listed cities that have no map, or one older than 6 months. Or a visitor looks at a city with no map, and the API starts its build right away.
2. The builder downloads that city's tiles, a few Nominatim lookups and Wikidata, builds its nested levels of neighborhoods, and uploads the result to S3.
3. CloudFront serves it from then on. The site lists it in `hoods/index.json` within a minute.

Limits keep it polite and cheap: two builds at a time from the queue, 40 visitor builds a day. Details: [NEIGHBORHOOD-MAP.md](NEIGHBORHOOD-MAP.md#worldwide).

### Shipping a change

```mermaid
flowchart LR
  pr["Pull request"] -->|"merge"| main["main branch"]
  main -->|"always"| site["GitHub Pages publishes the site<br/>(a minute or two)"]
  main -->|"server/ or scripts/hoodmap/ changed"| deploy["Deploy AWS: tests, then sam deploy<br/>(about 5 minutes)"]
  main -->|"scripts/worldmap/ changed"| world["World map: build and upload<br/>(about 40 minutes)"]
  world -->|"then"| search["Search index: build and upload<br/>(a few minutes; also daily, and when scripts/search/ changes)"]
```

Pull requests and other branches never deploy: the AWS role only trusts runs on `main`.

## Why it's shaped like this

- **A static site.** No server renders pages, so hosting is free, fast everywhere, and doesn't fall over under load.
- **Our own data first, OpenStreetMap last.** The map's labels, the city maps and the world map answer most pins in the browser. OpenStreetMap's free servers are asked only for what's left, through one shared cache and rate limit, as their usage policy asks.
- **Pay per use on AWS.** Every AWS piece costs nothing while idle. The other side of that is that a flood of traffic costs money, so the cost breaker sits in front of the bill.
- **One stack, settings in git.** Everything on AWS comes from `server/template.yaml` and is deployed by `server/deploy.sh` with the settings written in it. A settings change is a pull request like any other.
- **A public repository.** Nothing secret lives in it: no AWS keys (deploys use short-lived tokens), no account ID, no email addresses. Those stay in GitHub secrets and in AWS.

## How fresh, how much

- **Fresh:** answers are kept 90 days; city maps are rebuilt every 6 months; the search index is rebuilt daily, so it has every city map made the day before; the world map's sources are checked monthly. More in [HOW-IT-WORKS.md](HOW-IT-WORKS.md#how-fresh-is-it).
- **Cost:** a few dollars a month at hobby scale, most of it inside AWS's free tier. The breaker switches the AWS side off past $1 an hour, $5 a day, or a $20 monthly bill. More in [server/README.md](../server/README.md#what-it-costs).
