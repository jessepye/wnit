#!/usr/bin/env python3
"""Builds the world map: one PMTiles file with the whole earth's countries, states and
provinces, counties or districts, and towns, for the site to tint faintly wherever WNIT has no
neighborhood map and to name the spot a pin lands on without asking anyone (src/worldmap.js),
and the named seas, to name the water (not drawn).

  scripts/worldmap/fetch.sh                      # the inputs, once (about 1.3 GB)
  python3 scripts/worldmap/build.py              # -> scripts/worldmap/out/world.pmtiles
  python3 scripts/worldmap/build.py --bbox=-107,25,-93,37 --out tests/fixtures/world/world-test.pmtiles
  python3 scripts/worldmap/build.py --places out/places.json     # also what search finds (below)

Each shape gets a color slot (0-4) that none of its neighbors has, like the city maps (a town,
one its county doesn't have either); a state knows its country, and a county its state and country. Each state and county also
gets a point for its name, inside it and as far from its edges as can be, with its size and the
room around it, so the map can move a name out of a town's way and keep it inside (the
basemap already names countries). Seas are trimmed to the coast, so a pin on land is never "in" a sea. Cutting the shapes into map tiles is tippecanoe's job (apt install tippecanoe).

Inputs (scripts/worldmap/in/, see fetch.sh): geoBoundaries CGAZ (CC BY 4.0) for land,
OpenStreetMap's town limits from Overture Maps' divisions (ODbL) for towns, data/seas.json
(IHO Sea Areas, CC BY 4.0) and Natural Earth's ocean (public domain) for water.

With --places, it also writes the places the site's search finds without asking anyone
(scripts/search/build.mjs makes the search index from them): every country, state and county
with the point its name goes on, its bounding box and size, and GeoNames' towns of 1,000 people
or more (CC BY 4.0), each with the state and county it's in, by the same shapes the map has.
"""
import argparse
import io
import json
import math
import shutil
import subprocess
import sys
import tarfile
import time
from pathlib import Path

import numpy as np
import shapely
from shapely.geometry import box, mapping, shape
from shapely.ops import polylabel

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]

# layer -> input file and the zooms its tiles carry: the zooms src/worldmap.js shows it at
# (countries below 4, states from 3, counties from 6). The map stretches the last zoom's
# tiles beyond it, and the site reads the zoom 8 tile under a pin to name the spot.
# (`simplify`, in degrees, only for working out colors and which state a county is in.)
LAND = {
    'countries': {'file': 'adm0.geojson', 'minzoom': 0, 'maxzoom': 3, 'simplify': 0.02},
    'regions': {'file': 'adm1.geojson', 'minzoom': 3, 'maxzoom': 8, 'simplify': 0.01},
    'districts': {'file': 'adm2.geojson', 'minzoom': 6, 'maxzoom': 8, 'simplify': 0.005},
}
SEAS = {'minzoom': 0, 'maxzoom': 8}
# Towns: every city, town and village OpenStreetMap has limits for, over its county from zoom 9
# (src/worldmap.js), so a suburb (Leander, Cedar Park) has its own color, not its county's.
TOWNS = {'dir': 'overture', 'minzoom': 9, 'maxzoom': 10}
TOWN_MIN_KM2 = 0.01     # smaller "towns" are slips (a house, a plaza)
TOWN_DETAIL = 0.00005   # degrees (about 5 m): finer than the tiles keep (zoom 10: about 9 m); dropped first
TOWN_NEAR = 0.001       # towns this close (about 100 m) are neighbors, for colors
# One point per state and per county, where the map writes its name: states' while the map
# tints states (src/worldmap.js, zooms 3 to 7), counties' from zoom 7 on.
LABELS = {
    'region-labels': {'of': 'regions', 'minzoom': 3, 'maxzoom': 6},
    'district-labels': {'of': 'districts', 'minzoom': 7, 'maxzoom': 8},
}
COLORS = 5   # slots 0-4: the city maps' first five tints; 5 (gray) only if a shape has no slot left
ATTRIBUTION = ('<a href="https://www.geoboundaries.org/" target="_blank" rel="noopener">geoBoundaries</a> (CC BY), '
               '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> '
               'via <a href="https://overturemaps.org/" target="_blank" rel="noopener">Overture Maps</a> (ODbL), '
               '<a href="https://www.marineregions.org/" target="_blank" rel="noopener">Marine Regions</a> (CC BY), '
               'Natural Earth')


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def fix_text(s):
    """A name whose UTF-8 bytes were read as Latin-1 somewhere upstream ("RegiÃ³n de Atacama"),
    put back ("Región de Atacama"). Names that are fine don't survive the round trip, so stay."""
    try:
        return s.encode('latin-1').decode('utf-8')
    except (UnicodeEncodeError, UnicodeDecodeError):
        return s


