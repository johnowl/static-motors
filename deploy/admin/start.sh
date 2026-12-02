#!/bin/sh
# First start: the same catalog as the public build (100,000 cars, seed 42,
# 320 px photos), then the panel. Later starts only start the panel.
set -eu
cd /repo
git config --global --add safe.directory /repo
[ -d node_modules ] && [ node_modules/.package-lock.json -nt package-lock.json ] || npm ci --no-audit --no-fund
if [ ! -s data/cars.jsonl ]; then
  node scripts/generate.js --count 100000 --seed 42 --out data/cars.jsonl
fi
# skips photos that exist; slow only the first time
node scripts/photos.js --in data/cars.jsonl --out data/img --width 320 --quality 70 --grain 22
if [ ! -f dist/data/manifest.json ]; then
  node scripts/build.js --in data/cars.jsonl --out dist --pages "${SITE_PAGES:-all}" --image-width 320 --site-url "$SITE_URL"
fi
exec node admin/server.js
