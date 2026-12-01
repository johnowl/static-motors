/-!
# T4 — Bounded publish latency

Time is in ticks. `Wq t` and `Wm t` are the debounce windows the compressor
picks at tick `t` (they may grow and shrink with the traffic). A job opened at
`opened` whose last event came at `last` fires at a tick `t` when (`eta` in
`admin/worker.js`):

    t − last ≥ Wq t   ∨   t − opened ≥ min (Wm opened) (Wm t)

Theorem: whatever the windows do later, the job fires by `opened + Wm opened`,
so every change in it waits at most `Wm opened` ticks — the max wait in force
when the job opened (and at most the limiter's ceiling).

The original code compared with `Wm t` only; `old_rule_unbounded` shows it has
no such bound: a burst that starts after a change was made could delay it.
-/

namespace StaticSite.Latency

structure Job where
  opened : Nat
  last : Nat

/-- The firing rule, with the deadline fixed when the job opened. -/
def fires (Wq Wm : Nat → Nat) (j : Job) (t : Nat) : Prop :=
  t - j.last ≥ Wq t ∨ t - j.opened ≥ min (Wm j.opened) (Wm t)

/-- The first version: the deadline follows the current window. -/
def firesOld (Wq Wm : Nat → Nat) (j : Job) (t : Nat) : Prop :=
  t - j.last ≥ Wq t ∨ t - j.opened ≥ Wm t

/-- **T4.** The job fires at the latest at `opened + Wm opened`. -/
theorem fires_by_deadline (Wq Wm : Nat → Nat) (j : Job) :
    fires Wq Wm j (j.opened + Wm j.opened) := by
  right
  have := Nat.min_le_left (Wm j.opened) (Wm (j.opened + Wm j.opened))
  omega

/-- A change made at `e` (in the job, so `opened ≤ e`) is published within `Wm opened`. -/
theorem latency_bound (Wq Wm : Nat → Nat) (j : Job) (e : Nat) (he : j.opened ≤ e) :
    ∃ t, fires Wq Wm j t ∧ t - e ≤ Wm j.opened :=
  ⟨j.opened + Wm j.opened, fires_by_deadline Wq Wm j, by omega⟩

/-- With the limiter (`Wm t ≤ ceiling` for all `t`), no change ever waits more than `ceiling`. -/
theorem latency_ceiling (Wq Wm : Nat → Nat) (ceiling : Nat) (hc : ∀ t, Wm t ≤ ceiling)
    (j : Job) (e : Nat) (he : j.opened ≤ e) : ∃ t, fires Wq Wm j t ∧ t - e ≤ ceiling := by
  obtain ⟨t, hf, hl⟩ := latency_bound Wq Wm j e he
  exact ⟨t, hf, Nat.le_trans hl (hc _)⟩

/--
The old rule has no such bound: the job opened in calm traffic (max wait 20),
a burst started at tick 5 (max wait 60), and at tick 20 — past the calm
deadline, with events still arriving — the job does not fire.
-/
theorem old_rule_unbounded :
    ∃ (Wq Wm : Nat → Nat) (j : Job), Wm j.opened = 20 ∧ ¬ firesOld Wq Wm j (j.opened + 20) := by
  refine ⟨fun _ => 3, fun t => if t ≥ 5 then 60 else 20, ⟨0, 19⟩, rfl, ?_⟩
  simp [firesOld]

end StaticSite.Latency