def read_features(path):
    """The features of a GeoJSON file written one feature per line (as geoBoundaries' are),
    without loading it whole: each a dict. Falls back to reading it whole for other files."""
    with open(path, encoding='utf-8') as f:
        first = f.read(4096)
        f.seek(0)
        if '\n{ "type": "Feature"' not in first and '\n{"type":"Feature"' not in first:
            yield from json.load(f)['features']
            return
        for line in f:
            line = line.strip().rstrip(',')
            if line.startswith('{') and '"Feature"' in line[:40]:
                yield json.loads(line)


def color_slots(geoms, colors=COLORS, near=0.002, avoid=None, repair=True):
    """A color slot for each shape that no neighbor (touching, or within `near` degrees) has.
    Busiest shapes first (Welsh-Powell), then a repair for the few left over, so five slots
    almost always do (a shape with none left gets slot 5, gray); ties by position.
    `avoid`: for each shape, slots it should rather not have either (a town: its county's),
    given up before a neighbor's. Without `repair` (towns: a big one can hold hundreds of
    villages, and the repair then takes hours), a shape with no slot left takes the one the
    fewest of its neighbors have."""
    if not len(geoms):
        return []
    tree = shapely.STRtree(geoms)
    a, b = tree.query(geoms, predicate='dwithin', distance=near)
    neighbors = [set() for _ in geoms]
    for i, j in zip(a.tolist(), b.tolist()):
        if i != j:
            neighbors[i].add(j)
            neighbors[j].add(i)
    slot = [-1] * len(geoms)
    for i in sorted(range(len(geoms)), key=lambda i: (-len(neighbors[i]), i)):
        used = {slot[j] for j in neighbors[i]}
        rather = used | (avoid[i] if avoid else set())
        slot[i] = next((c for c in range(colors) if c not in rather), None)
        if slot[i] is None:
            slot[i] = next((c for c in range(colors) if c not in used), colors)
        if slot[i] == colors and not repair:
            have = [slot[j] for j in neighbors[i]]
            slot[i] = min(range(colors), key=lambda c: (have.count(c), c))
    if not repair:
        return slot
    # A shape left without a slot (US counties meet eight at a corner): take a slot only one
    # neighbor has, and move that neighbor to one none of its own neighbors has.
    for i in (i for i in range(len(geoms)) if slot[i] == colors):
        for c in range(colors):
            have = [j for j in neighbors[i] if slot[j] == c]
            if len(have) != 1:
                continue
            j = have[0]
            free = [d for d in range(colors) if d != c and all(slot[k] != d for k in neighbors[j] if k != i)]
            if free:
                slot[j], slot[i] = free[0], c
                break
        else:
            kempe_swap(i, slot, neighbors, colors)
    return slot


def kempe_swap(i, slot, neighbors, colors):
    """Frees a slot for shape i by swapping two slots (a and b) across the patch of a- and
    b-colored shapes around its a-colored neighbors: they all become b, so i can be a. Works
    unless that patch also reaches one of i's b-colored neighbors."""
    for a in range(colors):
        for b in range(colors):
            if a == b:
                continue
            patch = {j for j in neighbors[i] if slot[j] == a}
            todo = list(patch)
            while todo:
                for v in neighbors[todo.pop()]:
                    if v != i and v not in patch and slot[v] in (a, b):
                        patch.add(v)
                        todo.append(v)
            if any(slot[j] == b for j in neighbors[i] if j in patch):
                continue
            for u in patch:
                slot[u] = b if slot[u] == a else a
            slot[i] = a
            return True
    return False


def in_bbox(geom, bbox):
    return bbox is None or geom.intersects(box(*bbox))


def read_land(path, simplify, bbox=None):
    """[(properties, simplified shape)] for one level: name, country code."""
    out = []
    for f in read_features(path):
        g = shape(f['geometry'])
        if g.is_empty or not in_bbox(g, bbox):
            continue
        p = f['properties']
        out.append(({'name': fix_text(p.get('shapeName') or ''), 'iso': p.get('shapeGroup') or ''},
                    shapely.make_valid(g.simplify(simplify, preserve_topology=True))))
    return out


