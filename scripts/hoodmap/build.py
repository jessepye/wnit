#!/usr/bin/env python3
"""Neighborhood map builder: one city at a time (Austin was the first).

Turns public data into nested neighborhood shapes whose edges run along
streets, creeks, rail lines and shorelines:

  * the City's official planning areas (Zillow's 2015 copy, data/zillow/)
  * OpenStreetMap neighborhood labels, streets and water (from the map tiles)
  * Wikidata: which of those names have an English Wikipedia article

Three levels. Each one covers the whole city with no overlaps, and each
shape sits inside exactly one shape of the level above:

  1 "areas"          the City's planning areas, renamed where people use
                     another name; outside them, nearby subdivisions grouped
  2 "neighborhoods"  areas split into the well-known neighborhoods inside them
  3 "every label"    one shape per OpenStreetMap neighborhood label

How a shape gets its edges (docs/NEIGHBORHOOD-MAP.md has the long version):
  1. Cut the city into blocks along streets, creeks, rail and water, three
     times over: big blocks (highways, river, rail), medium (+ main streets,
     named creeks) and small (+ every street).
  2. Give every small block to the nearest label. Well-known labels reach a
     little further ("weighted Voronoi").
  3. Where most of a big or medium block already went to one label, give it
     the whole block, so the edge moves onto the bigger road.
  4. Give pieces cut off from their label to the neighbor they touch most.

Usage:  python3 scripts/hoodmap/build.py <input dir> data/hoods/<city id>.json
        (fill the input dir first: python3 scripts/hoodmap/fetch.py <input dir> <lat>,<lon>)
        Also rewrites data/hoods/index.json, the list of cities the site knows.
Needs:  pip install shapely numpy     (shapely 2.1+)
"""
import collections
import json
import math
import os
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.request
from pathlib import Path

import numpy as np
import shapely
from shapely.geometry import MultiPoint, Point, Polygon, mapping, shape
from shapely.ops import polygonize, polylabel, unary_union

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
T0 = time.time()

# Filled in by configure() from <input dir>/city.json (written by fetch.py)
# plus optional per-city overrides in scripts/hoodmap/cities/<id>.json.
CITY = {}


def configure(indir):
    city = read(f'{indir}/city.json')
    box = city['box']
    CITY.clear()
    CITY.update({
        'id': city['id'], 'name': city['name'], 'region': city.get('region'), 'country': city.get('country'),
        'countryCode': city.get('countryCode', ''), 'osm': city.get('osm'), 'wikidata': city.get('wikidata'),
        'why': city.get('why'),
        'bbox': [[box['w'], box['s']], [box['e'], box['n']]],
        'lon0': (box['w'] + box['e']) / 2, 'lat0': (box['s'] + box['n']) / 2,
        'official_spelling': {},
    })
    overrides = HERE / 'cities' / f"{city['id']}.json"
    if overrides.exists():
        CITY.update({k: v for k, v in read(overrides).items() if k != 'comment'})


def zillow(rel):
    """A file of data/zillow/: from this checkout, or (the AWS builder) from the published site
    ($SITE_URL, e.g. https://whatneighborhoodisthis.com/). None if there's neither."""
    if (ROOT / 'data/zillow' / rel).exists():
        return read(ROOT / 'data/zillow' / rel)
    site = os.environ.get('SITE_URL')
    if not site:
        return None
    try:
        with urllib.request.urlopen(f"{site.rstrip('/')}/data/zillow/{rel}", timeout=60) as res:
            return json.loads(res.read())
    except urllib.error.HTTPError as err:
        if err.code == 404:
            return None
        raise


def official_areas(P):
    """Zillow's neighborhood boundaries for this city (US only; for Austin they are the City's planning areas)."""
    index = zillow('index.json') if CITY['countryCode'] == 'us' else None
    if not index:
        return []
    (w, s), (e, n) = CITY['bbox']
    out, seen = [], set()
    for lat in range(math.floor(s), math.floor(n) + 1):
        for lon in range(math.floor(w), math.floor(e) + 1):
            key = f'{lat}_{lon}'
            if key not in index['cells']:
                continue
            for f in zillow(f'cells/{key}.json')['features']:
                name = f['properties']['name']
                if (f['properties'].get('city') or '').lower() == CITY['name'].lower() and name not in seen:
                    seen.add(name)   # a neighborhood on a cell edge is in both cells
                    out.append((name, P.fwd(shape(f['geometry'])).buffer(0)))
    return out


# A town or village inside a city is one of its districts (London's Camden Town, Hampstead,
# Greenwich); the city's own label isn't.
TOWN_CLASS = {'town': 'suburb', 'village': 'suburb'}
LABEL_CLASSES = {'neighbourhood', 'suburb', 'quarter', *TOWN_CLASS}

# Tuning knobs.
TAU = 0.6            # a big/medium block goes whole to a label that already has this share of it
WEIGHT = {'notable': 1.5, 'suburb': 1.5, 'area': 1.3, 'plain': 1.0}   # how far a label reaches
RENAME_SHARE = 0.25  # a famous label must cover this much of a planning area to rename it
AREA2 = 2.5e6        # outside planning areas: group labels until a level-2 shape has this many m²
AREA1 = 6.0e6        # ... and a level-1 shape this many
SNAP = 300           # labels up to this far outside the city (m) still count
SLIVER = 0.5e6       # uncovered pockets smaller than this join the planning area around them
HOLE = 0.3e6         # fill holes (ponds, slivers) smaller than this
SIMPLIFY = 5         # m; shared edges are simplified once, so neighbors still fit
REACH = 3000         # m; land farther than this from every label (and outside planning areas) stays off the map
MIN_NAMES = 5        # a city with fewer neighborhood names (and no planning areas) gets no map: a few huge
                     # shapes would mislead more than they help (Santa Clara has one label)

