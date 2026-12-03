import { describe, expect, it } from "vitest";
import { Forecaster, NetworkController, RingBuffer, jitterStats, type Forecast, type Observation } from "../src/index.ts";

const probe = (atMs: number, rttMs: number): Observation => ({ atMs, rttMs, probe: "success" });
function feed(model: Forecaster, observations: Observation[]) {
  return observations.map(s => model.observe(s));
}

describe("fixed-memory measurements", () => {
  it("overwrites the oldest of 128 slots and rejects invalid indexes and values", () => {
    const ring = new RingBuffer();
    for (let i = 0; i < 140; i++) ring.push(i);
    expect(ring.toArray()).toEqual(Array.from({ length: 128 }, (_, i) => i + 12));
    expect(() => ring.at(128)).toThrow();
    expect(() => ring.at(-1)).toThrow();
    expect(() => ring.push(NaN)).toThrow();
    expect(() => new RingBuffer(0)).toThrow();
    ring.clear();
    expect(ring.length).toBe(0);
  });
  it("computes Welford statistics before and after eviction", () => {
    const ring = new RingBuffer(5);
    expect(jitterStats(ring).sigma).toBe(0);
    [1,2,3,4,5].forEach(x => ring.push(x));
    expect(jitterStats(ring)).toEqual({ mean: 3, m2: 10, sigma: Math.sqrt(2.5) });
    ring.push(6);
    expect(jitterStats(ring).mean).toBe(4);
  });
});

describe("forecast arithmetic", () => {
  it("recovers a linear ramp over irregular intervals and rejects premature estimates", () => {
    const seq = feed(new Forecaster(), [0,1,2,4,7].map(t => probe(1000*t, 100 + 25*t)));
    expect(seq.slice(0,4).every(f => f.risk === null && f.crossing === "unknown")).toBe(true);
    expect(seq[4]?.rtt).toMatchObject({ level: 275, slope: 25, quality: .5 });
    expect(seq[4]?.predictedDegradationSeconds).toBe(13);
    const regular = feed(new Forecaster(), [100,125,150,175,200,225,250].map((v,i) => probe(1000*i,v)));
    expect(regular.slice(4).map(f => f.predictedDegradationSeconds)).toEqual([16,15,14]);
  });
  it("forecast lead falls to zero after crossing; handles absent RTT", () => {
    const seq = feed(new Forecaster(), Array.from({ length: 17 }, (_, i) =>
      ({ atMs: i * 1000, bps: 1_650_000 - 100_000*i })));
    expect(seq[4]?.predictedDegradationSeconds).toBe(10);
    expect(seq[14]?.crossing).toBe("breached");
    expect(seq[14]?.predictedDegradationSeconds).toBe(0);
  });
  it("chooses the earliest crossing across both channels", () => {
    const seq = feed(new Forecaster(), Array.from({ length: 6 }, (_, i) =>
      ({ ...probe(i*1000,100+25*i), bps: 1_650_000-100_000*i })));
    expect(seq[5]?.predictedDegradationSeconds).toBe(9);
  });
  it("bounds single-sample innovations, maintains a jitter baseline and records raw evidence", () => {
    const m = new Forecaster();
    const seq = feed(m, Array.from({ length: 20 }, (_, i) => probe(i*1000,100)));
    expect(seq[19]).toMatchObject({ risk: 0, crossing: "no-crossing", failureFraction: 0 });
    const spike = m.observe({ ...probe(20000,5000), slowConnectionHint: true });
    expect(spike.rtt?.level).toBeCloseTo(145);
    expect(spike.observation.rttMs).toBe(5000);
    expect(spike.jitterScore).toBeCloseTo(.25);
    expect(spike.risk).toBeLessThan(.65);
    expect(Object.isFrozen(spike.rtt)).toBe(true);
  });
  it("decays freshness and rewarms stale channels independently", () => {
    const m = new Forecaster();
    feed(m, Array.from({ length: 10 }, (_, i) => probe(i*1000,100)));
    expect(m.observe({ atMs:15000, bps: 1e6 }).rtt?.quality).toBe(.5);
    const stale = m.observe({ atMs:22000, bps: 1e6 });
    expect(stale.rtt).toBeNull();
    expect(stale.failureFraction).toBeNull();
    expect(m.observe(probe(23000, 120)).rtt).toBeNull();
  });
  it("maintains a ten-attempt failure fraction and keeps optional priors bounded", () => {
    const m = new Forecaster();
    feed(m, [0,1,2,3,4].map(i=>probe(i*1000,100)));
    const f = m.observe({ ...probe(5000,100), outcomes:["failure","success","success","success","success","success"], slowConnectionHint:false });
    expect(f.failureFraction).toBe(.1);
    expect(f.risk).toBeCloseTo(.95*.15/.65);
    expect(Object.isFrozen(f.observation.outcomes)).toBe(true);
    const clean = feed(new Forecaster(), Array.from({length:6}, (_,i)=>({...probe(i*1000,100), bps:2e6, slowConnectionHint:true})));
    expect(clean[5]?.risk).toBe(.05);
  });
  it("validates monotonic buckets and caller evidence", () => {
    const m = new Forecaster();
    m.observe(probe(1200,100));
    expect(()=>m.observe(probe(1550,101))).toThrow();
    expect(()=>m.observe(probe(100,101))).toThrow();
    expect(()=>m.observe(probe(2200,NaN))).toThrow();
    expect(()=>m.observe({ atMs:3000,slowConnectionHint:true })).toThrow();
    expect(()=>m.observe({ atMs:3000,rttMs:100,probe:"timeout" })).toThrow();
    expect(()=>m.observe({...probe(3000,100), profile:"tunnel"} as Observation)).toThrow();
  });
});