# Countries as people say them. geoBoundaries CGAZ has the US State Department's names, some
# in an index's word order ("Korea, North") or cut short ("Solomon Is"), and a few the
# countries have since changed. These names go on the card, the map's `country` property and
# search's "where" text. Names not here stay as they are, "&" included ("Trinidad & Tobago",
# as Intl.DisplayNames says it too, which names a town outside every shape in search:
# scripts/search/build.mjs). src/search.js looks for "United States", so it stays as it is.
COUNTRY_NAMES = {
    'Bahamas, The': 'The Bahamas',
    'Central African Rep': 'Central African Republic',
    'Congo, Dem Rep of the': 'Democratic Republic of the Congo',
    'Congo, Rep of the': 'Republic of the Congo',
    'Falkland Islands (UK)': 'Falkland Islands',
    'Gambia, The': 'The Gambia',
    'Korea, North': 'North Korea',
    'Korea, South': 'South Korea',
    'Marshall Is': 'Marshall Islands',
    'Micronesia, Fed States of': 'Micronesia',
    'Paracel Is': 'Paracel Islands',
    'Sanafir & Tiran Is.': 'Sanafir & Tiran Islands',
    'Solomon Is': 'Solomon Islands',
    'Spratly Is': 'Spratly Islands',
    'St Kitts & Nevis': 'St. Kitts & Nevis',
    'St Lucia': 'St. Lucia',
    'St Vincent & the Grenadines': 'St. Vincent & the Grenadines',
    # renamed since
    'Burma': 'Myanmar',
    'Macedonia': 'North Macedonia',
    'Swaziland': 'Eswatini',
}


def parents(children, child_isos, above, above_isos):
    """For each shape, the shape of the level above that it's in: the one it overlaps most,
    in its own country. (None if nothing above touches it.)"""
    tree = shapely.STRtree(above)
    c, a = tree.query(children, predicate='intersects')
    hits = {}
    for i, j in zip(c.tolist(), a.tolist()):
        if child_isos[i] == above_isos[j]:
            hits.setdefault(i, []).append(j)
    out = [None] * len(children)
    for i, js in hits.items():
        out[i] = js[0] if len(js) == 1 else max(js, key=lambda j: children[i].intersection(above[j]).area)
    # (small islands the simplified coast left out: the nearest one, within about 50 km)
    for i in (i for i, o in enumerate(out) if o is None):
        near = [j for j in tree.query_nearest(children[i], max_distance=0.5, all_matches=True).tolist()
                if child_isos[i] == above_isos[j]]
        if near:
            out[i] = min(near, key=lambda j: children[i].distance(above[j]))
    return out


# US counties as people say them. geoBoundaries has the bare name ("Oldham"); OpenStreetMap,
# the Census and road signs say "Oldham County", "Orleans Parish". Alaska's boroughs and
# census areas keep their bare names, and so do the territories' districts. The independent
# cities, which are counties of their own, keep theirs too: where a county shares the name
# (Richmond, Baltimore), the city is the smaller of the two.
US_SUFFIX = {'Louisiana': ' Parish', 'Alaska': '', 'District of Columbia': '', 'Puerto Rico': '',
             'Guam': '', 'American Samoa': '', 'Commonwealth of the Northern Mariana Islands': '',
             'United States Virgin Islands': ''}
US_CITIES = {
    'Virginia': {
        'Alexandria', 'Bristol', 'Buena Vista', 'Charlottesville', 'Chesapeake', 'Colonial Heights',
        'Covington', 'Danville', 'Emporia', 'Fairfax', 'Falls Church', 'Franklin', 'Fredericksburg',
        'Galax', 'Hampton', 'Harrisonburg', 'Hopewell', 'Lexington', 'Lynchburg', 'Manassas',
        'Manassas Park', 'Martinsville', 'Newport News', 'Norfolk', 'Norton', 'Petersburg', 'Poquoson',
        'Portsmouth', 'Radford', 'Richmond', 'Roanoke', 'Salem', 'Staunton', 'Suffolk',
        'Virginia Beach', 'Waynesboro', 'Williamsburg', 'Winchester',
    },
    'Maryland': {'Baltimore'},
    'Missouri': {'St. Louis'},
    'Nevada': {'Carson City'},
}
US_NAMED = ('County', 'Parish', 'Borough', 'Census Area', 'Municipality')


def us_county_names(props, areas):
    """Adds "County" (or "Parish") to US county names, in place: props as land_layers makes them."""
    pairs = {}
    for i, p in enumerate(props):
        if p['iso'] == 'USA':
            pairs.setdefault((p['region'], p['name']), []).append(i)
    for (region, name), ids in pairs.items():
        cities = US_CITIES.get(region, set())
        city = min(ids, key=lambda i: areas[i]) if name in cities else None
        for i in ids:
            if i == city or name.endswith(US_NAMED):
                continue
            props[i]['name'] = name + US_SUFFIX.get(region, ' County')


