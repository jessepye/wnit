"""The neighborhood map builder on AWS Lambda (server/template.yaml: BuilderFunction).

Jobs come from the build queue (SQS), one per message:

  {"lat": 30.27, "lon": -97.74, "cell": "302_-978"}
      a visitor's map has no neighborhood map there: GET /hoods/at invokes the builder with this
      directly (not through the queue), so it starts at once
  {"lat": 35.69, "lon": 139.69, "name": "Tokyo", "wikidata": "Q1490"}
      a city from the lists (cities.json, cities-extra.json, cities-us.json), matched to its map by
      Wikidata id

and daily, on a schedule, {"seed": true}: queue a few listed cities that have no map yet, or a
map that's half a year old, listed or built on demand ({"seed": true, "batch": 1000} by hand:
all of them).

One job: work out which city it is (fetch.city_at), download its data into /tmp, build it
(build.py), upload hoods/<id>.json to S3 and add it to hoods/index.json, which CloudFront
serves to the site. The job's map cell in DynamoDB ("build#<cell>") tells GET /hoods/at how
it went: building, ready, none (nothing to map there) or failed. A listed city that came out
with no map gets "listed#<Wikidata id>" instead, so the seed passes it over for a while.
"""
import datetime
import json
import os
import re
import shutil
import time
from pathlib import Path

from shapely.geometry import Point
from shapely.ops import unary_union

import build
import fetch

HERE = Path(__file__).resolve().parent
WORK = Path(os.environ.get('WORK_DIR', '/tmp/hoodmap'))
PREFIX = 'hoods/'
HOUR, DAY = 3600, 86400
REBUILD_DAYS = int(os.environ.get('REBUILD_DAYS') or 182)   # OpenStreetMap changes; maps follow twice a year
SEED_BATCH = int(os.environ.get('SEED_BATCH') or 5)   # cities a scheduled seed queues: a trickle, not a flood
MIN_KM2 = 25   # what's left of a city after other cities' maps: less than this isn't worth a map
PART = re.compile(r'-part\d+$')   # "sydney-au-part2": more of a big city, mapped around another point


class Aws:
    """The AWS clients, made on first use (tests swap in fakes)."""
    s3 = sqs = table = None

    @classmethod
    def ready(cls):
        if cls.s3 is None:
            import boto3   # in the Lambda runtime; not needed to build maps on your computer
            cls.s3 = boto3.client('s3')
            cls.sqs = boto3.client('sqs')
            cls.table = boto3.resource('dynamodb').Table(os.environ['TABLE_NAME'])
        return cls


def code(err):
    """The AWS error code of an exception ('NoSuchKey', 'ConditionalCheckFailedException'...)."""
    return getattr(err, 'response', {}).get('Error', {}).get('Code')


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


# ------------------------------------------------------------------ storage

def bucket():
    return os.environ['BUCKET']


def get_json(key):
    try:
        return json.loads(Aws.ready().s3.get_object(Bucket=bucket(), Key=key)['Body'].read())
    except Exception as err:
        if code(err) in ('NoSuchKey', '404', 'NotFound'):
            return None
        raise


def put_json(key, body, max_age):
    Aws.ready().s3.put_object(Bucket=bucket(), Key=key, Body=body, ContentType='application/json; charset=utf-8',
                              CacheControl=f'public, max-age={max_age}')


def read_index():
    return (get_json(PREFIX + 'index.json') or {'cities': []})['cities']


def change_index(change):
    """Reads, changes and writes hoods/index.json while holding a lock in DynamoDB (two builders
    can finish at the same moment)."""
    table, key = Aws.ready().table, {'pk': 'lock#index'}
    for _ in range(120):
        t = int(time.time())
        try:
            table.put_item(Item={**key, 'expiresAt': t + 120},
                           ConditionExpression='attribute_not_exists(pk) OR expiresAt < :now',
                           ExpressionAttributeValues={':now': t})
            break
        except Exception as err:
            if code(err) != 'ConditionalCheckFailedException':
                raise
            time.sleep(1)
    else:
        raise RuntimeError('hoods/index.json stayed locked for two minutes')
    try:
        cities = change(read_index())
        put_json(PREFIX + 'index.json', json.dumps({'cities': cities}, ensure_ascii=False, indent=1).encode(), 60)
        return cities
    finally:
        table.delete_item(Key=key)


