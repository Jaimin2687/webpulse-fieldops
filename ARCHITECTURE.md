# WebPulse FieldOps — Phase 0 architecture RFC

**Review draft · 2 December 2026.** An operator opens an inspection, filters assets, examines imagery and records incidents while connectivity degrades. The system should finish preparing the active workflow while the link can still carry data. Every adaptation records its observed trigger, action and outcome. The numerical examples below are design fixtures. The source evidence and local toolchain checks are in [RESEARCH_NOTES.md](RESEARCH_NOTES.md).

## Execution boundaries

```text
Window resource observer ─┐
Uncached 64-byte probes ──┴─> telemetry worker → pure forecast/FSM → adaptation events
                                                                          │
FieldOps client shell ← status rail / bounded log                         ↓
       ├─ query router ── remote Fastify query OR local compute worker ← orchestrator
       ├─ incident intent → IndexedDB transaction → replay scheduler → Fastify commit
       └─ reads → service worker → scoped cache or network → encoded, paced API/media

Judge runner → isolated chaos sessions → impairment and byte accounting
Independent observer + action traces → scorer → side-by-side report / JSON / CSV
```

The impairment controls and scorer may know the profile, seed and elapsed simulation time. Only raw observations cross into forecasting. Exclude chaos headers, scenario IDs, benchmark phase markers and schedules from worker messages. The SW blackout transport can receive a separate test-control message; its schedule is inaccessible to the forecasting worker and application policy. The transport blocks both modes' data-plane requests at the same boundary. Failed probe attempts must remain visible to telemetry. The runner/control channel stays out of band.

| Planned path | Responsibility |
|---|---|
| packages/pulse-core/src | ring-buffer, forecaster, FSM, compute-parity, boundary schemas; pure TypeScript, injected time, zero platform I/O |
| packages/chaos-engine/src | seeded PRNG, profile definitions, evaluator; no dependency from the predictor |
| apps/server/src | Fastify bootstrap, validated config, routes, repository, idempotency, streams, metrics |
| apps/web/src/engine | telemetry and compute workers, standalone SW source, scheduling, compression, IDB, orchestrator |
| apps/web/src/app and components | thin Next.js client workspace, status rail, inspection, controls, adaptation log, conflict resolution and arena |
| apps/web/src/benchmark and benchmarks | browser workload, independent ground truth, paired headless runs and exports |
| apps/web/public/sw.js | future esbuild single-file build output before dev/build |
| Repository root | future workspace manifest, Docker Compose, architecture, benchmarks, disclosure and startup instructions |

Phase 1 gate: active Node **22.16.0 fails** the required 22.x floor. Candidate runtime 24.23.0; enforce stable releases in `^22.23.4 || ^24.22.1 || ^26.12.1`. Set project pnpm to verified 10.33.2. Pin dependencies/lockfile at implementation. Use strict TypeScript, noUncheckedIndexedAccess, exactOptionalPropertyTypes, runtime validation on HTTP, worker and persisted-data boundaries. No auth flow or ORM. The fixed operator header is demo identity.

## Sampling and forecasting contract

Probe dispatch, completion and dwell use a monotonic clock. Send one sequence-numbered uncached GET at a time, 3 s timeout, record dispatch-to-body-complete latency in milliseconds. Healthy cadence is 1 s. Foreground one-second buckets admit at most one representative sample per metric. Use probe RTT for the RTT model; passive request TTFB is a separate diagnostic. Estimate application goodput as eight times encoded response bytes divided by positive body-receive seconds. Use actual network responses of at least 16 KiB and 20 ms. Exclude compressed probes, local hits, replayed observations, 304s and unavailable timings. Window forwards eligible resource entries; worker times its own requests. Missing throughput remains unknown. Track failures over ten unique eligible attempts (timeouts, network failures and server failures), separately logging cause; exclude user cancellations, validation and version conflicts.

For each measured series maintain independent state. Require five fresh valid observations. Initialize slope B to the median consecutive slope and level L to the median of yᵢ+B(t_last−tᵢ). At each later observation let d be elapsed seconds on this channel. Reject nonfinite, duplicate and backwards timestamps. A gap above 12 s clears that channel's fit and starts warmup again. For the last nine unclipped innovations use median absolute deviation about their median; before available use the floor alone.

