// Allows the same benchmark to run with Node's built-in TypeScript stripping.
import { Forecaster, NetworkController } from "../src/index.ts";

const model = new Forecaster();
const fsm = new NetworkController();
const times: number[] = [];
for (let i = 0; i < 12_000; i++) {
  const observation = {
    atMs: i * 1000,
    probe: "success" as const,
    rttMs: 100 + (i % 17) * 4,
    bps: 5_000_000 - (i % 23) * 40_000,
  };
  const start = performance.now();
  fsm.update(model.observe(observation));
  if (i >= 2000) times.push(performance.now() - start);
}
times.sort((a, b) => a - b);
console.log(JSON.stringify({ samples: times.length, p50Ms: times[4999], p95Ms: times[9499] }));
