#!/usr/bin/env python3
"""Downloads everything build.py needs for one city into a folder.

  python3 scripts/hoodmap/fetch.py <out dir> <lat>,<lon> [--name London --wikidata Q84]

<lat>,<lon> is any point in the city. city_at() below decides which area
counts as "the city" (docs/NEIGHBORHOOD-MAP.md, "What counts as a city"):

  * the city or town OpenStreetMap has there (Nominatim, "city" zoom),
  * stepping up from a district to the city it is part of (Manhattan ->
    New York, Westminster -> Greater London, Myeong-dong -> Seoul),
  * and for very big ones (Tokyo, Istanbul, Chongqing are whole provinces),
    only the part within RADIUS_KM of the point.

--name/--wikidata come from the city lists (cities.json, cities-us.json...): with them the
area whose Wikidata item or name matches wins.

Polite: about four requests to Nominatim (one per second), map tiles from
OpenFreeMap (the ones the site draws; six at a time, only inside the city)
and one Wikidata query. Data (c) OpenStreetMap contributors (ODbL); Wikidata is CC0.

Writes:
  city.json        the city: name, OSM id, region, country, bounding box, how it was chosen
  limits.json      the area the map covers (city limits, maybe cropped)
  labels.json      neighborhood labels, and towns and villages inside the city (map tiles, zoom 14, "place" layer)
  lines.json       roads, rail and rivers (zoom 13, "transportation" + "waterway")
  streams.json     creeks (zoom 13, "waterway")
  water.json       lakes, rivers and sea as areas (zoom 13, "water")
  boundaries.json  official district lines inside cities (zoom 13, "boundary", admin level 9-10)
  wikidata.json    every Wikidata item in the box with an English Wikipedia article
Steps whose file already exists are skipped, so an interrupted run resumes.
"""
import argparse
import gzip
import json
import math
import os
import re
import struct
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import shapely
from shapely.geometry import Point, box as bbox_polygon, mapping, shape
from shapely.ops import unary_union

NOMINATIM = 'https://nominatim.openstreetmap.org'
TILEJSON = 'https://tiles.openfreemap.org/planet'
WIKIDATA = 'https://query.wikidata.org/sparql'
# Who is asking (Nominatim's usage policy wants an app name). WNIT_CONTACT, if
# set, is passed to Nominatim as its "email" parameter.
USER_AGENT = os.environ.get('WNIT_USER_AGENT') or 'wnit-hoodmap/0.2 (neighborhood map builder)'
CONTACT = os.environ.get('WNIT_CONTACT', '')

RADIUS_KM = 30        # a city bigger than BIG_KM2 is cropped to this far from the point
BIG_KM2 = 1500
DISTRICT_KM2 = 20     # a "city" smaller than this inside a bigger one is a district of it
PEOPLE_PER_KM2 = 5000 # for a listed city: the area its population suggests (dense, on purpose)
NEAR_DEG = 0.02       # about 2 km: how far a listed city's point may be from its own boundary
NOT_CITIES = {'county', 'state', 'province', 'region', 'country', 'state_district'}
ROADS = {'motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'rail'}
# Map labels that can name a neighborhood. Towns and villages too: London's Camden Town,
# Hampstead and Greenwich are towns the city grew around (build.py treats them as districts).
LABEL_CLASSES = ('neighbourhood', 'suburb', 'quarter', 'town', 'village')
DISTRICTS = {'suburb', 'city_district', 'borough', 'quarter', 'neighbourhood', 'district', 'subdistrict', 'city_block'}
CITY_KINDS = {'city', 'town', 'village', 'municipality', 'hamlet'}


def log(*a):
    print(*a, file=sys.stderr, flush=True)


# ------------------------------------------------------------------ http

def http(url, data=None, headers=None, tries=4, timeout=90):
    """GET (or POST form data) with retries on 429/5xx/network errors. Returns bytes."""
    hdrs = {'User-Agent': USER_AGENT, 'Accept-Encoding': 'gzip', **(headers or {})}
    body = urllib.parse.urlencode(data).encode() if data is not None else None
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, body, hdrs), timeout=timeout) as res:
                raw = res.read()
                return gzip.decompress(raw) if raw[:2] == b'\x1f\x8b' else raw
        except urllib.error.HTTPError as err:
            if err.code < 500 and err.code != 429 or attempt == tries - 1:
                raise
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if attempt == tries - 1:
                raise
        time.sleep(2 ** (attempt + 1))


