#!/usr/bin/env bash
# Downloads the world map's inputs into scripts/worldmap/in/ (about 1.3 GB), each a pinned
# version checked by its SHA-256, so every build starts from the same files. Run again any
# time: files already there and intact are kept.
#
#   scripts/worldmap/fetch.sh
#
#   adm0/1/2        geoBoundaries CGAZ v6.0.0: countries, states and provinces, counties and districts.
#                   One consistent set, so each shape sits inside one shape of the level above.
#                   CC BY 4.0, https://www.geoboundaries.org (Runfola et al. 2020).
#   ocean           Natural Earth v5.1.2, the ocean at 1:10 million (public domain): trims the
#                   sea areas (data/seas.json) to the coast.
#   cities1000      GeoNames' towns and cities of 1,000 people or more (about 140,000), as of
#                   March 2020, from the npm package cities-with-1000 1.0.4 (a fixed copy, so
#                   builds repeat). For search (build.py --places). CC BY 4.0, https://www.geonames.org
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p in

GB=https://media.githubusercontent.com/media/wmgeolab/geoBoundaries/v6.0.0/releaseData/CGAZ
NE=https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson
NPM=https://registry.npmjs.org

get() { # name sha256 url
  local file="in/$1"
  if [ -s "$file" ] && echo "$2  $file" | sha256sum -c --status; then
    echo "have $1"
    return
  fi
  echo "downloading $1"
  curl -fsSL --retry 4 --retry-delay 5 -o "$file.part" "$3"
  echo "$2  $file.part" | sha256sum -c --quiet
  mv "$file.part" "$file"
}

get adm0.geojson 5e97632703209f192d87724c3c02c3ed70eccec32ebddb605af9647002b65d67 "$GB/geoBoundariesCGAZ_ADM0.geojson"
get adm1.geojson f77bb14b78ccbebb48f9eeeffaba1a0b0c395d9d1cf503d1243b5ac4ccecee3f "$GB/geoBoundariesCGAZ_ADM1.geojson"
get adm2.geojson 69d891681dee6ef056ce76ab698a41711d346ab78e378dfebc298eb3c72c4ff3 "$GB/geoBoundariesCGAZ_ADM2.geojson"
get ocean.geojson f9696a1337c746a0f6c8c13bc60d0f230d2ef8d105198d5657726c8f8e763fc2 "$NE/ne_10m_ocean.geojson"
get cities1000.tgz aadd9eb4c4878500b2728f6e431e5b1c94e94ce3fea98f87d34024ad682fa8f5 "$NPM/cities-with-1000/-/cities-with-1000-1.0.4.tgz"
