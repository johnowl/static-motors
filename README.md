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
   **tombstones** (`data/tomb/<hash>.bin`). The browser combines them at
   query time — facet bitmaps are base ∪ delta, counts add up, ranges filter
   the delta's values directly, and for every sort each delta car carries its
   insertion rank in the base order, so two sorted streams are interleaved
   without knowing the base values. A change is visible in filters, counts,
   sorting and search as soon as its job finishes (a few hundred ms).
6. removed cars also lose page, photo, preview, sitemap entry and dependency
   edges.

"Merge segments" folds the delta and the tombstones into a fresh base index
built from SQLite (index, cards and docs files, written as a new generation
under `data/g/<n>/`; ~3 s for 100,000 cars) without re-rendering pages. It is
also queued automatically when the delta passes 2,000 cars and traffic is calm
(or at 10,000 cars). "Run full rebuild" is only needed for template or code
changes.

Every file a manifest points to is immutable, `manifest.json` is replaced
atomically and last, and the files of the last two manifests stay on disk; a
visitor who still finds a file gone starts over from the new manifest.
Transient errors (5xx, 429, network) are retried with backoff, and the site's
JavaScript is a single bundle so a failed download can be retried as a whole.

Code follows the same rule as data (`proofs/tla/Deploy.tla`): the bundle and
the stylesheet are published as `app.<hash>.js` and `styles.<hash>.css` and
every page names the ones it was built with; the manifest carries the data
`format` (`src/format.js`) and app.js reloads the page instead of reading a
format it does not know; a page whose bundle is gone reloads once. A build is
written next to the live site and swapped in at the end (the previous code
assets are kept), so a rebuild no longer takes the site down.

The home page starts `app.js` and the current index files with the HTML
(`modulepreload` / `preload`; high priority on links to results, low on the
plain home page, where a link to results also hides the pre-rendered listing
so its photos are not downloaded). Result cards are prefetched on intent:
pointer down, focus or an 80 ms hover on a filter, and the next page when the
browser is idle — sharing the caches of real loads, skipped on Save-Data/2G.

Tabs: **Vehicles** (CRUD), **Jobs** (pending on top: waiting → running →
finished, with the coalesced outbox and what was written), **Dependencies**
(the tree of files built from a vehicle, plus a "what if this field changes"
simulator).

## Channels: beta and production

A template or code change is validated on **beta** before it reaches
**production** (`channels.json`, `scripts/release.js`):

| Channel | Path | Runs |
|---|---|---|
| production | `/` | the approved commit (`ref` in channels.json) |
| beta | `/beta/` | the working tree; `noindex`, and `Disallow: /beta/` in robots.txt |

For now `channels.json` has production only, following the working tree
(`"ref": "worktree"`): every push publishes it, as before channels. To turn
beta on, add it and pin production to a commit:

```json
{ "channels": {
  "production": { "ref": "<approved commit>", "prefix": "" },
  "beta": { "ref": "worktree", "prefix": "beta/", "noindex": true } } }
```

A *release* is an immutable snapshot of `templates/`, `site/` and the code
assets bundled from them, named by its content hash. Both channels read the
same data and photos at the site root (`<meta name="data-root">`), so data
events reach both: the publisher re-renders the affected pages in each
channel with its own templates and dependency index
(`state/channels/<name>/deps`).

In the control panel (Jobs tab):

1. edit templates or styles, then **Publish working tree to beta**: only the
   pages that used a changed template are re-rendered (every page if the code
   or styles changed); open `/beta/` and check;
2. commit, publish to beta again, then **Approve beta → production**:
   production switches to the very same release and `channels.json` records
   its commit — commit and push it, and the Pages build publishes the same.

A release that reads another data format (`src/format.js`) than the data
being published is refused.

## Analytics and "For you"

With `ANALYTICS_URL`, `ANALYTICS_SITE` and `ANALYTICS_KEY` set at build time
(`npm run build:analytics`), every page loads the SDK of
[site-analytics](https://github.com/johnowl/site-analytics) (a separate,
private service: Rust + ClickHouse) and shows a privacy banner; without them
(the public build) there is no tracking at all.

- Cards carry `data-sa-item` and car pages `data-sa-view`, so the SDK records
  clicks (with their position) and item views by itself; the app reports
  result lists, searches (with the words that matched nothing) and filters.
- **For you** is an island on the home page: the service returns a few
  weighted interests (this visitor's, or what visitors looked at today) and the
  cars are chosen and ranked in the browser with the bitmaps it already has —
  cars already opened are left out, and the section simply stays hidden if the
  service is unreachable.

## Proofs

`proofs/` checks the design formally (Lean 4 and TLA+):

| | What | How |
|---|---|---|
| T1 | coalescing publishes exactly the keys whose value changed | Lean: `StaticSite/Coalesce.lean` |
| T2 | pages whose recorded reads avoid every changed key do not change | Lean: `StaticSite/Deps.lean` |
| T3 | base + delta − tombstones = the live data (filters, AND/OR, counts, rank merge) | Lean: `StaticSite/Segments.lean` |
| T4 | every change is published within the max wait in force when its job opened | Lean: `StaticSite/Latency.lean` |
| T5 | Schmitt trigger flips ≤ 1 + total variation / band width | Lean: `StaticSite/Schmitt.lean` |
| — | `CatalogEngine` agrees with an executable Lean specification | differential test: `proofs/diff.js` |
| — | visitors never mix files of two versions, and always finish loading | TLA+ model check: `proofs/tla/Publish.tla` |

```sh
npm run proofs        # lake build (checks T1–T5) + differential test (needs elan)
npm run proofs:tla    # TLC on three protocol variants (needs Java + tla2tools.jar)
```

The proofs are about models: they assume rendering is deterministic and that
every read goes through the tracking Proxy, and they say nothing about the
JavaScript runtime, floating point or the CDN. `test/publish.test.js` checks
the protocol on the real publisher.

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