```text
P = L_old + d B_old
K = max(channel floor, 4 × 1.4826 × MAD)     floors: 100 ms, 250000 bit/s
y* = P + clamp(y − P, −K, K)
a = 1 − (1 − 0.45)^d                         b = 1 − (1 − 0.25)^d
L = a y* + (1 − a) P
B = b (L − L_old)/d + (1 − b) B_old
forecast(h seconds) = max(0, L + h B)
```

At unit spacing these are Holt level and trend updates. Gains lie in (0,1) for positive finite d. RTT trend uses ms/s; throughput trend uses (bit/s)/s. RTT threshold time is zero at L ≥ 600 ms, otherwise (600−L)/B when B > 1 ms/s. Bandwidth threshold time is zero at L ≤ 250000 bit/s, otherwise (250000−L)/B when B < −1000. Other slope directions yield infinity. Take the minimum valid fresh estimate. Serialize infinity or unavailable as null with distinct reason codes. A zero estimate denotes a present breach. Only a strictly future, pre-breach warning earns prediction credit.

For jitter, compare the newest absolute consecutive RTT difference j with the previous 16 differences, minimum five. Recompute Welford on the bounded window after eviction. For each x increment n, set δ=x−μ, μ←μ+δ/n, M2←M2+δ(x−μ). Before inserting j compute σ=sqrt(max(0,M2)/(n−1)), z=max(0,(j−μ)/max(1 ms,σ)). Smooth min(1,z/3) with EWMA gain 1−0.75^d, initially zero. Skip the first delta following a gap.

With clip(v)=min(1,max(0,v)), score weighted components: RTT clip((Lr+15Br−150)/450) at 0.50; goodput clip((1000000−Lb−15Bb)/750000) at 0.25; jitter EWMA at 0.10; clip(failureFraction/0.10) at 0.15. Normalize by the sum of available weights. After warmup an optional feature-detected slow connection hint (slow-2g or 2g) has at most 5% weight; omit it when stale or absent. No hint-only predictions. Show sample coverage/freshness per channel as min(1,n/10) × max(0,1−ageSeconds/12). It is a quality indicator, not a calibrated probability.

| Arithmetic or state fixture | Expected result |
|---|---|
| RTT at 1 s intervals: 100,125,150,175,200; then 225,250 ms | After warmup L=200, B=25, T=16 s. Next estimates 15 and 14 s. |
| Times 0,1,2,4,7 s, RTT=100+25t | L=275, B=25, T=13 s at t=7 |
| 1.65,1.55,1.45,1.35,1.25 Mbit/s, 1 s apart | T=10 s to 250 kbit/s |
| Constant 100 ms RTT, no bandwidth estimate | No finite crossing. First four samples cannot warn. |
| Prior jitter 1,2,3,4,5 ms; incoming 6 ms | μ=3, M2=10, z≈1.897. Last five after eviction have μ=4, M2=10. |
| Alternating risk .66,.34 with safe T; then .70,.70 | Alternation cannot enter PRE. Two elevated fresh updates after dwell can. |
| One GC spike, abrupt blackout, resumed tab after 13 s | Preserve raw trace; exclude isolated spikes from confirmed transitions, detect outage via timeouts, rewarm stale channel. |

## State and adaptation rules

Apply rules only once per fresh observation, in safety order: offline detection, confirmed constraint, recovery handling, prediction, clearance. Three consecutive unreachable uncached probes enter OFFLINE directly. A timeout and a failed connection before an HTTP response both count; the transition retains a distinct reason for three timeouts. HTTP error responses belong in the rolling failure rate. An offline browser event prepares local writes immediately and requests a probe. Confirm constraint with two consecutive observations breaching the same raw criterion (RTT ≥600 ms, goodput <250 kbit/s or ten-attempt failure fraction ≥10%). Retain state when evidence is insufficient. Apply minimum 3 s dwell to ordinary transitions; confirmed outage preempts dwell. Emit timestamp, old/new state, raw evidence, reason and adaptation receipt per edge.

