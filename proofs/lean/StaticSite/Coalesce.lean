/-!
# T1 — Coalescing

The outbox (`recordChange` in `admin/db.js`) keeps, for every key (car, field)
touched since the job opened, the value it had **before its first touch**. When
the job runs it publishes the keys whose current value differs from that value.

Theorem: this is exactly the set of keys whose value differs between the state
when the job opened and the state when it runs — no matter how many events
happened in between, in which order, or how often a key changed. Intermediate
values (10 → 20 → 30) and changes that cancel out (10 → 20 → 10) never matter.
-/

set_option linter.unusedSectionVars false

namespace StaticSite.Coalesce

variable {K V : Type} [DecidableEq K] [DecidableEq V]

/-- The database: a value for every key (a key is a (car, field) pair). -/
abbrev State (K V : Type) := K → V

/-- One change event: `key` gets `value`. -/
structure Event (K V : Type) where
  key : K
  value : V

def apply (s : State K V) (e : Event K V) : State K V :=
  fun k => if k = e.key then e.value else s k

/-- The outbox: (key, value before its first touch), one entry per touched key. -/
abbrev Outbox (K V : Type) := List (K × V)

def touched (ob : Outbox K V) (k : K) : Bool := ob.any (fun p => decide (p.1 = k))

/-- `recordChange`: the first touch of a key records its current value. -/
def record (ob : Outbox K V) (s : State K V) (e : Event K V) : Outbox K V :=
  if touched ob e.key then ob else ob ++ [(e.key, s e.key)]

/-- Processes events: the row is updated and the outbox recorded, as the API does. -/
def process : State K V × Outbox K V → List (Event K V) → State K V × Outbox K V
  | sob, [] => sob
  | (s, ob), e :: es => process (apply s e, record ob s e) es

/-- What the job publishes: touched keys whose value differs from the recorded one. -/
def effective (s : State K V) (ob : Outbox K V) : List K :=
  (ob.filter (fun p => decide (s p.1 ≠ p.2))).map (·.1)

/-- The invariant: recorded values are the original ones, and untouched keys are unchanged. -/
def Inv (s₀ : State K V) (sob : State K V × Outbox K V) : Prop :=
  (∀ p ∈ sob.2, p.2 = s₀ p.1) ∧ (∀ k, touched sob.2 k = false → sob.1 k = s₀ k)

theorem touched_iff (ob : Outbox K V) (k : K) : touched ob k = true ↔ ∃ v, (k, v) ∈ ob := by
  unfold touched
  simp only [List.any_eq_true, decide_eq_true_eq]
  constructor
  · rintro ⟨⟨k', v⟩, h, rfl⟩; exact ⟨v, h⟩
  · rintro ⟨v, h⟩; exact ⟨(k, v), h, rfl⟩

theorem inv_step (s₀ : State K V) (s : State K V) (ob : Outbox K V) (e : Event K V)
    (h : Inv s₀ (s, ob)) : Inv s₀ (apply s e, record ob s e) := by
  obtain ⟨hrec, huntouched⟩ := h
  by_cases ht : touched ob e.key = true
  · -- already touched: the outbox does not change
    have hob : record ob s e = ob := by simp [record, ht]
    refine ⟨by simpa [hob] using hrec, ?_⟩
    intro k hk
    rw [hob] at hk
    have hne : k ≠ e.key := by
      intro hke; subst hke; rw [ht] at hk; exact Bool.noConfusion hk
    simp only [apply, hne, ↓reduceIte]; exact huntouched k hk
  · -- first touch: records the value it has now, which is still the original one
    have ht' : touched ob e.key = false := by simpa using ht
    have hob : record ob s e = ob ++ [(e.key, s e.key)] := by simp [record, ht']
    refine ⟨?_, ?_⟩
    · intro p hp
      simp only [hob, List.mem_append, List.mem_singleton] at hp
      rcases hp with hp | rfl
      · exact hrec p hp
      · exact huntouched e.key ht'
    · intro k hk
      rw [hob] at hk
      have hk1 : touched ob k = false := by
        unfold touched at hk ⊢; simp only [List.any_append, Bool.or_eq_false_iff] at hk; exact hk.1
      have hne : k ≠ e.key := by
        intro hke; subst hke
        unfold touched at hk; simp at hk
      simp only [apply, hne, ↓reduceIte]; exact huntouched k hk1

theorem inv_process (s₀ : State K V) :
    ∀ (es : List (Event K V)) (sob : State K V × Outbox K V), Inv s₀ sob → Inv s₀ (process sob es)
  | [], _, h => h
  | e :: es, (s, ob), h => inv_process s₀ es _ (inv_step s₀ s ob e h)

/--
**T1.** After any sequence of events, the job publishes exactly the keys whose
value now differs from the value when the job opened.
-/
theorem effective_iff (s₀ : State K V) (es : List (Event K V)) (k : K) :
    let r := process (s₀, []) es
    k ∈ effective r.1 r.2 ↔ r.1 k ≠ s₀ k := by
  intro r
  have hinv : Inv s₀ r := inv_process s₀ es (s₀, []) ⟨by simp, fun _ _ => rfl⟩
  obtain ⟨hrec, huntouched⟩ := hinv
  unfold effective
  simp only [List.mem_map, List.mem_filter, decide_eq_true_eq]
  constructor
  · rintro ⟨⟨k', v⟩, ⟨hmem, hne⟩, rfl⟩
    have := hrec _ hmem
    simp only at this hne ⊢
    rw [← this]; exact hne
  · intro hne
    cases ht : touched r.2 k with
    | false => exact absurd (huntouched k ht) hne
    | true =>
      obtain ⟨v, hv⟩ := (touched_iff r.2 k).1 ht
      have hv0 : v = s₀ k := hrec _ hv
      exact ⟨(k, v), ⟨hv, by simp only; rw [hv0]; exact hne⟩, rfl⟩

/-- 10 → 20 → 10 publishes nothing. -/
example : effective (process (fun _ : Fin 1 => (10 : Nat), [])
    [⟨0, 20⟩, ⟨0, 10⟩]).1 (process (fun _ : Fin 1 => (10 : Nat), []) [⟨0, 20⟩, ⟨0, 10⟩]).2 = [] := by
  decide

end StaticSite.Coalesce