# Wikidata classes that make an article count as "a place people know"...
PLACE_CLASSES = re.compile(r'\b(neighbou?rhood|census-designated place|unincorporated community|planned community|'
                           r'human settlement|suburb|residential area|housing estate|quarter|city district|'
                           r'urban district|borough|ward|arrondissement|Ortsteil|locality|shopping center|'
                           r'central business district|historic district)\b', re.I)
# ...unless it is (also) a building. OpenStreetMap has a few buildings and
# cafés tagged as neighborhoods ("Romanisches Café"); those are dropped.
NOT_PLACES = re.compile(r'\b(building|palace|museum|café|cafe|restaurant|hotel|church|station|school|tower|office)\b',
                        re.I)
# A Wikipedia place with no map label is used only if it is one of these.
SEED_CLASSES = re.compile(r'\b(neighbou?rhood|census-designated place|unincorporated community|planned community|'
                          r'suburb|residential area|housing estate)\b', re.I)
# A map label whose only Wikipedia match is one of these is a building, not a neighborhood.
# (Not stations, schools or churches: those are named after their neighborhood.)
BUILDINGS = re.compile(r'\b(building|palace|café|cafe|restaurant|museum|hotel|skyscraper|office)\b', re.I)
# Labels that name an official district rather than a neighborhood ("11th Arrondissement").
ADMIN_NAME = re.compile(r'\b(arrondissement|district|ward|bezirk|borough|municipio|delegaci[oó]n|sector|okrug|rayon)\b'
                        r'|\d', re.I)
# Numbered blocks are parts of the neighborhood named before the number: Japan labels
# every chōme ("Eifuku 2-chome", "鳩ヶ谷本町四丁目"), some cities every block ("Sekiguchi 2")...
NUMBERED = re.compile(r'^(?P<base>.*?\D)\s*[-‐]?\s*(?:\d+|[〇一二三四五六七八九十]+)\s*[-‐]?\s*(?:ch[oō]me|丁目)?$', re.I)
# ...but not where the number is the name ("Sector 15" in Noida, "Mikrorayon 5", "District 1").
NUMBERED_NAMES = re.compile(r'^(sector|block|phase|zone|district|ward|section|area|stage|pocket|unit|extension|ext|'
                            r'estate|colonia|barrio|mikrorayon|microdistrict|микрорайон|квартал|kvartal|quận|quan|'
                            r'arrondissement|bezirk|kreis|gu|dong|ku)$', re.I)


def is_place(classes):
    text = ' '.join(classes)
    return bool(PLACE_CLASSES.search(text)) and not NOT_PLACES.search(text)
SUFFIX = re.compile(r'\s+(Historic District|Community|Civic Association|Neighborhood Association)$', re.I)


def log(*a):
    print(f'[{time.time() - T0:5.1f}s]', *a, flush=True)


# ------------------------------------------------------------------ names

def norm(s):
    s = unicodedata.normalize('NFKD', s).encode('ascii', 'ignore').decode().lower().replace("'", '')
    s = s.split(',')[0]   # "Blackland, Austin, Texas" -> "blackland"
    s = re.sub(r'\s*\(.*\)$', '', s)
    s = re.sub(r'\b(historic district|community|neighborhood|neighbourhood|civic association)\b', '', s)
    s = re.sub(r'\bsaint\b', 'st', s)
    s = re.sub(r'\bst\.', 'st', s)
    s = s.replace('&', 'and')
    return re.sub(r'[^a-z0-9]+', ' ', s).strip()


def same_name(a, b):
    """'St. John' ~ 'Saint John', 'Bouldin' ~ 'Bouldin Creek'; not 'Highland' ~ 'Highland Hills'."""
    a, b = norm(a), norm(b)
    if a == b:
        return True
    short, long_ = sorted((a, b), key=len)
    return long_.startswith(short + ' ') and long_[len(short) + 1:] in ('creek', 'park', 'heights', 'ranch', 'gateway')


def clean(name):
    return SUFFIX.sub('', name).strip()


def block_base(name):
    """'Eifuku 2-chome' -> 'Eifuku', '鳩ヶ谷本町四丁目' -> '鳩ヶ谷本町', '49' -> '' (a bare number is no name),
    'Sector 15' and 'Kreuzberg' unchanged."""
    if re.fullmatch(r'[\d\s\-‐]+', name):
        return ''
    m = NUMBERED.match(name)
    if not m:
        return name
    base = m.group('base').strip(' -‐')
    return name if len(base) < 2 or NUMBERED_NAMES.match(base) else base


# ------------------------------------------------------------------ projection

class Proj:
    """Local equirectangular projection in meters (accurate enough for one city)."""

    def __init__(self, lon0, lat0):
        p = math.radians(lat0)
        self.lon0, self.lat0 = lon0, lat0
        self.kx = 111412.84 * math.cos(p) - 93.5 * math.cos(3 * p)
        self.ky = 111132.954 - 559.822 * math.cos(2 * p) + 1.175 * math.cos(4 * p)

    def fwd(self, g):
        return shapely.transform(g, lambda c: np.column_stack([(c[:, 0] - self.lon0) * self.kx,
                                                               (c[:, 1] - self.lat0) * self.ky]))

    def inv(self, g):
        return shapely.transform(g, lambda c: np.column_stack([c[:, 0] / self.kx + self.lon0,
                                                               c[:, 1] / self.ky + self.lat0]))

    def pt(self, lon, lat):
        return Point((lon - self.lon0) * self.kx, (lat - self.lat0) * self.ky)


