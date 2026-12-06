"""The world map's build (scripts/worldmap/build.py): names, colors, which state a county is in,
seas trimmed to the coast, and, where tippecanoe is installed, the finished file.

  python3 -m unittest discover -s tests -p 'test_*.py'      (needs shapely + numpy)
"""
import importlib.util
import io
import json
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

import shapely
from shapely.geometry import Polygon, box, mapping, shape

try:  # (only the world map's towns need it: scripts/worldmap/requirements.txt)
    import pyarrow as pa
    import pyarrow.parquet as pq
except ImportError:
    pa = None

ROOT = Path(__file__).resolve().parents[1]
# (scripts/hoodmap/ has a build.py too: load this one under its own name)
_spec = importlib.util.spec_from_file_location('worldmap_build', ROOT / 'scripts/worldmap/build.py')
world = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(world)


def feature(props, geom):
    return json.loads(json.dumps({'type': 'Feature', 'properties': props, 'geometry': mapping(geom)}))


def write_one_per_line(path, features):
    """GeoJSON the way geoBoundaries writes it: one feature per line."""
    lines = ',\n'.join(json.dumps(f) for f in features)
    path.write_text('{"type": "FeatureCollection", "features": [\n' + lines + '\n]}\n', encoding='utf-8')


def grid(n=3, size=1.0):
    return [box(x * size, y * size, (x + 1) * size, (y + 1) * size) for y in range(n) for x in range(n)]


class Names(unittest.TestCase):
    def test_garbled_names_are_put_back(self):
        self.assertEqual(world.fix_text('RegiÃ³n de Atacama'), 'Región de Atacama')
        self.assertEqual(world.fix_text('Nuevo LeÃ³n'), 'Nuevo León')

    def test_good_names_stay(self):
        for name in ['Texas', 'Zürich', 'Neuchâtel', 'Москва', 'Lâm Đồng', 'Naâma', '']:
            self.assertEqual(world.fix_text(name), name)

    def test_country_names_as_people_say_them(self):
        # geoBoundaries' index style and short forms ("Korea, North", "Solomon Is"), turned around
        self.assertEqual(world.COUNTRY_NAMES['Congo, Dem Rep of the'], 'Democratic Republic of the Congo')
        self.assertEqual(world.COUNTRY_NAMES['Bahamas, The'], 'The Bahamas')
        for old, new in world.COUNTRY_NAMES.items():
            self.assertNotRegex(new, r',|\(| Is\.?$| Rep\b|^St ', old)
            self.assertNotIn(new, world.COUNTRY_NAMES, 'once is enough')
        for name in ['United States', 'Mexico', 'Trinidad & Tobago']:
            self.assertNotIn(name, world.COUNTRY_NAMES, 'as it is (src/search.js looks for "United States")')


class ReadFeatures(unittest.TestCase):
    def test_one_per_line_and_whole_file_read_the_same(self):
        feats = [feature({'shapeName': f'S{i}'}, g) for i, g in enumerate(grid(2))]
        with tempfile.TemporaryDirectory() as tmp:
            lines, whole = Path(tmp) / 'lines.geojson', Path(tmp) / 'whole.geojson'
            write_one_per_line(lines, feats)
            whole.write_text(json.dumps({'type': 'FeatureCollection', 'features': feats}), encoding='utf-8')
            self.assertEqual(list(world.read_features(lines)), feats)
            self.assertEqual(list(world.read_features(whole)), feats)


