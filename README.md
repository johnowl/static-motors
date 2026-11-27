<img src="assets/icon.svg" width="64" height="64" alt="">

# local-catalog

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
| Query engine (OR within a facet, AND across facets, facet counts, sorted pages) | `src/engine.js` |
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