# ------------------------------------------------------------------ inputs

def read(path):
    return json.loads(Path(path).read_text())


def load(indir):
    P = Proj(CITY['lon0'], CITY['lat0'])
    limits = P.fwd(shape(read(f'{indir}/limits.json')['geometry'])).buffer(0)
    water = unary_union([P.fwd(shape(f['geometry'])).buffer(0) for f in read(f'{indir}/water.json')['features']])
    # Only lakes and the river split the city; creek channels narrower than
    # ~40 m stay land (their center lines are in the linework instead).
    water = water.buffer(-20).buffer(20)
    land = limits.difference(water)
    lines = collections.defaultdict(list)
    for f in read(f'{indir}/lines.json')['features']:
        lines[f['properties']['cls']].append(P.fwd(shape(f['geometry'])))
    for f in read(f'{indir}/streams.json')['features']:
        name = f['properties'].get('name', '')
        if name and not re.search(r'tributary', name, re.I):   # named creeks, in any language
            lines['creek'].append(P.fwd(shape(f['geometry'])))
    if Path(f'{indir}/boundaries.json').exists():   # official district lines (Berlin's Ortsteile...)
        for f in read(f'{indir}/boundaries.json')['features']:
            lines['admin'].append(P.fwd(shape(f['geometry'])))
    labels = [(f['properties']['name'], TOWN_CLASS.get(f['properties']['cls'], f['properties']['cls']),
               P.pt(*f['geometry']['coordinates']))
              for f in read(f'{indir}/labels.json')['features']
              if f['properties']['cls'] in LABEL_CLASSES
              and not (f['properties']['cls'] in TOWN_CLASS and same_name(f['properties']['name'], CITY['name']))]
    wikidata = read(f'{indir}/wikidata.json')
    official = official_areas(P)
    land = within_reach(land, [pt for _, _, pt in labels] +
                        [P.pt(w['lon'], w['lat']) for w in wikidata if SEED_CLASSES.search(' '.join(w['classes']))],
                        [g for _, g in official])
    shapely.prepare(land)
    return P, land, lines, labels, wikidata, official


def within_reach(land, points, areas):
    """The land within REACH of a label or inside a planning area: farmland, forest and
    desert inside big city limits (or a cropped province) get no made-up neighborhoods."""
    if not points and not areas:
        return land
    circles = list(shapely.buffer(shapely.points([[p.x, p.y] for p in points]), REACH, quad_segs=4)) if points else []
    reach = unary_union(circles + list(areas))
    # Close gaps between labels' circles (a park ringed by neighborhoods stays on the map).
    reach = reach.buffer(REACH / 2).buffer(-REACH / 2)
    return land.intersection(reach)


# ------------------------------------------------------------------ seeds (labels)

class Seed:
    def __init__(self, name, xy, cls='neighbourhood', notable=0, source='osm'):
        self.name, self.xy, self.cls, self.notable, self.source = name, xy, cls, notable, source
        self.block = None
        self.namesake = False      # carries the name of the planning area it is in
        self.admin = False         # names an official district ("11th Arrondissement"): top level only

    @property
    def weight(self):
        if self.notable or self.cls == 'suburb':
            return WEIGHT['notable']
        return WEIGHT['area'] if self.namesake else WEIGHT['plain']

    def __repr__(self):
        return f'Seed({self.name!r})'


def make_seeds(labels, wikidata, land, P):
    """Map labels, plus Wikipedia neighborhoods that have no map label."""
    by_norm = collections.defaultdict(list)
    for w in wikidata:
        for t in {w['name'], w['wikipedia'].rsplit('/wiki/', 1)[-1].replace('_', ' ')}:
            by_norm[norm(t)].append(w)

    def article(name):
        ws = [w for w in by_norm.get(norm(name), []) if is_place(w['classes'])]
        return max((w['links'] for w in ws), default=0)

    def a_building(name, pt):
        near = [w for w in by_norm.get(norm(name), []) if P.pt(w['lon'], w['lat']).distance(pt) < 1500]
        return bool(near) and all(BUILDINGS.search(' '.join(w['classes'])) and not is_place(w['classes']) for w in near)

    seeds = []
    dropped = []
    for name, cls, pt in numbered_blocks_joined(labels, land):
        if a_building(name, pt):
            dropped.append(name)
            continue
        if any(s.name == name and s.xy.distance(pt) < 1500 for s in seeds):
            continue   # the same label in two tiles
        seeds.append(Seed(name, pt, cls, article(name)))
    n_osm = len(seeds)

    coords = collections.Counter((round(w['lat'], 4), round(w['lon'], 4)) for w in wikidata)
    for w in wikidata:
        classes = ' '.join(w['classes'])
        if not SEED_CLASSES.search(classes) or 'historic district' in classes or NOT_PLACES.search(classes):
            continue
        if coords[(round(w['lat'], 4), round(w['lon'], 4))] > 1:
            continue   # several items share it: a placeholder coordinate
        if min(len(repr(w['lat']).split('.')[-1]), len(repr(w['lon']).split('.')[-1])) < 3:
            continue   # too rough to place
        pt = P.pt(w['lon'], w['lat'])
        if land.distance(pt) > 0:
            continue
        name = w['name'].split(',')[0].strip()   # "Canyon Creek, Austin, Texas" -> "Canyon Creek"
        if any(same_name(s.name, name) for s in seeds):
            continue   # the map already has this name
        seeds.append(Seed(name, pt, 'neighbourhood', w['links'], 'wikidata'))
    log(f'labels: {n_osm} on the map + {len(seeds) - n_osm} from Wikipedia only; '
        f'{sum(1 for s in seeds if s.notable)} have an article'
        + (f'; dropped {len(dropped)} that are buildings ({", ".join(dropped[:4])}…)' if dropped else ''))
    return seeds