class Colors(unittest.TestCase):
    def test_neighbors_never_share_a_color(self):
        shapes = grid(4)
        slots = world.color_slots(shapes)
        for i, a in enumerate(shapes):
            for j, b in enumerate(shapes):
                if i < j and a.distance(b) <= 0.002:  # corners touching count too
                    self.assertNotEqual(slots[i], slots[j], (i, j))
        self.assertLessEqual(max(slots), world.COLORS - 1, 'five colors are enough for a grid')

    def test_the_repair_keeps_neighbors_apart(self):
        # counties in a grid meet eight at a corner: greedy coloring alone runs out of slots
        shapes = grid(12)
        slots = world.color_slots(shapes)
        for i, a in enumerate(shapes):
            for j, b in enumerate(shapes):
                if i < j and a.distance(b) <= 0.002:
                    self.assertNotEqual(slots[i], slots[j], (i, j))
        self.assertLess(max(slots), world.COLORS, 'no gray')

        # a shape boxed in by all five slots, where one neighbor can move to another
        ring = [box(0, 0, 1, 1), box(1, 0, 2, 1), box(2, 0, 3, 1), box(0, 1, 1, 2), box(2, 1, 3, 2), box(0, 2, 3, 3)]
        middle = box(1, 1, 2, 2)
        slot = [0, 1, 2, 3, 4, 0, 5]
        neighbors = [set() for _ in range(7)]
        geoms = ring + [middle]
        for i, a in enumerate(geoms):
            for j, b in enumerate(geoms):
                if i != j and a.distance(b) <= 0.002:
                    neighbors[i].add(j)
        self.assertTrue(world.kempe_swap(6, slot, neighbors, 5))
        self.assertLess(slot[6], 5)
        for i in range(7):
            for j in neighbors[i]:
                self.assertNotEqual(slot[i], slot[j], (i, j))

    def test_avoid_a_slot_where_five_allow(self):
        # a town over its county (slot 0 there): it takes another, unless only 0 is left
        two = [box(0, 0, 1, 1), box(1, 0, 2, 1)]
        self.assertNotIn(0, world.color_slots(two, avoid=[{0}, {0}]))
        slots = world.color_slots(two, avoid=[{0, 1, 2, 3, 4}, set()])
        self.assertNotEqual(slots[0], slots[1], "a neighbor's slot is never taken, avoided or not")
        self.assertEqual(world.color_slots([], avoid=[]), [])

    def test_without_repair_the_least_shared_slot(self):
        # a big town touching six villages that already use every slot: it takes the slot fewest have
        villages = [box(x, 0, x + 1, 1) for x in range(6)]
        big = box(0, 1, 6, 2)
        slots = world.color_slots([big, *villages], colors=5, repair=False)
        self.assertLess(slots[0], 5, 'never gray')
        self.assertEqual(sorted(slots[1:]).count(slots[0]) <= 2, True)
        for a, b in zip(slots[1:], slots[2:]):
            self.assertNotEqual(a, b, 'the villages in a row still differ')

    def test_far_apart_shapes_can_share(self):
        self.assertEqual(world.color_slots([box(0, 0, 1, 1), box(10, 10, 11, 11)]), [0, 0])