| State and exit conditions | Resource loading, API lanes and sync | Media, compression, cache and computation |
|---|---|---|
| OPTIMAL → PRE on two updates with risk ≥.65 or T≤15 s; direct confirmed constraint/outage allowed | On demand; all three lanes; 1 s probe | Raw media, negotiated response coding, ordinary cache revalidation, remote query |
| PRE → CONSTRAINED on confirmed breach; → OPTIMAL after two risk <.35 and T>15 s updates | Prefetch active pack and upcoming chunks, shed background, coalesce interactive, prioritize critical, 2 s probe and flush light deltas | Balanced media; gzip eligible batches; warm IDB/cache and compute worker, route locally as soon as versioned snapshot is ready |
| CONSTRAINED → RECOVERY on two successful probes <350 ms with corroborating signals clear; → OFFLINE on outage | Cache-first reads, critical writes only over wire, 4 s probe, pause secondary sync | Micro media; gzip/delta where supported; local queries |
| OFFLINE → RECOVERY after two successful uncached probes | Warm reads and durable writes; reconnect probes around 3 s with bounded jitter | Cached media or explicit placeholder; local snapshot and queued intents |
| RECOVERY → OPTIMAL after drain, snapshot reconciliation and two low-risk clear updates; → PRE/CONSTRAINED/OFFLINE when their guards fire | One sequential drain owner, paced retries, delta pull; resume background last | Revalidate ETags; step micro→balanced→raw; restore remote compute after version/hash check |

An infinite T is safe for the exit comparison only with fresh, flat/improving evidence; unknown never counts. A blocked conflict remains visible and prevents a false “all synced” status. Hysteresis limits churn; record any warning without a subsequent breach as a false alarm.

## Browser and data ownership

Register versioned standalone SW under the workspace origin. First install fills its immutable manifest, waits for install and activation, then claims clients. The runner subscribes to controllerchange, checks the current controller and exchanges a build ID before enabling the demo. Acknowledge updates between runs, keeping builds isolated. Forward API to the backend on the same origin in production; for separate dev ports use explicit CORS and Timing-Allow-Origin.

The fetch handler permits only same-origin GETs for immutable /_next/static/ chunks, /api/media/ representations and an explicit public demo read subset of /api/v1/. Bypass navigation, RSC headers/query/MIME, /_next/webpack-hmr, non-GET, range, probe, metrics, chaos and sync. Admit validated 200 responses only. Reject redirects including followed redirects and opaqueredirect, partial or opaque responses, private/no-store and Vary:*. Honor query, Vary and build/run/operator scope. Cold offline reload is outside this navigation allowlist. Verify warm open-tab survival and visibly report a missing inspection pack.

| IndexedDB store | Primary key and required fields |
|---|---|
| assets / incidents | [scope,id], serverVersion, validated record, sync status; keep optimistic overlay separate from canonical snapshot |
| outbox | [scope,clientSeq], unique [scope,operationKey], entityId, baseVersion, operation, payload, priority, attempts, status and lastError |
| meta | [scope,key], next client sequence, snapshot cursor, schema/build version, replay lease owner/generation and expiry |
| cacheIndex | [scope,representationKey], version, tier, encoded bytes, access sequence, prefetch provenance |

Scope includes operator and isolated run. In one write transaction reserve seq, persist intent and overlay; acknowledge only on complete. Network, hashing and gzip happen outside transactions. On replay use a short renewable fenced lease, recheck ownership on commit, then atomically store receipt, advance eligible cursor and clear overlay. Start drains on startup, visible/online or successful recovery probe. Retry uncertain commits with the same key. Pause dependent operations on conflict. Quota failure leaves the editor and unsaved status visible. Set 128 samples/channel, 100 feed events, 15 MB cache LRU and proposed outbox cap of 1,000 items or 5 MiB; refuse a new durable save explicitly when saturated. Never evict pending edits. Reconcile cacheIndex after interrupted cache writes.

