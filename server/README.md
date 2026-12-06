# WNIT on AWS

Three things, deployed together with one `sam deploy`:

1. **The lookup cache:** a small, polite caching proxy between the website and OpenStreetMap's free geocoders (below).
2. **Neighborhood maps for any city:** the big cities built ahead of time, every other city the first time someone looks at it, published through CloudFront ([jump there](#neighborhood-maps-for-any-city)).
3. **A cost breaker:** switches the other two off when they cost more than you allow ([jump there](#the-cost-breaker)).

The big picture, with a diagram: [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md).

## The lookup cache

Every visitor shares one cache and one rate limit, which is what the [Nominatim usage policy](https://operations.osmfoundation.org/policies/nominatim/) asks for ("set up a proxy and also enable caching").

```
browser ──► Lambda function URL ──► DynamoDB: cached answers (90 days)
                    │
                    └─ cache miss: wait for the next free 1-second slot
                       (one slot at a time across ALL Lambda instances),
                       then ask nominatim.openstreetmap.org / photon.komoot.io
```

| Endpoint | Passes through to |
|---|---|
| `GET /nominatim/reverse?lat=…&lon=…&zoom=…` | Nominatim reverse geocoding |
| `GET /nominatim/search?q=…` | Nominatim search |
| `GET /photon/reverse?lat=…&lon=…` | Photon reverse geocoding |
| `GET /hoods/at?lat=…&lon=…` | Not a passthrough: asks for a neighborhood map of that spot ([below](#neighborhood-maps-for-any-city)) |
| `GET /health` | `{"ok":true}` |

Every answer carries `X-WNIT-Cache: hit` or `miss`. Nearby pins share answers: coordinates are rounded to about 11 m at street level, 110 m at town level and 1 km at county level. Unknown parameters are dropped. Esri is never routed through here, because Esri doesn't allow storing its results.

## What it costs

Almost nothing at hobby scale; most of it sits inside AWS's free tier:

| Piece | Free allowance | After that |
|---|---|---|
| Lambda | 1M requests/month (always free) | about $0.20 per million |
| Lambda function URL | free | free |
| DynamoDB (on-demand) | 25 GB storage | about $0.63 per million writes, $0.13 per million reads |
| CloudWatch Logs | small | kept 14 days |

An answer takes 300–800 bytes in the table. A busy hobby month of 100,000 lookups costs a few cents. The template can also create a **$5/month budget alert**, which is worth it while you're learning.

The neighborhood maps add, roughly:

| Piece | What it costs |
|---|---|
| Builder Lambda (3 GB, 1–3 minutes per city) | about 1 cent per city: ~$5 for the first run of the 517 listed cities, then about $10 a year to rebuild each one twice a year, plus cities visitors ask for (at most 40 a day) |
| S3 | a few hundred MB of maps: a few cents a month |
| CloudFront | 1 TB a month free; city files are about 4× smaller compressed |
| SQS, EventBridge | free at this volume |
| The search index (`search/` in the same bucket, uploaded by GitHub Actions) | about 4 cents of S3 uploads each time it changes (about 7,000 small files), so at most about $1 a month if it changed daily; storing it (24 MB) is a fraction of a cent. Browsers keep its files, so serving it is a sliver of CloudFront's free 1 TB |
| The cost breaker | free: a tiny Lambda every 5 minutes, and AWS Budgets without actions cost nothing |

## One-time setup (about 30 minutes)

1. **Lock down the account.** Turn on MFA for the root user and stop using root day to day. Create an admin user in **IAM Identity Center** and log the CLI in with `aws configure sso`. A plain IAM user with access keys (`aws configure`) also works but is less safe.
2. **Install the tools:** [AWS CLI v2](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) and the [SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html). Get a current SAM CLI; it was tested here with 1.173. Check both work:
   ```sh
   aws sts get-caller-identity   # shows your account + user
   sam --version
   ```
3. **Pick a region** close to most visitors, e.g. `us-east-2` (Ohio) or `us-east-1`, and use it for everything.

## Deploy

```sh
cd server
sam build
sam deploy --guided
```

Suggested answers to the prompts:

| Prompt | Answer |
|---|---|
| Stack Name | `wnit` (what `deploy.sh` uses) |
| AWS Region | your region, e.g. `us-east-2` |
| Parameter AllowedOrigins | `*` for now (lock it down below) |
| Parameter ContactEmail | optional: an address OSM's operators can reach you at |
| Parameter CacheDays | `90` |
| Parameter MaxConcurrency | `0` (or `10` to cap cost; new accounts sometimes can't) |
| Parameter BudgetEmail | your email: creates the $5/month alert |
| Parameter SiteUrl | your site, e.g. `https://whatneighborhoodisthis.com/` (US cities' maps read Zillow's boundaries from it) |
| Parameter DailyBuilds | `40` (on-demand maps per day) |
| Parameter RebuildDays | `182` |
| Parameter SeedSchedule | `rate(1 day)` |
| Parameter SeedBatch | `10` |
| Parameter BreakerHourly | `1` (dollars; [the cost breaker](#the-cost-breaker)) |
| Parameter BreakerDaily | `5` |
| Parameter BreakerMonthly | `20` |
| Confirm changes before deploy | `y`: you'll see exactly what gets created |
| Allow SAM CLI IAM role creation | `y` |
| Disable rollback | `n` |
| ApiFunction Function Url has no authentication. Is this okay? | `y`: it's a public, read-only cache |
| Save arguments to configuration file | `y` (`samconfig.toml`, already git-ignored) |

`sam build` packages the map builder with `scripts/hoodmap/Makefile`: it needs `make` and Python 3 with pip (on Windows, use WSL), and downloads Linux builds of shapely and numpy, so no Docker. When the deploy finishes it prints **`ApiUrl`** (something like `https://abc123….lambda-url.us-east-2.on.aws/`) and **`HoodsUrl`** (something like `https://d1234abcd.cloudfront.net/hoods/`).

## Check it works

```sh
URL=https://abc123....lambda-url.us-east-2.on.aws    # your ApiUrl, no trailing slash
curl -s -D - -o /dev/null "$URL/nominatim/reverse?lat=30.306&lon=-97.729&zoom=18&addressdetails=1&format=jsonv2" | grep -i x-wnit
# x-wnit-cache: miss   (run it again -> hit)
```

Then look around the console:
- **DynamoDB → Tables → (wnit-CacheTable-…) → Explore table items** shows each cached answer, plus `ratelimit#nominatim`, the shared slot clock.
- **Lambda → wnit-ApiFunction-… → Monitor** shows request counts, errors, duration and the logs.

## Point the website at it

In `index.html`:

```html
<meta name="wnit-api" content="https://abc123....lambda-url.us-east-2.on.aws/" />
```

Commit and publish the site. Lookups now go through your cache; Esri and the bundled Zillow and sea data are unaffected.

Then **lock down who may call it**: set `AllowedOrigins` to your site's exact origin(s), e.g. `https://whatneighborhoodisthis.com` (wnit.app only redirects there, so it doesn't need to be listed). Use scheme + host only, with no path or trailing slash. `server/deploy.sh` already sets it; with `sam deploy --guided`, answer the prompt.

## Neighborhood maps for any city

```
big-city list ──daily──► SQS queue ──► builder Lambda (Python): fetch.py + build.py, one city per job
(cities*.json, 10 a day)                 ▲    │
GET /hoods/at ─── starts it directly ────┘    ├──► S3: hoods/<city>.json, hoods/index.json ──► CloudFront ──► the site
(the API, once per 0.1° cell)                 └──► DynamoDB: the cell's status (what GET /hoods/at answers)
```

How it fits together (the whole story, with pictures of the results: [docs/NEIGHBORHOOD-MAP.md](../docs/NEIGHBORHOOD-MAP.md#worldwide)):

- **The builder** (`scripts/hoodmap/aws_builder.py`) takes one job at a time from the queue: it works out which city the point is in, downloads that city's map tiles, labels and Wikidata, builds the map, uploads `hoods/<city>.json` and adds it to `hoods/index.json`. At most two run at once.
- **The listed cities** come from a daily schedule: each day it queues a few (`SeedBatch`, 10) cities that have no map, or a map older than `RebuildDays` (half a year; maps built on demand are refreshed the same way). Missing ones go first, then the oldest. The lists, in that order: the world's big cities (`scripts/hoodmap/cities.json`), the hand-picked `cities-extra.json` (the Bay Area, Houston), then every US city, town and suburb of 100,000 people (`cities-us.json`, about 340). A listed city that comes out with no map (too few neighborhood names on OpenStreetMap, like Plano, Texas) is passed over until the next round, and one whose build failed for a month, so they never hold up the rest of the list. A trickle, not a flood: the queue never holds more than a few minutes of work, so a visitor's new city starts right away.
- **Any other city:** `GET /hoods/at?lat=…&lon=…` starts a build the first time anyone asks about that 0.1° cell. It invokes the builder directly instead of going through the queue, so a city someone is looking at never waits behind the big-city list. Then it answers `queued`, `building`, `ready` (with the city), `none` (nothing to map there), `failed` or `busy` (today's `DailyBuilds` are used up).

### Turn it on

1. Deploy (above), then **start the big cities now** instead of waiting for the schedule:
   ```sh
   aws lambda invoke --function-name <BuilderFunctionName from the outputs> \
     --payload '{"seed": true, "batch": 1000}' --cli-binary-format raw-in-base64-out out.json && cat out.json
   # {"queued": 517, "due": 517}
   ```
   (`"batch": 1000` queues every city that is due at once; the daily schedule queues 10.) They take a few hours in all, two at a time. A visitor's new city doesn't wait behind them: it's built right away, alongside. Watch them arrive: the `AWS: N cities` line on the site with `?debug`, **S3 → (wnit-hoodsbucket-…) → hoods/**, or the builder's logs in **CloudWatch → Log groups → /aws/lambda/wnit-BuilderFunction-…**. To follow along in CloudShell (one line per city: `{"built": "tokyo-jp", …}`, `… no map`, or an error; once a day the seed's `{"seed": 10, "due": …}`):
   ```sh
   F=$(aws cloudformation describe-stacks --stack-name wnit --query "Stacks[0].Outputs[?OutputKey=='BuilderFunctionName'].OutputValue" --output text); aws logs tail "/aws/lambda/$F" --since 1d --follow --format short --filter-pattern '?"built" ?"seed" ?"no map" ?ERROR'
   ```
2. Point the website at both (in `index.html`), then commit and publish:
   ```html
   <meta name="wnit-api" content="https://abc123....lambda-url.us-east-2.on.aws/" />
   <meta name="wnit-hoods" content="https://d1234abcd.cloudfront.net/hoods/" />
   ```
3. Check: `curl -s https://d1234abcd.cloudfront.net/hoods/index.json | head` lists the cities built so far, and `curl -s "$URL/hoods/at?lat=-37.81&lon=144.96"` asks for Melbourne (`{"status":"queued",…}`, a minute or two later `ready`).

Build one city by hand: `aws lambda invoke --function-name <BuilderFunctionName> --payload '{"lat": 45.50, "lon": -73.57}' --cli-binary-format raw-in-base64-out out.json`.

### When a build fails

A job that fails twice moves to the **dead-letter queue** (`BuildDeadLetterQueue` in the outputs; SQS console → *Send and receive messages* shows them). The builder's CloudWatch log has the error. The cell answers `failed` for a day, then visitors' next look tries again. Common causes: Nominatim, Wikidata or OpenFreeMap was down for a moment (it retries on its own), or the city is too big for 15 minutes (make its entry in `cities.json` smaller with a nearby point, or lower `RADIUS_KM` in `fetch.py`).

## The cost breaker

AWS has no setting that caps a bill: it charges for whatever gets used. The pieces here are cheap, but two of them are open to the whole internet (the API's URL and CloudFront), so someone hammering them could run up a bill. The stack has its own breaker for that:

```
every 5 minutes ──► breaker Lambda ──reads──► CloudWatch usage counters: Lambda runs and run time,
                         │                    DynamoDB reads and writes, CloudFront requests and bytes
                         │ prices them (list prices, ignoring free tiers, so it runs high)
                         │ over $1 in the last hour, or $5 in the last 24 hours?
AWS Budgets ──SNS──────► │ (or: this month's actual bill passed $20)
                         ▼
        switch off: the API (0 copies may run) · the map builder (0 copies; its queue and
        daily city list paused) · CloudFront (disabled)  ──► email to BudgetEmail
```

**While it's off,** the site still shows the map, the names from the map's own labels and the Zillow neighborhoods it ships with. It can't look up new places with OpenStreetMap, and the colored maps (on CloudFront) are gone. It stays off until you turn it back on.

| Setting (`deploy.sh`) | Default | Reacts | Catches |
|---|---|---|---|
| `BreakerHourly` | $1 | within about 10 minutes (counters arrive a few minutes late, and it checks every 5) | a flood: someone hammering the API or downloading the maps over and over |
| `BreakerDaily` | $5 | the same | a steadier drain that stays under the hourly limit |
| `BreakerMonthly` | $20 | up to a day late: it's the real bill, which AWS updates a few times a day | anything the estimate misses, in the whole account |

A normal day costs well under $1, so these leave plenty of room. AWS Budgets speaks up once a month: after you turn the breaker back on, the monthly limit won't trip it again until next month. Set any of them to 0 to turn that limit off. **Before queuing every city at once** (about $5 of builds in a few hours), raise `BreakerDaily`, or it will trip partway.

Why not per minute? A minute is too noisy and the counters arrive minutes late anyway. Checking the last hour every 5 minutes means a flood is stopped after about the hourly limit plus 10 minutes of it.

**What it could cost without the breaker,** roughly:

| Piece | Worst case | Already capped by |
|---|---|---|
| The API (Lambda + DynamoDB) | tens of dollars an hour, at the account's default of 1,000 copies at once | `MaxConcurrency`: with `10`, under $1 an hour |
| CloudFront | ~$4 an hour for every 100 Mbit/s someone downloads | nothing, unless it's on a [flat-rate plan](#cloudfront-flat-rate-plan) |
| The map builder | ~$0.60 an hour | itself: 2 at a time from the queue, `DailyBuilds` a day on demand |

### See it, switch it off or on

From a phone: **Actions → AWS breaker → Run workflow**, then pick:
- `status`: what the last hour and day cost (split into api, builder, table and cdn), and whether it's tripped.
- `off`: switch everything off now.
- `on`: switch it back on. Counting starts again from that moment, so the spending that tripped it doesn't trip it again.

It uses the same role as deploys, so it works once deploys from GitHub do. From CloudShell:

```sh
F=$(aws cloudformation describe-stacks --stack-name wnit --query "Stacks[0].Outputs[?OutputKey=='BreakerFunctionName'].OutputValue" --output text)
aws lambda invoke --function-name "$F" --payload '{"action": "status"}' --cli-binary-format raw-in-base64-out out.json && cat out.json
```

The emails go to `BudgetEmail`. After the first deploy with the breaker, AWS sends that address a **"Confirm subscription"** email (from "WNIT breaker"): click its link, or the breaker's emails never arrive.

### When it trips

1. **Read the email** (or run `status`): it says which limit was passed. `status` splits the estimate into `api`, `builder`, `table` and `cdn`.
2. **Find the cause.**
   - API: **Lambda → wnit-ApiFunction-… → Monitor** shows the runs over time; its logs show what was asked.
   - CloudFront: **CloudFront → Reports and analytics** shows the popular objects and top referrers.
   - The bill: **Billing → Bills** (a few hours behind) or **Cost Explorer**, by service.
3. **Fix it.** For the API, set a cap: add `'MaxConcurrency="10"'` to `deploy.sh`. For CloudFront, consider the flat-rate plan below. For a slow drain from real visitors, raise the limits: the site is popular, which is good news.
4. **Turn it back on** (`on`, above). CloudFront takes 5 to 15 minutes to answer again.

**Test it once,** at a quiet time: run `off`, see that the site still answers (without the colored maps), then run `on`. Running the breaker by hand costs nothing.

**Deploys don't switch it back on,** with one exception: a deploy that changes one of the switched-off pieces' settings (CloudFront's, the queue's or the schedule's) turns that piece back on. Run `status` after deploying while it's tripped, and `off` again if needed.

### CloudFront flat-rate plan

CloudFront also sells flat monthly plans with no charges for going over: past the allowance it gets slower, not more expensive. The **Free** plan ($0 a month) covers one distribution with 100 GB and 1 million requests a month, which is plenty for a hobby site, and takes CloudFront's worst case off the table. It's picked in the CloudFront console, not in this template. Accounts still on AWS's Free Tier can't use these plans, and some CloudFront features don't work with them, so check the console before switching.

## Deploy from GitHub (works from a phone)

Once this is set up, merging a pull request that changes `server/` or `scripts/hoodmap/` deploys it: `.github/workflows/deploy-aws.yml` runs the tests, then `server/deploy.sh`. It also runs by hand: **Actions → Deploy AWS → Run workflow**. Pushes to other branches and pull requests never deploy.

No AWS keys are stored in GitHub. Each run gets a short-lived token from GitHub, and AWS trades it for one hour of access to one role (`server/github-deploy-role.yaml`). That role only trusts runs on `main`.

The settings it deploys with are in `server/deploy.sh`. `ContactEmail`, `BudgetEmail`, `CacheDays` and `MaxConcurrency` keep whatever you last chose with `sam deploy --guided`, so the emails stay out of git.

One-time setup, about 5 minutes. All of it works from a phone:

1. **Create the role.** Sign in to the AWS console or the AWS Console app with an **administrator** role. PowerUserAccess can't create IAM roles, and the stack fails. With IAM Identity Center, pick `AdministratorAccess` on your access portal. Switch to **us-east-1** and open **CloudShell** (the `>_` icon; in the app it's in the bottom bar). Paste:
   ```sh
   curl -sO https://raw.githubusercontent.com/jessepye/wnit/main/server/github-deploy-role.yaml && aws cloudformation deploy --template-file github-deploy-role.yaml --stack-name wnit-github-deploy --capabilities CAPABILITY_NAMED_IAM && aws cloudformation describe-stacks --stack-name wnit-github-deploy --query 'Stacks[0].Outputs[0].OutputValue' --output text
   ```
   - The last line it prints is the role's ARN: `arn:aws:iam::<account>:role/wnit-github-deploy`.
   - If it fails ("Failed to create/update the stack"), see why:
     ```sh
     aws cloudformation describe-stack-events --stack-name wnit-github-deploy --query "StackEvents[?contains(ResourceStatus,'FAILED')].[LogicalResourceId,ResourceStatusReason]" --output text
     ```
     If `GitHubProvider` already exists (the account already trusts GitHub, from another project), delete the failed stack (a stack whose creation failed can't be updated), then create it again without the provider:
     ```sh
     aws cloudformation delete-stack --stack-name wnit-github-deploy && aws cloudformation wait stack-delete-complete --stack-name wnit-github-deploy && aws cloudformation deploy --template-file github-deploy-role.yaml --stack-name wnit-github-deploy --capabilities CAPABILITY_NAMED_IAM --parameter-overrides CreateGitHubProvider=false && aws cloudformation describe-stacks --stack-name wnit-github-deploy --query 'Stacks[0].Outputs[0].OutputValue' --output text
     ```
2. **Tell GitHub the role.** Go to the repository's **Settings → Secrets and variables → Actions → Secrets → New repository secret** (straight there: `https://github.com/<you>/wnit/settings/secrets/actions/new`). Name: `AWS_DEPLOY_ROLE_ARN`. Value: the ARN. Make it a secret, not a variable: the repository is public, and so are its Actions logs, which would show a variable's value and with it your AWS account ID.
3. **Deploy once by hand** to check: **Actions → Deploy AWS → Run workflow**. It takes about 5 minutes, and the run's summary lists the stack's outputs.
   - If it stops at `configure-aws-credentials` with "Not authorized to perform sts:AssumeRoleWithWebIdentity", either the secret isn't the role's ARN, or GitHub names the repository differently from what the role expects. AWS logs each refused attempt with the name GitHub sent (after a few minutes). In CloudShell:
     ```sh
     aws cloudtrail lookup-events --region us-east-1 --max-results 5 --lookup-attributes AttributeKey=EventName,AttributeValue=AssumeRoleWithWebIdentity --query 'Events[].CloudTrailEvent' --output json | python3 -c 'import json,sys; [print(e["eventTime"], e.get("errorCode","ok"), e["userIdentity"].get("principalId")) for e in map(json.loads, json.load(sys.stdin))]'
     ```
     The end of each line is what GitHub sent, e.g. `repo:jessepye@6635570/wnit@1463329943:ref:refs/heads/main`: the owner's and the repository's GitHub numbers, which the role's `OwnerId` and `RepositoryId` must match. For a token that says `repo:jessepye/wnit:ref:refs/heads/main` instead, set both to empty. Then update the role (step 1's `deploy` command, with `--parameter-overrides OwnerId=… RepositoryId=…`) and re-run the failed run.

**Who can deploy:** anyone who can push or merge to `main`. The stack creates its own IAM roles, so in practice that means they can change anything in the AWS account. Keep write access to the repository to yourself.

**Without GitHub:** CloudShell also has the SAM CLI, so `git clone https://github.com/jessepye/wnit && ./wnit/server/deploy.sh` deploys from there too.

## Change it / remove it

```sh
./deploy.sh                 # after editing code or settings: builds, then deploys with the settings in it
sam delete                  # removes everything, including the cached answers
```

## Run it locally

```sh
npm run api                 # in-memory cache on http://localhost:8787
npm start                   # the site on http://localhost:8000
# open http://localhost:8000/?api=http://localhost:8787   (?api= only works on localhost)
```

The map builder runs locally too, without AWS: `scripts/hoodmap/add-city.sh <lat,lon>` builds into `data/hoods/` ([docs/NEIGHBORHOOD-MAP.md](../docs/NEIGHBORHOOD-MAP.md#add-or-rebuild-a-city-on-your-computer)). `npm run test:py` tests it, the builder included (with fake AWS).

## Troubleshooting

- **The URL answers `403 Forbidden`.** Since October 2025 a public function URL needs two permissions (`lambda:InvokeFunctionUrl` and `lambda:InvokeFunction`), and older SAM CLI versions only add the first. Upgrade the SAM CLI and `sam deploy` again.
- **The browser console shows a CORS error.** `AllowedOrigins` doesn't include your site's exact origin.
- **`503 Busy`.** More than about 9 brand-new lookups were queued at the same moment (1 per second, 10 s max wait). The app says "couldn't look that up" and the next try usually works.
- **The deploy fails on `ReservedConcurrentExecutions`.** Your account's concurrency quota is still low (common on new accounts). Use `MaxConcurrency=0`.
- **The deploy fails on the CloudFront distribution** ("Your account must be verified…"). Brand-new AWS accounts sometimes need a support case before they can create CloudFront distributions. Open one (Support → Create case → Account and billing), then deploy again.
- **The site shows only the cities in `data/hoods/`.** Open it with `?debug`. If the "lists" line says `AWS: FAILED (NetworkError…)` or `Failed to fetch`, the browser refused CloudFront's answer for lack of an `Access-Control-Allow-Origin` header (Firefox's Network tab: "CORS Missing Allow Origin"). Test it the way a browser asks, with the `Priority` header browsers add on their own: `curl -sI -H 'Origin: https://whatneighborhoodisthis.com' -H 'Priority: u=4' <HoodsUrl>index.json | grep -i access-control` should print `access-control-allow-origin: *`. AWS's managed SimpleCORS policy fails this test (it leaves the header off when a request has a header like `Priority` or `Cache-Control`), which is why the template has its own policy, `HoodsCors`. Testing with only `Origin` passes either way, so it proves nothing.
- **`sam build` fails in the builder.** It needs `make` and `python3 -m pip` (Python 3.9+). If pip can't find wheels, upgrade it: `python3 -m pip install -U pip`.
- **The site never asks for maps.** Both meta tags must be set, and it only asks at zoom 11+ where the basemap shows a few neighborhood names. The browser console logs `[hoods]` warnings if CloudFront or the API can't be reached.

## Playing by the rules

- Only lookups real visitors make are cached. Nothing scans or pre-fetches areas, which the policy bans as "systematic queries".
- New lookups are held to 1 per second for the whole app, using a DynamoDB conditional write that every Lambda instance shares. Requests identify themselves with a `User-Agent` (plus the optional contact email).
- Answers expire after `CacheDays`, so map fixes show up eventually.
- The cached data is still © OpenStreetMap contributors under the ODbL. The site shows the attribution, and if anyone asks for the cache, it's shareable under the same license.
- The map builder downloads a city's data once per build: the map tiles over it from OpenFreeMap (the same tiles the site draws, six at a time, like a browser), four Nominatim lookups (through the same one-per-second slot as the cache) and a few Wikidata queries (one per part of a big city, one after another). Builds happen only for cities on the lists and cities visitors looked at, twice a year each, and for new cities visitors look at, at most two at a time and `DailyBuilds` a day. The maps are derived from OpenStreetMap, so they're ODbL too.

The code lives in `src/core.mjs` (the cache, tested in `tests/server.test.mjs`), `src/hoods.mjs` (`GET /hoods/at`, tested in `tests/hoods-api.test.mjs`), `src/breaker.mjs` (the cost breaker, tested in `tests/breaker.test.mjs`) and `src/handler.mjs` and `src/breaker-handler.mjs` (wire up the AWS SDK). The map builder is `scripts/hoodmap/aws_builder.py` (tested in `tests/test_hoodmap_pipeline.py`). The resources are defined in `template.yaml`.
