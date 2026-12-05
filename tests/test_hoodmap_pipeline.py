"""The Python side of the neighborhood map: scripts/hoodmap/fetch.py, build.py and the AWS
builder (aws_builder.py). Offline: Nominatim's answers are recorded (fixtures/), AWS is faked.

  python3 -m unittest discover -s tests -p 'test_*.py'      (needs shapely + numpy)
"""
import datetime
import io
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

from shapely.geometry import Point, box, mapping, shape

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts/hoodmap'))
import aws_builder  # noqa: E402
import build  # noqa: E402
import fetch  # noqa: E402

FIXTURES = ROOT / 'tests/fixtures'


class TileReader(unittest.TestCase):
    def test_reads_the_same_layers_as_the_sites_reader(self):
        tile = fetch.read_tile((FIXTURES / 'tile-14-3852-6774.pbf').read_bytes(),
                               {'place', 'transportation', 'water', 'waterway'})
        # counts from src/labels.js readLayer() on the same tile
        self.assertEqual({k: len(v['features']) for k, v in tile.items()},
                         {'place': 15, 'transportation': 395, 'water': 17, 'waterway': 1})
        self.assertEqual(tile['place']['extent'], 4096)
        names = {f['properties'].get('name') for f in tile['place']['features']}
        self.assertIn('Third Ward', names)   # the tile is Houston's

    def test_skips_layers_nobody_asked_for(self):
        self.assertEqual(set(fetch.read_tile((FIXTURES / 'tile-14-3852-6774.pbf').read_bytes(), {'place'})), {'place'})

    def test_polygon_commands_to_lon_lat(self):
        # MoveTo (2,2), LineTo (4,2) (4,4), ClosePath: a triangle in tile 0/0/0
        feat = {'type': 3, 'geometry': [9, 4, 4, 18, 4, 0, 0, 4, 15]}
        geom = fetch.to_geometry(feat, 4096, (0, 0, 0))
        self.assertEqual(geom['type'], 'MultiPolygon')
        ring = geom['coordinates'][0][0]
        self.assertEqual(len(ring), 4)
        self.assertEqual(ring[0], ring[-1])
        self.assertAlmostEqual(ring[0][0], -180 + 2 / 4096 * 360, places=5)

    def test_tiles_over_a_shape_only(self):
        lshape = box(0, 0, 0.5, 0.01).union(box(0, 0, 0.01, 0.5))   # an L: most of its box is empty
        tiles = fetch.tiles_over(lshape, 14)
        (w, s, e, n) = lshape.bounds
        x0, y0 = fetch.tile_of(n, w, 14)
        x1, y1 = fetch.tile_of(s, e, 14)
        in_box = (int(x1) - int(x0) + 1) * (int(y1) - int(y0) + 1)
        self.assertLess(len(tiles), in_box / 4)


class Names(unittest.TestCase):
    def test_numbered_blocks_belong_to_their_neighborhood(self):
        self.assertEqual(build.block_base('Eifuku 2-chome'), 'Eifuku')
        self.assertEqual(build.block_base('鳩ヶ谷本町四丁目'), '鳩ヶ谷本町')
        self.assertEqual(build.block_base('Sekiguchi 2'), 'Sekiguchi')
        self.assertEqual(build.block_base('49'), '')

    def test_numbers_that_are_the_name_stay(self):
        for name in ('Sector 15', 'District 1', 'Mikrorayon 5', '11th Arrondissement', 'Kreuzberg', 'Phase 2'):
            self.assertEqual(build.block_base(name), name)

    def test_city_ids(self):
        self.assertEqual(fetch.slug('São Paulo'), 'sao-paulo')
        self.assertTrue(fetch.same('City of Westminster', 'Westminster'))
        self.assertTrue(fetch.same('Greater London', 'London'))
        self.assertTrue(fetch.same('Municipality of Athens', 'Athens'))
        self.assertEqual(fetch.plain_name('Municipality of Athens'), 'Athens')
        self.assertEqual(fetch.plain_name('City of Westminster'), 'City of Westminster')
        self.assertFalse(fetch.same('New York', 'York'))