# How long the seed passes over a listed city that came out with no map: too few neighborhood
# names on the map (Plano, Texas) waits for the next yearly round; an error, a month.
MISS_DAYS = {'none': REBUILD_DAYS, 'failed': 30}


def remember_miss(job, status):
    """A city from the lists that came out with no map. Without this the seed would queue it
    again the next day, first in line, and a few such cities would block the rest for good.
    A listed build starts out 'failed', so one that Lambda stops (15 minutes) counts too; a map
    makes it moot (the seed only looks at cities with no map, or a year-old one)."""
    if job.get('wikidata') and not job.get('cell'):
        Aws.ready().table.put_item(Item={'pk': f'listed#{job["wikidata"]}', 'status': status, 'at': now_iso(),
                                         'expiresAt': int(time.time() + MISS_DAYS[status] * DAY)})


def missed_lately(c):
    item = Aws.ready().table.get_item(Key={'pk': f'listed#{c["wikidata"]}'}).get('Item')
    return bool(item) and int(item['expiresAt']) > time.time()


def mark(cell, status, ttl, **extra):
    """What GET /hoods/at answers for this map cell from now on."""
    if cell:
        Aws.ready().table.put_item(Item={'pk': f'build#{cell}', 'status': status, 'at': now_iso(),
                                         'expiresAt': int(time.time() + ttl), **extra})


_coverage = {}


def coverage(entry):
    """The area a built city's map covers (lon/lat)."""
    key = (entry['id'], entry.get('built'))
    if key not in _coverage:
        data = get_json(PREFIX + entry['file'])
        _coverage[key] = fetch.coverage_of(data) if data else Point(0, 0).buffer(0)
    return _coverage[key]