Priority lanes are P0 critical, P1 interactive and P2 background. Bound queues and concurrency per scope; backpressure critical work into IDB, coalesce identical scoped GETs, drop stale background work. Per-endpoint breakers open after repeated transient failures, admit a single half-open attempt after capped jittered backoff, close on success. Validation/conflict responses require correction. All long-running observers, timers, worker channels and streams have teardown paths.

## API, storage and transport

All JSON contracts reject unknown operation types, invalid ranges and unbounded arrays. Use application/json, server-assigned integer versions, X-Request-Id and an explicit demo operator/run scope. Timings expose completed stages in Server-Timing (e.g. chaos delay, query, completed buffer encoding). Later streaming timings go into the completed trace. X-WebPulse-Mode and cache provenance are diagnostic only.

| Endpoint | Contract |
|---|---|
| GET /api/v1/pulse/probe?seq=n | Exactly 64 uncompressed body bytes; 200, no-store, echoed sequence header. Bypass caches in every mode. |
| GET /api/v1/assets | Full snapshot {snapshotVersion,assets}; delta with sinceVersion returns {fromVersion,toVersion,upserts,deletedIds}. Expired cursor returns 410 requiring full snapshot; identical ETag may return 304. Query parameters region, severity, minAnomalyScore and compute=server return the versioned computed result and digest. |
| POST /api/v1/incidents; PATCH /api/v1/incidents/:id | {entityId,clientSeq,baseVersion,payload}, UUIDv7 X-Idempotency-Key. New item requires baseVersion=0. Return {operationKey,entityId,entityVersion,serverSeq}; 409 includes conflict type, current version and snapshot. |
| POST /api/v1/sync/batch | {items:[{operationKey,clientSeq,entityId,baseVersion,op,payload}]} in identity/gzip, 1–50 ordered items. The envelope may carry a batch key; each item retains its original operation key. Return ordered receipts and high-water version. Atomic rejection identifies the conflict item. |
| GET /api/media/:assetId?tier=raw\|balanced\|micro | Immutable versioned representation with correct MIME, dimensions in fixture manifest, measured content length and distinct ETag. |
| POST /api/v1/chaos/session; GET /api/v1/chaos/session | Runner-only contract {profile,seed,mode,runId}; returns scoped clock anchor, profile revision and session ID. Prevent cross-run modification. |
| GET /api/v1/metrics | Run-scoped counters, histogram buckets and latency summaries, encoded bytes by direction, replays, conflicts and impairment state. Offer JSON and Prometheus exposition; avoid per-operation metric labels. |

Serialize validated output, negotiate zstd when supported, Brotli, gzip or identity by Accept-Encoding including q-values; send Vary and representation-aware validators. Skip tiny or already-compressed media. For inbound batches allow only identity/gzip and count actual stream bytes: cap received at 1 MiB and inflated at 5 MiB, stop both streams on overflow (413), unsupported encoding 415, malformed body 400. Compression plugin and route must have one owner for decode. In preParsing preserve receivedEncodedLength when replacing the stream.

A request reserves (scope,key) with a canonical intent fingerprint. A completed matching receipt is returned before OCC; key reused for different intent → permanent 409. In-progress duplicate → retryable response with Retry-After. Validate all fresh operations against a staged batch view before committing; preserve causal clientSeq order for each entity. Commit domain records, monotonic version increments, tombstones/change log and receipts together. Store completed receipts 24 h. Redis uses NX/expiry for reservations, an owner-fenced atomic script and one hash slot for all commit keys. In-memory fallback makes the equivalent update in one synchronous section of one process; durability ends at process restart. Never present mixed Redis receipts and process-local entities as a durable transaction. On capacity exhaustion apply backpressure; do not evict unexpired receipts. For an outbox older than the guarantee, reconcile against authoritative history before retry. A resolved conflict creates a new intent/key and base version.

**Chaos model.** Isolate the shared bandwidth budget by run. Each session evaluates the same versioned curve from monotonic elapsed time. Seeded variates for jitter/drop use fixed time slots and stable logical traffic identities/attempt numbers. A shared mutable draw counter would couple conditions to each mode's request count. HTTP aborts model application failures. The transport test gate also stops in-flight data at blackout onset. A timer-driven token bucket refills by bitRate × elapsedSeconds / 8 up to 4 KiB, slices encoded output into ≤4 KiB pieces, and shares credits fairly across streams. Resume on downstream demand. One bounded buffer per producer, one pending deadline per session. On close distinguish incomplete requests and premature response termination, clear timers/listeners and destroy the pipeline exactly once.

