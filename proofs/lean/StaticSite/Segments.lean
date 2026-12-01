/-!
# T3 — Base + delta − tombstones

The browser never sees "the current data". It sees an immutable base index
(positions `0 … n−1`), a delta segment with the current version of every car
added or changed since (positions `n … n+m−1`), and tombstones: base positions
whose car is gone or superseded by the delta. `CatalogEngine` (src/engine.js)
answers queries with bitmap algebra over the three.

Theorems:
* `engine_eq_spec` — a filter computed as `(base ∧ ¬tombstones) ∨ delta`
  selects exactly the live cars that satisfy it;
* `engine_and`, `engine_or` — clauses can be computed separately and
  combined with AND / OR (OR inside a facet, AND across facets);
* `count_split` — counts add up: base hits not tombstoned + delta hits;
* `lt_rank_iff`, `delta_before_base`, `rank_mono` — merging a sorted base with
  delta cars placed by their insertion rank (`src/segments.js`) yields the
  value order, with ties resolved base-first: the browser never needs the
  base values to merge the two streams.
-/

namespace StaticSite.Segments

variable {α : Type}

structure Index (α : Type) where
  base : List α
  tomb : Nat → Bool
  delta : List α

variable (ix : Index α)

/-- The car at a position: base positions first, then the delta. -/
def item (p : Nat) : Option α :=
  if p < ix.base.length then ix.base[p]? else ix.delta[p - ix.base.length]?

/-- Live positions: base positions not tombstoned, and every delta position. -/
def live (p : Nat) : Bool :=
  if p < ix.base.length then !ix.tomb p else decide (p < ix.base.length + ix.delta.length)

/-- The specification: the live cars that satisfy `φ`. -/
def hit (φ : α → Bool) : Option α → Bool
  | some x => φ x
  | none => false

def spec (φ : α → Bool) (p : Nat) : Bool := live ix p && hit φ (item ix p)

/-- The base index's bitmap for `φ` (built once, immutable). -/
def baseBitmap (φ : α → Bool) (p : Nat) : Bool := hit φ ix.base[p]?

/-- The delta segment's bitmap for `φ`, at positions `n + j`. -/
def deltaBitmap (φ : α → Bool) (p : Nat) : Bool :=
  decide (ix.base.length ≤ p) && hit φ ix.delta[p - ix.base.length]?

/-- What the engine computes: `(base ∧ ¬tombstones) ∨ delta`. -/
def engine (φ : α → Bool) (p : Nat) : Bool :=
  (baseBitmap ix φ p && !ix.tomb p) || deltaBitmap ix φ p

theorem engine_below (φ : α → Bool) (p : Nat) (h : p < ix.base.length) :
    engine ix φ p = (hit φ ix.base[p]? && !ix.tomb p) := by
  simp [engine, baseBitmap, deltaBitmap, Nat.not_le.mpr h]

theorem engine_above (φ : α → Bool) (p : Nat) (h : ix.base.length ≤ p) :
    engine ix φ p = hit φ ix.delta[p - ix.base.length]? := by
  simp [engine, baseBitmap, deltaBitmap, h, hit]

