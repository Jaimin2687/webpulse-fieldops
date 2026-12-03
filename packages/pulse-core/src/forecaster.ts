import { RingBuffer } from "./ring-buffer.ts";
import { ObservationSchema, type Observation } from "./schemas.ts";

const FRESH_MS = 12_000;
const clip = (x: number) => Math.max(0, Math.min(1, x));
function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const mid = values.length >>> 1;
  return values.length % 2 === 1 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

export type Trend = Readonly<{
  level: number; slope: number; quality: number; sampleCount: number; observedAtMs: number;
}>;

class HoltSeries {
  readonly values = new RingBuffer();
  readonly times = new RingBuffer();
  readonly innovations = new RingBuffer(9);
  lastAt = -Infinity;
  level = 0;
  slope = 0;
  readonly clipFloor: number;
  constructor(clipFloor: number) { this.clipFloor = clipFloor; }

  add(atMs: number, value: number) {
    const dt = (atMs - this.lastAt) / 1000;
    if (atMs - this.lastAt > FRESH_MS) {
      this.times.clear();
      this.values.clear();
      this.innovations.clear();
    }
    this.lastAt = atMs;
    this.times.push(atMs);
    this.values.push(value);
    if (this.values.length < 5) return;
    if (this.values.length === 5) {
      const slopes = Array.from({ length: 4 }, (_, i) =>
        1000 * (this.values.at(i + 1) - this.values.at(i)) / (this.times.at(i + 1) - this.times.at(i)));
      this.slope = median(slopes);
      this.level = median(this.values.toArray().map((y, i) => y + this.slope * (atMs - this.times.at(i)) / 1000));
      return;
    }
    const prediction = this.level + dt * this.slope;
    const innovation = value - prediction;
    let cap = this.clipFloor;
    if (this.innovations.length === 9) {
      const prior = this.innovations.toArray();
      const middle = median(prior);
      cap = Math.max(cap, 4 * 1.4826 * median(prior.map(x => Math.abs(x - middle))));
    }
    this.innovations.push(innovation);
    const alpha = 1 - 0.55 ** dt;
    const beta = 1 - 0.75 ** dt;
    const nextLevel = prediction + alpha * Math.max(-cap, Math.min(cap, innovation));
    this.slope += beta * ((nextLevel - this.level) / dt - this.slope);
    this.level = nextLevel;
  }
  read(atMs: number): Trend | null {
    const age = atMs - this.lastAt;
    if (age > FRESH_MS || this.values.length < 5) return null;
    return Object.freeze({
      level: Math.max(0, this.level + this.slope * age / 1000), slope: this.slope,
      quality: Math.min(1, this.values.length / 10) * (1 - age / FRESH_MS),
      sampleCount: this.values.length, observedAtMs: this.lastAt,
    });
  }
}

export function jitterStats(samples: RingBuffer) {
  let mean = 0;
  let m2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const value = samples.at(i);
    const delta = value - mean;
    mean += delta / (i + 1);
    m2 += delta * (value - mean);
  }
  return { mean, m2, sigma: samples.length > 1 ? Math.sqrt(Math.max(0, m2) / (samples.length - 1)) : 0 };
}

export type Crossing = "unknown" | "no-crossing" | "predicted" | "breached";
export type Forecast = Readonly<{
  observation: Readonly<Observation>; rtt: Trend | null; goodput: Trend | null;
  risk: number | null; crossing: Crossing; predictedDegradationSeconds: number | null;
  jitterScore: number | null; failureFraction: number | null;
}>;

export class Forecaster {
  readonly #rtt = new HoltSeries(100);
  readonly #goodput = new HoltSeries(250_000);
  readonly #failures = new RingBuffer(10);
  readonly #jitter = new RingBuffer(16);
  #jitterScore = 0;
  #lastAt = -Infinity;
  #lastOutcomeAt = -Infinity;

  observe(input: Observation): Forecast {
    const observation = ObservationSchema.parse(input);
    const { atMs, rttMs, bps, probe, outcomes } = observation;
    if (Math.floor(atMs / 1000) <= Math.floor(this.#lastAt / 1000)) {
      throw new RangeError("Observation must advance to a new one-second bucket");
    }
    this.#lastAt = atMs;
    if (rttMs !== undefined) {
      const elapsed = atMs - this.#rtt.lastAt;
      if (elapsed > FRESH_MS) {
        this.#jitter.clear();
        this.#jitterScore = 0;
      } else {
        const difference = Math.abs(rttMs - this.#rtt.values.at(this.#rtt.values.length - 1));
        if (this.#jitter.length >= 5) {
          const { mean, sigma } = jitterStats(this.#jitter);
          const normalized = clip((difference - mean) / (3 * Math.max(1, sigma)));
          this.#jitterScore += (1 - 0.75 ** (elapsed / 1000)) * (normalized - this.#jitterScore);
        }
        this.#jitter.push(difference);
      }
      this.#rtt.add(atMs, rttMs);
    }
    if (bps !== undefined) this.#goodput.add(atMs, bps);
    if (outcomes || probe) {
      if (atMs - this.#lastOutcomeAt > FRESH_MS) this.#failures.clear();
      this.#lastOutcomeAt = atMs;
      // Explicit outcomes include this bucket's probe when present.
      for (const outcome of outcomes ?? [probe]) this.#failures.push(Number(outcome !== "success"));
    }
    const failureFraction = this.#failures.length === 10 && atMs - this.#lastOutcomeAt <= FRESH_MS
      ? this.#failures.toArray().reduce((sum, x) => sum + x, 0) / 10 : null;
    const rtt = this.#rtt.read(atMs);
    const goodput = this.#goodput.read(atMs);
    const jitterScore = rtt && this.#jitter.length >= 6 ? this.#jitterScore : null;
    let total = 0;
    let weight = 0;
    let crossingSeconds = Infinity;
    if (rtt) {
      total += 0.5 * clip((rtt.level + 15 * rtt.slope - 150) / 450);
      weight += 0.5;
      if (rtt.level >= 600) crossingSeconds = 0;
      else if (rtt.slope > 1) crossingSeconds = (600 - rtt.level) / rtt.slope;
    }
    if (goodput) {
      total += 0.25 * clip((1e6 - goodput.level - 15 * goodput.slope) / 750_000);
      weight += 0.25;
      if (goodput.level <= 250_000) crossingSeconds = 0;
      else if (goodput.slope < -1000) crossingSeconds = Math.min(crossingSeconds, (250_000 - goodput.level) / goodput.slope);
    }
    if (jitterScore !== null) { total += jitterScore * 0.10; weight += 0.10; }
    if (failureFraction !== null) { total += clip(failureFraction / 0.10) * 0.15; weight += 0.15; }
    let risk = rtt || goodput ? clip(total / weight) : null;
    if (risk !== null && observation.slowConnectionHint !== undefined) {
      risk = 0.95 * risk + 0.05 * Number(observation.slowConnectionHint);
    }
    const crossing = risk === null ? "unknown" : crossingSeconds === Infinity ? "no-crossing"
      : crossingSeconds === 0 ? "breached" : "predicted";
    if (outcomes) Object.freeze(outcomes);
    return Object.freeze({
      observation: Object.freeze(observation), risk, rtt, goodput, crossing, jitterScore, failureFraction,
      predictedDegradationSeconds: Number.isFinite(crossingSeconds) ? crossingSeconds : null,
    });
  }
}
