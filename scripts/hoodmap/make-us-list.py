#!/usr/bin/env python3
"""Writes scripts/hoodmap/cities-us.json: every US city, town and suburb with at least
--min-pop people that isn't on the other lists yet. The AWS builder's daily seed job
builds them ahead of time, after the cities in cities.json.

  python3 scripts/hoodmap/make-us-list.py [--min-pop 100000]

From Wikidata, biggest first. Unlike make-city-list.py (famous cities worldwide, one per
20 km), neighbors stay separate here: Plano and Irving get their own maps, next to
Dallas's. The population is the newest figure Wikidata has (census or estimate), so a
city that used to be bigger (Gary, Indiana: 178,000 in 1960) is left out. So are
counties, metro areas and the like, and places already listed in cities.json or
cities-extra.json, or shipped in data/hoods.

Polite: four Wikidata queries in all.
"""
import argparse
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch  # noqa: E402

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]

# Everything in the US with a current-looking population over the bar, and what kind of thing it is
# (a city, a county, a metro area, a diocese...). wdt: (best-ranked values only) keeps this fast.
CANDIDATES = '''SELECT ?p ?typeLabel WHERE {
  ?p wdt:P17 wd:Q30 ; wdt:P1082 ?pop . FILTER(?pop >= %d)
  ?p wdt:P31 ?type .
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
}'''
# Then, for the towns and cities: every population figure with its date, a name and a location.
DETAILS = '''SELECT ?p ?pLabel ?pop ?when ?rank (SAMPLE(?coord) AS ?where) WHERE {
  VALUES ?p { %s }
  ?p p:P1082 ?st ; wdt:P625 ?coord . ?st ps:P1082 ?pop ; wikibase:rank ?rank .
  OPTIONAL { ?st pq:P585 ?when }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
} GROUP BY ?p ?pLabel ?pop ?when ?rank'''

# Kinds of place that are one town or city, incorporated or not...
PLACE = re.compile(r'^city$|\bcity (of|in) |big city|^town$|\btown (of|in) |census-designated place|'
                   r'consolidated city-county|independent city|charter city|municipality of|^municipality$|'
                   r'^village|village of|borough of|township of New Jersey|charter township|'
                   r'unincorporated community|state or insular area capital|human settlement|county seat|border city',
                   re.I)
# ...kinds that are something else (bigger, or part of a city)...
OTHER = re.compile(r'\bcounty\b|parish of|statistical area|urban area|urbanized|\bstate\b|region|diocese|ethnic|'
                   r'people|nation|fictional|neighborhood|district|metropolitan|'
                   r'megalopolis|agglomeration|island|reservation|tribe', re.I)
# ...unless it's also plainly a city or town (Washington, D.C. is a federal district too)...
CITY_TOO = re.compile(r'city in the United States|big city|^city$|consolidated city-county|independent city|'
                      r'\bcity of |charter city|town in the United States|\btown of ', re.I)
# ...and never a part of New York City: its map has the boroughs.
PART = re.compile(r'borough of New York City', re.I)
NOT_A_TOWN = re.compile(r' (County|Parish|Borough)$')   # Spotsylvania County is tagged a city, too


def is_town(types):
    """Whether Wikidata's kinds of place (P31 labels) make it a town or city of its own."""
    if any(PART.search(t) for t in types) or not any(PLACE.search(t) for t in types):
        return False
    return not any(OTHER.search(t) and not PLACE.search(t) for t in types) or any(CITY_TOO.search(t) for t in types)


def current(stats):
    """Today's population: the newest dated figure (a preferred one, if two share a date)."""
    stats = [s for s in stats if not s['rank'].endswith('DeprecatedRank')] or stats
    return max(stats, key=lambda s: (s['when'], s['rank'].endswith('PreferredRank'), s['pop']))['pop']


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--min-pop', type=int, default=100_000)
    ap.add_argument('--out', default=str(HERE / 'cities-us.json'))
    a = ap.parse_args(argv)

    def sparql(q):
        return fetch.get_json(fetch.WIKIDATA, data={'query': q, 'format': 'json'},
                              headers={'Accept': 'application/sparql-results+json'}, timeout=120)['results']['bindings']

    def qid(uri):
        return uri.rsplit('/', 1)[-1]

    types = {}
    for r in sparql(CANDIDATES % a.min_pop):
        types.setdefault(qid(r['p']['value']), set()).add(r['typeLabel']['value'])
    towns = sorted(q for q, t in types.items() if is_town(t))
    log(f'{len(types)} things in the US with {a.min_pop:,}+ people on Wikidata; {len(towns)} are towns or cities')

    found = {}
    for k in range(0, len(towns), 150):
        for r in sparql(DETAILS % ' '.join(f'wd:{q}' for q in towns[k:k + 150])):
            q = qid(r['p']['value'])
            lon, lat = (float(v) for v in r['where']['value'].removeprefix('Point(').rstrip(')').split())
            found.setdefault(q, {'name': r['pLabel']['value'], 'lat': round(lat, 4), 'lon': round(lon, 4), 'stats': []}
                             )['stats'].append({'pop': int(float(r['pop']['value'])), 'when': r.get('when', {}).get('value', ''),
                                                'rank': r['rank']['value']})

    listed = {c['wikidata'] for name in ('cities.json', 'cities-extra.json') for c in read(HERE / name)}
    shipped = read(ROOT / 'data/hoods/index.json')

    def is_shipped(q, c):   # the site's own maps; Austin's has no Wikidata id
        return any(s.get('wikidata') == q or s['name'] == c['name'] and fetch.bbox_polygon(*s['bbox'][0], *s['bbox'][1])
                   .contains(fetch.Point(c['lon'], c['lat'])) for s in shipped)

    out, skipped = [], {'smaller now': [], 'unnamed or a county': [], 'already listed or shipped': []}
    for q, c in found.items():
        pop = current(c['stats'])
        if pop < a.min_pop:
            skipped['smaller now'].append(f"{c['name']} ({pop:,})")
        elif c['name'] == q or NOT_A_TOWN.search(c['name']):
            skipped['unnamed or a county'].append(c['name'])
        elif q in listed or is_shipped(q, c):
            skipped['already listed or shipped'].append(c['name'])
        else:
            out.append({'name': c['name'], 'lat': c['lat'], 'lon': c['lon'], 'wikidata': q, 'population': pop})
    out.sort(key=lambda c: (-c['population'], c['name']))
    for why, names in skipped.items():
        log(f'left out, {why}: {len(names)}' + (f' ({", ".join(sorted(names)[:8])}...)' if names else ''))
    Path(a.out).write_text(json.dumps({
        'comment': f'US cities, towns and suburbs with {a.min_pop:,}+ people that cities.json and cities-extra.json '
                   'leave out, biggest first. The AWS builder builds them ahead of time, after cities.json. '
                   'Made by make-us-list.py; edit freely.',
        'cities': out}, ensure_ascii=False, indent=1) + '\n')
    log(f'{len(out)} places -> {a.out}')
    return out, skipped


def read(path):
    return json.loads(Path(path).read_text())['cities'] if Path(path).exists() else []


def log(*a):
    print(*a, file=sys.stderr, flush=True)


if __name__ == '__main__':
    main()
