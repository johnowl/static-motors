// Signal-processing building blocks for the publisher's scheduler.
//
// The stream of change events is treated like an audio signal:
//
//   EnvelopeFollower   smooths the event rate (events/s) with separate attack
//                      and release times: it rises fast when a burst starts and
//                      decays slowly when it ends, like a compressor's detector.
//   compress()         the compressor's gain curve: below the threshold the
//                      debounce window is left alone; above it the window grows
//                      with (level / threshold)^(1 − 1/ratio). Bigger windows
//                      under load = bigger batches = more coalescing, the same
//                      trade a larger audio buffer makes (latency for throughput).
//   SchmittTrigger     turns the noisy envelope into a clean busy/calm state
//                      with two thresholds, so a rate hovering around one
//                      value does not flip the state back and forth.
//
// Two detectors, as in a compressor with a side-chain gate: the compressor's
// envelope releases fast (calm traffic gets short windows back within seconds
// of a burst ending), the busy/calm detector releases slowly (a 30-second lull
// in the middle of busy traffic is not "calm" enough to start a merge).
//   Scheduler          puts them together: the debounce windows to use now, and
//                      whether the delta segment should be merged into the base.
//
// Everything is pure and driven by explicit timestamps, so the same code runs
// in the publisher (wall clock) and in the benchmark (simulated clock).

export class EnvelopeFollower {
  constructor({ attackMs = 1000, releaseMs = 20000 } = {}) {
    Object.assign(this, { attackMs, releaseMs });
    this.value = 0;
  }

  /** Feeds the rate measured over the last dtMs; returns the envelope. */
  step(rate, dtMs) {
    const tau = rate > this.value ? this.attackMs : this.releaseMs;
    this.value += (rate - this.value) * (1 - Math.exp(-dtMs / tau));
    return this.value;
  }
}

export class SchmittTrigger {
  constructor({ on, off }) {
    if (!(off < on)) throw new Error("SchmittTrigger needs off < on");
    Object.assign(this, { on, off });
    this.state = false;
    this.flips = 0;
  }

  step(x) {
    const next = this.state ? x > this.off : x >= this.on;
    if (next !== this.state) this.flips++;
    this.state = next;
    return next;
  }
}

/** Compressor gain curve, as a multiplier ≥ 1 for the debounce windows. */
export function compress(level, { threshold, ratio }) {
  if (ratio <= 1 || level <= threshold) return 1;
  return (level / threshold) ** (1 - 1 / ratio);
}

export class Scheduler {
  constructor({
    quietMs = 3000, maxWaitMs = 20000, // the windows when traffic is calm
    threshold = 5, ratio = 4, // compressor: events/s where it starts acting, and how hard
    maxQuietMs = 15000, maxMaxWaitMs = 60000, // limiter: the longest windows ever used
    attackMs = 1000, releaseMs = 5000, // compressor's envelope follower
    busyReleaseMs = 30000, // busy/calm detector's envelope follower
    busyOn = 40, busyOff = 8, // Schmitt trigger on the envelope, events/s
    mergeAt = 2000, // delta cars: merge at the next calm moment
    mergeCeiling = 10000, // delta cars: merge now, even mid-burst
  } = {}) {
    Object.assign(this, { baseQuietMs: quietMs, baseMaxWaitMs: maxWaitMs, threshold, ratio, maxQuietMs, maxMaxWaitMs, mergeAt, mergeCeiling });
    this.envelope = new EnvelopeFollower({ attackMs, releaseMs });
    this.traffic = new EnvelopeFollower({ attackMs, releaseMs: busyReleaseMs });
    this.busy = new SchmittTrigger({ on: busyOn, off: busyOff });
    this.last = null;
  }

  /** totalEvents: a counter that only grows (events received so far). */
  observe(totalEvents, now) {
    if (this.last && now > this.last.now) {
      const dt = now - this.last.now;
      const rate = (Math.max(0, totalEvents - this.last.total) * 1000) / dt;
      this.envelope.step(rate, dt);
      this.busy.step(this.traffic.step(rate, dt));
    }
    this.last = { total: totalEvents, now };
  }

  get rate() {
    return this.envelope.value;
  }

  get gain() {
    return compress(this.envelope.value, this);
  }

  get quietMs() {
    return Math.round(Math.min(this.maxQuietMs, Math.max(this.baseQuietMs, this.baseQuietMs * this.gain)));
  }

  get maxWaitMs() {
    return Math.round(Math.min(this.maxMaxWaitMs, Math.max(this.baseMaxWaitMs, this.baseMaxWaitMs * this.gain)));
  }

  /**
   * Whether to fold the delta into the base now: "calm" when the delta is big
   * and traffic is calm, "ceiling" when it is too big to wait any longer.
   */
  mergeReason(deltaCars) {
    if (deltaCars >= this.mergeCeiling) return "ceiling";
    if (deltaCars >= this.mergeAt && !this.busy.state) return "calm";
    return null;
  }

  state() {
    return {
      rate: Math.round(this.rate * 10) / 10, traffic: Math.round(this.traffic.value * 10) / 10, busy: this.busy.state, gain: Math.round(this.gain * 100) / 100,
      quietMs: this.quietMs, maxWaitMs: this.maxWaitMs, busyOn: this.busy.on, busyOff: this.busy.off,
      mergeAt: this.mergeAt, mergeCeiling: this.mergeCeiling,
    };
  }
}