class Land(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.src = Path(self.tmp.name)
        write_one_per_line(self.src / 'adm0.geojson', [
            feature({'shapeName': 'Westland', 'shapeGroup': 'WST'}, box(0, 0, 2, 2)),
            feature({'shapeName': 'Eastland', 'shapeGroup': 'EST'}, box(2, 0, 4, 2)),
            feature({'shapeName': 'Farland', 'shapeGroup': 'FAR'}, box(50, 50, 51, 51)),
            # as geoBoundaries has it: index style
            feature({'shapeName': 'Korea, North', 'shapeGroup': 'PRK'}, box(60, 40, 61, 41)),
        ])
        write_one_per_line(self.src / 'adm1.geojson', [
            feature({'shapeName': 'North', 'shapeGroup': 'WST'}, box(0, 1, 2, 2)),
            feature({'shapeName': 'SÃ£o Sul', 'shapeGroup': 'WST'}, box(0, 0, 2, 1)),
            feature({'shapeName': 'East', 'shapeGroup': 'EST'}, box(2, 0, 4, 2)),
            feature({'shapeName': 'Orphan', 'shapeGroup': 'ZZZ'}, box(5, 5, 6, 6)),
            feature({'shapeName': 'Ryanggang', 'shapeGroup': 'PRK'}, box(60, 40, 61, 41)),
        ])
        write_one_per_line(self.src / 'adm2.geojson', [
            feature({'shapeName': 'Upper', 'shapeGroup': 'WST'}, box(0, 1, 1, 2)),
            # mostly in North, a sliver over the line into São Sul
            feature({'shapeName': 'Mostly North', 'shapeGroup': 'WST'}, box(1, 0.9, 2, 2)),
            # on the border with Eastland: Eastland's state, not Westland's
            feature({'shapeName': 'Borderland', 'shapeGroup': 'EST'}, box(1.9, 0, 3, 2)),
            # an island off the simplified coast
            feature({'shapeName': 'Isle', 'shapeGroup': 'EST'}, box(4.1, 0.5, 4.2, 0.6)),
            feature({'shapeName': 'Hyesan', 'shapeGroup': 'PRK'}, box(60, 40, 61, 41)),
        ])

    def tearDown(self):
        self.tmp.cleanup()

    def test_properties(self):
        layers = world.land_layers(self.src)
        self.assertEqual([p['name'] for p in layers['countries']], ['Westland', 'Eastland', 'Farland', 'North Korea'])
        self.assertEqual(set(layers['countries'][0]), {'name', 'color', 'iso'})
        regions = {p['name']: p for p in layers['regions']}
        self.assertEqual(set(layers['regions'][0]), {'name', 'color', 'country', 'iso', 'bbox'})
        self.assertEqual(regions['North']['bbox'], '-0.01,0.99,2.01,2.01', 'a little bigger, for the site to pick tiles by')
        self.assertEqual(regions['North']['country'], 'Westland')
        self.assertEqual(regions['São Sul']['country'], 'Westland', 'name fixed')
        self.assertEqual(regions['Orphan']['country'], 'ZZZ', 'no such country: its code')
        self.assertNotEqual(regions['North']['color'], regions['São Sul']['color'])
        self.assertNotEqual(regions['North']['color'], regions['East']['color'])
        districts = {p['name']: p for p in layers['districts']}
        self.assertEqual(set(districts['Upper']), {'name', 'color', 'region', 'country', 'iso', 'bbox'})
        self.assertEqual(districts['Upper']['region'], 'North')
        self.assertEqual(districts['Mostly North']['region'], 'North', 'the state it overlaps most')
        self.assertEqual((districts['Borderland']['region'], districts['Borderland']['country']), ('East', 'Eastland'), 'in its own country')
        self.assertEqual(districts['Isle']['region'], 'East', 'the nearest state')
        # a point for each county's name, inside it, with the county's size (bigger ones are named first)
        labels = {f['properties']['name']: f['geometry']['coordinates'] for f in layers['district-labels']}
        self.assertEqual(set(labels), set(districts))
        self.assertEqual(set(layers['district-labels'][0]['properties']), {'name', 'area', 'room', 'east', 'west'})
        self.assertEqual(labels['Upper'], [0.5, 1.5], 'the middle of a square')
        room = {f['properties']['name']: f['properties'] for f in layers['district-labels']}
        self.assertEqual([room['Upper'][k] for k in ('room', 'east', 'west')], [182, 182, 182],
                         'half a degree to every edge: 182 pixels at zoom 8')
        self.assertLess(room['Isle']['room'], 20, 'a small island: little room')
        self.assertTrue(box(4.1, 0.5, 4.2, 0.6).contains(shapely.Point(labels['Isle'])))
        # and one for each state's
        states = {f['properties']['name']: f['properties']['area'] for f in layers['region-labels']}
        self.assertEqual(set(states), set(regions))
        self.assertGreater(states['North'], states['Orphan'])

    def test_country_names_on_every_shape(self):
        layers = world.land_layers(self.src)
        country = layers['countries'][-1]
        self.assertEqual((country['name'], country['iso']), ('North Korea', 'PRK'), 'not "Korea, North"')
        state = next(p for p in layers['regions'] if p['name'] == 'Ryanggang')
        county = next(p for p in layers['districts'] if p['name'] == 'Hyesan')
        self.assertEqual(state['country'], 'North Korea')
        self.assertEqual((county['region'], county['country']), ('Ryanggang', 'North Korea'))

    def test_area_km2(self):
        self.assertEqual(world.area_km2(box(0, 0, 1, 1)), 12392, 'a square degree at the equator')
        self.assertAlmostEqual(world.area_km2(box(0, 59.5, 1, 60.5)), 12392 / 2, delta=5, msg='half that at 60°')
        self.assertEqual(world.area_km2(shapely.Polygon()), 0)

    def test_label_point_is_inside_odd_shapes(self):
        # a C shape: its middle is outside it
        c = box(0, 0, 3, 3).difference(box(1, 1, 3, 2))
        self.assertFalse(c.contains(c.centroid))
        self.assertTrue(c.contains(shapely.Point(world.label_point(c))))
        # several parts: in the biggest
        two = shapely.MultiPolygon([box(0, 0, 1, 1), box(5, 5, 9, 9)])
        self.assertTrue(box(5, 5, 9, 9).contains(shapely.Point(world.label_point(two))))

    def test_label_room(self):
        px = 512 * 2 ** 8 / 360  # pixels per degree at zoom 8
        # a long, thin shape: little room around the point, a long way to either end
        point, room = world.label_spot(box(0, 0, 4, 0.5))
        self.assertAlmostEqual(point[1], 0.25, places=2)
        self.assertAlmostEqual(room['room'], 0.25 * px, delta=1)
        self.assertAlmostEqual(room['east'] + room['west'], 4 * px, delta=2)
        self.assertAlmostEqual(room['east'], (4 - point[0]) * px, delta=1)
        # a lake in the middle counts as an edge
        whole = world.label_spot(box(0, 0, 3, 3))[1]['room']
        self.assertAlmostEqual(whole, 1.5 * px, delta=1)
        self.assertLess(world.label_spot(box(0, 0, 3, 3).difference(box(1, 1, 2, 2)))[1]['room'], whole / 2)
        # beside the point, the first edge anywhere in the band counts: a notch cut into the
        # east half, just above the point, stops it there; one well above the band doesn't
        notched = box(0, 0, 6, 2).difference(box(4, 1.05, 4.5, 2))
        point, room = world.label_spot(notched)
        self.assertLess(point[0], 4, 'the point west of the notch')
        self.assertAlmostEqual(room['east'], (4 - point[0]) * px, delta=1)
        self.assertAlmostEqual(room['west'], point[0] * px, delta=1)
        far = box(0, 0, 6, 2).difference(box(4, 1.9, 4.5, 2))
        point, room = world.label_spot(far)
        self.assertAlmostEqual(room['east'], (6 - point[0]) * px, delta=1, msg='above the band: in the clear')
        self.assertEqual(world.label_spot(shapely.LineString([(0, 0), (1, 1)]))[1], {'room': 0, 'east': 0, 'west': 0},
                         'no area: no room')

    def test_bbox_keeps_only_shapes_touching_it(self):
        layers = world.land_layers(self.src, bbox=(-1, -1, 3, 3))
        self.assertEqual([p['name'] for p in layers['countries']], ['Westland', 'Eastland'])
        with tempfile.TemporaryDirectory() as work:
            files = world.write_land(self.src, layers, Path(work), bbox=(-1, -1, 3, 3))
            rows = [json.loads(line) for line in files['countries'].read_text().splitlines()]
        self.assertEqual([r['properties'] for r in rows], layers['countries'])
        self.assertEqual(shape(rows[0]['geometry']), box(0, 0, 2, 2), 'full detail: tippecanoe simplifies per zoom')


def geonames_line(gid, name, lon, lat, fc='PPL', cc='WS', pop=5000, ascii_name=None, other=''):
    """A line of GeoNames' cities1000.txt (19 columns, tab-separated)."""
    cols = [gid, name, ascii_name or name, other, lat, lon, 'P', fc, cc, '', '', '', '', '', pop, '', '10', 'UTC', '2020-01-01']
    return '\t'.join(str(c) for c in cols)


class Places(Land):
    """What search finds without asking anyone (build.places): the map's own shapes, and towns."""

    def towns_tgz(self, lines):
        path = self.src / 'cities1000.tgz'
        data = ('\n'.join(lines) + '\n').encode()
        with tarfile.open(path, 'w:gz') as tgz:
            info = tarfile.TarInfo('package/cities1000.txt')
            info.size = len(data)
            tgz.addfile(info, io.BytesIO(data))
        return path

    def test_read_towns(self):
        path = self.towns_tgz([
            geonames_line(1, 'Big Town', 0.5, 1.5, fc='PPLA', pop=2_000_000, other='BT,Bigtown,GRANDE VILLE,Біґ'),
            geonames_line(2, 'Småby', 0.5, 0.5, ascii_name='Smaby', other='SM'),
            geonames_line(3, 'Old Fort', 1.5, 1.5, fc='PPLH'),
            geonames_line(4, 'Far Town', 50.5, 50.5, cc='FA'),
            'a broken line',
        ])
        towns = list(world.read_towns(path))
        self.assertEqual([t['name'] for t in towns], ['Big Town', 'Småby', 'Far Town'], 'not historical places, not broken lines')
        self.assertEqual(towns[0], {'id': 1, 'name': 'Big Town', 'ascii': 'Big Town', 'alias': ['BT'], 'fc': 'PPLA', 'cc': 'ws',
                                    'pop': 2_000_000, 'alts': 4, 'll': [0.5, 1.5]})
        self.assertEqual(towns[2]['alts'], 0)
        self.assertEqual(towns[1]['alias'], [], 'short names only for big cities')
        self.assertEqual(towns[1]['ascii'], 'Smaby')
        self.assertEqual([t['name'] for t in world.read_towns(path, bbox=(-1, -1, 3, 3))], ['Big Town', 'Småby'])

    def test_locate_inside_or_nearest(self):
        geoms = [box(0, 0, 1, 1), box(2, 0, 3, 1)]
        points = [shapely.Point(0.5, 0.5), shapely.Point(2.5, 0.5), shapely.Point(1.05, 0.5), shapely.Point(1.5, 0.5)]
        self.assertEqual(world.locate(points, geoms), [0, 1, 0, None], 'just off a coast: the nearest; out at sea: none')
        self.assertEqual(world.locate([], geoms), [])
        self.assertEqual(world.locate(points[:1], []), [None])

    def test_place_bbox_leaves_out_specks(self):
        us = shapely.MultiPolygon([box(-125, 25, -67, 49), box(-160, 19, -155, 22), box(172, 52, 173, 53)])
        self.assertEqual(world.place_bbox(us), [-125.0, 25.0, -67.0, 49.0], 'the mainland, not islands across the date line')
        two = shapely.MultiPolygon([box(0, 0, 10, 10), box(20, 0, 24, 4)])
        self.assertEqual(world.place_bbox(two), [0.0, 0.0, 24.0, 10.0], 'a part a tenth the size or more counts')
        self.assertIsNone(world.place_bbox(shapely.Polygon()))

    def test_places(self):
        shapes = {}
        layers = world.land_layers(self.src, shapes=shapes)
        self.assertEqual(set(shapes), {'countries', 'regions', 'districts'})
        self.assertEqual(len(shapes['districts']), len(layers['districts']))
        path = self.towns_tgz([
            geonames_line(1, 'Upton', 0.5, 1.5),                       # in Upper, North, Westland
            geonames_line(2, 'Shore', 4.05, 1.0, cc='ES'),             # just off Eastland's coast
            geonames_line(3, 'Nowhere', 30, 30, cc='XX'),              # at sea
            geonames_line(4, 'Méze', 0.5, 0.5, ascii_name='Meze'),     # São Sul, in no county
            geonames_line(5, 'Hyesan', 60.5, 40.5, cc='KP'),           # in Hyesan, Ryanggang, North Korea
            geonames_line(6, 'Upton Heights', 0.6, 1.6, fc='PPLX', pop=900),   # a part of Upton
        ])
        out = world.places(layers, shapes, world.read_towns(path))
        self.assertEqual(out['version'], 1)
        self.assertEqual([c['name'] for c in out['countries']], ['Westland', 'Eastland', 'Farland', 'North Korea'])
        west = out['countries'][0]
        self.assertEqual(west['bbox'], [0.0, 0.0, 2.0, 2.0])
        self.assertTrue(box(0, 0, 2, 2).contains(shapely.Point(west['ll'])))
        self.assertAlmostEqual(west['km2'], 4 * 12392, delta=200)
        self.assertEqual([r['name'] for r in out['regions']], ['North', 'São Sul', 'East', 'Orphan', 'Ryanggang'])
        self.assertEqual(out['regions'][-1]['country'], 'North Korea')
        self.assertEqual(out['regions'][0]['country'], 'Westland')
        upper = next(d for d in out['districts'] if d['name'] == 'Upper')
        self.assertEqual((upper['region'], upper['country']), ('North', 'Westland'))
        self.assertEqual(set(upper), {'name', 'region', 'country', 'll', 'bbox', 'km2', 'pop'})
        towns = {t['name']: t for t in out['towns']}
        self.assertEqual(towns['Upton'], {'id': 1, 'name': 'Upton', 'fc': 'PPL', 'cc': 'ws', 'pop': 5000, 'alts': 0, 'll': [0.5, 1.5],
                                          'district': 'Upper', 'region': 'North', 'country': 'Westland'})
        # people in each place: its towns', not counting parts of cities twice
        self.assertEqual(west['pop'], 10_000)
        self.assertEqual((out['regions'][0]['pop'], out['regions'][1]['pop']), (5000, 5000))
        self.assertEqual(upper['pop'], 5000)
        self.assertEqual(out['countries'][2]['pop'], 0, 'Farland: no towns')
        self.assertEqual((towns['Shore'].get('region'), towns['Shore'].get('country')), ('East', 'Eastland'))
        self.assertNotIn('region', towns['Nowhere'])
        self.assertNotIn('country', towns['Nowhere'])
        self.assertEqual((towns['Méze']['ascii'], towns['Méze']['region']), ('Meze', 'São Sul'))
        # (search's "where" for it: "Ryanggang, North Korea")
        self.assertEqual((towns['Hyesan']['region'], towns['Hyesan']['country']), ('Ryanggang', 'North Korea'))
        hyesan = next(d for d in out['districts'] if d['name'] == 'Hyesan')
        self.assertEqual(hyesan['country'], 'North Korea')
        json.dumps(out)  # (all plain data)


class UsCounties(unittest.TestCase):
    def names(self, rows):
        props = [{'name': n, 'region': r, 'iso': 'USA'} for n, r, _ in rows]
        world.us_county_names(props, [a for _, _, a in rows])
        return [p['name'] for p in props]

    def test_county_parish_and_the_rest(self):
        self.assertEqual(self.names([
            ('Oldham', 'Texas', 1), ('Orleans', 'Louisiana', 1), ('Juneau', 'Alaska', 1),
            ('James City', 'Virginia', 1), ('District of Columbia', 'District of Columbia', 1),
            ('San Juan', 'Puerto Rico', 1), ('Dona Ana County', 'New Mexico', 1),
        ]), ['Oldham County', 'Orleans Parish', 'Juneau', 'James City County', 'District of Columbia', 'San Juan', 'Dona Ana County'])

    def test_independent_cities(self):
        self.assertEqual(self.names([
            ('Richmond', 'Virginia', 0.02), ('Richmond', 'Virginia', 0.5), ('Norfolk', 'Virginia', 0.1),
            ('Baltimore', 'Maryland', 0.6), ('Baltimore', 'Maryland', 0.02), ('Richmond', 'Georgia', 0.1),
        ]), ['Richmond', 'Richmond County', 'Norfolk', 'Baltimore County', 'Baltimore', 'Richmond County'])

    def test_other_countries_as_they_are(self):
        props = [{'name': 'Eure-et-Loir', 'region': 'Centre-Val de Loire', 'iso': 'FRA'}]
        world.us_county_names(props, [1])
        self.assertEqual(props[0]['name'], 'Eure-et-Loir')


class Seas(unittest.TestCase):
    def test_trimmed_to_the_ocean(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            (tmp / 'seas.json').write_text(json.dumps({'type': 'FeatureCollection', 'features': [
                feature({'name': 'Half Sea'}, box(0, 0, 2, 1)),        # half over land
                feature({'name': 'Next Sea'}, box(2, 0, 3, 1)),
                feature({'name': 'Dry Sea'}, box(-5, -5, -4, -4)),     # no ocean there
            ]}))
            (tmp / 'ocean.json').write_text(json.dumps({'type': 'FeatureCollection', 'features': [
                feature({}, box(1, -1, 4, 2)),
            ]}))
            seas = world.sea_features(tmp / 'seas.json', tmp / 'ocean.json')
        self.assertEqual([s['properties']['name'] for s in seas], ['Half Sea', 'Next Sea'])
        self.assertAlmostEqual(shape(seas[0]['geometry']).area, 1.0)
        self.assertNotEqual(seas[0]['properties']['color'], seas[1]['properties']['color'])


def write_towns(path, rows):
    """A file shaped like Overture Maps' division_area (the columns build.py reads, plus bbox):
    rows of (subtype, class, primary name, {language: name}, shape)."""
    g = [r[4] for r in rows]
    b = shapely.bounds(g) if rows else []
    table = pa.table({
        'subtype': pa.array([r[0] for r in rows], pa.string()),
        'class': pa.array([r[1] for r in rows], pa.string()),
        'names': pa.array([{'primary': r[2], 'common': list(r[3].items()) or None} for r in rows],
                          pa.struct([('primary', pa.string()), ('common', pa.map_(pa.string(), pa.string()))])),
        'geometry': pa.array([shapely.to_wkb(x) for x in g], pa.binary()),
        'bbox': pa.array([{'xmin': v[0], 'xmax': v[2], 'ymin': v[1], 'ymax': v[3]} for v in b],
                         pa.struct([('xmin', pa.float64()), ('xmax', pa.float64()), ('ymin', pa.float64()), ('ymax', pa.float64())])),
    })
    path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(table, path, row_group_size=2)


@unittest.skipUnless(pa, 'needs pyarrow')
class Towns(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.src = Path(self.tmp.name)
        bowtie = Polygon([(-97.70, 30.40), (-97.60, 30.50), (-97.60, 30.40), (-97.70, 30.50)])
        write_towns(self.src / 'overture/part-0.parquet', [
            ('locality', 'land', 'Leander', {'en': 'Leander'}, box(-97.95, 30.53, -97.80, 30.62)),
            ('locality', 'land', 'Cedar Park', {}, box(-97.90, 30.46, -97.75, 30.53)),
            ('locality', 'maritime', 'Leander', {}, box(-97.95, 30.53, -97.80, 30.62)),
            ('county', 'land', 'Williamson County', {}, box(-98.1, 30.4, -97.2, 30.9)),
            ('locality', 'land', 'Tiny', {}, box(-97.5, 30.7, -97.4999, 30.7001)),
            ('locality', 'land', 'Twisted', {}, bowtie),
            ('locality', 'land', 'Москва', {'en': 'Moscow', 'de': 'Moskau'}, box(37.3, 55.5, 37.9, 56.0)),
        ])

    def tearDown(self):
        self.tmp.cleanup()

    def test_read_town_shapes(self):
        rows, geoms = world.read_town_shapes(self.src / 'overture')
        self.assertEqual([r['name'] for r in rows], ['Leander', 'Cedar Park', 'Tiny', 'Twisted', 'Москва'],
                         'localities on land only')
        self.assertEqual([r['en'] for r in rows], [None, None, None, None, 'Moscow'], 'an English name only if it is another')
        self.assertTrue(all(g.is_valid and g.geom_type in ('Polygon', 'MultiPolygon') for g in geoms))
        self.assertAlmostEqual(geoms[3].area, 0.005, 6, 'the bowtie mended into its two triangles')
        rows, _ = world.read_town_shapes(self.src / 'overture', bbox=(-98, 30, -97, 31))
        self.assertEqual([r['name'] for r in rows], ['Leander', 'Cedar Park', 'Tiny', 'Twisted'], 'only those in the box')

    def test_town_layer(self):
        county = [box(-98.1, 30.4, -97.2, 30.9)]
        lines = [json.loads(f) for f in world.town_layer(self.src, county, [2])]
        props = {f['properties']['name']: f['properties'] for f in lines}
        self.assertEqual(sorted(props), ['Cedar Park', 'Leander', 'Twisted', 'Москва'], 'no speck under 0.01 km²')
        self.assertNotEqual(props['Leander']['color'], props['Cedar Park']['color'], 'neighbors apart')
        for name in ('Leander', 'Cedar Park', 'Twisted'):
            self.assertNotEqual(props[name]['color'], 2, "not the county's color: it's drawn over it")
        self.assertEqual(props['Москва']['en'], 'Moscow')
        self.assertNotIn('en', props['Leander'])
        w, south, e, n = map(float, props['Leander']['bbox'].split(','))
        self.assertTrue(w < -97.95 and south < 30.53 and e > -97.80 and n > 30.62 and e - w < 0.2, 'its bounding box, for its outline')
        self.assertEqual(lines[0]['geometry']['type'], 'Polygon')


@unittest.skipUnless(shutil.which('tippecanoe') and shutil.which('tippecanoe-decode'), 'needs tippecanoe')
class WholeBuild(unittest.TestCase):
    def test_every_shape_is_in_the_tiles(self):
        # Each layer at its own zooms, every shape kept. (With the real data, tippecanoe 2.49
        # dropped big shapes like Texas when features carried their own zoom ranges: build.tile.)
        big = shape({'type': 'MultiPolygon', 'coordinates': [
            [[[-106, 26], [-94, 26], [-94, 36], [-106, 36], [-106, 26]]],
            [[[-93.9, 26], [-93.8, 26], [-93.8, 26.1], [-93.9, 26.1], [-93.9, 26]]],
        ]})
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            write_one_per_line(tmp / 'adm0.geojson', [feature({'shapeName': 'Bigland', 'shapeGroup': 'BIG'}, box(-110, 20, -90, 40))])
            write_one_per_line(tmp / 'adm1.geojson', [
                feature({'shapeName': 'Big State', 'shapeGroup': 'BIG'}, big),
                feature({'shapeName': 'Small State', 'shapeGroup': 'BIG'}, box(-110, 20, -106, 26)),
            ])
            write_one_per_line(tmp / 'adm2.geojson', [
                feature({'shapeName': 'Big County', 'shapeGroup': 'BIG'}, big),
                feature({'shapeName': 'Small County', 'shapeGroup': 'BIG'}, box(-110, 20, -106, 26)),
            ])
            write_one_per_line(tmp / 'ocean.geojson', [feature({}, box(-94, 20, -80, 30))])
            (tmp / 'seas.json').write_text(json.dumps({'type': 'FeatureCollection', 'features': [
                feature({'name': 'Gulf'}, box(-98, 20, -82, 30))]}))
            out = tmp / 'out/world.pmtiles'
            world.main(['--src', str(tmp), '--seas', str(tmp / 'seas.json'), '--out', str(out)])
            head = out.read_bytes()[:127]
            self.assertEqual(head[:7], b'PMTiles')
            self.assertEqual((head[100], head[101]), (0, 8), 'zooms 0-8')
            self.assertFalse(out.with_suffix('.work').exists(), 'work files cleaned up')

            def names(z, x, y):
                tile = json.loads(subprocess.run(['tippecanoe-decode', str(out), str(z), str(x), str(y)],
                                                 capture_output=True, text=True, check=True).stdout)
                return {layer['properties']['layer']: sorted(f['properties']['name'] for f in layer['features'])
                        for layer in tile['features']}

            self.assertEqual(names(3, 1, 3), {'countries': ['Bigland'], 'regions': ['Big State', 'Small State'], 'seas': ['Gulf'],
                                              'region-labels': ['Big State', 'Small State']})
            self.assertEqual(names(5, 7, 13), {'regions': ['Big State'], 'seas': ['Gulf'], 'region-labels': ['Big State']},
                             'no countries past zoom 3, no counties before 6')
            self.assertEqual(names(6, 14, 26), {'regions': ['Big State'], 'districts': ['Big County'], 'region-labels': ['Big State']},
                             "the state's name point (-100, 31), to zoom 6")
            self.assertEqual(names(8, 56, 105), {'regions': ['Big State'], 'districts': ['Big County']}, 'every layer down to zoom 8')
            # the county's name point (-100, 31): from zoom 7, in the tile it's in
            self.assertEqual(names(7, 28, 52), {'regions': ['Big State'], 'districts': ['Big County'], 'district-labels': ['Big County']})
            self.assertEqual(names(8, 56, 104), {'regions': ['Big State'], 'districts': ['Big County'], 'district-labels': ['Big County']})

    @unittest.skipUnless(pa, 'needs pyarrow')
    def test_towns_from_zoom_9_the_smaller_on_top(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            write_one_per_line(tmp / 'adm0.geojson', [feature({'shapeName': 'Bigland', 'shapeGroup': 'BIG'}, box(-110, 20, -90, 40))])
            write_one_per_line(tmp / 'adm1.geojson', [feature({'shapeName': 'Big State', 'shapeGroup': 'BIG'}, box(-110, 20, -90, 40))])
            write_one_per_line(tmp / 'adm2.geojson', [feature({'shapeName': 'Big County', 'shapeGroup': 'BIG'}, box(-110, 20, -90, 40))])
            write_one_per_line(tmp / 'ocean.geojson', [feature({}, box(-89, 20, -80, 30))])
            (tmp / 'seas.json').write_text(json.dumps({'type': 'FeatureCollection', 'features': [
                feature({'name': 'Gulf'}, box(-89, 20, -82, 30))]}))
            # a village inside a bigger town's limits (first in the file, so the order is the map's doing)
            write_towns(tmp / 'overture/part-0.parquet', [
                ('locality', 'land', 'Village', {}, box(-100.05, 30.95, -99.95, 31.05)),
                ('locality', 'land', 'Bigtown', {}, box(-100.3, 30.7, -99.7, 31.3)),
            ])
            out = tmp / 'out/world.pmtiles'
            world.main(['--src', str(tmp), '--seas', str(tmp / 'seas.json'), '--out', str(out)])
            self.assertEqual((out.read_bytes()[100], out.read_bytes()[101]), (0, 10), 'zooms 0-10')

            def towns(z, x, y):
                run = subprocess.run(['tippecanoe-decode', str(out), str(z), str(x), str(y)], capture_output=True, text=True)
                if run.returncode:
                    return None
                layers = {layer['properties']['layer']: layer for layer in json.loads(run.stdout)['features']}
                return [f['properties']['name'] for f in layers['towns']['features']] if 'towns' in layers else []

            self.assertEqual(towns(8, 56, 104), [], 'no towns before zoom 9')
            self.assertEqual(towns(9, 113, 209), ['Bigtown', 'Village'], 'from 9: the bigger first, so the village is on top')
            self.assertEqual(towns(10, 227, 419), ['Bigtown', 'Village'])
            self.assertEqual(towns(10, 227, 420), ['Bigtown'], "the village's not in the tile to the south")


if __name__ == '__main__':
    unittest.main()