def bbox_text(geom):
    """A shape's bounding box as "w,s,e,n", rounded outward (the site picks the map tiles to put
    its outline together from: src/worldmap.js). A little extra for the simplified coast."""
    w, s, e, n = geom.bounds

    def down(v):
        return math.floor((v - 0.01) * 100) / 100

    def up(v):
        return math.ceil((v + 0.01) * 100) / 100

    return ','.join(f'{v:g}' for v in (max(down(w), -180), max(down(s), -90), min(up(e), 180), min(up(n), 90)))


def area_km2(g):
    """A shape's rough size in km² (degrees² shrunk by the cosine of its latitude): bigger places
    get their names written first when two don't fit."""
    if g.is_empty:
        return 0
    lat = (g.bounds[1] + g.bounds[3]) / 2
    return round(g.area * 111.32 ** 2 * math.cos(math.radians(lat)))


# Screen pixels per degree of longitude at zoom 8 (MapLibre's world is 512 × 2^zoom pixels wide).
PX_PER_DEGREE_Z8 = 512 * 2 ** 8 / 360


def label_points(props, geoms):
    """A GeoJSON point for each named shape: where its name goes, with its size and the room
    around it (`room`, `east`, `west`: label_spot)."""
    out = []
    for q, g in zip(props, geoms):
        if q['name']:
            point, room = label_spot(g)
            out.append({'type': 'Feature', 'properties': {'name': q['name'], 'area': area_km2(g), **room},
                        'geometry': {'type': 'Point', 'coordinates': point}})
    return out


def label_point(g):
    """Where a shape's name goes: inside its biggest part, as far from the edges as can be
    (so a long, thin or C-shaped county still gets its name inside). [lon, lat]."""
    return label_spot(g)[0]


def label_spot(g):
    """label_point, and the room its name has there, in screen pixels at zoom 8 (half as many at
    zoom 7, twice at 9), whole pixels, rounded down: {room, east, west}. The map moves a name off
    its point, out of a town's way, only as far as it stays inside the shape (src/worldmap.js).

      room   the radius of the biggest circle around the point inside the shape
      east   how far east of the point the shape goes, all across a band as tall as that radius
             (half of it above the point, half below): room for a long name beside the point
      west   the same, to the west

    The circle and band are measured in degrees, which the map stretches north-south, so on the
    map they're a little taller than this: their width is what's counted."""
    parts = list(g.geoms) if hasattr(g, 'geoms') else [g]
    polys = [q for q in parts if q.geom_type == 'Polygon' and not q.is_empty]
    if not polys:
        p = g.representative_point()
        return [round(p.x, 4), round(p.y, 4)], {'room': 0, 'east': 0, 'west': 0}
    big = max(polys, key=lambda q: q.area)
    p = polylabel(big, tolerance=max(big.area ** 0.5 / 100, 1e-4))
    edge = big.boundary
    r = edge.distance(p)
    w, _, e, _ = big.bounds
    # the first edge in a band running east (west) from the point: none closer than the circle
    east = edge.intersection(box(p.x, p.y - r / 2, e + 1, p.y + r / 2))
    west = edge.intersection(box(w - 1, p.y - r / 2, p.x, p.y + r / 2))
    reach = {'room': r, 'east': (east.bounds[0] if not east.is_empty else e) - p.x,
             'west': p.x - (west.bounds[2] if not west.is_empty else w)}
    return [round(p.x, 4), round(p.y, 4)], {k: math.floor(v * PX_PER_DEGREE_Z8) for k, v in reach.items()}


