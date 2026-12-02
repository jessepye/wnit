#!/bin/sh
# Build (or rebuild) one city's neighborhood map, from any point inside it:
#
#   scripts/hoodmap/add-city.sh 52.5200,13.4050          (Berlin)
#   scripts/hoodmap/add-city.sh 30.2672,-97.7431 10      (Austin; optional Nominatim zoom)
#
# Downloads into $HOODMAP_WORK (default /tmp/wnit-hoodmap; reruns resume),
# then writes data/hoods/<city id>.json and refreshes data/hoods/index.json.
# Needs Node 18+ and Python 3 with shapely + numpy (scripts/hoodmap/requirements.txt).
set -e
at="$1"
zoom="${2:-10}"
if [ -z "$at" ]; then
  sed -n '2,10p' "$0"
  exit 1
fi
work="${HOODMAP_WORK:-/tmp/wnit-hoodmap}/$at"
node scripts/hoodmap/fetch.mjs "$work" "$at" "$zoom"
id=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')).id)" "$work/city.json")
"${PYTHON:-python3}" scripts/hoodmap/build.py "$work" "data/hoods/$id.json"
