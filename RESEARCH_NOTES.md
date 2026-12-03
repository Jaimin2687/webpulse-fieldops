# WebPulse FieldOps research notes
2 December 2026 · Phase 0 · Decision record for review

The official problem asks for seven proactive changes and measurable improvement under simulated degradation. The 15-second example is a forecast horizon. Success still needs measured traces. The numerical settings below are initial design choices. [Official problem, SNH-WD-04](https://snh.hiringspectov.com/tracks/web-dev/)

## Local Node.js check

The active NVM binary reported **v22.16.0**. It fails the 22.x floor for CVE-2026-111497. The release floors are 22.23.4, 24.22.1 and 26.12.1 on their respective lines. Proposed implementation pin: Node 24.23.0. In Phase 1 pin the runtime and container, enforce the same branch-bounded range at install/startup, and check newer security releases when updating the pin. The decoder fix matters even when the application uses Brotli only for responses. [Node security release](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases) · [24.23.0 release](https://nodejs.org/en/blog/release/v24.23.0)

## Local pnpm check

The project command `pnpm --version` exited 1 because Corepack inherited a Yarn selection from `/Users/jaimin/package.json`. From `/private/tmp`, offline `corepack pnpm@10.33.2 --version` returned **10.33.2**. Pin `packageManager: pnpm@10.33.2` in the future repository manifest. These checks made no toolchain changes.

## Research-WebPlatformAndSW

Desktop compatibility below describes documented support. An engine's API availability does not establish that the complete FieldOps workflow works on that engine.

| Capability | Chromium / Firefox / Safari | Consequence for the design |
|---|---|---|
| Service workers and fetch | Available in current engines, secure context or localhost | Registration readiness and control of the current page are separate. Gate the run on a controller/build handshake. |
| Cache API | All three | Key by exact URL/variant and scope. Treat storage loss as possible. Cache a bounded, regenerable inspection pack. |
| gzip compression and decompression | Chrome 80+, Firefox 113+, Safari 16.4+, exposed in workers. Raw deflate starts at Chrome 103, Firefox 113, Safari 16.4. | Test a bounded multi-chunk worker round trip including final close. Buffer the small finished request body. Use identity JSON if unavailable. A historical WebKit large-buffer issue was fixed. |
| IndexedDB | All three | Complete the transaction before acknowledging a write. Request strict durability for the outbox where available. Handle quota, eviction and transaction abort. |
| BroadcastChannel | Chrome 54+, Firefox 38+, Safari 15.4+ | Ephemeral delivery within a storage partition. Recover state from IndexedDB, use direct messages for single-tab operation. |
| Dedicated workers | All three | Read each observer's own performance timeline. Forward bounded window observations and tear down observers/workers. Expose remote-only operation if worker startup fails. |
| Resource Timing | All three; fields and precision vary | Positive byte/interval checks, feature detection and timing permission are required. Mark hidden/unavailable data missing. |
| One-off Background Sync | Chromium. No shipped Firefox/Safari support in reviewed data | Use open-tab startup, visible, online and probe recovery events to request a serialized drain. Background Sync is an optional extra trigger. |
| Speculation Rules | Chromium prefetch; preview/version-dependent support elsewhere | Check `HTMLScriptElement.supports?.('speculationrules')`. Browser policy, including Data Saver, can suppress document hints. Use explicit Cache API/IDB preparation for offline reads. |

Sources for the matrix include [browser compatibility data](https://github.com/mdn/browser-compat-data/tree/main/api), [Compression Streams](https://compression.spec.whatwg.org/), [WebKit issue 254021](https://bugs.webkit.org/show_bug.cgi?id=254021), [Service Workers](https://www.w3.org/TR/service-workers/), [IndexedDB](https://www.w3.org/TR/IndexedDB-3/) and [Chrome speculation debugging](https://developer.chrome.com/docs/devtools/application/debugging-speculation-rules).

A Vite SPA has fewer navigation variants and is the simplest offline topology. Keep the required Next.js App Router as one mounted client workspace. Flight and HTML can share paths and differ by query or request headers. A generic cache key risks serving the wrong representation during navigation; preserving every router state fills the cache. The RFC therefore bypasses Flight altogether. The strict navigation boundary supports an open session across an outage. Cold offline reopening is a separate requirement that would need an explicit shell route. [Next.js CDN caching](https://nextjs.org/docs/app/guides/cdn-caching)

Resource Timing distinguishes encoded/decoded body sizes and exposes limited transfer-size information. Browser `responseStart − requestStart` includes server work. Cross-origin timings require Timing-Allow-Origin; JS access to cross-origin fetch results independently requires CORS. A timing-policy failure, a cached response and a legitimately empty body need separate handling. Use origin-side encoded byte counts for benchmark accounting. [Resource Timing](https://www.w3.org/TR/resource-timing/)

## Research-ForecastingAndControlTheory

Holt's level/trend update forecasts a locally linear trend. Welford supplies a stable variance recurrence. Neither establishes parameters, accuracy or execution time for this application. The RFC specifies units, missing-data behavior, a robust initializer, elapsed-time gains, clipping and reproducible arithmetic examples. The telemetry model can predict a rising delay or falling goodput from prior observations. An abrupt unseen blackout can only be detected after loss of connectivity. [Holt's paper](https://www.sciencedirect.com/science/article/pii/S0169207003001134) · [Welford's paper](https://doi.org/10.1080/00401706.1962.10490022)

Using the specified linear tunnel ramp, 600 ms is crossed 7.45 s after ramp onset, while blackout begins after 18 s. A 10–15 s warning before blackout is arithmetically compatible with this scenario. A 10–15 s warning before the RTT breach would precede the onset of the visible ramp for much of that range. Publish both endpoints. Probe failures measure application availability; the HTTP impairment layer cannot measure physical packet loss.

## Research-NvidiaGradeBackend

Published candidates are Fastify **5.12.8** and **@fastify/compress 9.3.0**. Compile trusted route JSON schemas during bootstrap. Generate shared, representable JSON Schema from the boundary schemas and check fixture parity, including rejected inputs. The compression plugin defaults to a 1,024-byte eligibility threshold; its synchronous cutoff varies by machine. Set syncThreshold to zero to keep the asynchronous path reproducible. Disable global inbound decompression; the batch endpoint owns its byte counters. Flush-on-idle can reduce delivery delay for incremental responses and increase output size. Benchmark that option only for actual incremental payloads. [Fastify release](https://github.com/fastify/fastify/releases/tag/v5.12.8) · [Versioned compression docs](https://github.com/fastify/fastify-compress/tree/v9.3.0) · [Fastify hooks](https://fastify.dev/docs/latest/Reference/Hooks/)

Pace the encoded stream. Normal IncomingMessage close can occur after a complete request while the response is still streaming. Inspect request completion and premature response closure; unconditionally destroying on every request close can truncate a successful GET. Atomic reservation prevents two current owners, but consistent replay after failure also requires the domain write, version, change log and receipt to commit together. Redis scripts run atomically with respect to other commands; validate before writes because a later script error does not roll earlier writes back. [Node HTTP](https://nodejs.org/api/http.html#class-httpincomingmessage) · [Node streams](https://nodejs.org/api/stream.html) · [Redis scripting](https://redis.io/docs/latest/develop/programmability/eval-intro/)

## Research-DomainAndBenchmarkDesign

Use 250 explicitly synthetic infrastructure records, a seeded inspection itinerary and real images encoded once per tier. Fix the source and encoder settings, publish actual dimensions, byte lengths and hashes. Filtering and aggregation on equal dataset versions must yield byte-identical canonical results. Use stable IDs and integer arithmetic, include the query and snapshot version in the digest. Zero observed failures makes estimated MTBF undefined. [JSON canonicalization](https://www.rfc-editor.org/rfc/rfc8785) · [SHA-256 standard](https://csrc.nist.gov/pubs/fips/180-4/upd1/final) · [Sharp output settings](https://sharp.pixelplumbing.com/api-output/)

A common seed alone cannot ensure a fair comparison when one mode issues extra prefetches. Key impairments by time slot and logical request identity. Give each mode an equal, independent bandwidth budget. Reset client and server storage before each run. Count failed operations, preparation traffic, partial responses and retries. Distinguish a saved local intent from a matching server commit. A serial pair takes 120 seconds of workload time plus setup; a simultaneous 60-second display needs isolated origins, run namespaces and pacing budgets. Browser contexts isolate browser state. [Playwright isolation](https://playwright.dev/docs/browser-contexts) · [High Resolution Time](https://www.w3.org/TR/hr-time-3/)

## Evidence and review boundary

All four named research roles returned read-only findings. The host admitted three researchers initially; the dedicated domain researcher joined when capacity opened. The proposed defaults, fixtures, performance targets and test plan below have no measured application results yet. Phase 0 has no manifest or source against which to run typecheck, lint or application tests. The only project additions are these research notes and the companion architecture RFC.