class CityRule(unittest.TestCase):
    """What counts as a city, against Nominatim answers recorded in fixtures/cityrule-nominatim.json."""

    @classmethod
    def setUpClass(cls):
        cls.cases = json.loads((FIXTURES / 'cityrule-nominatim.json').read_text())

    def city(self, case):
        c = self.cases[case]

        def replay(path, **params):
            return c['answers'][f"{path} {params.get('zoom', '')} {params.get('q', '')}".strip()]

        real = fetch.nominatim
        fetch.nominatim = replay
        try:
            return fetch.city_at(*c['at'], c['name'], c['wikidata'])
        finally:
            fetch.nominatim = real

    def test_westminster_is_part_of_greater_london(self):
        city, limits = self.city('london')
        self.assertEqual(city['id'], 'greater-london-gb')
        self.assertEqual(city['osm'], {'type': 'relation', 'id': 175342})
        self.assertGreater(fetch.km2(limits), 1000)

    def test_manhattan_is_part_of_new_york(self):
        city, limits = self.city('newyork')
        self.assertEqual((city['id'], city['name']), ('new-york-us', 'New York'))
        self.assertIn('address', city['why'])

    def test_tokyo_from_the_big_city_list_is_the_prefecture_cropped(self):
        city, limits = self.city('tokyo-list')
        self.assertEqual((city['id'], city['wikidata']), ('tokyo-jp', 'Q1490'))
        self.assertTrue(city['cropped'])
        w, s, e, n = limits.bounds
        self.assertLess((e - w) * 91, 61)   # km: cropped to 30 km each way
        self.assertTrue(limits.contains(Point(139.7005, 35.6595)))   # Shibuya

    def test_a_listed_city_that_matches_only_its_center_gets_a_box_its_size(self):
        center = {'name': 'Santiago', 'addresstype': 'city', 'type': 'administrative', 'category': 'boundary',
                  'osm_type': 'relation', 'osm_id': 7, 'extratags': {}, 'address': {'city': 'Santiago', 'country_code': 'cl'},
                  'geojson': mapping(box(-70.67, -33.46, -70.63, -33.42))}   # ~16 km2
        real = fetch.nominatim
        fetch.nominatim = lambda path, **p: center if path == 'reverse' else [center]
        try:
            city, limits = fetch.city_at(-33.44, -70.65, 'Santiago', 'Q2887', population=6_257_516)
        finally:
            fetch.nominatim = real
        self.assertIn('only the middle of the city', city['why'])
        self.assertGreater(fetch.km2(limits), 1000)
        self.assertEqual(city['id'], 'santiago-cl')

    def test_a_listed_city_whose_point_is_just_outside_it_still_gets_its_own_limits(self):
        # Wikidata's point for Daly City is in Broadmoor, an unincorporated pocket: Nominatim says "the county"
        county = {'name': 'San Mateo County', 'addresstype': 'county', 'type': 'administrative', 'category': 'boundary',
                  'osm_type': 'relation', 'osm_id': 1, 'extratags': {'wikidata': 'Q108101'},
                  'address': {'county': 'San Mateo County', 'country_code': 'us'},
                  'geojson': mapping(box(-122.6, 37.1, -122.0, 37.8))}
        daly = {'name': 'Daly City', 'addresstype': 'city', 'type': 'administrative', 'category': 'boundary',
                'osm_type': 'relation', 'osm_id': 2, 'extratags': {'wikidata': 'Q370925'},
                'address': {'city': 'Daly City', 'country_code': 'us'},
                'geojson': mapping(box(-122.50, 37.66, -122.47, 37.70))}   # misses the point by ~150 m
        real = fetch.nominatim
        fetch.nominatim = lambda path, **p: county if path == 'reverse' else [daly]
        try:
            city, limits = fetch.city_at(37.6864, -122.4683, 'Daly City', 'Q370925', population=104901)
            self.assertEqual((city['id'], city['osm']['id']), ('daly-city-us', 2))
            # without its Wikidata id matching, a listed city is never its county: a box instead
            city, limits = fetch.city_at(37.6864, -122.4683, 'Daly City', 'Q1', population=104901)
            self.assertIsNone(city['osm'], "the box isn't the county")
            self.assertLess(fetch.km2(limits), 500)
        finally:
            fetch.nominatim = real

    def test_a_city_with_no_boundary_gets_a_box(self):
        node = {'name': 'Somewhere', 'addresstype': 'city', 'type': 'city', 'category': 'place', 'osm_type': 'node',
                'osm_id': 1, 'address': {'city': 'Somewhere', 'country': 'Nowhere', 'country_code': 'xx'},
                'geojson': {'type': 'Point', 'coordinates': [10, 20]}}
        real = fetch.nominatim
        fetch.nominatim = lambda path, **p: node if path == 'reverse' else []
        try:
            city, limits = fetch.city_at(20, 10)
        finally:
            fetch.nominatim = real
        self.assertEqual(city['id'], 'somewhere-xx')
        self.assertIn('no city limits', city['why'])
        self.assertTrue(limits.contains(Point(10.05, 20.05)))