def numbered_blocks_joined(labels, land):
    """Labels near the city, with numbered blocks ("Eifuku 1-chome", "Eifuku 2-chome"...) replaced by
    their neighborhood: its own label if it has one nearby, else one label in the middle of them."""
    plain, blocks = [], collections.defaultdict(list)
    for name, cls, pt in labels:
        if land.distance(pt) > SNAP:
            continue
        base = block_base(name)
        if not base:
            continue
        if base != name and cls != 'suburb':
            blocks[norm(base)].append((base, pt))
        else:
            plain.append((name, cls, pt))
    joined = 0
    for key, items in blocks.items():
        groups = []   # one place per cluster: "Honcho" blocks in two wards are two Honchos
        for base, pt in items:
            near = [g for g in groups if any(q.distance(pt) < 1500 for _, q in g)]
            for g in near[1:]:
                near[0] += g
                groups.remove(g)
            (near[0] if near else groups.append([]) or groups[-1]).append((base, pt))
        for g in groups:
            pts = [q for _, q in g]
            if any(norm(n) == key and min(p.distance(q) for q in pts) < 3000 for n, _, p in plain):
                continue   # the neighborhood has its own label
            mx, my = sum(q.x for q in pts) / len(pts), sum(q.y for q in pts) / len(pts)
            plain.append((g[0][0], 'quarter', min(pts, key=lambda q: (q.x - mx) ** 2 + (q.y - my) ** 2)))
            joined += 1
    if blocks:
        log(f'numbered blocks: {sum(len(v) for v in blocks.values())} ("{next(iter(blocks.values()))[0][0]} 1"...) '
            f'joined into their neighborhoods ({joined} with no label of their own)')
    return plain


# ------------------------------------------------------------------ blocks

ROADS = {1: ['motorway', 'trunk', 'primary', 'rail', 'river', 'admin'],
         2: ['secondary', 'tertiary', 'creek'],
         3: ['minor']}


def faces(linework, land):
    out = [f for f in polygonize(unary_union(linework)) if f.area > 0.5]
    keep = shapely.contains(land, shapely.point_on_surface(out))
    return [f for f, k in zip(out, keep) if k]


def cuts_between(blocks, pts):
    """Straight cut lines inside blocks that hold two or more labels."""
    tree = shapely.STRtree(blocks)
    ip, ib = tree.query(pts, predicate='within')
    by_block = collections.defaultdict(list)
    for p, b in zip(ip, ib):
        by_block[b].append(pts[p])
    lines = []
    for b, ps in by_block.items():
        if len(ps) < 2:
            continue
        block = blocks[b]
        cells = shapely.voronoi_polygons(MultiPoint(ps), extend_to=block.buffer(100))
        edges = unary_union([c.boundary for c in cells.geoms])
        lines.append(edges.intersection(block.buffer(1.0)))   # overshoot so the cut is noded
    return lines


class Blocks:
    """The small blocks. Each knows its medium and big block and its neighbors
    (with the length of edge they share). They tile the city exactly."""

    def __init__(self, land, lines, seed_pts):
        acc = [shapely.boundary(land)]
        levels = {}
        for lv in (1, 2, 3):
            for c in ROADS[lv]:
                acc += lines.get(c, [])
            levels[lv] = faces(acc, land)
        cut = cuts_between(levels[3], seed_pts)
        levels[3] = faces(acc + cut, land)
        log('blocks: ' + ', '.join(f'{len(levels[lv])} {n}' for lv, n in ((1, 'big'), (2, 'medium'), (3, 'small')))
            + f' ({len(cut)} cut between labels)')
        self.geom = np.array(levels[3], dtype=object)
        self.n = len(self.geom)
        self.area = shapely.area(self.geom)
        rp = shapely.point_on_surface(self.geom)
        self.rp = shapely.get_coordinates(rp)
        self.tree = shapely.STRtree(self.geom)
        self.parent = {}
        for lv in (1, 2):
            ip, it = shapely.STRtree(levels[lv]).query(rp, predicate='within')
            par = np.full(self.n, -1)
            par[ip] = it
            miss = np.flatnonzero(par < 0)
            par[miss] = len(levels[lv]) + np.arange(len(miss))   # its own big block
            self.parent[lv] = par
        bnd = shapely.boundary(self.geom)
        a, b = self.tree.query(self.geom, predicate='intersects')
        m = a < b
        a, b = a[m], b[m]
        shared = shapely.length(shapely.intersection(bnd[a], bnd[b]))
        self.adj = collections.defaultdict(list)
        for i, j, L in zip(a, b, shared):
            if L > 1:
                self.adj[int(i)].append((int(j), float(L)))
                self.adj[int(j)].append((int(i), float(L)))

    def block_at(self, pt):
        hit = self.tree.query(pt, predicate='within')
        return int(hit[0]) if len(hit) else int(self.tree.nearest(pt))

    def components(self, ids):
        ids = set(ids)
        seen, comps = set(), []
        for s in ids:
            if s in seen:
                continue
            comp, stack = [], [s]
            seen.add(s)
            while stack:
                f = stack.pop()
                comp.append(f)
                for g, _ in self.adj[f]:
                    if g in ids and g not in seen:
                        seen.add(g)
                        stack.append(g)
            comps.append(comp)
        return comps

    def union(self, ids):
        return shapely.coverage_union_all(self.geom[sorted(ids)])


