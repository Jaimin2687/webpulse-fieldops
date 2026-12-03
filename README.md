# WebPulse FieldOps

WebPulse anticipates network degradation from measured probes and observed application goodput. The inspection workspace adjusts imagery, prepares an offline inspection pack, moves queries into a Web Worker, and saves edits to an IndexedDB outbox. Recovery replays queued edits with idempotency keys and surfaces version conflicts.

## Run the production build

```sh
docker compose up --build
```

Open [WebPulse FieldOps](http://localhost:3000). Set `WEBPULSE_PORT=3010` on the Compose command to use a different host port. The API runs on the container network and the browser uses the same origin as the console.

For local development, use Node **24.23.0** from `.nvmrc` and pnpm **10.33.2**. In this workspace the pinned toolchain is also available by adding `$PWD/.tooling/node_modules/.bin` to your PATH.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

To run a local production build without Docker, run `pnpm build`, then `pnpm start` for the API and `pnpm --filter @webpulse/web start` for the console in separate shells. Set `REDIS_URL` on the API to store authoritative incidents and replay receipts in Redis. The default stores them in memory for the lifetime of the API process.

## Three-minute demonstration

1. Open a grid asset and use **Calculate reliability**. The result gives a version and digest.
2. In **Benchmark arena**, select **Commuter tunnel** and choose **Run judge demo**. The comparison runs the same 60-second workload in two independently budgeted sessions.
3. Review committed reports, encoded bytes, action latency, completed actions and warning lead. Export the JSON trace or CSV comparison.
4. To drive the workspace itself, choose **Apply to workspace** and keep the console open. During the tunnel, create and save an incident and calculate reliability. Check the local worker badge and outbox, then watch replay after recovery.

## Verification

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm coverage
pnpm bench:phase1
pnpm exec playwright install chromium firefox webkit
pnpm test:browser
pnpm bench:browser
```

The last two commands expect a running console at `http://127.0.0.1:3000` (override with `WEBPULSE_ORIGIN`). Browser smoke checks use Playwright-managed engines. The paired benchmark uses Google Chrome, five repeats per profile by default, and alternating mode order. Set `WEBPULSE_REPEATS=1` for a shorter run or `WEBPULSE_PARALLEL` to choose host parallelism. Set `WEBPULSE_RESULTS` to choose the trace directory.

[Architecture](ARCHITECTURE.md) · [Benchmarks](BENCHMARKS.md) · [Disclosure](DISCLOSURE.md)

The Playwright Firefox build could not open temporary profiles on the verification Mac. The same smoke test passed in Playwright’s Linux container against the Compose build. To select an individual browser, set `WEBPULSE_ENGINE` to `Chromium`, `Firefox`, or `WebKit`.