/-- **T3a.** The bitmap algebra selects exactly the live cars that satisfy the filter. -/
theorem engine_eq_spec (φ : α → Bool) (p : Nat) : engine ix φ p = spec ix φ p := by
  by_cases h : p < ix.base.length
  · rw [engine_below ix φ p h]
    simp only [spec, live, item, h, ↓reduceIte]
    cases ix.base[p]? <;> cases ix.tomb p <;> simp [hit]
  · have h' : ix.base.length ≤ p := Nat.le_of_not_lt h
    rw [engine_above ix φ p h']
    simp only [spec, live, item, h, ↓reduceIte]
    by_cases hd : p < ix.base.length + ix.delta.length
    · simp only [hd, decide_true, Bool.true_and]
    · have : ix.delta[p - ix.base.length]? = none := List.getElem?_eq_none (by omega)
      simp [hd, this, hit]

/-- **T3b.** AND of clauses (across facets) can be computed bitmap by bitmap. -/
theorem engine_and (φ ψ : α → Bool) (p : Nat) :
    engine ix (fun x => φ x && ψ x) p = (engine ix φ p && engine ix ψ p) := by
  by_cases h : p < ix.base.length
  · simp only [engine_below ix _ p h]
    cases ix.base[p]? <;> cases ix.tomb p <;> simp [hit]
  · simp only [engine_above ix _ p (Nat.le_of_not_lt h)]
    cases ix.delta[p - ix.base.length]? <;> simp [hit]

/-- **T3b.** OR of values (inside a facet) can be computed bitmap by bitmap. -/
theorem engine_or (φ ψ : α → Bool) (p : Nat) :
    engine ix (fun x => φ x || ψ x) p = (engine ix φ p || engine ix ψ p) := by
  by_cases h : p < ix.base.length
  · simp only [engine_below ix _ p h]
    cases ix.base[p]? <;> cases ix.tomb p <;> simp [hit]
  · simp only [engine_above ix _ p (Nat.le_of_not_lt h)]
    cases ix.delta[p - ix.base.length]? <;> simp [hit]

/-- **T3c.** Counts add up: base hits that are not tombstoned, plus delta hits. -/
theorem count_split (φ : α → Bool) :
    ((List.range (ix.base.length + ix.delta.length)).filter (engine ix φ)).length
      = ((List.range ix.base.length).filter (fun p => hit φ ix.base[p]? && !ix.tomb p)).length
        + ((List.range ix.delta.length).filter (fun j => hit φ ix.delta[j]?)).length := by
  rw [List.range_add, List.filter_append, List.length_append, List.filter_map, List.length_map]
  congr 2
  · apply List.filter_congr
    intro p hp
    exact engine_below ix φ p (List.mem_range.mp hp)
  · apply List.filter_congr
    intro j _
    simp only [Function.comp_apply]
    rw [engine_above ix φ _ (Nat.le_add_right _ _)]
    simp

-- ------------------------------------------------------------------ sorting

/-- Insertion rank of a delta value: base values `≤` it (ties: base first). -/
def rank (x : Int) (sorted : List Int) : Nat := (sorted.filter (fun b => decide (b ≤ x))).length

theorem rank_cons (x a : Int) (l : List Int) :
    rank x (a :: l) = if a ≤ x then rank x l + 1 else rank x l := by
  unfold rank
  by_cases h : a ≤ x <;> simp [h]

/-- In a sorted base, the first `rank x` values are exactly those `≤ x`. -/
theorem lt_rank_iff (x : Int) :
    ∀ (l : List Int), l.Pairwise (· ≤ ·) → ∀ (i : Nat) (hi : i < l.length), i < rank x l ↔ l[i] ≤ x
  | [], _, i, hi => absurd hi (Nat.not_lt_zero i)
  | a :: l, hs, i, hi => by
    rw [List.pairwise_cons] at hs
    obtain ⟨hmin, hs⟩ := hs
    rw [rank_cons]
    by_cases ha : a ≤ x
    · simp only [ha, ↓reduceIte]
      cases i with
      | zero => simp [ha]
      | succ k =>
        have := lt_rank_iff x l hs k (by simpa using hi)
        simp only [List.getElem_cons_succ]
        omega
    · have hzero : rank x l = 0 := by
        unfold rank
        rw [List.length_eq_zero_iff, List.filter_eq_nil_iff]
        intro b hb
        have := hmin b hb
        simp only [decide_eq_true_eq]
        omega
      simp only [ha, ↓reduceIte, hzero]
      cases i with
      | zero => simp; omega
      | succ k =>
        have := hmin _ (List.getElem_mem (l := l) (by simpa using hi))
        simp only [List.getElem_cons_succ]
        omega

/--
**T3d.** Merge keys: base car at sorted index `i` ↦ `2i+1`, delta car with rank `r` ↦ `2r`.
The delta car comes first exactly when its value is smaller — on ties the base car wins.
-/
theorem delta_before_base (sorted : List Int) (hs : sorted.Pairwise (· ≤ ·)) (x : Int)
    (i : Nat) (hi : i < sorted.length) :
    2 * rank x sorted < 2 * i + 1 ↔ x < sorted[i] := by
  have := lt_rank_iff x sorted hs i hi
  constructor
  · intro h; omega
  · intro h; omega

/-- A larger value never gets a smaller rank. -/
theorem rank_mono (sorted : List Int) {x y : Int} (hxy : x ≤ y) : rank x sorted ≤ rank y sorted := by
  induction sorted with
  | nil => simp [rank]
  | cons a l ih =>
    rw [rank_cons, rank_cons]
    by_cases ha : a ≤ x
    · have : a ≤ y := Int.le_trans ha hxy
      simp only [ha, this, ↓reduceIte]; omega
    · by_cases hb : a ≤ y <;> simp only [ha, hb, ↓reduceIte] <;> omega

/-- **T3d.** Between delta cars, a smaller rank means a smaller value: ranks agree with values. -/
theorem rank_lt_value (sorted : List Int) {x y : Int} (h : rank x sorted < rank y sorted) : x < y := by
  by_cases hxy : y ≤ x
  · have := rank_mono sorted hxy; omega
  · omega

end StaticSite.Segments