| Profile | Proposed reproducible 60-second fixture |
|---|---|
| CLEAN_FIBER | Zero added delay/drop; disclose host/native bandwidth. |
| COMMUTER_TUNNEL | 0–10 s stable at 35 ms/50 Mbit/s; 10–28 s linear ramp to 1,400 ms/80 kbit/s; 28–40 s blackout; 40–50 s reverse ramp; stable to 60 s. Target latency is applied once per round trip. |
| CONGESTED_CELL_3G | 120 kbit/s shared cap, proposed 350 ms base with bounded ±150 ms seeded jitter and 15% request failures. |
| ELEVATOR_FLAP | Proposed 100 ms base and one-second micro-outages at t=12,18,24,30,36 s; log false transitions and test a sustained outage separately. |

## FieldOps proof and benchmark

Generate 250 synthetic assets across five regions (100 transformers, 90 substations, 60 turbines). Store stable asset ID, type, region, severity, integer anomaly 0–1000, coordinates in integer microdegrees, maintenance history, observed operating minutes and failure count. Fix filter definitions, sort by anomaly descending then ASCII ID, and use histogram bins [0,200), [200,400), [400,600), [600,800), [800,1000]. MTBF in minutes is total observed operating minutes / total failures, undefined at zero failures. Hash numerator and denominator before display rounding. Include snapshotVersion, query version, normalized query and canonical result in UTF-8 RFC 8785 JSON; hash with SHA-256. Identical input with differing digest fails parity. Different snapshot versions require reconciliation. Keep the shared computation pure, with digest I/O in adapters.

Generate licensed inspection media using pinned sources, encoder and settings. Proposed widths 2400/1280/360 px with targets around 750/120/15 kB. Record actual dimensions, MIME, byte length, attribution and SHA-256. Count actual bodies delivered. Fetch the selected asset, following inspection pack and bounded query snapshot early enough to make local compute useful.

**Paired workload.** Seed 42026. Run BASELINE_REACTIVE and WEBPULSE_PREDICTIVE with the same assets, navigation, form, query and replay-independent user intentions. Baseline performs ordinary on-demand reads, fixed media/sync, remote queries, immediate writes and a documented bounded transient retry. It shows normal failures. Record enabled platform defaults. Both modes share server validation, OCC, idempotency and instrumentation. Use independent origins or browser contexts plus independent backend namespaces, scheduler budgets and resets. Record setup bytes and wall time in a separate bucket; charge all mode-specific preparation including warmup to that mode. Start the published workload after SW handshake. Any pre-run warmed data must have declared cost.

| Relative time | Scripted actions in both modes |
|---|---|
| 0–10 s | Open grid; select first asset at +2 s, load raw-tier-eligible image, query fixed region/severity at +6 s. |
| 10–28 s | Inspect next asset at +14 s and request its image. Submit distinct incident intents at +12,+16,+20,+24 s. Repeat the fixed query at +26 s. |
| 28–40 s | Open prepared inspection detail at +29 s, run filter at +31 s, submit four intents at +30,+33,+36,+39 s. |
| 40–60 s | Submit two more at +42,+46 s; re-open asset at +48 s; reconcile and compare the authoritative ledger at +60 s. Export pending/conflict states. |

Dispatch by scheduled intent time even when prior requests are pending. Use separate entity IDs unless deliberately exercising dependencies. A twin 60-second visual demo needs isolated budgets and origins; run authoritative 60-second modes serially (at least 120 s/pair). Counterbalance AB/BA over at least five pairs per profile. Publish revision, OS, browser/runtime versions, hardware, data/asset hashes, profile revision, seed and observed dispatch lateness. Report between-run variation. A background-throttled tab or failed controller handshake invalidates timing with a recorded reason.