def get_json(url, **kw):
    return json.loads(http(url, **kw))


_last_nominatim = [0.0]


def nominatim_turn():
    """Waits for our turn: at most one Nominatim request per second (their usage policy).
    The AWS builder replaces this with a limiter shared by every running copy."""
    wait = _last_nominatim[0] + 1.1 - time.time()
    if wait > 0:
        time.sleep(wait)
    _last_nominatim[0] = time.time()


def nominatim(path, **params):
    params = {'format': 'jsonv2', 'accept-language': 'en', **params}
    if CONTACT:
        params['email'] = CONTACT
    nominatim_turn()
    return get_json(f'{NOMINATIM}/{path}?{urllib.parse.urlencode(params)}')


# ------------------------------------------------------------------ vector tiles

def _varint(buf, i):
    out = shift = 0
    while True:
        b = buf[i]
        i += 1
        out |= (b & 0x7f) << shift
        if b < 0x80:
            return out, i
        shift += 7


def _fields(buf, i, end):
    """(field, wire type, value, position) for each protobuf field in buf[i:end].
    Length-delimited values come back as (start, stop) offsets, not copies."""
    while i < end:
        key, i = _varint(buf, i)
        field, wire = key >> 3, key & 7
        if wire == 0:
            val, i = _varint(buf, i)
        elif wire == 2:
            n, i = _varint(buf, i)
            val = (i, i + n)
            i += n
        elif wire == 1:
            val, i = buf[i:i + 8], i + 8
        elif wire == 5:
            val, i = buf[i:i + 4], i + 4
        else:
            raise ValueError(f'unsupported protobuf wire type {wire}')
        yield field, wire, val


def _packed(buf, start, stop):
    out = []
    i = start
    while i < stop:
        v, i = _varint(buf, i)
        out.append(v)
    return out


def _zigzag(n):
    return (n >> 1) ^ -(n & 1)


def _value(buf, start, stop):
    for field, wire, val in _fields(buf, start, stop):
        if field == 1:
            return bytes(buf[val[0]:val[1]]).decode('utf-8', 'replace')
        if field == 2:
            return struct.unpack('<f', val)[0]
        if field == 3:
            return struct.unpack('<d', val)[0]
        if field in (4, 5):
            return val if field == 5 or val < 2 ** 63 else val - 2 ** 64
        if field == 6:
            return _zigzag(val)
        if field == 7:
            return val == 1
    return None


def read_tile(data, wanted):
    """Decodes the wanted layers of a Mapbox vector tile:
    {layer name: {'extent': 4096, 'features': [{'type': 1|2|3, 'properties': {...}, 'geometry': [commands]}]}}.
    Other layers are skipped without being parsed."""
    buf = memoryview(data)
    out = {}
    for field, wire, val in _fields(buf, 0, len(buf)):
        if field != 3 or wire != 2:
            continue
        start, stop = val
        name, extent, keys, values, feats = None, 4096, [], [], []
        for f, w, v in _fields(buf, start, stop):
            if f == 1:
                name = bytes(buf[v[0]:v[1]]).decode()
                if name not in wanted:
                    break
            elif f == 2:
                feats.append(v)
            elif f == 3:
                keys.append(bytes(buf[v[0]:v[1]]).decode())
            elif f == 4:
                values.append(_value(buf, *v))
            elif f == 5:
                extent = v
        if name not in wanted:
            continue
        features = []
        for fs, fe in feats:
            feat = {'type': 0, 'properties': {}, 'geometry': []}
            for f, w, v in _fields(buf, fs, fe):
                if f == 2:
                    tags = _packed(buf, *v)
                    feat['properties'] = {keys[tags[k]]: values[tags[k + 1]] for k in range(0, len(tags) - 1, 2)}
                elif f == 3:
                    feat['type'] = v
                elif f == 4:
                    feat['geometry'] = _packed(buf, *v)
            features.append(feat)
        out[name] = {'extent': extent, 'features': features}
    return out


