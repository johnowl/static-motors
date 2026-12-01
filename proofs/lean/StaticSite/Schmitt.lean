/-!
# T5 — The Schmitt trigger does not chatter

`step` is `SchmittTrigger.step` in `src/control.js`: busy turns on when the
signal reaches `on` and off only when it falls to `off` (`off < on`).

Theorem: over any signal, the number of state flips is bounded by the
signal's total variation divided by the width of the band, plus one:

    (on − off) · flips n ≤ TV n + (on − off)

Noise smaller than the band cannot flip the state at all, however long it
lasts. A single-threshold comparator has no such bound: arbitrarily small
noise around the threshold flips it at every sample.

Rates are integers here (events/s scaled by any constant); the theorem holds
for every sequence, so it does not depend on how the envelope is computed.
-/

namespace StaticSite.Schmitt

def step (on off : Int) (busy : Bool) (x : Int) : Bool :=
  if busy then off < x else on ≤ x

/-- The state after each sample; it starts calm. -/
def states (on off : Int) (e : Nat → Int) : Nat → Bool
  | 0 => false
  | n + 1 => step on off (states on off e n) (e (n + 1))

def flips (on off : Int) (e : Nat → Int) : Nat → Nat
  | 0 => 0
  | n + 1 => flips on off e n + if states on off e (n + 1) = states on off e n then 0 else 1

def dist (a b : Int) : Int := if a ≤ b then b - a else a - b

/-- Total variation of the signal up to sample `n`. -/
def tv (e : Nat → Int) : Nat → Int
  | 0 => 0
  | n + 1 => tv e n + dist (e n) (e (n + 1))

/-- How far the signal still is from flipping the state, capped at the band width. -/
def potential (on off : Int) (e : Nat → Int) (n : Nat) : Int :=
  if states on off e n then min (e n - off) (on - off) else min (on - e n) (on - off)

/-- One sample: a flip costs `on − off`, paid by the distance travelled and the potential. -/
theorem step_key (on off : Int) (e : Nat → Int) (n : Nat) :
    (if states on off e (n + 1) = states on off e n then 0 else on - off) + potential on off e n
      ≤ dist (e n) (e (n + 1)) + potential on off e (n + 1) := by
  have hstep : states on off e (n + 1) = step on off (states on off e n) (e (n + 1)) := rfl
  unfold potential
  rw [hstep]
  cases hs : states on off e n
  · by_cases hb : on ≤ e (n + 1)
    · have h : step on off false (e (n + 1)) = true := by simp [step, hb]
      rw [h]
      simp only [Bool.true_eq_false, Bool.false_eq_true, ↓reduceIte, dist, Int.min_def]
      (repeat' split) <;> omega
    · have h : step on off false (e (n + 1)) = false := by simp [step, hb]
      rw [h]
      simp only [Bool.false_eq_true, ↓reduceIte, dist, Int.min_def]
      (repeat' split) <;> omega
  · by_cases hb : off < e (n + 1)
    · have h : step on off true (e (n + 1)) = true := by simp [step, hb]
      rw [h]
      simp only [↓reduceIte, dist, Int.min_def]
      (repeat' split) <;> omega
    · have h : step on off true (e (n + 1)) = false := by simp [step, hb]
      rw [h]
      simp only [Bool.false_eq_true, ↓reduceIte, dist, Int.min_def]
      (repeat' split) <;> omega

theorem invariant (on off : Int) (e : Nat → Int) (n : Nat) :
    (on - off) * flips on off e n + potential on off e 0 ≤ tv e n + potential on off e n := by
  induction n with
  | zero => simp [flips, tv]
  | succ n ih =>
    have key := step_key on off e n
    have hf : (on - off) * (flips on off e (n + 1) : Int) = (on - off) * (flips on off e n : Int)
        + (if states on off e (n + 1) = states on off e n then 0 else on - off) := by
      simp only [flips]; split <;> simp [Int.mul_add]
    simp only [tv]
    rw [hf]
    generalize (on - off) * (flips on off e n : Int) = A at ih ⊢
    generalize (if states on off e (n + 1) = states on off e n then 0 else on - off) = B at key ⊢
    omega

/-- **T5.** Flips are bounded by total variation over the band width (signal starting below `on`). -/
theorem flips_bound (on off : Int) (e : Nat → Int) (hband : off < on) (h0 : e 0 ≤ on) (n : Nat) :
    (on - off) * flips on off e n ≤ tv e n + (on - off) := by
  have hinv := invariant on off e n
  have hp0 : 0 ≤ potential on off e 0 := by
    simp only [potential, states, Bool.false_eq_true, ↓reduceIte, Int.min_def]; split <;> omega
  have hpn : potential on off e n ≤ on - off := by
    unfold potential; split <;> exact Int.min_le_right _ _
  omega

/-- Noise inside the band never flips the state. -/
example : flips 40 8 (fun n => if n % 2 = 0 then 20 else 30) 100 = 0 := by decide

end StaticSite.Schmitt
