import Lean.Data.Json

/-!
# Executable specification of a catalog query

The plainest possible definition of what a query returns, written over the
list of live cars — no bitmaps, no segments, no ranks. `proofs/diff.js` runs
`CatalogEngine` (base + delta − tombstones, bitmaps, insertion ranks) and this
program on the same random data and queries, and compares every total, page
and facet count. The theorems in `StaticSite/Segments.lean` say why the two
should agree; the differential test checks that the JavaScript does.

Input (stdin, JSON) and output (stdout, JSON): see `proofs/diff.js`.
-/
open Lean

structure Entry where
  pos : Nat
  delta : Bool
  newest : Nat               -- rank in "newest first" order (listed_at desc, id desc)
  tokens : Array Nat         -- facet values of the car
  nums : Array (Option Int)  -- range values (null = missing)
  sorts : Array (Option Int) -- sort values, as order-preserving ranks (null = missing)
  deriving FromJson

structure Facet where
  op : String                -- "or" (any of the selected values) | "and" (all of them)
  values : Array Nat
  deriving FromJson, Inhabited

structure RangeSel where
  range : Nat
  lo : Option Int
  hi : Option Int
  deriving FromJson

structure Query where
  groups : Array (Nat × Array Nat)                   -- (facet, selected values)
  ranges : Array RangeSel
  sort : Option Nat                                  -- none: newest first
  desc : Bool
  page : Nat
  deriving FromJson

structure Input where
  pageSize : Nat
  entries : Array Entry
  facets : Array Facet
  queries : Array Query
  deriving FromJson

structure Output where
  total : Nat
  ids : Array Nat
  counts : Array (Array Nat)
  deriving ToJson

def matchesGroup (facets : Array Facet) (e : Entry) (g : Nat × Array Nat) : Bool :=
  let sel := g.2
  if sel.isEmpty then true
  else if (facets[g.1]?.map (·.op)) == some "and" then sel.all (e.tokens.contains ·)
  else sel.any (e.tokens.contains ·)

def inRange (e : Entry) (r : RangeSel) : Bool :=
  match r.lo, r.hi with
  | none, none => true
  | lo, hi =>
    match e.nums[r.range]?.join with
    | none => false
    | some v => (lo.all (· ≤ v)) && (hi.all (v ≤ ·))

/-- The query's filters, ignoring the selection of facet `skip` (for its counts). -/
def selects (facets : Array Facet) (q : Query) (skip : Option Nat) (e : Entry) : Bool :=
  q.groups.all (fun g => some g.1 == skip || matchesGroup facets e g) && q.ranges.all (inRange e)

/-- Ascending order: value (missing values last), then base before delta, then position. -/
def ascLe (i : Nat) (a b : Entry) : Bool :=
  let key (e : Entry) := (e.sorts[i]?.join, e.delta, e.pos)
  match key a, key b with
  | (va, da, pa), (vb, db, pb) =>
    if va != vb then
      match va, vb with
      | some x, some y => x < y
      | some _, none => true
      | _, _ => false
    else if da != db then !da
    else pa ≤ pb

def ordered (q : Query) (hits : List Entry) : List Entry :=
  match q.sort with
  | none => hits.mergeSort (fun a b => a.newest ≤ b.newest)
  | some i => let asc := hits.mergeSort (ascLe i); if q.desc then asc.reverse else asc

def answer (inp : Input) (q : Query) : Output :=
  let live := inp.entries.toList
  let hits := live.filter (selects inp.facets q none)
  let page := ((ordered q hits).drop (q.page * inp.pageSize)).take inp.pageSize
  let counts := (List.range inp.facets.size).toArray.map fun fi =>
    let facet := inp.facets[fi]!
    let scope := live.filter (selects inp.facets q (if facet.op == "and" then none else some fi))
    facet.values.map fun v => (scope.filter (·.tokens.contains v)).length
  { total := hits.length, ids := page.toArray.map (·.pos), counts }

def main : IO UInt32 := do
  let text ← (← IO.getStdin).readToEnd
  match Json.parse text >>= fromJson? (α := Input) with
  | .error err => IO.eprintln s!"bad input: {err}"; return 1
  | .ok inp =>
    IO.println (toJson (inp.queries.map (answer inp))).compress
    return 0