# ------------------------------------------------------------------ the AWS builder, with fake AWS

class AwsError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.response = {'Error': {'Code': code}}


class FakeS3:
    def __init__(self):
        self.objects = {}

    def get_object(self, Bucket, Key):
        if Key not in self.objects:
            raise AwsError('NoSuchKey')
        return {'Body': io.BytesIO(self.objects[Key])}

    def put_object(self, Bucket, Key, Body, **kw):
        self.objects[Key] = Body if isinstance(Body, bytes) else Body.encode()

    def delete_object(self, Bucket, Key):
        self.objects.pop(Key, None)


class FakeTable:
    def __init__(self):
        self.items = {}

    def put_item(self, Item, ConditionExpression=None, ExpressionAttributeValues=None):
        old = self.items.get(Item['pk'])
        if ConditionExpression and old and old['expiresAt'] >= ExpressionAttributeValues[':now']:
            raise AwsError('ConditionalCheckFailedException')
        self.items[Item['pk']] = Item

    def delete_item(self, Key):
        self.items.pop(Key['pk'], None)

    def get_item(self, Key):
        return {'Item': self.items[Key['pk']]} if Key['pk'] in self.items else {}


class FakeSQS:
    def __init__(self):
        self.sent = []

    def send_message_batch(self, QueueUrl, Entries):
        self.sent += [json.loads(e['MessageBody']) for e in Entries]


def entry(id_, bbox, osm=None, wikidata=None, built='2026-11-01'):
    (w, s), (e, n) = bbox
    return {'id': id_, 'name': id_.split('-')[0].title(), 'bbox': [[w, s], [e, n]], 'file': f'{id_}.json',
            'osm': osm, 'wikidata': wikidata, 'built': built, 'counts': {'1': 1, '2': 1, '3': 1}}


def city_file(e, area):
    return {'type': 'FeatureCollection', 'properties': {'id': e['id']},
            'features': [{'type': 'Feature', 'properties': {'level': 1, 'id': f'{e["id"]}:a0', 'name': e['name']},
                          'geometry': mapping(area)}]}