def tile_of(lat, lon, z):
    """Fractional tile x, y of a point."""
    n = 2 ** z
    r = math.radians(lat)
    return (lon + 180) / 360 * n, (1 - math.log(math.tan(r) + 1 / math.cos(r)) / math.pi) / 2 * n


def lon_lat_of(tx, ty, z):
    n = 2 ** z
    return tx / n * 360 - 180, math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * ty / n))))


def paths(geometry):
    """A feature's drawing commands as lists of tile-space points."""
    out, path = [], None
    x = y = i = 0
    while i < len(geometry):
        cmd, count = geometry[i] & 7, geometry[i] >> 3
        i += 1
        if cmd == 7:
            if path:
                path.append(path[0])
            continue
        for _ in range(count):
            x += _zigzag(geometry[i])
            y += _zigzag(geometry[i + 1])
            i += 2
            if cmd == 1:
                path = [(x, y)]
                out.append(path)
            else:
                path.append((x, y))
    return out


def to_geometry(feat, extent, t):
    """GeoJSON geometry of a decoded line or polygon feature of tile t = (x, y, z)."""
    x0, y0, z = t

    def ll(path):
        return [[round(c, 6) for c in lon_lat_of(x0 + px / extent, y0 + py / extent, z)] for px, py in path]

    ps = [p for p in paths(feat['geometry']) if len(p) > 1]
    if feat['type'] == 2:
        return {'type': 'LineString', 'coordinates': ll(ps[0])} if len(ps) == 1 else \
            {'type': 'MultiLineString', 'coordinates': [ll(p) for p in ps]}
    polys = []   # a ring with positive area (y down) starts a polygon; negative ones are its holes
    for ring in ps:
        if len(ring) < 4:
            continue
        area = sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(ring, ring[1:] + ring[:1]))
        if area > 0 or not polys:
            polys.append([ll(ring)])
        else:
            polys[-1].append(ll(ring))
    return {'type': 'MultiPolygon', 'coordinates': polys}


def tiles_over(area, z):
    """(x, y, z) of every tile that touches a lon/lat shape."""
    w, s, e, n = area.bounds
    x0, y0 = tile_of(n, w, z)
    x1, y1 = tile_of(s, e, z)
    shapely.prepare(area)
    out = []
    for x in range(int(x0), int(x1) + 1):
        for y in range(int(y0), int(y1) + 1):
            (tw, tn), (te, ts) = lon_lat_of(x, y, z), lon_lat_of(x + 1, y + 1, z)
            if area.intersects(bbox_polygon(tw, ts, te, tn)):
                out.append((x, y, z))
    return out


def each_tile(tiles, layers, on_layer, workers=6):
    """Downloads tiles (six at a time, like a browser) and hands each wanted layer to on_layer(name, layer, tile)."""
    url = get_json(TILEJSON)['tiles'][0]

    def one(t):
        x, y, z = t
        data = http(url.replace('{z}', str(z)).replace('{x}', str(x)).replace('{y}', str(y)))
        return t, len(data), read_tile(data, layers)

    total = 0
    with ThreadPoolExecutor(workers) as pool:
        for t, size, decoded in pool.map(one, tiles):
            total += size
            for name, layer in decoded.items():
                on_layer(name, layer, t)
    if tiles:
        log(f'read {len(tiles)} zoom-{tiles[0][2]} tiles ({total / 1e6:.1f} MB)')


# ------------------------------------------------------------------ which city

def slug(text):
    text = unicodedata.normalize('NFKD', text).encode('ascii', 'ignore').decode().lower()
    return re.sub(r'[^a-z0-9]+', '-', text).strip('-')


