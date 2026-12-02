#!/bin/sh
# Build (or rebuild) one city's neighborhood map, from any point inside it:
#
#   scripts/hoodmap/add-city.sh 52.5200,13.4050                          (Berlin)
#   scripts/hoodmap/add-city.sh 35.6897,139.6922 --name Tokyo --wikidata Q1490
#
# Extra options go to fetch.py (--name/--wikidata pick a big city's whole area,
# --zoom another Nominatim zoom; python3 scripts/hoodmap/fetch.py -h lists them).
# Downloads into $HOODMAP_WORK (default /tmp/wnit-hoodmap; reruns resume),
# then writes data/hoods/<city id>.json and refreshes data/hoods/index.json.
# Needs Python 3 with shapely + numpy (scripts/hoodmap/requirements.txt).
set -e
at="$1"
if [ -z "$at" ]; then
  sed -n '2,11p' "$0"
  exit 1
fi
shift
py="${PYTHON:-python3}"
work="${HOODMAP_WORK:-/tmp/wnit-hoodmap}/$at"
id=$("$py" scripts/hoodmap/fetch.py "$work" "$at" "$@")
"$py" scripts/hoodmap/build.py "$work" "data/hoods/$id.json"