# ------------------------------------------------------------------ partition

def partition(B, ids, seeds):
    """Split blocks `ids` among `seeds`. Returns {block: seed index}."""
    ids = np.asarray(sorted(ids))
    if not len(ids) or not seeds:
        return {}
    if len(seeds) == 1:
        return {int(i): 0 for i in ids}
    S = np.array([[s.xy.x, s.xy.y] for s in seeds])
    w = np.array([s.weight for s in seeds])
    own = np.empty(len(ids), dtype=int)
    step = max(1, 4_000_000 // len(seeds))   # keep each distance matrix to a few million cells
    for k in range(0, len(ids), step):
        part = B.rp[ids[k:k + step]]
        d = np.sqrt(((part[:, None, :] - S[None, :, :]) ** 2).sum(-1)) / w[None, :]
        own[k:k + step] = np.argmin(d, 1)
    pos = {int(b): k for k, b in enumerate(ids)}
    home = {}
    for i, s in enumerate(seeds):
        if s.block in pos and s.block not in home:
            own[pos[s.block]] = i
            home[s.block] = i
    area = B.area[ids]
    for lv in (1, 2):
        par = B.parent[lv][ids]
        order = np.argsort(par, kind='stable')
        for grp in np.split(order, np.flatnonzero(np.diff(par[order])) + 1):
            homes = {home[int(ids[k])] for k in grp if int(ids[k]) in home}
            if len(homes) > 1:
                continue
            share = np.bincount(own[grp], weights=area[grp], minlength=len(seeds))
            win = int(share.argmax())
            if homes and win not in homes:
                continue
            if share[win] >= TAU * share.sum():
                own[grp] = win
    owner = {int(b): int(o) for b, o in zip(ids, own)}
    return contiguous(B, owner, seeds, home)


def contiguous(B, owner, seeds, home):
    """Pieces not connected to their own label's block go to the neighbor
    they share the most edge with."""
    starts = {i: b for b, i in home.items()}
    for _ in range(30):
        main = set()
        for i, b in starts.items():
            if owner.get(b) != i:
                continue
            stack, seen = [b], {b}
            while stack:
                f = stack.pop()
                for g, _ in B.adj[f]:
                    if g not in seen and owner.get(g) == i:
                        seen.add(g)
                        stack.append(g)
            main |= seen
        orphans = collections.defaultdict(list)
        for f, o in owner.items():
            if f not in main:
                orphans[o].append(f)
        changed = False
        for o, fs in orphans.items():
            for comp in B.components(fs):
                score = collections.Counter()
                for f in comp:
                    for g, L in B.adj[f]:
                        if g in main and owner[g] != o:
                            score[owner[g]] += L
                if score:
                    new = score.most_common(1)[0][0]
                    for f in comp:
                        owner[f] = new
                    changed = True
        if not changed:
            break
    return owner


# ------------------------------------------------------------------ grouping (outside planning areas)

def group(B, cells, target, keep_famous_apart):
    """Join adjacent cells, smallest first, until every group has `target` m².
    cells: [{blocks:set, seeds:[Seed]}] -> list of groups (lists of cell indexes)."""
    block_cell = {f: i for i, c in enumerate(cells) for f in c['blocks']}
    root = list(range(len(cells)))
    members = {i: [i] for i in range(len(cells))}
    area = {i: float(B.area[list(c['blocks'])].sum()) for i, c in enumerate(cells)}
    famous = {i: any(s.notable for s in c['seeds']) for i, c in enumerate(cells)}

    def find(i):
        while root[i] != i:
            root[i] = root[root[i]]
            i = root[i]
        return i

    def borders(g):
        score = collections.Counter()
        for ci in members[g]:
            for f in cells[ci]['blocks']:
                for h, L in B.adj[f]:
                    other = block_cell.get(h)
                    if other is not None and find(other) != g:
                        score[find(other)] += L
        return score

    stuck = set()
    while True:
        small = [g for g in members if area[g] < target and g not in stuck]
        if not small:
            break
        g = min(small, key=lambda k: area[k])
        score = borders(g)
        if keep_famous_apart and famous[g]:
            score = collections.Counter({k: v for k, v in score.items() if not famous[k]})
        if not score:
            stuck.add(g)
            continue
        h = max(score, key=lambda k: (score[k], area[k]))
        root[g] = h
        members[h] += members.pop(g)
        area[h] += area.pop(g)
        famous[h] = famous[h] or famous.pop(g)
        stuck.discard(h)
    return list(members.values())


def importance(seed, area):
    return (seed.notable > 0, seed.namesake, seed.cls == 'suburb', seed.notable, area)


def unique(seeds):
    """One seed per name: a map label and a Wikipedia place both called "Ballard" make one shape, not two."""
    rank = lambda s: (s.namesake, s.source == 'osm', s.notable > 0, s.cls == 'suburb', s.notable)
    best = {}
    for s in seeds:
        k = norm(s.name)
        if k not in best or rank(s) > rank(best[k]):
            best[k] = s
    keep = {id(s) for s in best.values()}
    return [s for s in seeds if id(s) in keep]


def label_hierarchy(seeds):
    """OpenStreetMap's own classes as levels, where a city has them: suburb > quarter > neighbourhood.
    Berlin's 96 Ortsteile are its "suburb" labels; Paris's arrondissements are suburb labels that name
    official districts. Returns (top seeds, middle seeds), or None (Austin: two suburbs, so group by size)."""
    sub = [s for s in seeds if s.cls == 'suburb' and s.source == 'osm']
    admin = [s for s in sub if ADMIN_NAME.search(s.name)]
    if len(admin) >= 5:
        for s in admin:
            s.admin = True
        tops = admin
    elif len(sub) >= 5:
        tops = sub
    else:
        return None
    top_ids = {id(s) for s in tops}
    mids = [s for s in seeds if id(s) not in top_ids and not s.admin and (s.cls in ('suburb', 'quarter') or s.notable)]
    return tops, mids


# ------------------------------------------------------------------ the build

def build(indir, out_path):
    configure(indir)
    P, land, lines, labels, wikidata, official = load(indir)
    log(f'city land {land.area / 1e6:.0f} km², {len(labels)} map labels nearby, '
        f'{len(official)} official planning areas')
    seeds = make_seeds(labels, wikidata, land, P)
    if land.is_empty or not seeds and not official:
        log('no neighborhood names here: nothing to map')
        return None
    if not official and len(unique(seeds)) < MIN_NAMES:
        n = len(unique(seeds))
        log(f'only {n} neighborhood name{"" if n == 1 else "s"} here (fewer than {MIN_NAMES}): no map')
        return None
    B = Blocks(land, lines, shapely.points(np.array([[s.xy.x, s.xy.y] for s in seeds]).reshape(-1, 2)))
    for s in seeds:
        s.block = B.block_at(s.xy)

    # -------------------------------------------------- which planning area each block is in
    off_geom = np.array([g for _, g in official], dtype=object)
    bi, oi = shapely.STRtree(off_geom).query(B.geom, predicate='intersects')
    inter = shapely.area(shapely.intersection(B.geom[bi], off_geom[oi]))
    off = np.full(B.n, -1)
    best = {}
    for b, o, a in zip(bi, oi, inter):
        if a > best.get(b, (0, -1))[0]:
            best[b] = (a, o)
    for b, (a, o) in best.items():
        if a >= 0.5 * B.area[b]:
            off[b] = o
    # Uncovered pockets with no label, or tiny ones, join the area around them.
    has_seed = collections.Counter(s.block for s in seeds)
    for comp in B.components(np.flatnonzero(off < 0)):
        if B.area[comp].sum() >= SLIVER and any(has_seed[f] for f in comp):
            continue
        score = collections.Counter()
        for f in comp:
            for g, L in B.adj[f]:
                if off[g] >= 0:
                    score[off[g]] += L
        if score:
            off[comp] = score.most_common(1)[0][0]
    log(f'official planning areas cover {B.area[off >= 0].sum() / B.area.sum():.0%} of the city')

    spelling = CITY['official_spelling']
    shown = {o: spelling.get(raw, raw) for o, (raw, _) in enumerate(official)}
    # Wikipedia-only places are only trusted where the map has no labels of its
    # own, or when they are the planning area's own name (they are often
    # historic: "Wheatville" is West Campus today).
    seeds = [s for s in seeds if s.source != 'wikidata' or off[s.block] < 0
             or same_name(s.name, shown[off[s.block]]) or same_name(s.name, official[off[s.block]][0])]

    def seeds_by_area():
        out = collections.defaultdict(list)
        for s in seeds:
            out[int(off[s.block])].append(s)
        return out

    def stand_in(name, blocks):
        """A label for an area's own name, at its middle."""
        shape_ = B.union(blocks)
        biggest = max(getattr(shape_, 'geoms', [shape_]), key=lambda p: p.area)
        spot = polylabel(biggest, tolerance=20)
        s = Seed(name, spot, source='area')
        s.namesake = True
        s.block = B.block_at(spot)
        return s

    # -------------------------------------------------- level 1 names for planning areas
    # Keep the City's name if people use it too (a map label or a Wikipedia
    # article has it). Otherwise rename the area after the famous label inside
    # that covers most of it ("RMMA" -> "Mueller").
    known = [s.name for s in seeds] + [w['name'] for w in wikidata if is_place(w['classes'])]
    seeds_in = seeds_by_area()
    names = {}
    for o, (raw, _) in enumerate(official):
        blocks = np.flatnonzero(off == o)
        if not len(blocks):
            continue
        inside = seeds_in.get(o, [])
        twins = [s for s in inside if same_name(s.name, shown[o]) or same_name(s.name, raw)]
        for s in twins:
            s.namesake = True
        if twins or any(same_name(k, shown[o]) or same_name(k, raw) for k in known):
            names[o] = (shown[o], 'the City\'s name, which people use too')
            continue
        famous = [s for s in inside if s.notable and s.source == 'osm']
        if famous:
            rivals = inside + [stand_in(shown[o], blocks)]
            owner = partition(B, blocks, rivals)
            share = collections.Counter()
            for f, i in owner.items():
                share[i] += B.area[f]
            total = sum(share.values())
            pick = max(famous, key=lambda s: share[rivals.index(s)])
            if share[rivals.index(pick)] >= RENAME_SHARE * total:
                pick.namesake = True
                names[o] = (clean(pick.name), f'the City calls it "{shown[o]}"; renamed after the best-known '
                                              f'name inside')
                continue
        names[o] = (shown[o], 'the City\'s name')
    # Two areas that ended up with one name are one place: merge them.
    same = collections.defaultdict(list)
    for o, (nm, _) in names.items():
        same[norm(nm)].append(o)
    for os_ in same.values():
        for o in os_[1:]:
            off[off == o] = os_[0]
            log(f'merged "{official[o][0]}" into "{names[os_[0]][0]}" (same name)')
            names.pop(o)
    seeds_in = seeds_by_area()
    for o, (nm, _) in names.items():
        if not any(s.namesake for s in seeds_in.get(o, [])):
            seeds_in[o].append(stand_in(nm, np.flatnonzero(off == o)))

    # -------------------------------------------------- cells, top down inside planning areas
    cells = {1: [], 2: [], 3: []}

    def add(level, name, blocks, parent, why):
        cid = f'{"abc"[level - 1]}{len(cells[level])}'
        cells[level].append({'id': cid, 'name': name, 'blocks': set(int(b) for b in blocks), 'parent': parent,
                             'why': why})
        return cid

    def split_down(level, name, blocks, parent, why, inside, level2=lambda s: s.notable or s.namesake):
        cid = add(level, name, blocks, parent, why)
        if level == 3:
            return
        bset = set(int(b) for b in blocks)
        here = [s for s in inside if s.block in bset]
        nxt = unique([s for s in here if not s.admin and (level2(s) if level == 1 else True)])
        if len(nxt) <= 1:
            only = nxt[0] if nxt else None
            split_down(level + 1, clean(only.name) if only else name, blocks, cid,
                       'the only name inside' if only else 'no other name inside', here)
            return
        owner = partition(B, blocks, nxt)
        for i, s in enumerate(nxt):
            mine = [f for f, o in owner.items() if o == i]
            if mine:
                why2 = ('the area\'s own name' if s.namesake else 'has a Wikipedia article') if level == 1 \
                    else 'its own map label' if s.source == 'osm' else 'the area\'s own name'
                split_down(level + 1, clean(s.name), mine, cid, why2, here)

    for o, (nm, why) in names.items():
        split_down(1, nm, np.flatnonzero(off == o), None, why, seeds_in.get(o, []))
    log(f'inside planning areas: {len(cells[1])} areas, {len(cells[2])} neighborhoods, {len(cells[3])} labels')

    # -------------------------------------------------- outside them
    out_seeds = unique(seeds_in.get(-1, []))
    hierarchy = label_hierarchy(out_seeds)
    if hierarchy:
        # The city's own label classes give the levels (Berlin, Paris): top down, like planning areas.
        tops, mids = hierarchy
        mid_ids = {id(m) for m in mids}
        owner = partition(B, np.flatnonzero(off < 0), tops)
        for i, t in enumerate(tops):
            mine = [f for f, o in owner.items() if o == i]
            if not mine:
                continue
            t.namesake = not t.admin   # Ortsteil "Kreuzberg" stays a name inside itself; "11th Arrondissement" doesn't
            split_down(1, clean(t.name), mine, None,
                       'an official district' if t.admin else "one of OpenStreetMap's district labels (suburb)",
                       out_seeds, level2=lambda x, t=t: id(x) in mid_ids or x is t)
        log(f'whole city: {len(cells[1])} areas, {len(cells[2])} neighborhoods, {len(cells[3])} labels '
            f'(levels from OpenStreetMap\'s label classes: {len(tops)} {"districts" if tops[0].admin else "suburbs"})')
        return write(B, cells, P, out_path, official)

    # No hierarchy in the labels (Austin's suburbs): every label, then grouped by size.
    owner = partition(B, np.flatnonzero(off < 0), out_seeds)
    leaf = []
    for i, s in enumerate(out_seeds):
        mine = {f for f, o in owner.items() if o == i}
        if mine:
            leaf.append({'blocks': mine, 'seeds': [s]})
    area_of = {id(c['seeds'][0]): B.area[list(c['blocks'])].sum() for c in leaf}

    def top(ss):
        return max(ss, key=lambda s: importance(s, area_of.get(id(s), 0)))

    mid = [{'blocks': set().union(*(leaf[i]['blocks'] for i in g)), 'seeds': [leaf[i]['seeds'][0] for i in g],
            'leaves': g} for g in group(B, leaf, AREA2, keep_famous_apart=True)]
    for g in group(B, mid, AREA1, keep_famous_apart=False):
        ss = [s for i in g for s in mid[i]['seeds']]
        a = add(1, clean(top(ss).name), set().union(*(mid[i]['blocks'] for i in g)), None,
                f'{len(ss)} subdivisions grouped, named after the best-known one' if len(ss) > 1 else 'its own map label')
        for i in g:
            m = mid[i]
            b = add(2, clean(top(m['seeds']).name), m['blocks'], a,
                    f'{len(m["seeds"])} subdivisions grouped' if len(m['seeds']) > 1 else 'its own map label')
            for li in m['leaves']:
                add(3, clean(leaf[li]['seeds'][0].name), leaf[li]['blocks'], b, 'its own map label')
    log(f'whole city: {len(cells[1])} areas, {len(cells[2])} neighborhoods, {len(cells[3])} labels')
    return write(B, cells, P, out_path, official)


# ------------------------------------------------------------------ output

def fill_small_holes(geoms):
    """Drop holes smaller than HOLE that have no other shape inside them."""
    tree = shapely.STRtree(geoms)
    out = []
    for k, g in enumerate(geoms):
        polys = []
        for p in getattr(g, 'geoms', [g]):
            keep = []
            for ring in p.interiors:
                hole = Polygon(ring)
                if hole.area >= HOLE:
                    keep.append(ring)
                    continue
                others = [j for j in tree.query(hole, predicate='intersects') if j != k]
                if any(geoms[j].intersection(hole).area > 1 for j in others):
                    keep.append(ring)
            polys.append(Polygon(p.exterior, keep))
        out.append(unary_union(polys) if len(polys) > 1 else polys[0])
    return out


def to_lon_lat(P, g):
    """A shape in lon/lat, rounded to ~1 m, still valid and still only polygons."""
    gll = P.inv(g if g.is_valid else shapely.make_valid(g))
    try:
        gll = shapely.set_precision(gll, 1e-5)
    except shapely.errors.GEOSException:   # rare: rounding folds an edge over (Tokyo)
        gll = shapely.make_valid(shapely.set_precision(gll, 1e-5, mode='pointwise'))
    if gll.geom_type == 'GeometryCollection':
        gll = unary_union([p for p in gll.geoms if p.geom_type in ('Polygon', 'MultiPolygon')])
    return gll


def colors(geoms):
    """Neighbors get different colors (DSATUR; maps like this rarely need more than 5)."""
    tree = shapely.STRtree(geoms)
    a, b = tree.query(geoms, predicate='intersects')
    m = a < b
    bnd = shapely.boundary(np.array(geoms, dtype=object))
    shared = shapely.length(shapely.intersection(bnd[a[m]], bnd[b[m]]))
    nb = collections.defaultdict(set)
    for i, j, L in zip(a[m], b[m], shared):
        if L > 1:
            nb[i].add(j)
            nb[j].add(i)
    col = {}
    while len(col) < len(geoms):
        i = max((k for k in range(len(geoms)) if k not in col),
                key=lambda k: (len({col[j] for j in nb[k] if j in col}), len(nb[k])))
        used = {col[j] for j in nb[i] if j in col}
        col[i] = next(c for c in range(12) if c not in used)
    return [col[i] for i in range(len(geoms))]


def write(B, cells, P, out_path, official=()):
    g3 = np.array([B.union(c['blocks']) for c in cells[3]], dtype=object)
    if shapely.coverage_is_valid(g3):
        g3 = shapely.coverage_simplify(g3, SIMPLIFY)
    else:
        log('warning: level 3 shapes do not share exact edges; simplifying one by one')
        g3 = shapely.simplify(g3, SIMPLIFY / 2)
    g3 = fill_small_holes(list(g3))
    kids = collections.defaultdict(list)
    for lv in (3, 2):
        for k, c in enumerate(cells[lv]):
            kids[c['parent']].append(k)
    geoms = {3: g3}
    geoms[2] = [unary_union([g3[k] for k in kids[c['id']]]) for c in cells[2]]
    geoms[1] = [unary_union([geoms[2][k] for k in kids[c['id']]]) for c in cells[1]]
    shapes, points, counts = [], [], {}
    for lv in (1, 2, 3):
        gs = geoms[lv]
        cols = colors(gs)
        rank = {int(k): r for r, k in enumerate(np.argsort([-g.area for g in gs]))}
        for k, (c, g) in enumerate(zip(cells[lv], gs)):
            gll = to_lon_lat(P, g)
            if gll.is_empty:
                continue
            km2 = round(g.area / 1e6, 2)
            shapes.append({'type': 'Feature', 'geometry': mapping(gll),
                           'properties': {'level': lv, 'id': f"{CITY['id']}:{c['id']}", 'name': c['name'],
                                          'parent': f"{CITY['id']}:{c['parent']}" if c['parent'] else None,
                                          'color': cols[k], 'km2': km2, 'why': c['why']}})
            biggest = max(getattr(g, 'geoms', [g]), key=lambda p: p.area)
            lon, lat = P.inv(polylabel(biggest, tolerance=10)).coords[0]
            points.append({'type': 'Feature', 'geometry': {'type': 'Point', 'coordinates': [round(lon, 5), round(lat, 5)]},
                           'properties': {'level': lv, 'id': f"{CITY['id']}:{c['id']}", 'name': c['name'], 'rank': rank[k],
                                          'km2': km2}})
        counts[lv] = len(gs)
    sources = ['OpenStreetMap (ODbL)', 'Wikidata (CC0)'] + (['Zillow neighborhood boundaries (CC BY-SA 3.0)'] if official else [])
    out = {'type': 'FeatureCollection',
           'properties': {'id': CITY['id'], 'city': CITY['name'], 'region': CITY['region'], 'country': CITY['country'],
                          'countryCode': CITY['countryCode'], 'bbox': CITY['bbox'], 'osm': CITY['osm'],
                          'wikidata': CITY['wikidata'], 'area': CITY['why'],
                          'levels': {'1': 'areas', '2': 'neighborhoods', '3': 'every label'},
                          'counts': counts, 'built': time.strftime('%Y-%m-%d'),
                          'attribution': 'Shapes by WNIT from ' + ', '.join(sources)},
           'features': shapes + points}
    text = json.dumps(out, separators=(',', ':'), ensure_ascii=False)
    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    Path(out_path).write_text(text)
    log(f'wrote {out_path}: {len(text) / 1e6:.2f} MB; shapes per level {counts}')
    return index_entry(out['properties'], Path(out_path).name)


def index_entry(p, file):
    """A city's line in index.json."""
    return {'id': p['id'], 'name': p['city'], 'region': p['region'], 'country': p['country'],
            'countryCode': p['countryCode'], 'bbox': p['bbox'], 'file': file, 'counts': p['counts'],
            'osm': p.get('osm'), 'wikidata': p.get('wikidata'), 'built': p.get('built')}


def reindex(folder):
    """data/hoods/index.json: which cities have a map, and where (the site reads this first)."""
    cities = []
    for f in sorted(folder.glob('*.json')):
        if f.name == 'index.json':
            continue
        cities.append(index_entry(json.loads(f.read_text())['properties'], f.name))
    (folder / 'index.json').write_text(json.dumps({'cities': cities}, indent=1, ensure_ascii=False))
    log(f'index: {len(cities)} cities')


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    if build(sys.argv[1], sys.argv[2]):
        reindex(Path(sys.argv[2]).parent)