def same(a, b):
    def n(s):
        s = unicodedata.normalize('NFKD', s or '').encode('ascii', 'ignore').decode().lower()
        s = re.sub(r'\b(city|municipality|municipal corporation|metropolitan municipality|county|district) of\b', ' ', s)
        s = re.sub(r'\b(city|greater|metropolis|municipality|metropolitan|province|prefecture)\b', ' ', s)
        return re.sub(r'[^a-z0-9]+', ' ', s).strip()
    return bool(n(a)) and n(a) == n(b)


def plain_name(name):
    """'Municipality of Athens' -> 'Athens' (but 'City of Westminster' is that place's name)."""
    m = re.match(r'^(?:municipality|municipal corporation|metropolitan municipality|municipio|commune) of (.+)$', name, re.I)
    return m.group(1) if m else name


def km2(geom):
    """Area of a lon/lat shape in km² (fine for picking between candidates)."""
    lat = geom.centroid.y
    return geom.area * 111.32 ** 2 * math.cos(math.radians(lat))


def around(lat, lon, km):
    """A lon/lat box reaching km from the point."""
    dy = km / 111.32
    dx = km / (111.32 * max(0.05, math.cos(math.radians(lat))))
    return bbox_polygon(lon - dx, lat - dy, lon + dx, lat + dy)


class Place:
    """One Nominatim answer with an area: a city, a district, a province..."""

    def __init__(self, r, how):
        extra = r.get('extratags') or {}
        self.raw = r
        self.how = how
        self.name = r.get('name') or (r.get('display_name') or '').split(',')[0]
        self.kind = r.get('addresstype') or r.get('type')
        self.place = extra.get('place') or (r.get('type') if r.get('category') == 'place' else None)
        self.wikidata = extra.get('wikidata')
        self.osm = {'type': r.get('osm_type'), 'id': r.get('osm_id')}
        self.address = r.get('address') or {}
        g = r.get('geojson') or {}
        self.shape = shape(g).buffer(0) if 'Polygon' in g.get('type', '') else None
        self.km2 = km2(self.shape) if self.shape is not None else 0

    @property
    def city_like(self):
        return self.kind in CITY_KINDS or self.place in CITY_KINDS

    @property
    def district_like(self):
        return self.kind in DISTRICTS or self.place in DISTRICTS

    def __repr__(self):
        return f'{self.name} ({self.kind}, {self.km2:.0f} km², {self.how})'


