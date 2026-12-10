/** Local, process-lifetime timings only. Neither a provider quota estimate nor a queue owner. */
export type OrchestrationStage = 'inputClaim' | 'inputAck' | 'events' | 'queueWait'
  | 'handoffCapture' | 'handoffCommit' | 'workerStartup';
type Sample = { at: number; ms: number };
type Summary = { count: number; p50Ms: number | null; p95Ms: number | null };
export type OrchestrationLatencies = Record<OrchestrationStage, Summary>;
export type AdaptiveCapacityChange = { at: number; from: number; to: number; reason: 'slow-local-claims' | 'healthy-local-claims' };

const SAMPLE_LIMIT = 64;
const SAMPLE_AGE_MS = 10 * 60_000;
const CONTROL_WINDOW_MS = 2 * 60_000;
const CONTROL_SAMPLES = 8;
const CONTROL_COOLDOWN_MS = 60_000;
const SLOW_MS = 750;
const HEALTHY_MS = 250;

function recent(samples: Sample[], now: number, age: number): Sample[] {
  return samples.filter(sample => sample.at <= now && now - sample.at <= age);
}

function percentile(sorted: number[], fraction: number): number | null {
  return sorted.length ? sorted[Math.ceil(sorted.length * fraction) - 1]! : null;
}

export class OrchestrationMetrics {
  private readonly samples: Record<OrchestrationStage, Sample[]> = {
    inputClaim: [], inputAck: [], events: [], queueWait: [],
    handoffCapture: [], handoffCommit: [], workerStartup: []
  };
  private configured = 0;
  private adaptive = false;
  private effective = 0;
  private control: Sample[] = [];
  private healthyWindows = 0;
  private healthyAt: number | null = null;
  private changedAt: number | null = null;
  private lastChange: AdaptiveCapacityChange | null = null;

  /** A setting change starts a new experiment at the user's configured ceiling. */
  configure(cap: number, adaptive: boolean): number {
    adaptive = cap > 0 && adaptive;
    if (cap !== this.configured || adaptive !== this.adaptive) {
      this.configured = cap;
      this.adaptive = adaptive;
      this.effective = cap;
      this.changedAt = null;
      this.lastChange = null;
      this.clearEvidence();
    }
    return this.effective;
  }

  clearEvidence(): void {
    this.control = [];
    this.healthyWindows = 0;
    this.healthyAt = null;
  }

  /** Only the local claim handler's service time controls the cap. The other stages measure
   * different work and may include provider time or waiting caused by the cap itself. */
  record(stage: OrchestrationStage, durationMs: number, now: number, paused: boolean): boolean {
    if (!Number.isFinite(durationMs) || durationMs < 0 || !Number.isFinite(now)) return false;
    const sample = { at: now, ms: durationMs };
    const values = recent(this.samples[stage], now, SAMPLE_AGE_MS);
    values.push(sample);
    this.samples[stage] = values.slice(-SAMPLE_LIMIT);
    if (!this.adaptive || paused || stage !== 'inputClaim') return false;
    if (this.changedAt !== null && now < this.changedAt) {
      this.changedAt = now;
      this.clearEvidence();
    }
    if (this.changedAt !== null && now - this.changedAt < CONTROL_COOLDOWN_MS) return false;

    const previous = this.control;
    this.control = recent(previous, now, CONTROL_WINDOW_MS);
    if (previous.length !== this.control.length || (this.healthyAt !== null &&
        (now < this.healthyAt || now - this.healthyAt > CONTROL_WINDOW_MS))) {
      this.healthyWindows = 0;
      this.healthyAt = null;
    }
    this.control.push(sample);
    if (this.control.length < CONTROL_SAMPLES) return false;
    const sorted = this.control.map(entry => entry.ms).sort((a, b) => a - b);
    this.control = [];
    // A lone expensive claim cannot reduce the cap: at least three of eight must be slow.
    // Reopening requires two clean windows, so an isolated fast burst cannot undo a reduction.
    const slow = percentile(sorted, 0.75)! >= SLOW_MS;
    const healthy = percentile(sorted, 0.95)! <= HEALTHY_MS;
    this.healthyWindows = healthy ? this.healthyWindows + 1 : 0;
    this.healthyAt = healthy ? now : null;
    const next = slow ? Math.max(1, this.effective - 1)
      : this.healthyWindows >= 2 ? Math.min(this.configured, this.effective + 1) : this.effective;
    if (next === this.effective) {
      if (this.effective === this.configured) this.clearEvidence();
      return false;
    }
    this.lastChange = { at: now, from: this.effective, to: next, reason: slow ? 'slow-local-claims' : 'healthy-local-claims' };
    this.effective = next;
    this.changedAt = now;
    this.clearEvidence();
    return true;
  }

  capacityChange(): AdaptiveCapacityChange | null {
    return this.lastChange && { ...this.lastChange };
  }

  snapshot(now: number): OrchestrationLatencies {
    const summarize = (stage: OrchestrationStage): Summary => {
      const values = recent(this.samples[stage], now, SAMPLE_AGE_MS);
      this.samples[stage] = values;
      const sorted = values.map(sample => sample.ms).sort((a, b) => a - b);
      return { count: sorted.length, p50Ms: percentile(sorted, 0.5), p95Ms: percentile(sorted, 0.95) };
    };
    return { inputClaim: summarize('inputClaim'), inputAck: summarize('inputAck'),
      events: summarize('events'), queueWait: summarize('queueWait'),
      handoffCapture: summarize('handoffCapture'), handoffCommit: summarize('handoffCommit'),
      workerStartup: summarize('workerStartup') };
  }
}