def land_layers(src, bbox=None, shapes=None):
    """{layer: [properties]} in input order, colored: every shape with its country's name (as
    COUNTRY_NAMES puts it) and code, a county with its state's name too, states and counties
    with their bounding box.
    Plus 'region-labels' and 'district-labels': a GeoJSON point for each state's and county's name.
    `shapes`, a dict, gets each layer's simplified shapes, in the same order ({layer: [shape]})."""
    layers = {}
    countries = {}
    above = None  # the states: shapes and codes, to put each county in one
    for layer, cfg in LAND.items():
        t = time.time()
        rows = read_land(src / cfg['file'], cfg['simplify'], bbox)
        geoms = [g for _, g in rows]
        isos = [p['iso'] for p, _ in rows]
        slots = color_slots(geoms) if rows else []
        up = parents(geoms, isos, *above) if layer == 'districts' and rows and above[0] else [None] * len(rows)
        props = []
        for (p, g), c, u in zip(rows, slots, up):
            name = COUNTRY_NAMES.get(p['name'], p['name']) if layer == 'countries' else p['name']
            q = {'name': name, 'color': c}
            if layer == 'districts':
                q['region'] = layers['regions'][u]['name'] if u is not None else ''
            if layer == 'countries':
                countries[p['iso']] = name
            else:
                q['country'] = countries.get(p['iso'], p['iso'])
            q['iso'] = p['iso']
            if layer != 'countries':
                q['bbox'] = bbox_text(g)
            props.append(q)
        if layer == 'regions':
            above = (geoms, isos)
        if layer == 'districts':
            us_county_names(props, [g.area for g in geoms])
        for name, cfg in LABELS.items():
            if cfg['of'] == layer:
                layers[name] = label_points(props, geoms)
        layers[layer] = props
        if shapes is not None:
            shapes[layer] = geoms
        log(f'{layer}: {len(props)} shapes, colored in {time.time() - t:.0f} s')
    return layers


# ------------------------------------------------------------------------------- towns

def polygonal(g):
    """Just the polygons of a shape (make_valid can add stray lines and points), or None."""
    if g is None or g.is_empty:
        return None
    if g.geom_type in ('Polygon', 'MultiPolygon'):
        return g
    parts = [q for q in shapely.get_parts(g) if q.geom_type in ('Polygon', 'MultiPolygon')]
    return shapely.union_all(parts) if parts else None


def read_town_shapes(folder, bbox=None):
    """Every town OpenStreetMap has limits for: Overture Maps' localities on land (fetch.sh),
    as ([{'name', 'en'}], [shape]): its name as it's written there, its English one if that's
    another, and its limits, valid and a little simplified (TOWN_DETAIL). Read a row group at
    a time; with a bbox, only the towns touching it."""
    import pyarrow.compute as pc  # (only the world map's build needs pyarrow)
    import pyarrow.parquet as pq
    rows, parts = [], []
    for path in sorted(Path(folder).glob('*.parquet')):
        f = pq.ParquetFile(path)
        cols = {f.metadata.schema.column(i).path: i for i in range(f.metadata.num_columns)}
        for i in range(f.num_row_groups):
            if bbox and 'bbox.xmin' in cols:
                rg = f.metadata.row_group(i)
                lo = {c: rg.column(cols[c]).statistics for c in ('bbox.xmin', 'bbox.xmax', 'bbox.ymin', 'bbox.ymax')}
                if (lo['bbox.xmin'].min > bbox[2] or lo['bbox.xmax'].max < bbox[0]
                        or lo['bbox.ymin'].min > bbox[3] or lo['bbox.ymax'].max < bbox[1]):
                    continue
            t = f.read_row_group(i, columns=['subtype', 'class', 'names', 'geometry'])
            t = t.filter(pc.and_(pc.equal(t['subtype'], 'locality'), pc.equal(t['class'], 'land')))
            if not len(t):
                continue
            g = shapely.from_wkb(t['geometry'].to_numpy(zero_copy_only=False))
            if bbox:
                keep = shapely.intersects(g, box(*bbox))
                g, t = g[keep], t.filter(keep)
            for n in t['names'].to_pylist():
                name = (n or {}).get('primary') or ''
                en = dict((n or {}).get('common') or []).get('en')
                rows.append({'name': name, 'en': en if en and en != name else None})
            parts.append(shapely.simplify(g, TOWN_DETAIL, preserve_topology=True))
    geoms = np.concatenate(parts) if parts else np.array([], dtype=object)
    bad = ~shapely.is_valid(geoms)
    geoms[bad] = [polygonal(g) for g in shapely.make_valid(geoms[bad])]
    keep = [i for i, g in enumerate(geoms) if g is not None and not g.is_empty]
    return [rows[i] for i in keep], geoms[keep]


def km2_of(geoms):
    """Each shape's rough size in km² (as area_km2, not rounded)."""
    if not len(geoms):
        return np.array([])
    lat = (shapely.bounds(geoms)[:, 1] + shapely.bounds(geoms)[:, 3]) / 2
    return shapely.area(geoms) * 111.32 ** 2 * np.cos(np.radians(lat))


