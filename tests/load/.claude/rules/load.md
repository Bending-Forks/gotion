# Load generator and reference dataset

- `tests/load/` runs on Node.js 24 with native type stripping, importing `@gotion/crdt` and `client/web/src/session.ts` directly; `tests/load/package.json` sets `"type": "module"` without adding an npm workspace, so it stays out of container images and Codecov components.
- Type-check with `./node_modules/.bin/tsc -p tests/load/tsconfig.json`, lint with `./node_modules/.bin/eslint tests/load`, and run its unit and in-process integration suite with `node --test tests/load.test.mjs` (also run by `node --test "tests/*.test.mjs"` in the `test` job of the CI).
- Match `--shards` to the deployment's Editing instance count (`1` for Docker Compose, `2` for Kubernetes). `--send-measures` forwards only `ack` to Editing so headless runs never pollute browser paint histograms (`render`, `remoteRender`, `interactive`).
- The chaos test of `deploy/kubernetes/tests/` imports `index.ts`, and a change here runs the `kubernetes` job of the CI, which runs it: keep its exports (`seedDataset` with `origin`, `runWorkload` with `origin`, `onReady`, `signal` and `drainTimeoutMs`, `openCollaborator`, `GotionClient` with `origin`) working for it.
- Keep non-idempotent writes (`register`, `createWorkspace`, `sendMeasures`) free of automatic retries on ambiguous failures, and use `collaborator.abort()` on cancellation or failure so queued edits are not flushed after abort.
- `queries.ts` runs in a pod of the cluster, which holds none of the repository: it imports nothing, not even `stats.ts`, and takes its input as one JSON argument (`results/README.md` has the command).

## State

- Deterministic PRNG (`prng.ts`), reference dataset planner (`plan.ts`, defaulting to 50 members, 10 000 pages and 1 000 000 blocks with 10 hot 500-block leaf pages balanced across Editing shards), and latency statistics (`stats.ts`) are in place.

- Gateway HTTP/WebSocket client (`http.ts`, with an `origin` that overrides the `Origin` of the WebSocket upgrade when `baseUrl` reaches the gateway at another address), `Session`-backed headless collaborator (`collaborator.ts` with catch-up-aware `waitForJoined`/`waitForSeq`, drop tracking and `abort()`), and level-by-level clean-deployment seeder (`seeder.ts`, passing `origin` on) are in place.

- Repeatable collaborative workload (`workload.ts` with isolated per-editor shadow schedules, `mixed`/`keystroke` modes, stall bounding, refusal withdrawal, fresh-snapshot rebuild, `AbortSignal` stopping, `origin` and convergence check), CLI (`cli.ts` with `plan`, `seed`, `load`, `run`), programmatic exports (`index.ts`), and automated tests (`tests/load.test.mjs`) are in place.

- The probe of the queries between services (`queries.ts`), which runs in a pod of the cluster from the image of Editing and measures each query to the internal API of its callee, with the connection kept open and with a new one per request, is in place.

- Reference deployment benchmark results on single-node `kind` (50 members, 1 000 pages, 100 000 blocks, 2 Editing shards) covering QA-01, QA-02, QA-03, QA-04, QA-06 and Prometheus histograms/SLOs are saved in `results/` (`load-keystroke-5editors.json`, `reference-benchmark.json`, `README.md`), with those of the queries between services and of a crash of Membership of 2026-12-16 (`queries.json`, `README.md`).