const evidence = (atMs: number, risk: number | null, overrides: Partial<Forecast> = {}): Forecast => ({
  observation: probe(atMs, 100), rtt: null, goodput: null, risk, crossing: "no-crossing",
  predictedDegradationSeconds: null, jitterScore:null, failureFraction:null, ...overrides,
});

describe("state controller", () => {
  it("requires sustained risk, dwell and two clear observations", () => {
    const ctl = new NetworkController();
    const risks = [.65,.33,.68,.33,.70,.70,.32,.33,.34];
    const edges = risks.flatMap((r,i)=>ctl.update(evidence(i*1000,r)) ?? []);
    expect(edges.map(e=>[e.atMs,e.to,e.reason])).toEqual([
      [5000,"PRE_DEGRADATION","ELEVATED_RISK"], [8000,"OPTIMAL","RISK_CLEARED"],
    ]);
    expect(Object.isFrozen(edges[0])).toBe(true);
    expect(()=>ctl.update(evidence(8000,0))).toThrow();
  });
  it("warns on a finite crossing even with low composite risk", () => {
    const ctl = new NetworkController();
    const edges = [0,1,2,3].flatMap(i => ctl.update(evidence(i*1000,.2,{ predictedDegradationSeconds:14,crossing:"predicted" })) ?? []);
    expect(edges[0]?.reason).toBe("PREDICTED_CROSSING");
  });
  it.each(["RTT_BREACH","GOODPUT_BREACH","FAILURE_RATE_BREACH"])("confirms %s on two measurements", reason => {
    const ctl = new NetworkController();
    ctl.update(evidence(0,null));
    const input = (atMs:number): Forecast => {
      if (reason === "RTT_BREACH") return evidence(atMs,.7,{observation:probe(atMs,690)});
      if (reason === "GOODPUT_BREACH") return evidence(atMs,.7,{observation:{atMs,bps:150000}});
      return evidence(atMs,.7,{observation:{atMs,outcomes:["failure"]},failureFraction:.2});
    };
    expect(ctl.update(input(3000))).toBeNull();
    expect(ctl.update(input(4000))?.reason).toBe(reason);
    expect(ctl.state).toBe("CONSTRAINED");
  });
  it("reconciles a constrained run before declaring optimal", () => {
    const ctl = new NetworkController();
    ctl.update(evidence(0,null));
    for (const t of [3000,4000]) ctl.update(evidence(t,.8,{observation:probe(t,800)}));
    expect(ctl.update(evidence(6000,0))).toBeNull();
    expect(ctl.update(evidence(7000,0))?.to).toBe("RECOVERY_SYNC");
    for (const t of [8000,9000,10000]) expect(ctl.update(evidence(t,0))).toBeNull();
    expect(ctl.update(evidence(11000,0),true)?.reason).toBe("REPLAY_RECONCILED");
  });
  it("preempts dwell for three probe timeouts and recovers on probes alone", () => {
    const ctl = new NetworkController();
    const update = (observation: Observation) => ctl.update(evidence(observation.atMs,null,{observation}));
    const timeout = (atMs: number):Observation=>({atMs,probe:"timeout"});
    update(timeout(0)); update(timeout(1000));
    expect(update(timeout(2000))?.to).toBe("OFFLINE_AUTONOMOUS");
    expect(update({atMs:5000,bps:2e6})).toBeNull();
    expect(update(probe(6000,120))).toBeNull();
    expect(update(probe(7000,100))?.to).toBe("RECOVERY_SYNC");
  });
  it("does not carry stale breach votes into the next session", () => {
    const ctl = new NetworkController();
    ctl.update(evidence(0,.8,{observation:probe(0,800)}));
    expect(ctl.update(evidence(14000,.8,{observation:probe(14000,800)}))).toBeNull();
  });
  it("reopens replay after two uncached replies even when RTT stays above 350 ms", () => {
    const model = new Forecaster();
    const controller = new NetworkController();
    const update = (observation: Observation) => controller.update(model.observe(observation));
    update({atMs: 0, probe: "timeout"});
    update({atMs: 3000, probe: "timeout"});
    expect(update({atMs: 6000, probe: "timeout"})?.to).toBe("OFFLINE_AUTONOMOUS");
    expect(update({atMs: 9000, probe: "success", rttMs: 680})).toBeNull();
    expect(update({atMs: 12000, probe: "success", rttMs: 720})).toMatchObject({
      to: "RECOVERY_SYNC", reason: "TWO_REACHABLE_PROBES",
    });
  });
});