def city_at(lat, lon, name=None, wikidata=None, radius_km=RADIUS_KM, zoom=10, population=None):
    """The area to map for a point: a dict for city.json plus the limits (a lon/lat shape).
    name, wikidata and population come from the big-city list."""
    here = Point(lon, lat)
    params = dict(polygon_geojson=1, polygon_threshold=0.0003, addressdetails=1, extratags=1)
    r10 = nominatim('reverse', lat=lat, lon=lon, zoom=zoom, **params)
    if 'error' in r10:
        return None
    r8 = nominatim('reverse', lat=lat, lon=lon, zoom=8, **params)
    cc = (r10.get('address') or {}).get('country_code', '')
    found = [Place(r10, 'OpenStreetMap\'s city here'), Place(r8, 'the area around it')]
    # The city a district belongs to, by name: Manhattan's address says "New York".
    addr = found[0].address
    # (Also when the place here has no boundary of its own: Athens is a point; its address
    # names the "Municipality of Athens", which has one.)
    known = {found[0].name, name}
    parent = next((addr[k] for k in ('city', 'town', 'municipality')
                   if addr.get(k) and addr[k] not in known
                   and (found[0].shape is None or not same(addr[k], found[0].name))), None)
    asked = set()
    for q, how in ((name, 'the big-city list'), (parent, f'the city "{parent}" in its address')):
        if q and q not in asked:
            asked.add(q)
            found += [Place(r, how) for r in nominatim('search', q=q, countrycodes=cc, limit=5, **params)]
    # Areas around the point. The listed city's own boundary may miss it by a little: Wikidata's
    # point for Daly City is in Broadmoor, an unincorporated pocket inside it.
    found = [p for p in found if p.shape is not None and (
        p.shape.intersects(here) or wikidata and p.wikidata == wikidata and p.shape.distance(here) < NEAR_DEG)]
    pick, why = choose(found, name, wikidata, parent)
    # A listed city made of many municipalities (Santiago, 32 of them) may match just the central
    # one: if that's under a tenth of the area its population suggests, use a box of that area.
    expect = population / PEOPLE_PER_KM2 if population else 0
    if pick is not None and expect and pick.km2 < 0.1 * expect:
        size = min(radius_km, max(8, round(math.sqrt(expect) / 2)))
        why = f'"{pick.name}" ({pick.km2:.0f} km²) is only the middle of the city: {size} km around the point'
        pick = None
    if pick is None:   # a city with no boundary in OpenStreetMap (Mumbai): a box around the point
        if not why:
            if expect:   # a listed city: as big as its population suggests
                size = min(radius_km, max(5, round(math.sqrt(expect) / 2)))
            else:
                size = round(radius_km * 2 / 3) if name else 12 if r10.get('type') in ('city', 'municipality') else 6
            why = f'OpenStreetMap has no city limits here: {size} km around the point'
        limits = around(lat, lon, size)
        base = r10
        # The box is this city only if OpenStreetMap's place here is the city itself (Mumbai's point),
        # not a county around it.
        its_own = (r10.get('addresstype') or r10.get('type')) not in NOT_CITIES
        info = {'name': name or r10.get('name') or 'Here',
                'osm': {'type': r10.get('osm_type'), 'id': r10.get('osm_id')} if its_own else None,
                'wikidata': wikidata or ((r10.get('extratags') or {}).get('wikidata') if its_own else None),
                'address': r10.get('address') or {}}
    else:
        limits = pick.shape
        info = {'name': name or plain_name(pick.name), 'osm': pick.osm, 'wikidata': wikidata or pick.wikidata,
                'address': pick.address}
        base = pick.raw
    cropped = False
    reach = around(lat, lon, radius_km)
    if km2(limits) > BIG_KM2 and km2(limits.intersection(reach)) < 0.97 * km2(limits):
        limits = limits.intersection(reach)
        cropped = True
        why += f'; very big, so only the part within {radius_km:g} km of the point'
    a = info['address'] or base.get('address') or {}
    return {
        'id': f'{slug(info["name"])}-{cc}' if cc else slug(info['name']),
        'name': info['name'],
        'osm': info['osm'],
        'wikidata': info['wikidata'],
        'region': a.get('state') or a.get('province') or a.get('region') or None,
        'country': a.get('country') or (r10.get('address') or {}).get('country'),
        'countryCode': cc,
        'center': {'lat': lat, 'lon': lon},
        'why': why,
        'cropped': cropped,
        'km2': round(km2(limits)),
    }, limits


def choose(found, name, wikidata, parent):
    """Which of the areas around the point is the city. Returns (Place, why) or (None, '')."""
    if wikidata:
        hits = [p for p in found if p.wikidata == wikidata]
        if hits:
            return min(hits, key=lambda p: p.km2), 'the boundary tagged with the city\'s Wikidata item'
    if name:
        hits = [p for p in found if same(p.name, name) and p.km2 >= DISTRICT_KM2]
        if hits:
            return min(hits, key=lambda p: p.km2), 'the boundary with the city\'s name'
    here = [p for p in found if p.how.startswith('OpenStreetMap')]
    pick = here[0] if here else None
    if name and pick is not None and pick.kind in NOT_CITIES and not pick.city_like:
        pick = None   # a listed city isn't its county: better a box (see city_at)
    # A district: step up to the city named in its address (Manhattan -> New York).
    if parent and (pick is None or pick.district_like or pick.km2 < DISTRICT_KM2 or not pick.city_like):
        parents = [p for p in found if same(p.name, parent) and (pick is None or p.km2 > pick.km2)]
        if parents:
            return min(parents, key=lambda p: p.km2), f'the city "{parent}" in the address of "{pick.name if pick else "here"}"'
    # A city inside a bigger city (Westminster -> Greater London).
    around_ = [p for p in found if p.how == 'the area around it' and p.city_like and pick is not None
               and p.km2 > pick.km2 * 1.5]
    if around_:
        return around_[0], f'"{pick.name}" is part of the city "{around_[0].name}"'
    if pick is not None:
        return pick, 'OpenStreetMap\'s city here'
    return None, ''


