/-!
# T2 — Dependency tracking

A template rendering is modelled as a program that reads values from the
database one at a time and may decide what to read next from what it has read
(loops over a car's features, `if car.sold`, …). `run` executes it and records
the keys it read — what the Proxy in `src/render.js` records.

The hypothesis of the real system is in the model itself: rendering is
deterministic and every read goes through `read` (i.e. through the Proxy).

Theorem: if a new state agrees with the old one on every key the old
rendering read, the new rendering is identical — same output and same reads.
So a change can only affect outputs whose recorded reads contain a changed key,
which is how the publisher picks pages to re-render (`DepsIndex.affected`).
-/

namespace StaticSite.Deps

/-- A rendering program over keys `K`, values `V`, producing `O`. -/
inductive Prog (K V O : Type) where
  | done : O → Prog K V O
  | read : K → (V → Prog K V O) → Prog K V O

variable {K V O : Type}

/-- Runs a program against a state: (output, keys read, in order). -/
def run (s : K → V) : Prog K V O → O × List K
  | .done o => (o, [])
  | .read k f => let r := run s (f (s k)); (r.1, k :: r.2)

/-- Same reads, same values ⇒ same rendering. -/
theorem run_stable (s s' : K → V) :
    ∀ p : Prog K V O, (∀ k ∈ (run s p).2, s k = s' k) → run s' p = run s p
  | .done _, _ => rfl
  | .read k f, h => by
    have hk : s k = s' k := h k (by simp [run])
    have hrest : ∀ k' ∈ (run s (f (s k))).2, s k' = s' k' := fun k' hk' => h k' (by simp [run, hk'])
    have ih := run_stable s s' (f (s k)) hrest
    simp only [run, ← hk, ih]

/--
**T2.** Outputs whose recorded reads avoid every changed key do not change:
re-rendering only the affected ones (and writing only those whose bytes
differ — the early cutoff) yields the same site as re-rendering everything.
-/
theorem unaffected_unchanged (s s' : K → V) (changed : K → Prop)
    (hsame : ∀ k, ¬ changed k → s k = s' k) (p : Prog K V O)
    (hreads : ∀ k ∈ (run s p).2, ¬ changed k) : (run s' p).1 = (run s p).1 := by
  rw [run_stable s s' p (fun k hk => hsame k (hreads k hk))]

end StaticSite.Deps