class Builder(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.environ.update(BUCKET='maps', QUEUE_URL='queue')
        aws_builder.Aws.s3, aws_builder.Aws.sqs, aws_builder.Aws.table = FakeS3(), FakeSQS(), FakeTable()
        aws_builder.WORK = Path(self.tmp.name) / 'work'
        aws_builder._coverage.clear()
        self.s3 = aws_builder.Aws.s3

    def tearDown(self):
        aws_builder.Aws.s3 = aws_builder.Aws.sqs = aws_builder.Aws.table = None
        self.tmp.cleanup()

    def publish(self, *maps):
        for e, area in maps:
            self.s3.objects[f'hoods/{e["file"]}'] = json.dumps(city_file(e, area)).encode()
        self.s3.objects['hoods/index.json'] = json.dumps({'cities': [e for e, _ in maps]}).encode()
        return [e for e, _ in maps]

    def plan(self, job, city, limits, cities):
        return aws_builder.plan(job, city, limits, cities)

    def test_a_new_city_is_mapped_whole(self):
        city = {'id': 'austin-us', 'name': 'Austin', 'osm': {'type': 'relation', 'id': 1}}
        limits, notes = self.plan({'lat': 30.3, 'lon': -97.7}, city, box(-98, 30, -97.5, 30.5), [])
        self.assertEqual(limits.area, box(-98, 30, -97.5, 30.5).area)
        self.assertEqual((city['id'], notes), ('austin-us', {}))

    def test_a_city_that_already_covers_the_point_is_done(self):
        cities = self.publish((entry('austin-us', [[-98, 30], [-97.5, 30.5]], osm={'type': 'relation', 'id': 1}),
                               box(-98, 30, -97.5, 30.5)))
        city = {'id': 'austin-us', 'name': 'Austin', 'osm': {'type': 'relation', 'id': 1}}
        limits, notes = self.plan({'lat': 30.3, 'lon': -97.7}, city, box(-98, 30, -97.5, 30.5), cities)
        self.assertIsNone(limits)
        self.assertEqual(notes['ready']['id'], 'austin-us')

    def test_the_rest_of_a_cropped_big_city_gets_its_own_part(self):
        sydney = {'type': 'relation', 'id': 5750005}
        cities = self.publish((entry('sydney-au', [[150.9, -34], [151.3, -33.7]], osm=sydney), box(150.9, -34, 151.3, -33.7)))
        city = {'id': 'sydney-au', 'name': 'Sydney', 'osm': sydney}
        limits, notes = self.plan({'lat': -33.75, 'lon': 150.7}, city, box(150.4, -34, 151.0, -33.5), cities)
        self.assertEqual(city['id'], 'sydney-au-part2')
        self.assertFalse(limits.intersects(box(150.91, -33.99, 151.29, -33.71)))   # none of the first part
        self.assertTrue(limits.contains(Point(150.7, -33.75)))

    def test_two_cities_with_one_name(self):
        cities = self.publish((entry('springfield-us', [[-89.8, 39.7], [-89.5, 39.9]], osm={'type': 'relation', 'id': 1}),
                               box(-89.8, 39.7, -89.5, 39.9)))
        city = {'id': 'springfield-us', 'name': 'Springfield', 'osm': {'type': 'relation', 'id': 2},
                'region': 'Missouri', 'countryCode': 'us'}
        self.plan({'lat': 37.2, 'lon': -93.3}, city, box(-93.4, 37.1, -93.2, 37.3), cities)
        self.assertEqual(city['id'], 'springfield-missouri-us')

    def test_a_listed_city_whose_name_another_map_has(self):
        # Richmond, California has "richmond-us"; Richmond, Virginia (from the US list) must not replace it
        cities = self.publish((entry('richmond-us', [[-122.44, 37.88], [-122.24, 38.03]], osm={'type': 'relation', 'id': 1},
                                     wikidata='Q495377'), box(-122.44, 37.88, -122.24, 38.03)))
        city = {'id': 'richmond-us', 'name': 'Richmond', 'osm': {'type': 'relation', 'id': 2},
                'region': 'Virginia', 'countryCode': 'us'}
        limits, notes = self.plan({'lat': 37.54, 'lon': -77.43, 'name': 'Richmond', 'wikidata': 'Q43421'}, city,
                                  box(-77.6, 37.45, -77.38, 37.61), cities)
        self.assertEqual(city['id'], 'richmond-virginia-us')
        self.assertEqual(notes['replaces'], [])
        # rebuilt a year later, it keeps that id
        cities = self.publish(*[(c, box(*c['bbox'][0], *c['bbox'][1])) for c in cities],
                              (entry('richmond-virginia-us', [[-77.6, 37.45], [-77.38, 37.61]],
                                     osm={'type': 'relation', 'id': 2}, wikidata='Q43421'), box(-77.6, 37.45, -77.38, 37.61)))
        city = {'id': 'richmond-us', 'name': 'Richmond', 'osm': {'type': 'relation', 'id': 2},
                'region': 'Virginia', 'countryCode': 'us'}
        self.plan({'lat': 37.54, 'lon': -77.43, 'name': 'Richmond', 'wikidata': 'Q43421'}, city,
                  box(-77.6, 37.45, -77.38, 37.61), cities)
        self.assertEqual(city['id'], 'richmond-virginia-us')

    def test_a_listed_city_takes_over_its_own_on_demand_map(self):
        # a visitor's lookup built "plano-us" before the list got to Plano: same boundary, same id
        plano = {'type': 'relation', 'id': 7}
        cities = self.publish((entry('plano-us', [[-96.83, 32.99], [-96.61, 33.12]], osm=plano), box(-96.83, 32.99, -96.61, 33.12)))
        city = {'id': 'plano-us', 'name': 'Plano', 'osm': plano, 'region': 'Texas', 'countryCode': 'us'}
        limits, notes = self.plan({'lat': 33.05, 'lon': -96.75, 'name': 'Plano', 'wikidata': 'Q51689'}, city,
                                  box(-96.83, 32.99, -96.61, 33.12), cities)
        self.assertEqual((city['id'], notes['replaces']), ('plano-us', []))
        self.assertAlmostEqual(limits.area, box(-96.83, 32.99, -96.61, 33.12).area)

    def test_nothing_left_to_map(self):
        cities = self.publish((entry('a-xx', [[0, 0], [1, 1]], osm={'type': 'relation', 'id': 1}), box(0, 0, 1, 1)))
        city = {'id': 'b-xx', 'name': 'B', 'osm': {'type': 'relation', 'id': 2}}
        limits, notes = self.plan({'lat': 0.5, 'lon': 0.5}, city, box(0, 0, 1.001, 1), cities)
        self.assertIsNone(limits)

    def test_the_list_keeps_its_id_and_replaces_an_on_demand_copy(self):
        london = {'type': 'relation', 'id': 175342}
        cities = self.publish(
            (entry('london-gb', [[-0.5, 51.3], [0.3, 51.7]], osm=london, wikidata='Q84'), box(-0.5, 51.3, 0.3, 51.7)),
            (entry('greater-london-gb', [[-0.5, 51.3], [0.3, 51.7]], osm=london), box(-0.5, 51.3, 0.3, 51.7)))
        city = {'id': 'london-gb', 'name': 'London', 'osm': london}
        limits, notes = self.plan({'lat': 51.5, 'lon': -0.1, 'name': 'London', 'wikidata': 'Q84'}, city,
                                  box(-0.5, 51.3, 0.3, 51.7), cities)
        self.assertEqual(notes['replaces'], ['greater-london-gb'])
        self.assertAlmostEqual(limits.area, box(-0.5, 51.3, 0.3, 51.7).area)   # neither copy is cut out

    def fake_pipeline(self, area):
        """fetch.fetch and build.build stand-ins: the city is whatever `area` is."""
        real = fetch.fetch, build.build

        def fake_fetch(out, lat, lon, name=None, wikidata=None, decide=None, **kw):
            city = {'id': f'{(name or "Place").lower()}-xx', 'name': name or 'Place', 'osm': {'type': 'relation', 'id': 9},
                    'wikidata': wikidata, 'region': None, 'country': 'X', 'countryCode': 'xx'}
            limits = decide(city, area)
            if limits is None:
                return None
            Path(out).mkdir(parents=True, exist_ok=True)
            (Path(out) / 'limits.json').write_text(json.dumps(mapping(limits)))
            (Path(out) / 'city.json').write_text(json.dumps(city))
            return city

        def fake_build(indir, out_path):
            city = json.loads((Path(indir) / 'city.json').read_text())
            limits = shape(json.loads((Path(indir) / 'limits.json').read_text()))
            w, s, e, n = limits.bounds
            e_ = entry(city['id'], [[w, s], [e, n]], osm=city['osm'], wikidata=city['wikidata'], built='2026-12-02')
            Path(out_path).write_text(json.dumps(city_file(e_, limits)))
            return e_

        fetch.fetch, build.build = fake_fetch, fake_build
        self.addCleanup(lambda: (setattr(fetch, 'fetch', real[0]), setattr(build, 'build', real[1])))

    def test_a_job_publishes_the_map_and_answers_the_cell(self):
        self.fake_pipeline(box(10, 10, 10.2, 10.2))
        e = aws_builder.handler({'Records': [{'body': json.dumps({'lat': 10.1, 'lon': 10.1, 'cell': '101_101'})}]})
        self.assertIsNone(e)
        index = json.loads(self.s3.objects['hoods/index.json'])['cities']
        self.assertEqual([c['id'] for c in index], ['place-xx'])
        self.assertIn('hoods/place-xx.json', self.s3.objects)
        cell = aws_builder.Aws.table.items['build#101_101']
        self.assertEqual(cell['status'], 'ready')
        self.assertEqual(json.loads(cell['city'])['id'], 'place-xx')
        self.assertNotIn('lock#index', aws_builder.Aws.table.items)

    def test_asking_again_inside_a_mapped_city_builds_nothing(self):
        self.fake_pipeline(box(10, 10, 10.2, 10.2))
        aws_builder.run({'lat': 10.1, 'lon': 10.1, 'cell': '101_101'})
        before = dict(self.s3.objects)
        aws_builder.run({'lat': 10.15, 'lon': 10.15, 'cell': '101_101b'})
        self.assertEqual(self.s3.objects, before)
        self.assertEqual(aws_builder.Aws.table.items['build#101_101b']['status'], 'ready')

    def test_a_failed_job_marks_its_cell(self):
        def boom(*a, **kw):
            raise RuntimeError('Nominatim is down')
        real = fetch.fetch
        fetch.fetch = boom
        self.addCleanup(lambda: setattr(fetch, 'fetch', real))
        with self.assertRaises(RuntimeError):
            aws_builder.handler({'Records': [{'body': json.dumps({'lat': 1, 'lon': 1, 'cell': '10_10'})}]})
        self.assertEqual(aws_builder.Aws.table.items['build#10_10']['status'], 'failed')

    def test_a_direct_build_that_fails_marks_its_cell(self):
        def boom(*a, **kw):
            raise RuntimeError('Wikidata is down')
        real = fetch.fetch
        fetch.fetch = boom
        self.addCleanup(lambda: setattr(fetch, 'fetch', real))
        with self.assertRaises(RuntimeError):
            aws_builder.handler({'lat': 1, 'lon': 1, 'cell': '10_10'})
        self.assertEqual(aws_builder.Aws.table.items['build#10_10']['status'], 'failed')

    def test_seed_trickles_missing_then_oldest_cities(self):
        listed = [{'name': 'Fresh', 'lat': 1, 'lon': 1, 'wikidata': 'Q1'},
                  {'name': 'Old', 'lat': 2, 'lon': 2, 'wikidata': 'Q2'},
                  {'name': 'Missing', 'lat': 3, 'lon': 3, 'wikidata': 'Q3'},
                  {'name': 'Older', 'lat': 4, 'lon': 4, 'wikidata': 'Q4'}]
        self.publish((entry('fresh-xx', [[0, 0], [1, 1]], wikidata='Q1', built='2026-11-20'), box(0, 0, 1, 1)),
                     (entry('old-xx', [[2, 2], [3, 3]], wikidata='Q2', built='2025-11-01'), box(2, 2, 3, 3)),
                     (entry('older-xx', [[4, 4], [5, 5]], wikidata='Q4', built='2025-06-01'), box(4, 4, 5, 5)))
        real = aws_builder.listed_cities
        aws_builder.listed_cities = lambda: listed
        self.addCleanup(lambda: setattr(aws_builder, 'listed_cities', real))
        today = datetime.date(2026, 12, 2)
        # a year old is due; a few days old isn't. Missing first, then the oldest, a few at a time.
        self.assertEqual(aws_builder.seed(today=today, batch=2), {'queued': 2, 'due': 3})
        self.assertEqual([j['name'] for j in aws_builder.Aws.sqs.sent], ['Missing', 'Older'])
        aws_builder.Aws.sqs.sent.clear()
        self.assertEqual(aws_builder.seed(today=today, batch=500), {'queued': 3, 'due': 3})

    def test_seed_refreshes_maps_built_on_demand_too(self):
        # a city a visitor looked at, half a year ago: rebuilt like a listed one (plan finds its
        # map by Wikidata id). Not a big city's second map, nor one with no Wikidata id.
        self.publish((entry('lubbock-us', [[-102, 33.4], [-101.7, 33.7]], wikidata='Q49218', built='2026-05-01'), box(-102, 33.4, -101.7, 33.7)),
                     (entry('lubbock-us-part2', [[-101.7, 33.4], [-101.5, 33.7]], wikidata='Q49218', built='2026-05-01'), box(-101.7, 33.4, -101.5, 33.7)),
                     (entry('nowhere-xx', [[5, 5], [6, 6]], built='2026-01-01'), box(5, 5, 6, 6)),
                     (entry('fresh-xx', [[0, 0], [1, 1]], wikidata='Q1', built='2026-11-20'), box(0, 0, 1, 1)))
        real = aws_builder.listed_cities
        aws_builder.listed_cities = lambda: [{'name': 'Fresh', 'lat': 0.5, 'lon': 0.5, 'wikidata': 'Q1'}]
        self.addCleanup(lambda: setattr(aws_builder, 'listed_cities', real))
        self.assertEqual(aws_builder.seed(today=datetime.date(2026, 12, 2), batch=10), {'queued': 1, 'due': 1})
        self.assertEqual(aws_builder.Aws.sqs.sent, [{'lat': 33.55, 'lon': -101.85, 'name': 'Lubbock', 'wikidata': 'Q49218', 'population': None}])

    def test_seed_passes_over_cities_that_came_out_with_no_map(self):
        # Plano has too few neighborhood names on OpenStreetMap for a map: without a note of
        # that, it would be first in line again every day, and a few such cities would block the list
        listed = [{'name': n, 'lat': k, 'lon': k, 'wikidata': f'Q{k}'} for k, n in enumerate(['Plano', 'Irvine', 'Gilbert'], 1)]
        real = aws_builder.listed_cities
        aws_builder.listed_cities = lambda: listed
        self.addCleanup(lambda: setattr(aws_builder, 'listed_cities', real))
        real_fetch = fetch.fetch
        fetch.fetch = lambda *a, **kw: None   # nothing to map
        self.addCleanup(lambda: setattr(fetch, 'fetch', real_fetch))
        aws_builder.handler({'Records': [{'body': json.dumps({'lat': 1, 'lon': 1, 'name': 'Plano', 'wikidata': 'Q1'})}]})
        miss = aws_builder.Aws.table.items['listed#Q1']
        self.assertEqual(miss['status'], 'none')
        self.assertAlmostEqual(miss['expiresAt'] - time.time(), aws_builder.REBUILD_DAYS * aws_builder.DAY, delta=60)

        self.assertEqual(aws_builder.seed(batch=1), {'queued': 1, 'due': 3})
        self.assertEqual([j['name'] for j in aws_builder.Aws.sqs.sent], ['Irvine'])
        # a year later, it gets another try (DynamoDB deletes expired items, but not right away)
        aws_builder.Aws.sqs.sent.clear()
        miss['expiresAt'] = int(time.time()) - 1
        aws_builder.seed(batch=1)
        self.assertEqual([j['name'] for j in aws_builder.Aws.sqs.sent], ['Plano'])

    def test_a_listed_city_that_fails_waits_a_month(self):
        def boom(*a, **kw):
            raise RuntimeError('Nominatim is down')
        real = fetch.fetch
        fetch.fetch = boom
        self.addCleanup(lambda: setattr(fetch, 'fetch', real))
        with self.assertRaises(RuntimeError):
            aws_builder.handler({'Records': [{'body': json.dumps({'lat': 1, 'lon': 1, 'name': 'Plano', 'wikidata': 'Q1'})}]})
        miss = aws_builder.Aws.table.items['listed#Q1']
        self.assertEqual(miss['status'], 'failed')
        self.assertAlmostEqual(miss['expiresAt'] - time.time(), 30 * aws_builder.DAY, delta=60)
        # a visitor's city isn't on a list: its cell says how it went, as before
        with self.assertRaises(RuntimeError):
            aws_builder.handler({'Records': [{'body': json.dumps({'lat': 1, 'lon': 1, 'cell': '10_10'})}]})
        self.assertEqual(sorted(aws_builder.Aws.table.items), ['build#10_10', 'listed#Q1'])

    def test_a_listed_build_that_lambda_stops_counts_as_failed(self):
        # Lambda's time limit ends the process: no exception handler runs
        def stopped(*a, **kw):
            self.assertEqual(aws_builder.Aws.table.items['listed#Q1']['status'], 'failed')
            raise SystemExit
        real = fetch.fetch
        fetch.fetch = stopped
        self.addCleanup(lambda: setattr(fetch, 'fetch', real))
        with self.assertRaises(SystemExit):
            aws_builder.run({'lat': 1, 'lon': 1, 'name': 'Plano', 'wikidata': 'Q1'})
        self.assertEqual(aws_builder.Aws.table.items['listed#Q1']['status'], 'failed')

    def test_a_scheduled_seed_is_a_trickle(self):
        listed = [{'name': f'City {k}', 'lat': k, 'lon': k, 'wikidata': f'Q{k}'} for k in range(1, 40)]
        real = aws_builder.listed_cities
        aws_builder.listed_cities = lambda: listed
        self.addCleanup(lambda: setattr(aws_builder, 'listed_cities', real))
        self.assertEqual(aws_builder.handler({'seed': True})['queued'], aws_builder.SEED_BATCH)

    def test_the_big_city_list(self):
        cities = aws_builder.listed_cities()
        self.assertGreater(len(cities), 100)
        qids = [c['wikidata'] for c in cities]
        self.assertEqual(len(qids), len(set(qids)))
        for c in cities:
            self.assertTrue(-90 <= c['lat'] <= 90 and -180 <= c['lon'] <= 180, c)
            self.assertRegex(c['wikidata'], r'^Q\d+$')
        self.assertIn('Q1490', qids)   # Tokyo
        # picked by hand (cities-extra.json): the Bay Area and Houston, which reaches 40 km
        for qid in ('Q62', 'Q16553', 'Q17042', 'Q484678', 'Q47265'):   # SF, San Jose, Oakland, Berkeley, Palo Alto
            self.assertIn(qid, qids)
        houston = next(c for c in cities if c['wikidata'] == 'Q16555')
        self.assertEqual(houston['radius_km'], 40)
        # every US town of 100,000 (cities-us.json), after the other lists
        us = json.loads((ROOT / 'scripts/hoodmap/cities-us.json').read_text())['cities']
        self.assertGreater(len(us), 300)
        for qid in ('Q51689', 'Q984542', 'Q187805'):   # Plano; Paradise, Nevada (unincorporated); Spokane
            self.assertIn(qid, qids)
        self.assertEqual(qids[-len(us):], [c['wikidata'] for c in us])
        self.assertNotIn('Q18419', qids)   # Brooklyn: New York City's map has it

    def test_listed_cities_merge_the_lists(self):
        folder = Path(self.tmp.name)
        lists = {'cities.json': [{'name': 'A', 'lat': 1, 'lon': 1, 'wikidata': 'Q1'},
                                 {'name': 'B', 'lat': 2, 'lon': 2, 'wikidata': 'Q2'}],
                 'cities-extra.json': [{'name': 'B (by hand)', 'lat': 2.5, 'lon': 2.5, 'wikidata': 'Q2', 'radius_km': 40}],
                 'cities-us.json': [{'name': 'B (US list)', 'lat': 9, 'lon': 9, 'wikidata': 'Q2', 'population': 5},
                                    {'name': 'C', 'lat': 3, 'lon': 3, 'wikidata': 'Q3'}]}
        for name, cities in lists.items():
            (folder / name).write_text(json.dumps({'cities': cities}))
        real = aws_builder.HERE
        aws_builder.HERE = folder
        self.addCleanup(lambda: setattr(aws_builder, 'HERE', real))
        self.assertEqual(aws_builder.listed_cities(), [
            {'name': 'A', 'lat': 1, 'lon': 1, 'wikidata': 'Q1'},
            {'name': 'B (by hand)', 'lat': 2.5, 'lon': 2.5, 'wikidata': 'Q2', 'radius_km': 40, 'population': 5},
            {'name': 'C', 'lat': 3, 'lon': 3, 'wikidata': 'Q3'}])
        (folder / 'cities-us.json').unlink()   # a list that isn't there is empty
        self.assertEqual([c['wikidata'] for c in aws_builder.listed_cities()], ['Q1', 'Q2'])

    def test_seed_passes_a_hand_picked_radius(self):
        real = aws_builder.listed_cities
        aws_builder.listed_cities = lambda: [{'name': 'Houston', 'lat': 29.76, 'lon': -95.38, 'wikidata': 'Q16555',
                                              'population': 2304580, 'radius_km': 40},
                                             {'name': 'Oakland', 'lat': 37.8, 'lon': -122.25, 'wikidata': 'Q17042'}]
        self.addCleanup(lambda: setattr(aws_builder, 'listed_cities', real))
        aws_builder.seed(today=datetime.date(2026, 12, 3))
        jobs = {j['name']: j for j in aws_builder.Aws.sqs.sent}
        self.assertEqual(jobs['Houston']['radius_km'], 40)
        self.assertNotIn('radius_km', jobs['Oakland'])


if __name__ == '__main__':
    unittest.main()