def town_layer(src, districts, district_slots, bbox=None):
    """The towns, ready to tile: GeoJSON feature lines (strings) with each town's name, its English
    name if that's another ('en'), its color slot and bounding box. A town's slot is none of its
    neighbors' and, where five allow, not the county's around it either: it's drawn over that.
    Where two towns' limits overlap (a village inside a bigger place's limits), the map draws the
    smaller one on top (tile: --order-largest-first), so it's a place of its own."""
    t = time.time()
    rows, geoms = read_town_shapes(src / TOWNS['dir'], bbox)
    big = km2_of(geoms) >= TOWN_MIN_KM2
    rows, geoms = [r for r, k in zip(rows, big) if k], geoms[big]
    log(f'towns: {len(rows)} read in {time.time() - t:.0f} s')
    avoid = [set() for _ in geoms]
    if len(districts) and len(geoms):
        i, j = shapely.STRtree(districts).query(geoms, predicate='intersects')
        for a, b in zip(i.tolist(), j.tolist()):
            avoid[a].add(district_slots[b])
    slots = color_slots(geoms, near=TOWN_NEAR, avoid=avoid, repair=False)
    log(f'towns: colored in {time.time() - t:.0f} s')
    shapes = shapely.to_geojson(shapely.transform(geoms, lambda c: np.round(c, 6))) if len(geoms) else []
    for r, g, c, j in zip(rows, geoms, slots, shapes):
        props = {'name': r['name'], **({'en': r['en']} if r['en'] else {}), 'color': c, 'bbox': bbox_text(g)}
        yield '{"type":"Feature","properties":' + json.dumps(props, ensure_ascii=False) + ',"geometry":' + j + '}'


# ----------------------------------------------------------------- places, for search

# GeoNames' kinds of towns to leave out: abandoned, destroyed, historical, religious sites
# and the like (https://www.geonames.org/export/codes.html, class P).
SKIP_TOWNS = {'PPLH', 'PPLQ', 'PPLW', 'PPLCH', 'PPLR', 'PPLF', 'STLMT'}
ALIAS_MIN_POP = 100_000   # short names people use for big cities ("NYC", "LA")


def read_towns(path, bbox=None):
    """GeoNames' towns of 1,000 people or more, from cities1000.txt in the npm package's .tgz
    (fetch.sh): dicts with the name, its plain-letters spelling, the short all-caps names
    of big cities among its other names, kind (feature code), country code, people, [lon, lat],
    and how many other names it has (alts: its names in other languages and spellings, a sign
    of how well known it is: Paris has 107, Berkeley 32, a town of its size 15)."""
    with tarfile.open(path) as tgz:
        member = next(m for m in tgz.getmembers() if m.name.endswith('cities1000.txt'))
        for line in io.TextIOWrapper(tgz.extractfile(member), encoding='utf-8'):
            c = line.rstrip('\n').split('\t')
            if len(c) < 15 or c[7] in SKIP_TOWNS:
                continue
            lon, lat = float(c[5]), float(c[4])
            if bbox and not (bbox[0] <= lon <= bbox[2] and bbox[1] <= lat <= bbox[3]):
                continue
            pop = int(c[14] or 0)
            others = {a for a in c[3].split(',') if a}
            alias = sorted({a for a in others if 2 <= len(a) <= 5 and a.isascii() and a.isupper() and a.isalpha()}) \
                if pop >= ALIAS_MIN_POP else []
            yield {'id': int(c[0]), 'name': c[1], 'ascii': c[2], 'alias': alias, 'fc': c[7], 'cc': c[8].lower(),
                   'pop': pop, 'alts': len(others), 'll': [round(lon, 4), round(lat, 4)]}


def locate(points, geoms, near=0.1):
    """For each point, the index of the shape it's in, else of the nearest one within `near`
    degrees (a town on a coast the simplified shapes cut off), else None."""
    out = [None] * len(points)
    if not points or not geoms:
        return out
    tree = shapely.STRtree(geoms)
    for i, j in zip(*(a.tolist() for a in tree.query(points, predicate='intersects'))):
        if out[i] is None:
            out[i] = j
    missing = [i for i, o in enumerate(out) if o is None]
    if missing:
        found, nearest = tree.query_nearest([points[i] for i in missing], max_distance=near)
        for i, j in zip(found.tolist(), nearest.tolist()):
            if out[missing[i]] is None:
                out[missing[i]] = j
    return out


def place_bbox(g):
    """[w, s, e, n] around a place's main parts: those at least a tenth the size of the biggest
    (the US mainland, without the Aleutians that run it across the date line)."""
    parts = [q for q in (g.geoms if hasattr(g, 'geoms') else [g]) if not q.is_empty]
    if not parts:
        return None
    big = max(q.area for q in parts)
    w, s, e, n = shapely.GeometryCollection([q for q in parts if q.area >= big / 10]).bounds
    return [round(w, 3), round(s, 3), round(e, 3), round(n, 3)]