# ------------------------------------------------------------------ the downloads

def fetch(out, lat, lon, name=None, wikidata=None, radius_km=RADIUS_KM, zoom=10, decide=None, population=None):
    """Fills folder `out` (see the module doc). Returns city.json's contents, or None when
    there is nothing to map.

    decide(city, limits), if given, sees the city before anything else is downloaded: it may
    change city['id'], and returns the limits to map (minus what other cities' maps already
    cover), or None to stop there."""
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)

    def have(f):
        return (out / f).exists()

    def save(f, data):
        (out / f).write_text(json.dumps(data, ensure_ascii=False, separators=(',', ':')))
        log(f'wrote {f}')

    fc = lambda features: {'type': 'FeatureCollection', 'features': features}  # noqa: E731

    # 1. The city and its limits.
    if have('city.json') and have('limits.json'):
        city = json.loads((out / 'city.json').read_text())
        limits = shape(json.loads((out / 'limits.json').read_text())['geometry'])
        log(f'city: {city["name"]} ({city["id"]}), from city.json')
    else:
        found = city_at(lat, lon, name, wikidata, radius_km, zoom, population)
        if found is None:
            log(f'no city at {lat},{lon}')
            return None
        city, limits = found
        if decide:
            before = km2(limits)
            limits = decide(city, limits)
            if limits is None:
                return None
            if km2(limits) < before * 0.999:
                city['why'] += '; minus the parts other cities\' maps already cover'
        limits = shapely.make_valid(limits)
        w, s, e, n = limits.bounds if not limits.is_empty else (lon, lat, lon, lat)
        pad = 0.01
        city['box'] = {'w': w - pad, 's': s - pad, 'e': e + pad, 'n': n + pad}
        city['km2'] = round(km2(limits)) if not limits.is_empty else 0
        log(f'city: {city["name"]} ({city["id"]}), {city["region"] or "-"}, {city["country"]}: {city["why"]}; '
            f'{city["km2"]} km²')
        save('limits.json', {'type': 'Feature', 'properties': {'name': city['name']}, 'geometry': mapping(limits)})
        save('city.json', city)
    if limits.is_empty:
        return city

    # 4 (meanwhile). Wikidata: which places have an English Wikipedia article (and of what kind).
    # It doesn't depend on the tiles, so it runs while they download.
    wikidata = None
    if not have('wikidata.json'):
        b = city['box']
        wikidata = ThreadPoolExecutor(1).submit(wikidata_grid, (b['w'], b['s'], b['e'], b['n']))

    # 2. Neighborhood labels (zoom 14 is the only zoom that has them all), a little past the limits.
    if not have('labels.json'):
        labels = {}

        def on_place(_, layer, t):
            for f in layer['features']:
                p = f['properties']
                if f['type'] != 1 or p.get('class') not in LABEL_CLASSES or not f['geometry']:
                    continue
                px, py = _zigzag(f['geometry'][1]), _zigzag(f['geometry'][2])
                lo, la = lon_lat_of(t[0] + px / layer['extent'], t[1] + py / layer['extent'], t[2])
                nm = p.get('name:en') or p.get('name_en') or p.get('name')
                if not nm:
                    continue
                labels[f'{nm}|{lo:.4f}|{la:.4f}'] = {
                    'type': 'Feature', 'properties': {'name': nm, 'cls': p['class'], 'rank': p.get('rank')},
                    'geometry': {'type': 'Point', 'coordinates': [round(lo, 6), round(la, 6)]}}

        each_tile(tiles_over(limits.buffer(0.004), 14), {'place'}, on_place)
        save('labels.json', fc(list(labels.values())))

    # 3. Streets, rail, rivers, creeks, water areas and district lines (zoom 13 has every street).
    names = ('lines.json', 'streams.json', 'water.json', 'boundaries.json')
    if not all(have(f) for f in names):
        got = {f: [] for f in names}

        def on_line(name, layer, t):
            for f in layer['features']:
                p = f['properties']
                kind = None
                if name == 'boundary':
                    if f['type'] == 2 and (p.get('admin_level') or 0) >= 9 and not p.get('maritime'):
                        got['boundaries.json'].append({'type': 'Feature', 'properties': {'admin_level': p['admin_level']},
                                                       'geometry': to_geometry(f, layer['extent'], t)})
                    continue
                if p.get('brunnel') == 'tunnel':
                    continue
                if name == 'transportation' and f['type'] == 2 and p.get('class') in ROADS:
                    kind = ('lines.json', {'cls': p['class']})
                elif name == 'waterway' and f['type'] == 2 and p.get('class') == 'river':
                    kind = ('lines.json', {'cls': 'river'})
                elif name == 'waterway' and f['type'] == 2 and p.get('class') in ('stream', 'canal'):
                    kind = ('streams.json', {'cls': p['class'], 'name': p.get('name') or ''})
                elif name == 'water' and f['type'] == 3 and p.get('class') in ('lake', 'river', 'ocean'):
                    kind = ('water.json', {'cls': p['class']})
                if kind:
                    geom = to_geometry(f, layer['extent'], t)
                    if geom['coordinates']:
                        got[kind[0]].append({'type': 'Feature', 'properties': kind[1], 'geometry': geom})

        each_tile(tiles_over(limits, 13), {'transportation', 'waterway', 'water', 'boundary'}, on_line)
        for f in names:
            save(f, fc(got[f]))

    if wikidata is not None:
        rows = {}
        for r in wikidata.result():
            rows[r['item']['value']] = {
                'id': r['item']['value'].rsplit('/', 1)[-1],
                'name': r['itemLabel']['value'],
                'wikipedia': r['article']['value'],
                'lat': float(r['lat']['value']),
                'lon': float(r['lon']['value']),
                'links': int(r['links']['value']),
                'classes': [c for c in (r.get('classes', {}).get('value') or '').split('|') if c],
            }
        save('wikidata.json', list(rows.values()))
    return city