| Metric | Definition and audit trail |
|---|---|
| Action latency | Monotonic interaction dispatch to visible usable result or local durable acknowledgment. Report nearest-rank p50/p95 of successes by action and phase, n, failures, timeouts, pending and deadline attainment. Measure server convergence separately. |
| Mutation survival | Distinct intended IDs with exactly one authoritative commit and matching payload by 60 s / 10. Also show locally saved, pending, conflicts and duplicate commits. Optional later reconciliation has a separate time horizon. |
| Bytes saved | 100 × (baseline−predictive)/baseline using compressed application body bytes at the proxy, both directions, including partial transfers, probes, retries, prefetch, and mode-specific bootstrap. Publish directional totals and missing accounting. Exact transport-wire bytes need a separate capture. |
| Prefetch hits | Degraded eligible reads served from entries whose provenance is a completed pre-degradation prefetch / all eligible degraded reads, including misses. Distinguish ordinary cache hits. |
| Warning | Independent observer probes on a fixed cadence in both namespaces; separately account/exclude this instrumentation in both modes. Bracket the first observed SLA breach, record first qualifying warning, realized lead=breach−warning and forecast error=forecasted crossing−observed crossing. Record no warning, false positives, lateness, and warning-to-blackout separately. |

Zero denominators produce null with a reason. Export immutable raw JSON/CSV events with runId, actionId, request/attempt/intent IDs, mode, seed/profile, scheduled/start/end monotonic offsets, latency, status/error class, direction, encoded bytes/source, compute location, snapshot/digest, cache provenance and trigger evidence. Correlate worker and page times with time origin or explicit clock mapping. Independent probes must use an equivalent isolated observer budget or account for their contention equally. One-minute demo values appear as they are actually measured.

## Acceptance gates after approval

1. Phase 1 verifies arithmetic fixtures, 128-entry wraparound, stale data, all profile curves, keyed impairment fairness and the three-second dwell. Replay the same batch twice and race two requests; assert one ledger effect each. Exercise 409, old cursor, truncated gzip, byte caps, normal completion and early stream cancellation. Measure worker-equivalent math after warmup over at least 10,000 updates; report p50/p95 against the sub-ms target.
2. Phase 2 verifies first-load controller handoff, RSC/redirect bypass, quota failure, two-tab drain, transaction abort, worker teardown, cache eviction, post-commit lost acknowledgment and warm-open-tab blackout in Chromium, Firefox and WebKit. Compare actual bytes and versioned query hashes.
3. Phase 3 exercises the complete operator flow on desktop/mobile, including keyboard interaction and explicit pending/conflict states. The status rail shows measured evidence; local acknowledgment and remote commit get separate labels.
4. Phase 4 publishes raw traces, browser checks, paired statistics, failure counts and phase-specific tradeoffs. Targets include 10–15 s warning before tunnel blackout, ten matching server commits by deadline, bounded memory and fewer transferred bytes. These remain hypotheses until the benchmark runs.

**Review checkpoint.** Approve the warm-session offline boundary, single-process fallback semantics, and separate breach/blackout metrics before source scaffolding.

## Release implementation notes

The production Next.js shell routes API requests to Fastify on the same origin. esbuild emits standalone scripts for the Service Worker and both dedicated workers. That build shape also passed the warm offline flow in WebKit. The service-worker controller checks a version handshake before benchmark startup. During a simulated blackout the transport gate rejects new data-plane requests for that scoped run, while the Fastify link stops in-flight transfers. Browser suspension can evict a worker's in-memory gate. The backend remains the authoritative impairment layer.

The client persists the workspace run ID locally and keeps conflict versions with the pending intent. A profile switch requires the current outbox to be empty. Dedicated workers receive sanitized network observations and application commands. The chaos timer stays in the transport. Scoped Server-Timing metadata keeps passive measurements from benchmark runs out of one another’s forecasts.

The benchmark control read at `/api/v1/chaos/ledger` captures incident state at scorecard time even when a profiled run still drops requests. The dashboard, ledger and chaos controls use demo scopes in the local deployment. See [BENCHMARKS.md](BENCHMARKS.md) for measurement windows, caveats and trace files.