def places(layers, shapes, towns=()):
    """What search finds without asking anyone: {'countries', 'regions', 'districts', 'towns'},
    each a list of dicts with a name, the point it goes on (ll: [lon, lat]), and the places it's in.
    Countries, states and counties also have a bounding box, size (km²) and people (pop: the
    sum of their towns', parts of cities left out); towns their people, kind and country code,
    with the state and county they're in by the map's own shapes."""
    out = {'version': 1}
    towns = list(towns)
    points = [shapely.Point(t['ll']) for t in towns]
    where = {layer: locate(points, shapes[layer]) for layer in ('districts', 'regions', 'countries')}
    # people in each shape: its towns' (GeoNames' parts of cities, PPLX, are in their city's count already)
    pop = {layer: [0] * len(shapes[layer]) for layer in where}
    for i, t in enumerate(towns):
        if t['fc'] == 'PPLX':
            continue
        for layer, found in where.items():
            if found[i] is not None:
                pop[layer][found[i]] += t['pop']
    out['countries'] = [{'name': p['name'], 'iso': p['iso'], 'll': label_point(g), 'bbox': place_bbox(g), 'km2': area_km2(g),
                         'pop': n}
                        for p, g, n in zip(layers['countries'], shapes['countries'], pop['countries']) if p['name']]
    for layer, labels in (('regions', 'region-labels'), ('districts', 'district-labels')):
        names = iter(layers[labels])  # (one per named shape, in the same order)
        rows = []
        for p, g, n in zip(layers[layer], shapes[layer], pop[layer]):
            if not p['name']:
                continue
            label = next(names)
            row = {'name': p['name']}
            if layer == 'districts':
                row['region'] = p['region']
            row.update({'country': p['country'], 'll': label['geometry']['coordinates'], 'bbox': place_bbox(g),
                        'km2': label['properties']['area'], 'pop': n})
            rows.append(row)
        out[layer] = rows
    for t, d, r, c in zip(towns, where['districts'], where['regions'], where['countries']):
        # a county knows its state and country, so the three always agree
        if d is not None:
            p = layers['districts'][d]
            t.update(district=p['name'], region=p['region'], country=p['country'])
        elif r is not None:
            p = layers['regions'][r]
            t.update(region=p['name'], country=p['country'])
        elif c is not None:
            t['country'] = layers['countries'][c]['name']
        if t['ascii'] == t['name']:
            del t['ascii']
        if not t['alias']:
            del t['alias']
    out['towns'] = towns
    log(f'places: {len(out["countries"])} countries, {len(out["regions"])} states, '
        f'{len(out["districts"])} counties, {len(towns)} towns')
    return out


def write_lines(path, features):
    """A GeoJSON lines file for tippecanoe: each feature a dict, or a line already written."""
    with open(path, 'w', encoding='utf-8') as out:
        for f in features:
            out.write((f if isinstance(f, str) else json.dumps(f, separators=(',', ':'))) + '\n')
    return path


def write_land(src, layers, work, bbox=None):
    """{layer: GeoJSON lines file} for tippecanoe: each input shape (full detail) with its new properties."""
    files = {}
    for layer, cfg in LAND.items():
        props = iter(layers[layer])
        features = ({'type': 'Feature', 'properties': next(props), 'geometry': f['geometry']}
                    for f in read_features(src / cfg['file'])
                    if not (g := shape(f['geometry'])).is_empty and in_bbox(g, bbox))
        files[layer] = write_lines(work / f'{layer}.geojsonl', features)
    for name in LABELS:
        if layers.get(name):
            files[name] = write_lines(work / f'{name}.geojsonl', layers[name])
    return files


def sea_features(seas_path, ocean_path, bbox=None):
    """The named seas, trimmed to the ocean (so they never cover land)."""
    ocean = shapely.union_all([shape(f['geometry']) for f in read_features(ocean_path)])
    shapely.prepare(ocean)
    names, geoms = [], []
    for f in read_features(seas_path):
        g = shape(f['geometry'])
        if not in_bbox(g, bbox):
            continue
        g = shapely.make_valid(g).intersection(ocean)
        if g.is_empty:
            continue
        names.append(f['properties']['name'])
        geoms.append(g)
    slots = color_slots(geoms)
    return [{'type': 'Feature', 'properties': {'name': n, 'color': c}, 'geometry': mapping(g)}
            for n, g, c in zip(names, geoms, slots)]


