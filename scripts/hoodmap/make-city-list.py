#!/usr/bin/env python3
"""Writes scripts/hoodmap/cities.json: the big cities whose neighborhood maps are built ahead
of time (the AWS builder's seed job). Every other place gets its map when someone first
looks at it.

  python3 scripts/hoodmap/make-city-list.py [--min-pop 600000] [--max 160] [--per-country 10]

From Wikidata: cities with at least --min-pop people, most famous first (the number of
Wikipedia language editions with an article: famous cities also tend to be well mapped on
OpenStreetMap), at most --per-country from one country, at most --max in all. Metro areas,
provinces and states are left out (their main city is there anyway), and two items within
20 km of each other are one city.
"""
import argparse
import json
import math
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch  # noqa: E402

# Two light queries (one big one times out): famous places with enough people...
PLACES = '''SELECT ?city ?links (MAX(?pop) AS ?population) (SAMPLE(?coord) AS ?where) WHERE {
  ?city wdt:P1082 ?pop . FILTER(?pop >= %d)
  ?city wikibase:sitelinks ?links . FILTER(?links >= 40)
  ?city wdt:P625 ?coord .
  FILTER NOT EXISTS { ?city wdt:P576 ?dissolved }
} GROUP BY ?city ?links'''
# ...then what they are, and their country.
DETAILS = '''SELECT ?city ?cityLabel (GROUP_CONCAT(DISTINCT ?typeLabel; separator="|") AS ?types)
       (SAMPLE(?code) AS ?cc) (SAMPLE(?land) AS ?country) WHERE {
  VALUES ?city { %s }
  OPTIONAL { ?city wdt:P31 ?type . ?type rdfs:label ?typeLabel . FILTER(LANG(?typeLabel) = "en") }
  OPTIONAL { ?city p:P17 ?st . ?st ps:P17 ?land . FILTER NOT EXISTS { ?st pq:P582 ?ended }
             OPTIONAL { ?land wdt:P297 ?code } }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
} GROUP BY ?city ?cityLabel'''
# A city, by its Wikidata types (checking Wikidata's class tree instead times out)...
CITY_TYPES = re.compile(r'\bcity\b|\btown\b|capital|metropolis|megacity|municipality|commune|ward of|'
                        r'prefecture of japan|human settlement|cities', re.I)
# ...but not the kinds of item that aren't one city ("Greater Mexico City", "Konya Province").
NOT_A_CITY = re.compile(r'metropolitan area|metropolitan region|urban area|agglomeration|conurbation|megalopolis|'
                        r'province of|state of|region of|^region|^province|^state$|federal subject|oblast|voivodeship|'
                        r'governorate|county of|district of', re.I)
# ...unless it is also one of these (Tokyo is a prefecture, Chongqing a province-level municipality).
CITY_TOO = re.compile(r'\bcity\b|capital|metropolis|municipality of china|megacity', re.I)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--min-pop', type=int, default=600_000)
    ap.add_argument('--max', type=int, default=160)
    ap.add_argument('--per-country', type=int, default=10)
    a = ap.parse_args()
    def sparql(q):
        return fetch.get_json(fetch.WIKIDATA, data={'query': q, 'format': 'json'},
                              headers={'Accept': 'application/sparql-results+json'}, timeout=120)['results']['bindings']

    places = {}
    for r in sparql(PLACES % a.min_pop):
        lon, lat = (float(v) for v in r['where']['value'].removeprefix('Point(').rstrip(')').split())
        places[r['city']['value'].rsplit('/', 1)[-1]] = {'lat': round(lat, 4), 'lon': round(lon, 4),
                                                         'population': int(float(r['population']['value'])),
                                                         'links': int(r['links']['value'])}
    print(f'{len(places)} famous places with {a.min_pop:,}+ people', file=sys.stderr)
    rows = []
    ids = sorted(places, key=lambda q: -places[q]['links'])
    for k in range(0, len(ids), 150):
        for r in sparql(DETAILS % ' '.join(f'wd:{q}' for q in ids[k:k + 150])):
            qid = r['city']['value'].rsplit('/', 1)[-1]
            name = r['cityLabel']['value']
            types = r.get('types', {}).get('value', '')
            if name == qid or not CITY_TYPES.search(types):
                continue   # no English name; or a country, an island, a lake...
            if any(NOT_A_CITY.search(t) for t in types.split('|')) and not CITY_TOO.search(types):
                continue
            country = (r.get('cc') or r.get('country') or {}).get('value', '').rsplit('/', 1)[-1].lower()
            rows.append({'name': name, 'lat': places[qid]['lat'], 'lon': places[qid]['lon'], 'wikidata': qid,
                         'country': country, 'population': places[qid]['population'], 'links': places[qid]['links']})
    rows.sort(key=lambda c: -c['links'])
    out, per = [], {}

    def km(a_, b):
        dy = (a_['lat'] - b['lat']) * 111.32
        dx = (a_['lon'] - b['lon']) * 111.32 * math.cos(math.radians(a_['lat']))
        return math.hypot(dx, dy)

    for c in rows:
        if any(km(c, o) < 20 for o in out) or per.get(c['country'], 0) >= a.per_country:
            continue
        per[c['country']] = per.get(c['country'], 0) + 1
        out.append(c)
        if len(out) >= a.max:
            break
    for c in out:
        del c['country']   # only for the per-country cap; the builder gets the country from OpenStreetMap
    path = Path(__file__).resolve().parent / 'cities.json'
    text = json.dumps({'comment': 'Big cities built ahead of time (AWS builder seed), matched to their maps by '
                                  'Wikidata id. Made by make-city-list.py; edit freely.', 'cities': out},
                      ensure_ascii=False, indent=1)
    path.write_text(text + '\n')
    print(f'{len(out)} cities from {len(per)} countries -> {path}', file=sys.stderr)


if __name__ == '__main__':
    main()
