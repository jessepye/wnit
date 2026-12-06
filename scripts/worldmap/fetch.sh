#!/usr/bin/env bash
# Downloads the world map's inputs into scripts/worldmap/in/ (about 6 GB), each a pinned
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
#   overture/       Overture Maps' divisions (division_area, about 4.6 GB in 8 parts): the limits of
#                   every city, town and village OpenStreetMap has them for (its "localities", about
#                   550,000), for the towns' colors. ODbL (© OpenStreetMap contributors),
#                   https://docs.overturemaps.org. Overture keeps only its last two monthly releases:
#                   when the pinned one is gone, this takes the newest instead (with a warning, and
#                   unchecked: there's nothing to check it against) so builds don't break; the "Data
#                   freshness" workflow says when there's a newer one to pin.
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

OVERTURE=2026-11-18.0
OV=https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com
OVERTURE_SHA256=(  # division_area-00000.parquet, -00001, ...
  1748a6e4618e53bf31c8bf980bbb47392307ae4d884f4d60aa98d7c10b1b4929
  18541c572c589ae87412bf19025750c54bb899de1f8ad9e6a28aa088c1de4a6b
  bfdbac488732df6a979b0e71400076055a089931ee07063e4fbf0565a9f13dcb
  2f8208cea941678afe92e92645af29836608bcabb6cbff530d093df5746139fc
  49742a419480ab421324cfedeebb06a72fa3c9052128306887cd5c6d58107c76
  bea705fbdb925436d373ac73727ca0e539ca4fcef55df1fd554bee80768deaba
  6c19a26d34db60a24b28fb2f8a513b97234573194367f65f1f1b295d15aa8db2
  2dd12c1f14211cfa8f9932d6f9886a49986bc7fc887a0a5149afb10878de66b0
)
mkdir -p in/overture
parts() { # release -> its division_area files on S3, one per line
  curl -fsSL --retry 4 --retry-delay 5 "$OV/?list-type=2&prefix=release/$1/theme=divisions/type=division_area/" |
    grep -o '<Key>[^<]*\.parquet</Key>' | sed 's/<[^>]*>//g' || true
}
intact=yes
for i in "${!OVERTURE_SHA256[@]}"; do
  f=$(printf 'in/overture/division_area-%05d.parquet' "$i")
  [ -s "$f" ] && echo "${OVERTURE_SHA256[$i]}  $f" | sha256sum -c --status || intact=no
done
if [ "$intact" = yes ]; then
  echo "have overture $OVERTURE"
else
  keys=$(parts "$OVERTURE")
  release=$OVERTURE
  if [ -z "$keys" ]; then
    release=$(curl -fsSL --retry 4 "$OV/?list-type=2&prefix=release/&delimiter=/" | grep -o 'release/[^/<]*/' | cut -d/ -f2 | sort | tail -1)
    echo "::warning::Overture Maps release $OVERTURE is gone: using $release, unchecked. Pin it in scripts/worldmap/fetch.sh."
    keys=$(parts "$release")
    [ -n "$keys" ] || { echo "no Overture Maps release to download" >&2; exit 1; }
  fi
  rm -f in/overture/*.parquet
  i=0
  for key in $keys; do
    f=$(printf 'in/overture/division_area-%05d.parquet' "$i")
    echo "downloading overture $release part $i"
    curl -fsSL --retry 4 --retry-delay 5 -o "$f.part" "$OV/$key"
    if [ "$release" = "$OVERTURE" ]; then
      echo "${OVERTURE_SHA256[$i]}  $f.part" | sha256sum -c --quiet
    fi
    mv "$f.part" "$f"
    i=$((i + 1))
  done
  if [ "$release" = "$OVERTURE" ] && [ "$i" != "${#OVERTURE_SHA256[@]}" ]; then
    echo "expected ${#OVERTURE_SHA256[@]} parts of Overture Maps $OVERTURE, got $i" >&2
    exit 1
  fi
fi
