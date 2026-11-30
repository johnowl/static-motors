<img src="assets/icon.svg" width="64" height="64" alt="">

# Static Motors — a static catalog with client-side faceted search

**Live demo: https://static-motors.johnowl.com/** — 100,000 synthetic cars,
filtered, counted, sorted and searched in the browser. No backend.

A **100% static** product catalog with faceted filtering and sorting computed in
the browser using **Roaring bitmaps**. No backend, no search service: just files
on a CDN. The proof of concept is a used-car marketplace ("Static Motors") with
100,000 synthetic listings, but the engine is schema-driven and works for any
catalog (groceries, real estate, …).

## Run it

```sh
npm run generate   # 100k synthetic cars → data/cars.jsonl (deterministic, ~1 s)
npm run photos     # one 640×360 WebP + ThumbHash per car → data/img (~13 min, resumable, ~3 GB)
npm run build      # index + cards + 100k car pages + sitemaps → dist/ (~35 s), prints a size report
npm run serve      # http://localhost:4173 (static server with gzip)
npm test           # roaring.js vs Set, engine vs Array.filter (300 random queries)
npm run bench      # engine vs naive Array.filter
```

Node 20+. The site itself has no dependencies; the build uses `sharp` (photo
rendering) and `thumbhash` (MIT, by Evan Wallace; its 10 KB decoder is copied
into the site).

## How it works

| Piece | File |
|---|---|
| Roaring bitmap (array + bitmap containers, delta-varint serialization) | `src/roaring.js` |
| Build-time indexer (bitmaps per facet value, range buckets, sort permutations, doc chunks) | `src/indexer.js` |
| Query engine (OR within a facet, AND across facets, facet counts, sorted pages, base + delta segments) | `src/engine.js` |
| Delta segments and insertion ranks | `src/segments.js` |
| Text normalization, tokenizer, typo distance (shared by build and browser) | `src/text.js` |
| What is a facet / range / flag / sort / searchable / synonym | `schema/cars.json` |
| Vanilla HTML/CSS/JS UI | `site/` |
| Synthetic data generator | `scripts/generate.js`, `scripts/catalog.js` |

The build writes the newest listings into the home page HTML. These cards
and their links are visible before JavaScript runs. The manifest supplies the filter controls,
the facet bitmaps load in the background, and range and sort files load on
first use.

Interactive results use `cards/*.json`, with 16 cars per file (~1 KB gzip).
A page whose cars are scattered across the catalog costs about 30 KB in
card data.

Search is one more bitmap clause. Each vocabulary term points to the facet
values whose label contains it (so "bmw" reuses the `make=BMW` bitmap) plus a
posting bitmap for free text (the variant, e.g. "2.0 TDI Highline"). Query
words are ANDed; the last word is a prefix while typing; synonyms ("vw" →
volkswagen) are alias terms; unknown words are corrected by edit distance
("toyta" → toyota). Suggestions offer facet values ("Volkswagen · Make")
that turn into regular filters. `search/index.bin` (~360 KB gzip) is fetched
when the search box gets focus.

Every car has a static page, `car/<id>.html`: full specs, the photo over its
inlined ThumbHash preview, `schema.org/Car` JSON-LD, Open Graph tags, a
canonical URL, and breadcrumb links back into filtered results. Result cards
link to these pages, so crawlers can reach every listing; `sitemap.xml` (an
index of 50,000-URL sitemaps) and `robots.txt` are generated too. Set the
public origin with `node scripts/build.js --site-url https://example.com`.

Photos are synthetic (drawn scenes plus film grain, calibrated to ~31 KB, about
what a real 640×360 WebP weighs) so the traffic numbers include images.

## Control panel (surgical updates)

```sh
npm run admin      # panel http://localhost:4310 · site http://localhost:4173
```

SQLite (`state/admin.db`, seeded from `data/cars.jsonl`) is the source of
truth; the static site is a view of it. Every create/update/delete lands in the
open *waiting* publish job, coalesced per car (fields touched + their value
before the first touch). A job runs 3 s after the last change or at most 20 s
after the first (`QUIET_MS`, `MAX_WAIT_MS`), or when forced with "Run now". It:

1. keeps only fields whose final value differs (10 → 20 → 10 publishes nothing),
2. renders a photo for new cars or new paint,
3. asks the dependency index which pages read a changed field, re-renders them
   and writes only those whose bytes changed (the home page is a query and is
   always re-evaluated),
4. rewrites the affected `cards/` and `docs/` chunks,
5. updates the index through **segments**, the way Lucene does: the base
   index files stay immutable (and cached by browsers); cars added or changed
   since then live in a small **delta segment** (`data/delta/<version>.json`
   plus its cards), and base positions that are gone or superseded are
   **tombstones** (`data/index/deleted.bin`). The browser combines them at
   query time — facet bitmaps are base ∪ delta, counts add up, ranges filter
   the delta's values directly, and for every sort each delta car carries its
   insertion rank in the base order, so two sorted streams are interleaved
   without knowing the base values. A change is visible in filters, counts,
   sorting and search as soon as its job finishes (a few hundred ms).
6. removed cars also lose page, photo, preview, sitemap entry and dependency
   edges.

"Merge segments" folds the delta and the tombstones into a fresh base index
built from SQLite (index, cards and docs files; ~3 s for 100,000 cars) without
re-rendering pages. "Run full rebuild" is only needed for template or code
changes.

Tabs: **Vehicles** (CRUD), **Jobs** (pending on top: waiting → running →
finished, with the coalesced outbox and what was written), **Dependencies**
(the tree of files built from a vehicle, plus a "what if this field changes"
simulator).

## Publishing (GitHub Pages)

`.github/workflows/pages.yml` builds the site from source on every push to
`main`: it generates the catalog (deterministic, seed 42), renders card-sized
photos (cached between runs), runs the tests, builds and deploys to Pages.

GitHub Pages sites are limited to 1 GB, while the full local build is ~4.4 GB
(640 px photos + one HTML page per car). The public build keeps all 100,000 cars
with filtering, counts, sorting and search, uses 320 px photos (~6 KB each) and
skips per-car pages:

```sh
node scripts/photos.js --width 320 --quality 70 --grain 22
node scripts/build.js --pages none --image-width 320 --copy-images true \
  --site-url https://static-motors.johnowl.com
```