def shared_nominatim_turn():
    """One Nominatim request per second for the whole app: the same slot counter in DynamoDB
    that the lookup cache (server/src/core.mjs, dynamoLimiter) uses."""
    table, key = Aws.ready().table, {'pk': 'ratelimit#nominatim'}
    for _ in range(30):
        item = table.get_item(Key=key, ConsistentRead=True).get('Item') or {}
        prev = int(item.get('nextSlot', 0))
        t = int(time.time() * 1000)
        slot = max(t, prev)
        try:
            table.update_item(Key=key, UpdateExpression='SET nextSlot = :next, expiresAt = :exp',
                              ConditionExpression='attribute_not_exists(nextSlot) OR nextSlot = :prev',
                              ExpressionAttributeValues={':next': slot + 1100, ':prev': prev, ':exp': t // 1000 + DAY})
        except Exception as err:
            if code(err) != 'ConditionalCheckFailedException':
                raise
            continue
        if slot > t:
            time.sleep((slot - t) / 1000)
        return
    time.sleep(1.1)


# ------------------------------------------------------------------ deciding

def plan(job, city, limits, cities, coverage_of=coverage):
    """What to map for a job, once fetch.city_at has found the city (city['id'] may change).

    Returns (limits to map or None, notes): notes['ready'] is the existing map that already covers
    the point; notes['replaces'] the ids of maps this one replaces.
      * A listed city (the job has its Wikidata id) is rebuilt under the id its map already has.
        A map built on demand for the same OpenStreetMap boundary before the list got to it
        ("greater-london-gb" vs "london-gb") is replaced by it.
      * On demand, a city that already has a map covering the point is done. A very big city
        whose map was cropped around another point gets another map for the rest
        ("<id>-part2").
      * Two cities with one name ("Springfield") get the region in the second one's id, listed
        or not, so neither replaces the other's map.
      * Either way, other maps' areas are left out, so maps never overlap."""
    here = Point(float(job['lon']), float(job['lat']))
    osm = city.get('osm')
    notes = {}
    taken = {c['id'] for c in cities}
    if job.get('wikidata'):
        mine = next((c['id'] for c in cities if c.get('wikidata') == job['wikidata']), None)
        if mine:
            city['id'] = mine
        elif any(c['id'] == city['id'] and osm and c.get('osm') and c['osm'] != osm for c in cities):
            city['id'] = another_id(city, taken)   # Richmond, Virginia, after Richmond, California
        notes['replaces'] = [c['id'] for c in cities if c['id'] != city['id'] and osm and c.get('osm') == osm
                             and not PART.search(c['id'])]
        skip = {city['id'], *notes['replaces']}
    else:
        same = [c for c in cities if osm and c.get('osm') == osm]
        for c in same:
            if coverage_of(c).intersects(here):
                notes['ready'] = c
                return None, notes
        if same:
            n = 2
            while f'{city["id"]}-part{n}' in taken:
                n += 1
            city['id'] = f'{city["id"]}-part{n}'
        elif city['id'] in taken:   # another city with the same name
            city['id'] = another_id(city, taken)
        skip = {city['id']}
    parts = [coverage_of(c) for c in fetch.overlapping(cities, limits, skip=skip)]
    if parts:
        whole = fetch.km2(limits)
        limits = limits.difference(unary_union(parts))
        if not job.get('wikidata') and fetch.km2(limits) < min(MIN_KM2, 0.2 * whole):
            return None, notes   # other maps already cover (nearly) all of it
    return limits, notes


def another_id(city, taken):
    """An id for a city whose name another map has: "springfield-missouri-us"."""
    region = fetch.slug(city.get('region') or '')
    out = f'{fetch.slug(city["name"])}-{region}-{city.get("countryCode") or "x"}' if region else city['id']
    if out in taken:
        out = f'{out}-{(city.get("osm") or {}).get("id", int(time.time()))}'
    return out


# ------------------------------------------------------------------ jobs

def run(job):
    """Builds the map for one job. Returns its index entry (or None: nothing to map)."""
    cell = job.get('cell')
    lat, lon = float(job['lat']), float(job['lon'])
    mark(cell, 'building', 2 * HOUR)
    remember_miss(job, 'failed')   # until it's done
    shutil.rmtree(WORK, ignore_errors=True)
    build.T0 = time.time()
    cities = read_index()
    notes = {}

    def decide(city, limits):
        out, n = plan(job, city, limits, cities)
        notes.update(n)
        return out

    city = fetch.fetch(WORK / 'in', lat, lon, job.get('name'), job.get('wikidata'), decide=decide,
                       population=job.get('population'), radius_km=float(job.get('radius_km') or fetch.RADIUS_KM))
    if notes.get('ready'):
        mark(cell, 'ready', 30 * DAY, city=json.dumps(notes['ready'], ensure_ascii=False))
        return notes['ready']
    if city is None:
        mark(cell, 'none', 30 * DAY)
        remember_miss(job, 'none')
        return None
    out = WORK / f'{city["id"]}.json'
    entry = build.build(str(WORK / 'in'), str(out))
    if entry is None:
        mark(cell, 'none', 30 * DAY, name=city['name'])
        remember_miss(job, 'none')
        return None
    put_json(PREFIX + entry['file'], out.read_bytes(), HOUR)
    gone = set(notes.get('replaces', ()))
    old = change_index(lambda cs: [c for c in cs if c['id'] != entry['id'] and c['id'] not in gone] + [entry])
    for c in cities:
        if c['id'] in gone and not any(o['id'] == c['id'] for o in old):
            Aws.ready().s3.delete_object(Bucket=bucket(), Key=PREFIX + c['file'])
    mark(cell, 'ready', 30 * DAY, city=json.dumps(entry, ensure_ascii=False))
    print(json.dumps({'built': entry['id'], 'name': entry['name'], 'counts': entry['counts']}, ensure_ascii=False))
    return entry


LISTS = ('cities.json', 'cities-extra.json', 'cities-us.json')   # in the order they're built


def listed_cities():
    """The cities built ahead of time: the world's big cities (cities.json, made by
    make-city-list.py), the ones picked by hand (cities-extra.json: the Bay Area, Houston), then
    every US town of 100,000 people (cities-us.json, made by make-us-list.py). For a city on
    more than one list, the hand-picked entry's settings win (Houston reaches 40 km)."""
    lists = {name: json.loads((HERE / name).read_text())['cities'] if (HERE / name).exists() else [] for name in LISTS}
    out = {}
    for name in ('cities-us.json', 'cities.json', 'cities-extra.json'):   # later ones win
        for c in lists[name]:
            out[c['wikidata']] = {**out.get(c['wikidata'], {}), **c}
    return [out[q] for q in dict.fromkeys(c['wikidata'] for name in LISTS for c in lists[name])]


def built_on_demand(index, listed):
    """The maps built because someone looked at a city with none, as jobs like a listed city's:
    rebuilt under the id they have, found by Wikidata id (plan), around the middle of the map.
    Not the "-part2" maps of very big cities (they share the city's Wikidata id), nor a map
    with no Wikidata id."""
    known = {c['wikidata'] for c in listed}
    out = []
    for c in index:
        if not c.get('wikidata') or c['wikidata'] in known or PART.search(c['id']) or not c.get('bbox'):
            continue
        (w, s), (e, n) = c['bbox']
        out.append({'name': c['name'], 'lat': round((s + n) / 2, 5), 'lon': round((w + e) / 2, 5), 'wikidata': c['wikidata']})
        known.add(c['wikidata'])
    return out


def seed(today=None, batch=None):
    """Queues a few cities from the lists that have no map, or any map older than REBUILD_DAYS
    (built on demand too): missing ones first, then the oldest, passing over the ones that came
    out with no map lately (remember_miss). The schedule runs this daily, so the queue only ever
    holds a few minutes of work and a visitor's new city never waits behind a backlog.
    batch=1000 (by hand: {"seed": true, "batch": 1000}) queues everything that's due."""
    today = today or datetime.date.today()
    batch = int(batch or SEED_BATCH)
    index = read_index()
    have = {c['wikidata']: c for c in index if c.get('wikidata')}

    def built(c):
        return have.get(c['wikidata'], {}).get('built')

    listed = listed_cities()
    due = [c for c in listed + built_on_demand(index, listed)
           if not built(c) or (today - datetime.date.fromisoformat(built(c))).days >= REBUILD_DAYS]
    due.sort(key=lambda c: built(c) or '')   # no map yet ('') first, then the oldest
    jobs, passed = [], 0
    for c in due:
        if len(jobs) == batch:
            break
        if missed_lately(c):
            passed += 1
            continue
        jobs.append({'lat': c['lat'], 'lon': c['lon'], 'name': c['name'], 'wikidata': c['wikidata'],
                     'population': c.get('population'), **({'radius_km': c['radius_km']} if c.get('radius_km') else {})})
    for k in range(0, len(jobs), 10):
        Aws.ready().sqs.send_message_batch(QueueUrl=os.environ['QUEUE_URL'], Entries=[
            {'Id': str(i), 'MessageBody': json.dumps(j, ensure_ascii=False)} for i, j in enumerate(jobs[k:k + 10])])
    print(json.dumps({'seed': len(jobs), 'due': len(due), 'passed_over': passed}))
    return {'queued': len(jobs), 'due': len(due)}


def handler(event, context=None):
    fetch.nominatim_turn = shared_nominatim_turn
    if event.get('seed'):
        return seed(batch=event.get('batch'))
    if 'lat' in event:   # a city someone is looking at (GET /hoods/at), or by hand: aws lambda invoke
        try:
            return run(event)
        except Exception:
            mark(event.get('cell'), 'failed', DAY)
            raise   # Lambda tries an asynchronous invoke twice more
    for record in event.get('Records', []):
        job = json.loads(record['body'])
        try:
            run(job)
        except Exception:
            mark(job.get('cell'), 'failed', DAY)
            raise   # SQS tries once more, then moves the message to the dead-letter queue
