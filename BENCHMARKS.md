# WebPulse Phase 1 verification

Run on macOS 27.2.1 with workspace-local Node 24.23.0 and pnpm 10.33.2. `pnpm typecheck` and `pnpm lint` passed. `pnpm test` passed 30 tests in seven files. `pnpm coverage` reported 100% statement, branch, function and line coverage for the two shared packages. The four API integration cases also passed against a temporary localhost Redis instance.

## Forecast and control

`pnpm bench:phase1` recorded 0.002916 ms p50 and 0.003208 ms p95 across 10,000 forecast and controller updates after 2,000 warmup iterations in Node. Timings include observation validation and are subject to host scheduling.

One-second synthetic observations with seed 42026 entered PRE_DEGRADATION at 14 s, 14 s before the tunnel blackout. Under the elevator fixture the controller entered CONSTRAINED once, recovered once after the interrupted period, and returned to OPTIMAL. The elevator run never entered the predictive or offline states. These are deterministic fixture results. The browser workload and end-to-end warning performance are pending later phases.

## Local HTTP measurements

curl against the default clean run returned an uncached 64-byte probe and confirmed Server-Timing and negotiated Content-Encoding headers.

| Asset snapshot coding | Downloaded body bytes | Elapsed on localhost |
|---|---:|---:|
| identity | 79,508 | 2.222 ms |
| Brotli | 7,745 | 2.057 ms |
| gzip | 8,158 | 1.857 ms |
| zstd | 8,375 | 2.186 ms |

A custom 80 kbit/s outbound link delivered 17,468 micro-tier bytes in 1.341 s with an initial 4,096-byte burst budget. A raw-tier request stopped by curl at about 204 ms received 2,000 bytes. Server metrics counted one interrupted request. The server byte counter measures chunks handed to its response stream and can include queued bytes the client never received. In this run it counted 2,250 bytes for the aborted response.

Replaying the same gzip batch over HTTP returned the original receipt with server sequence 1. Replay count changed from zero to one while the snapshot version remained 1. Use `pnpm start` and the run/session contract in [ARCHITECTURE.md](ARCHITECTURE.md) to reproduce the HTTP checks.

## Browser benchmark campaign

Five paired runs per network profile used separate Chrome page contexts for each pair and separately scoped server, Cache API and IndexedDB state within each pair. Both modes used network-only browser HTTP requests plus the predictive mode’s explicit Service Worker cache. Each pair used alternating mode order and 60 seconds per mode with seed 42026. Up to eight pairs shared an Apple M4 MacBook Air (16 GB, macOS 27.2.1) and the same production Docker Compose stack. The run metadata and action traces are in [benchmarks/release](benchmarks/release).

The benchmark verified complete incident payloads against the server ledger. Latencies are the medians of per-run p95 values for successful actions. Counts show the sum across runs. Bandwidth savings are the median of paired percentage differences.

| Profile | Reports committed, reactive → predictive | Successful action p95, reactive → predictive | Encoded bytes, reactive → predictive | Byte savings |
|---|---:|---:|---:|---:|
| COMMUTER_TUNNEL | 30/50 → 50/50 | 1,256.60 ms → 604.90 ms | 2,647,501 → 2,427,928 | 8.29% |
| CONGESTED_CELL_3G | 50/50 → 50/50 | 8,536.60 ms → 595.20 ms | 747,747 → 879,334 | -17.61% |
| ELEVATOR_FLAP | 30/50 → 50/50 | 133.50 ms → 114.20 ms | 3,503,082 → 1,926,196 | 45.01% |
| CLEAN_FIBER | 50/50 → 50/50 | 38.60 ms → 18.40 ms | 3,504,255 → 3,445,726 | 1.67% |

Tunnel warnings preceded the first independently observed threshold breach by a median of **3.58 seconds** and blackout by **13.57 seconds**. The predictive run hit 5 of 10 eligible degraded media reads from prefetch. The 3G runs had lower latency with higher encoded transfer volume. The first 3G probe failed before the forecaster reached warmup, so its later warning has a negative lead time.

The independent observer uses one fixed probe per second. A 600 ms round trip, connection failure or timeout marks its first breach. Scope-local byte totals measure body chunks passed to the application stream, including preparations, retries and interrupted sends. They exclude common app startup and successful observer response bytes. Scorecard time samples the server ledger at about 60 seconds. Action traces include failures that finish unwinding immediately after the cutoff. A UI acknowledgment records a different event from authoritative commit.

## Production Compose validation

The final production guided tunnel demo preserved **10/10** reports versus **6/10** in reactive mode. The warning led the independent breach by **3.59 seconds**. Encoded byte savings were **8.29%**. The final ledger verifier matched asset, title, description and severity. [Guided demo trace](benchmarks/docker-guided-tunnel.json)

Build, typecheck, lint, and all 34 unit/integration tests passed. Coverage was 100% for the shared forecast and chaos packages. The production dependency audit reported no known vulnerabilities. Compose returned a 64-byte probe and 250 assets through its production frontend. Chromium, Firefox and WebKit verified Service Worker registration, remote/local digest parity, offline incident persistence and replay after reload. All three browsers also passed the offline cache read and RSC bypass check. Firefox ran in Playwright’s Linux container after the macOS executable failed to open its profile.

Playwright CLI verified image rendering, search and reliability queries at widths from 320 to 1440 px, with no horizontal document overflow. The final build also passed keyboard navigation and asset selection. The Taste marketing-page gate remained open on the workspace layout, including its first-screen and stacked-section rules. The console keeps inspection, telemetry and reporting visible together as required by the project directive.

## Hosted deployment smoke test

A Chromium run against the public Vercel site and Singapore Render Free API verified the 250-asset catalog, service-worker cache and RSC bypass, remote/local query digest parity, offline save, and replay after reload. The initial hosted guided tunnel run committed **10/10** reports in predictive mode and **6/10** in reactive mode. The independent monitor observed a breach around 3 seconds, before the simulated ramp, and the scorecard recorded no qualifying prediction lead. The published five-pair tunnel figures above describe the controlled Docker environment.

A second hosted run before the recovery fix confirmed only 4/10 reports per mode by the cutoff. The foreground worker now allows paced recovery after two successful uncached probes, even if their RTT stays above 350 ms. The final hosted retest committed **10/10 predictive reports versus 6/10 reactive** and passed the offline/replay browser smoke test again. Its scorecard logged a warning 8.51 seconds before the monitor's breach, but public Internet timings varied across runs. Treat these as deployment smoke tests and use the controlled Docker runs for reproducible forecast comparisons.