SPARQL = '''SELECT ?item ?itemLabel ?article ?lat ?lon ?links (GROUP_CONCAT(DISTINCT ?classLabel; separator="|") AS ?classes) WHERE {
  SERVICE wikibase:box { ?item wdt:P625 ?loc .
    bd:serviceParam wikibase:cornerWest "Point(%(w)s %(n)s)"^^geo:wktLiteral .
    bd:serviceParam wikibase:cornerEast "Point(%(e)s %(s)s)"^^geo:wktLiteral . }
  ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
  ?item wikibase:sitelinks ?links .
  BIND(geof:latitude(?loc) AS ?lat) BIND(geof:longitude(?loc) AS ?lon)
  OPTIONAL { ?item wdt:P31 ?class . ?class rdfs:label ?classLabel . FILTER(LANG(?classLabel) = "en") }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
} GROUP BY ?item ?itemLabel ?article ?lat ?lon ?links'''


WIKIDATA_CELL = 0.04   # deg²: a bigger box is asked about in a grid of parts (London: 9)


def wikidata_grid(box):
    """Every Wikidata item with an English Wikipedia article in a box, asked a part at a time,
    one after another (one query for all of London takes longer than the query service allows,
    and two at once run into its per-minute limit)."""
    w, s, e, n = box
    k = max(1, math.ceil(math.sqrt((e - w) * (n - s) / WIKIDATA_CELL)))
    parts = [(w + (e - w) * i / k, s + (n - s) * j / k, w + (e - w) * (i + 1) / k, s + (n - s) * (j + 1) / k)
             for i in range(k) for j in range(k)]
    return [row for part in parts for row in wikidata_in(part)]