def tile(layers, out, name='WNIT world map', bbox=None):
    """Cut the shapes into one PMTiles file: {layer: (GeoJSON lines file, minzoom, maxzoom)}.
    Shared borders are simplified once, so neighbors still meet without gaps or slivers at
    every zoom. With a bbox, only the tiles in it (a small file for tests).

    One tippecanoe run per layer, then tile-join: tippecanoe 2.49 drops some big shapes
    (Texas, most of Europe) when features in one run carry their own zoom ranges."""
    for tool in ('tippecanoe', 'tile-join'):
        if not shutil.which(tool):
            sys.exit(f'{tool} is missing: apt install tippecanoe (or brew install tippecanoe)')
    out.parent.mkdir(parents=True, exist_ok=True)
    parts = []
    for layer, (path, minzoom, maxzoom) in layers.items():
        part = path.with_suffix('.pmtiles')
        cmd = ['tippecanoe', '-o', str(part), '--force', '-Q', '-l', layer, f'-Z{minzoom}', f'-z{maxzoom}',
               *(['-r1'] if layer.endswith('-labels') else ['--detect-shared-borders', '--no-tiny-polygon-reduction']),
               *(['--order-largest-first'] if layer == 'towns' else []),   # (a town inside another on top of it)
               '--read-parallel', str(path)]   # (-r1: keep every name point at every zoom; the map sorts out overlaps)
        if bbox:
            cmd[1:1] = ['--clip-bounding-box', ','.join(map(str, bbox))]
        run = subprocess.run(cmd, capture_output=True, text=True)
        if bbox and 'Did not read any valid geometries' in run.stderr:
            log(f'{layer}: none in the box')  # (a small test box can miss every name point of a layer)
            continue
        # (its warnings, such as a tile too big to keep every shape in, without the progress lines)
        for line in run.stderr.replace('\r', '\n').splitlines():
            if line.strip() and not line.lstrip().startswith('Merging') and 'bytes of geometry' not in line:
                log(f'{layer}: {line.strip()}')
        run.check_returncode()
        parts.append(part)
    join = subprocess.run(['tile-join', '-o', str(out), '--force', '--quiet', '--no-tile-size-limit',
                           '-n', name, '-A', ATTRIBUTION, *map(str, parts)], capture_output=True, text=True)
    # (layers ending at different zooms is the point, not a problem)
    for line in join.stderr.splitlines():
        if not line.startswith('Warning: mismatched maxzooms'):
            log(line)
    join.check_returncode()
    log(f'{out}: {out.stat().st_size / 1e6:.1f} MB')


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--src', default=str(HERE / 'in'), help='where fetch.sh put the inputs')
    ap.add_argument('--seas', default=str(ROOT / 'data/seas.json'))
    ap.add_argument('--out', default=str(HERE / 'out/world.pmtiles'))
    ap.add_argument('--bbox', help='w,s,e,n: only shapes touching this box (a small file for tests)')
    ap.add_argument('--places', help='also write the places search finds here (JSON)')
    ap.add_argument('--places-only', action='store_true', help='just the places: no map tiles')
    a = ap.parse_args(argv)
    src = Path(a.src)
    bbox = tuple(float(v) for v in a.bbox.split(',')) if a.bbox else None
    shapes = {}
    layers = land_layers(src, bbox, shapes)
    if a.places:
        towns = read_towns(src / 'cities1000.tgz', bbox) if (src / 'cities1000.tgz').exists() else ()
        out = Path(a.places)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(places(layers, shapes, towns), ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        log(f'{out}: {out.stat().st_size / 1e6:.1f} MB')
    if a.places_only:
        return
    work = Path(a.out).with_suffix('.work')
    work.mkdir(parents=True, exist_ok=True)

    files = write_land(src, layers, work, bbox)
    if (src / TOWNS['dir']).is_dir():
        slots = [p['color'] for p in layers['districts']]
        files['towns'] = write_lines(work / 'towns.geojsonl', town_layer(src, shapes['districts'], slots, bbox))
    else:
        log(f'towns: no {src / TOWNS["dir"]} (fetch.sh), so none')
    seas = sea_features(Path(a.seas), src / 'ocean.geojson', bbox)
    log(f'seas: {len(seas)} shapes')
    files['seas'] = write_lines(work / 'seas.geojsonl', seas)
    zooms = {**LAND, 'towns': TOWNS, 'seas': SEAS, **LABELS}
    tile({layer: (path, zooms[layer]['minzoom'], zooms[layer]['maxzoom']) for layer, path in files.items()},
         Path(a.out), bbox=bbox)
    shutil.rmtree(work)


if __name__ == '__main__':
    main()
