"""The world map's build (scripts/worldmap/build.py): names, colors, which state a county is in,
seas trimmed to the coast, and, where tippecanoe is installed, the finished file.

  python3 -m unittest discover -s tests -p 'test_*.py'      (needs shapely + numpy)
"""
import importlib.util
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import shapely
from shapely.geometry import box, mapping, shape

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
        ])
        write_one_per_line(self.src / 'adm1.geojson', [
            feature({'shapeName': 'North', 'shapeGroup': 'WST'}, box(0, 1, 2, 2)),
            feature({'shapeName': 'SÃ£o Sul', 'shapeGroup': 'WST'}, box(0, 0, 2, 1)),
            feature({'shapeName': 'East', 'shapeGroup': 'EST'}, box(2, 0, 4, 2)),
            feature({'shapeName': 'Orphan', 'shapeGroup': 'ZZZ'}, box(5, 5, 6, 6)),
        ])
        write_one_per_line(self.src / 'adm2.geojson', [
            feature({'shapeName': 'Upper', 'shapeGroup': 'WST'}, box(0, 1, 1, 2)),
            # mostly in North, a sliver over the line into São Sul
            feature({'shapeName': 'Mostly North', 'shapeGroup': 'WST'}, box(1, 0.9, 2, 2)),
            # on the border with Eastland: Eastland's state, not Westland's
            feature({'shapeName': 'Borderland', 'shapeGroup': 'EST'}, box(1.9, 0, 3, 2)),
            # an island off the simplified coast
            feature({'shapeName': 'Isle', 'shapeGroup': 'EST'}, box(4.1, 0.5, 4.2, 0.6)),
        ])

    def tearDown(self):
        self.tmp.cleanup()

    def test_properties(self):
        layers = world.land_layers(self.src)
        self.assertEqual([p['name'] for p in layers['countries']], ['Westland', 'Eastland', 'Farland'])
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
        self.assertEqual(set(layers['district-labels'][0]['properties']), {'name', 'area'})
        self.assertEqual(labels['Upper'], [0.5, 1.5], 'the middle of a square')
        self.assertTrue(box(4.1, 0.5, 4.2, 0.6).contains(shapely.Point(labels['Isle'])))
        # and one for each state's
        states = {f['properties']['name']: f['properties']['area'] for f in layers['region-labels']}
        self.assertEqual(set(states), set(regions))
        self.assertGreater(states['North'], states['Orphan'])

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

    def test_bbox_keeps_only_shapes_touching_it(self):
        layers = world.land_layers(self.src, bbox=(-1, -1, 3, 3))
        self.assertEqual([p['name'] for p in layers['countries']], ['Westland', 'Eastland'])
        with tempfile.TemporaryDirectory() as work:
            files = world.write_land(self.src, layers, Path(work), bbox=(-1, -1, 3, 3))
            rows = [json.loads(line) for line in files['countries'].read_text().splitlines()]
        self.assertEqual([r['properties'] for r in rows], layers['countries'])
        self.assertEqual(shape(rows[0]['geometry']), box(0, 0, 2, 2), 'full detail: tippecanoe simplifies per zoom')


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


if __name__ == '__main__':
    unittest.main()