def wikidata_in(box, depth=0):
    """Every Wikidata item with an English Wikipedia article in a box. Dense parts (central
    Paris, London) have too many for one query: then the box is split into quarters."""
    w, s, e, n = box
    try:
        res = get_json(WIKIDATA, data={'query': SPARQL % dict(w=w, s=s, e=e, n=n), 'format': 'json'},
                       headers={'Accept': 'application/sparql-results+json'}, tries=1, timeout=65)
        return res['results']['bindings']
    except Exception as err:   # a timeout shows up as a 5xx, or as the connection being cut
        if depth >= 4 or isinstance(err, urllib.error.HTTPError) and 400 <= err.code < 500 and err.code != 429:
            raise
        if isinstance(err, urllib.error.HTTPError) and err.code == 429:
            time.sleep(30)   # asked too fast: wait, then go on in smaller parts
        log(f'  Wikidata: too much in one go ({str(err)[:40]}), splitting the box')
        mx, my = (w + e) / 2, (s + n) / 2
        out = []
        for part in ((w, s, mx, my), (mx, s, e, my), (w, my, mx, n), (mx, my, e, n)):
            out += wikidata_in(part, depth + 1)
        return out


# ------------------------------------------------------------------ other cities

def coverage_of(city_file):
    """The area a built city map covers (the union of its top-level shapes), lon/lat."""
    data = json.loads(Path(city_file).read_text()) if not isinstance(city_file, dict) else city_file
    shapes = [shape(f['geometry']) for f in data['features']
              if f['properties'].get('level') == 1 and f['geometry']['type'] != 'Point']
    return unary_union(shapes) if shapes else shapely.Polygon()


def overlapping(cities, near, skip=()):
    """Index entries (other than the ids in skip) whose box overlaps a lon/lat shape."""
    out = []
    for c in cities:
        (w, s), (e, n) = c['bbox']
        if c['id'] not in skip and bbox_polygon(w, s, e, n).intersects(near):
            out.append(c)
    return out


def leave_out(folder, city_id=None):
    """decide() for fetch() on this computer: rebuilding a city that's already in a folder
    (data/hoods; same id or same OpenStreetMap boundary) replaces it; other cities' areas are
    left out of the new map."""
    def decide(city, limits):
        if city_id:
            city['id'] = city_id
        index = Path(folder) / 'index.json'
        if not index.exists():
            return limits
        cities = json.loads(index.read_text())['cities']
        same = {c['id'] for c in cities if c['id'] == city['id'] or c.get('osm') and c.get('osm') == city.get('osm')}
        parts = [coverage_of(Path(folder) / c['file']) for c in overlapping(cities, limits, skip=same)]
        return limits.difference(unary_union(parts)) if parts else limits
    return decide


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0], formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('out')
    ap.add_argument('at', help='lat,lon of any point in the city')
    ap.add_argument('--name', help='the city\'s name (big-city list): prefer the boundary with this name')
    ap.add_argument('--wikidata', help='the city\'s Wikidata item (big-city list), e.g. Q84')
    ap.add_argument('--population', type=int, help='the city\'s population (big-city list)')
    ap.add_argument('--radius', type=float, default=RADIUS_KM, help='km kept around the point for very big cities')
    ap.add_argument('--zoom', type=int, default=10, help='Nominatim zoom for "the city here" (default 10)')
    ap.add_argument('--hoods', default=str(Path(__file__).resolve().parents[2] / 'data/hoods'),
                    help='folder of built cities whose areas are left out (default data/hoods)')
    ap.add_argument('--id', help='city id to use (default: from the name)')
    a = ap.parse_args(argv)
    lat, lon = (float(v) for v in a.at.split(','))
    decide = leave_out(a.hoods, a.id) if a.hoods and Path(a.hoods).exists() else None
    city = fetch(a.out, lat, lon, a.name, a.wikidata, a.radius, a.zoom, decide=decide, population=a.population)
    if city is None:
        sys.exit(2)
    print(city['id'])


if __name__ == '__main__':
    main()
