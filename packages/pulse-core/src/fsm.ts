import type { Forecast } from "./forecaster.ts";

export type NetworkState = "OPTIMAL" | "PRE_DEGRADATION" | "CONSTRAINED" | "OFFLINE_AUTONOMOUS" | "RECOVERY_SYNC";
export type Reason =
  | "THREE_PROBE_TIMEOUTS" | "THREE_UNREACHABLE_PROBES" | "TWO_HEALTHY_PROBES" | "TWO_REACHABLE_PROBES" | "RTT_BREACH" | "GOODPUT_BREACH"
  | "FAILURE_RATE_BREACH" | "PREDICTED_CROSSING" | "ELEVATED_RISK" | "RISK_CLEARED" | "REPLAY_RECONCILED";
export type StateTransition = Readonly<{
  atMs: number; from: NetworkState; to: NetworkState; reason: Reason; evidence: Forecast;
}>;

// Require successive *measurements* to confirm the same criterion. A missing
// metric never adds a vote; a stale measurement breaks its previous streak.
class Streak {
  count = 0;
  #lastAt = -Infinity;
  update(atMs: number, passes: boolean | undefined) {
    if (atMs - this.#lastAt > 12_000) this.count = 0;
    if (passes !== undefined) {
      this.count = passes ? Math.min(this.count + 1, 3) : 0;
      this.#lastAt = atMs;
    }
  }
}

export class NetworkController {
  #state: NetworkState = "OPTIMAL";
  #since: number | null = null;
  #lastAt = -Infinity;
  readonly #timeouts = new Streak();
  readonly #unreachable = new Streak();
  readonly #healthy = new Streak();
  readonly #reachable = new Streak();
  readonly #slow = new Streak();
  readonly #thin = new Streak();
  readonly #failed = new Streak();
  readonly #warning = new Streak();
  readonly #clear = new Streak();

  get state() { return this.#state; }
  update(evidence: Forecast, replayReconciled = false): StateTransition | null {
    const { atMs, probe, rttMs, bps, outcomes } = evidence.observation;
    if (atMs <= this.#lastAt) throw new RangeError("State observations must be ordered");
    this.#lastAt = atMs;
    this.#since ??= atMs;
    this.#timeouts.update(atMs, probe === undefined ? undefined : probe === "timeout");
    this.#unreachable.update(atMs, probe === undefined ? undefined : probe !== "success");
    this.#reachable.update(atMs, probe === undefined ? undefined : probe === "success");
    this.#healthy.update(atMs, probe === undefined ? undefined : probe === "success" && rttMs! < 350);
    this.#slow.update(atMs, rttMs === undefined ? undefined : rttMs >= 600);
    this.#thin.update(atMs, bps === undefined ? undefined : bps < 250_000);
    this.#failed.update(atMs, outcomes || probe ? evidence.failureFraction !== null && evidence.failureFraction >= 0.1 : undefined);
    const soon = evidence.predictedDegradationSeconds !== null && evidence.predictedDegradationSeconds <= 15;
    const measured = rttMs !== undefined || bps !== undefined;
    this.#warning.update(atMs, measured && evidence.risk !== null && (evidence.risk >= 0.65 || soon));
    this.#clear.update(atMs, measured && evidence.risk !== null && evidence.risk < 0.35 && !soon);

    const transition = (to: NetworkState, reason: Reason): StateTransition => {
      const event = Object.freeze({ atMs, from: this.#state, to, reason, evidence });
      this.#state = to;
      this.#since = atMs;
      this.#warning.count = this.#clear.count = this.#healthy.count = 0;
      return event;
    };
    if (this.#state !== "OFFLINE_AUTONOMOUS" && this.#unreachable.count >= 3) {
      return transition("OFFLINE_AUTONOMOUS", this.#timeouts.count >= 3 ? "THREE_PROBE_TIMEOUTS" : "THREE_UNREACHABLE_PROBES");
    }
    if (atMs - this.#since < 3000) return null;
    if (this.#state === "OFFLINE_AUTONOMOUS") {
      return this.#reachable.count >= 2 ? transition("RECOVERY_SYNC", "TWO_REACHABLE_PROBES") : null;
    }
    const breach = this.#slow.count >= 2 ? "RTT_BREACH" : this.#thin.count >= 2 ? "GOODPUT_BREACH"
      : this.#failed.count >= 2 ? "FAILURE_RATE_BREACH" : null;
    if (this.#state === "CONSTRAINED") {
      return this.#healthy.count >= 2 && !breach && this.#thin.count === 0
        ? transition("RECOVERY_SYNC", "TWO_HEALTHY_PROBES") : null;
    }
    if (breach) return transition("CONSTRAINED", breach);
    if (this.#state !== "PRE_DEGRADATION" && this.#warning.count >= 2) {
      return transition("PRE_DEGRADATION", soon ? "PREDICTED_CROSSING" : "ELEVATED_RISK");
    }
    if (this.#clear.count >= 2) {
      if (this.#state === "PRE_DEGRADATION") return transition("OPTIMAL", "RISK_CLEARED");
      if (this.#state === "RECOVERY_SYNC" && replayReconciled) return transition("OPTIMAL", "REPLAY_RECONCILED");
    }
    return null;
  }
}
