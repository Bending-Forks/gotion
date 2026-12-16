# Reference deployment benchmark

Runtime measurements taken on 2026-12-15 against commit `2db9dca356ff81998b5f85d4b95b73a11e38c383` (local image tag `local-4bae9b34875d`) on a single-node `kind` cluster deployed on the development laptop with `deploy/kubernetes/install.sh --build --cluster gotion-bench --port 8443 --timeout 600` (cluster ready in 229 s; QA-08's clean-host acceptance check runs separately in the CI `install` job). Saved data live in [`reference-benchmark.json`](reference-benchmark.json) (per-open samples for QA-03, per-run records and nearest-rank summary for QA-04, aggregated latency summaries for browser typing in QA-01/QA-02 and Membership revocations in QA-06, and Prometheus histogram buckets and SLIs) and [`load-keystroke-5editors.json`](load-keystroke-5editors.json) (direct JSON output of `tests/load/cli.ts load`).

## Machine and deployment

| Component | Configuration |
|---|---|
| Host CPU | 13th Gen Intel Core i7-13650HX (14 cores / 20 threads) |
| Host RAM | 15.31 GiB (8.0 GiB swap) |
| OS and kernel | Bluefin 45.20261208.1, Linux `7.3.4-300.fc45.x86_64` |
| Container runtime | Docker 29.10.1, `kind` v0.33.0, Kubernetes v1.37.0, `kubectl` v1.37.4 |
| Client runtime | Node.js v24.24.0, Playwright Chromium headless shell (build 1259) |
| Editing replicas | 2 (`editing-0`, `editing-1`), each `100m`/`500m` CPU and `256Mi`/`512Mi` RAM |
| Go services and gateway | 1 replica each (`account`, `membership`, `discussion`, `notification`, `gateway`), `50m`/`500m` CPU and `64Mi`/`128Mi` RAM |
| PostgreSQL servers | 5 StatefulSets (`<service>-db`), each `100m`/`500m` CPU, `256Mi`/`256Mi` RAM, `1Gi` volume |
| Kafka | 1 KRaft StatefulSet, `250m`/`1` CPU, `1Gi`/`1Gi` RAM (`-Xmx512m`), `2Gi` volume |
| Web and Traefik | `web` `10m`/`200m` CPU and `16Mi`/`64Mi` RAM; Traefik `50m`/`500m` CPU and `64Mi`/`128Mi` RAM |
| Monitoring | Prometheus (`100m`/`500m` CPU, `128Mi`/`512Mi` RAM, `2Gi` volume) and Grafana (`50m`/`500m` CPU, `256Mi`/`512Mi` RAM) |

## Seeded workspace

The workspace was seeded with `tests/load/cli.ts seed --url https://localhost:8443 --seed bench-ref-1 --shards 2 --members 50 --pages 1000 --blocks 100000 --hot-pages 10 --hot-page-blocks 500 --concurrency 8`.

- **Size:** 50 members (1 Admin, 39 Editors, 10 Viewers), 1 000 pages across 4 tree levels, 100 000 blocks, and 10 hot pages of 500 blocks (5 on `editing-0`, 5 on `editing-1`).
- **Seeding throughput and footprint:** 201 981 operations persisted in 425.0 s (475.2 ops/s). After seeding, `editing-db` occupied 117 MB (122 476 223 bytes) with 206 854 rows in `session_log` (99 MB) and 8.6 MB in `page_snapshot_parts`.
- **Why 100 000 blocks instead of 1 000 000:** At ~1.17 KB per block in `editing-db`, 1 000 000 blocks projects to ~1.17 GB (above the `1Gi` volume declared in `deploy/kubernetes/postgres/postgres.yaml`) and ~70 minutes under the `500m` CPU / `256Mi` RAM limits of `editing-db`. Scaling pages and blocks to 1/10 preserves all 50 members and all ten 500-block hot pages.

## Scenario results

| Scenario | Measurement | Samples | p50 | p95 | p99 | Max | Target |
|---|---|---:|---:|---:|---:|---:|---|
| QA-01 (solo browser) | Local `render` on 500-block page (1 editor) | 151 | 33.0 ms | 43.0 ms | 48.1 ms | 50.3 ms | <= 50 ms (p95) |
| QA-01 (solo browser) | Browser `ack` on 500-block page (1 editor) | 151 | 38.7 ms | 50.4 ms | 56.5 ms | 58.2 ms | <= 500 ms (p95) |
| QA-01 (5 editors, browser) | Local `render` under 5 concurrent editors (4 peers at 2 ops/s) | 154 | 30.9 ms | 74.0 ms | 86.5 ms | 93.9 ms | <= 50 ms (p95) |
| QA-01 (5 editors, browser) | Browser `ack` under 5 concurrent editors | 154 | 36.3 ms | 112.7 ms | 144.5 ms | 146.5 ms | <= 500 ms (p95) |
| QA-01 (5 editors, headless) | `ackLatency` (`--edit-mode keystroke`, 60 s, 2 ops/s/editor) | 587 | 5.27 ms | 17.68 ms | 22.04 ms | 40.19 ms | <= 500 ms (p95) |
| QA-02 (5 editors, headless) | `headlessTimings.remoteApplyWithRtt` (network + CRDT + RTT) | 2 348 | 5.08 ms | 17.60 ms | 23.44 ms | 535.45 ms | Network/CRDT baseline |
| QA-02 (5 editors, headless) | `sendToRemoteLatency` (author submit to peer CRDT apply) | 2 348 | 5.35 ms | 17.79 ms | 21.88 ms | 40.66 ms | Network/CRDT baseline |
| QA-02 (5 editors, browser) | `remoteRender` (browser paint + RTT, 1 browser + 4 headless peers) | 527 | 75.2 ms | 137.7 ms | 182.3 ms | 210.9 ms | <= 300 ms (p95), <= 1 s (p99) |
| QA-03 (sidebar under load, cold cache) | `interactive` via sidebar click across all ten 500-block hot pages (2 rounds) while `load` ran 10 editors on both shards | 20 | 928.4 ms | 1 048.0 ms | 1 118.0 ms | 1 118.0 ms | <= 1.5 s (p95) |
| QA-03 (direct URL, cold cache, standalone) | `interactive` from direct document navigation across all ten 500-block hot pages (2 rounds, no concurrent `load`) | 20 | 803.7 ms | 1 031.0 ms | 1 426.7 ms | 1 426.7 ms | <= 1.5 s (p95) |
| QA-04 (crash recovery, `chaos.test.mjs`) | Total recovery of `editing-0` after `SIGSTOP` + `SIGKILL` (nearest-rank, small sample `n = 3`) | 3 | 8 784 ms | 11 464 ms | 11 464 ms | 11 464 ms | <= 60 s, 0 lost edits |
| QA-06 (Membership lag) | Demoted to Viewer until edit refused (`forbidden`, 500 ms outbox poll) | 50 | 356.2 ms | 502.5 ms | 512.6 ms | 512.6 ms | <= 1 s (p99) (replacing 5 s placeholder) |
| QA-06 (Membership lag) | Removed member until WebSocket closed (`4403`, 500 ms outbox poll) | 50 | 225.5 ms | 497.3 ms | 521.8 ms | 521.8 ms | <= 1 s (p99) (replacing 5 s placeholder) |
| QA-06 (combined) | All Membership revocations across both Editing shards | 100 | 277.6 ms | 497.3 ms | 512.6 ms | 521.8 ms | <= 1 s (p99) (replacing 5 s placeholder) |

Notes on QA-01, QA-02 and QA-03:

- On a 500-block page with a single browser editor, 99.34 % (150/151) of local renders finished within 50 ms (p95 43.0 ms, passing the 50 ms p95 target). Under five concurrent editors (one browser plus 4 headless peers at 2 ops/s each on Hot page 2), local `render` p95 rose to 74.0 ms (70.13 %, 108/154 within 50 ms, missing the 50 ms target), while browser `ack` stayed at 112.7 ms p95 and `remoteRender` stayed at 137.7 ms p95 / 182.3 ms p99. Because these runs used different hot pages, peer counts and RTT estimates with no browser performance trace or component breakdown, browser main-thread contention and Chromium/BlockNote DOM reconciliation are likely hypotheses rather than traced causes.
- In the headless 5-editor run (`load-keystroke-5editors.json`), all 587 operations were acknowledged with 0 refused, 0 dropped, 0 reconnects, and full convergence; `joinLatency` was 471.0 ms (p50) and 568.5 ms (p95) across the 5 editors. The single 535.45 ms maximum in `headlessTimings.remoteApplyWithRtt` occurred on the first relay received before the peer's first edit ack updated the initial join-duration RTT estimate.
- For QA-03, the sidebar-under-load run was recorded on a fresh `gotion-bench` cluster from the same `local-4bae9b34875d` images and `bench-ref-1` seed while `tests/load/cli.ts load --page-count 2 --editors 5 --rate 2 --edit-mode keystroke --duration 120 --seed bench-qa03-load-1` sustained 2 393/2 393 acked operations at 19.7 ops/s across Hot pages 1 and 2 (both shards, 0 refused, 0 dropped, converged). Each of the 20 fresh Playwright contexts landed on `/workspaces/<workspaceId>/settings` (mounting the 1 000-page sidebar without fetching the lazy `Page`/BlockNote bundle), then clicked the target 500-block page in the sidebar (fetching 18 lazy JS/CSS assets on cold cache each time): 20/20 reached interactive input within 1.5 s (p50 928.4 ms, p95 1 048.0 ms, p99/max 1 118.0 ms; Prometheus `QA-03` SLI `1.0000`, 17/20 <= 1.0 s). The standalone direct-URL cold-navigation run (no concurrent `load`, timed from document load start) is kept separately above and in `reference-benchmark.json`.

## QA-04 crash recovery

`deploy/kubernetes/tests/chaos.test.mjs` was executed three times (`SIGSTOP` until every editor of `editing-0` had an edit in flight, then `SIGKILL` from the `kind` node), recreating `editing-0` before each run so kubelet restart backoff started from zero. One run ran before seeding (11 MB `editing-db`) and two ran after seeding the 100 000-block workspace (117 MB `editing-db`).

| Run | Seed | `editing-db` size | Detection | Restart + replay | Client rejoin | Total recovery | `editing-1` max ack gap | Lost / refused / dropped |
|---|---|---:|---:|---:|---:|---:|---:|---|
| Baseline (pre-seed) | `bench-chaos-baseline-1` | 11 MB | 88 ms | 3 201 ms | 2 923 ms | 6 134 ms | 264.2 ms | 0 / 0 / 0 |
| Post-seed #1 | `bench-chaos-seeded-1` | 117 MB | 90 ms | 3 633 ms | 7 770 ms | 11 464 ms | 271.0 ms | 0 / 0 / 0 |
| Post-seed #2 | `bench-chaos-seeded-2` | 117 MB | 86 ms | 3 682 ms | 5 049 ms | 8 784 ms | 255.8 ms | 0 / 0 / 0 |

Across the three runs (nearest-rank via `tests/load/stats.ts`, small sample `n = 3`), total recovery was 6 134 ms min, 8 784 ms p50, and 11 464 ms p95/p99/max (mean 8 794 ms), while `restartWithReplayMs` was 3 201 ms at 11 MB and 3 633–3 682 ms at 117 MB (p95/p99 3 682 ms). On startup, `SnapshotStore.behind()` (`services/editing/src/adapters/snapshot-store.ts`) groups the full `session_log` table against `page_snapshots` to find pages ahead of their last snapshot, and Editing then replays only qualifying pages belonging to its own shard (`services/editing/src/app/session.ts`). These timings establish the observed cost at 11 MB and 117 MB rather than proving independence from database size at larger scales. The spread in total recovery (6.1 s to 11.5 s, within the 60 s bound) came from the clients' randomized exponential backoff (`SESSION_TIMING`). In every run, `editing-1` had zero reconnections and all replicas converged with zero lost acknowledged edits.

## Prometheus histograms and SLOs

During the main benchmark session, browser measures (`render`, `ack`, `remoteRender`, `interactive`) and the headless `--send-measures` `ack` series were scraped from both Editing replicas by Prometheus (`deploy/kubernetes/monitoring/slos.yml`). Bucket-interpolated quantiles are wider than the exact unbinned values above where samples fall inside coarse upper buckets (for example, `0.1` to `0.25` s for `remoteRender`, `1.0` to `1.5` s for `interactive`, and `0.5` to `1.0` s for `editing_roles_lag_seconds`). These are single-run observations rather than 30-day SLO compliance.

| Prometheus metric / SLO | Samples | Bucket-interpolated p50 / p95 / p99 | Observed SLO SLI (single run) |
|---|---:|---|---|
| `editing_client_seconds{measure="render"}` (`QA-01 local render within 50 ms`) | 305 (154 concurrent + 151 solo) | 37.5 ms / 83.8 ms / 96.8 ms | 0.8456 combined (0.9934 solo pass, 0.7013 under 5 editors fail) |
| `editing_client_seconds{measure="ack"}` (`QA-01 ack within 500 ms`) | 892 (587 headless + 305 browser) | 12.7 ms / 67.4 ms / 138.5 ms | 1.0000 |
| `editing_client_seconds{measure="remoteRender"}` (`QA-02 remote render within 300 ms` / `1 s`) | 527 | 76.0 ms / 215.3 ms / 243.1 ms | 1.0000 / 1.0000 |
| `editing_client_seconds{measure="interactive"}` (`QA-03 page interactive within 1.5 s`, main session) | 22 | 789.5 ms / 1 316.7 ms / 1 463.3 ms | 1.0000 (follow-up sidebar-under-load run: 20/20 <= 1.5 s, SLI 1.0000) |
| `up{job="editing"}` (`QA-04 Editing ready again within 60 s`) | Unspecified (`resets(up)` denominator not logged) | — (15 s scrape resolution) | 1.0000 (separate from the 3 chaos-test runs above; 3.2–3.7 s restarts can slip between scrapes and pod recreations can add `up` transitions) |
| `editing_replay_seconds` | 659 (retained after `editing-0` resets) | 25.7 ms / 515.4 ms / 903.1 ms | 100 % of retained observations <= 1.0 s (does not include samples cleared when `editing-0` restarted) |
| `editing_roles_lag_seconds` | 246 | 334.3 ms / 495.2 ms / 863.3 ms | 96.3 % <= 0.5 s, 100 % <= 1.0 s |

## Queries between services

The latency of the queries between services, which sets their timeouts, was measured on 2026-12-16 against commit `e30e85fc801f1e6893437627a75e99041f6e6d9c` (local image tag `local-5dfaf61a3ea9`) on a fresh `gotion-bench` cluster (`install.sh --build --cluster gotion-bench --port 8443 --timeout 900`, ready in 249 s), seeded with the `bench-ref-1` dataset (496.4 s, 406.9 ops/s). While `tests/load/cli.ts load` edited Hot pages 1 and 2, one on each instance of Editing (10 editors, 6 718/6 718 operations acked at 19.6 ops/s, 0 refused, 0 dropped, converged), [`tests/load/queries.ts`](../queries.ts) ran in a pod of the namespace `gotion`, from the image of Editing, and sent each query that a service makes to another to the internal API of its callee, 10 times a second for 300 s, with paths drawn from the seeded workspace: once over a connection kept open, as the client of a caller does (warm), and once over a new connection, with its DNS lookup, for every request (cold). The role is asked both for members and for random users who are no member, whom Membership answers with a 404. Its output is [`queries.json`](queries.json). The commands, from the root of the repository:

```bash
K="kubectl --context kind-gotion-bench -n gotion"
$K get secret tls -o jsonpath='{.data.tls\.crt}' | base64 -d > gotion-bench.crt
export NODE_EXTRA_CA_CERTS=gotion-bench.crt
node tests/load/cli.ts seed --url https://localhost:8443 --seed bench-ref-1 --shards 2 --members 50 --pages 1000 \
  --blocks 100000 --hot-pages 10 --hot-page-blocks 500 --concurrency 8 --out manifest.json
node tests/load/cli.ts load --url https://localhost:8443 --manifest manifest.json --page-count 2 --editors 5 --rate 2 \
  --edit-mode keystroke --duration 340 --seed bench-queries-load-2 --out load.json &
sleep 20   # until the editors have joined
IMG=$($K get pod editing-0 -o jsonpath='{.spec.containers[0].image}')
IN=$(jq -c '{workspaceId: .workspace.id, userIds: [.members[].userId], emails: [.members[].email], pageIds: [.pages[].pageId], rate: 10, durationSeconds: 300}' manifest.json)
$K run query-probe --rm -i --quiet --restart=Never --image="$IMG" \
  --command -- node --input-type=module-typescript -e "$(cat tests/load/queries.ts)" "$IN" > tests/load/results/queries.json
wait
```

| Query | Callers | Callee | Warm p50 / p99 / p99.9 / max | Cold p50 / p99 / p99.9 / max |
|---|---|---|---|---|
| `role` | Account, Editing | Membership | 3.9 / 8.1 / 10.2 / 24.3 ms | 6.3 / 10.7 / 17.0 / 108.8 ms |
| `roleOfNonMember` (404) | Account, Editing | Membership | 4.0 / 8.3 / 13.3 / 110.1 ms | 6.3 / 10.9 / 17.1 / 29.9 ms |
| `fellows` (10 users) | Account | Membership | 2.5 / 5.8 / 11.0 / 107.7 ms | 4.5 / 8.7 / 15.2 / 111.9 ms |
| `members` (2 users) | Discussion | Membership | 2.7 / 6.0 / 11.6 / 201.9 ms | 4.8 / 9.1 / 14.9 / 26.3 ms |
| `workspaces` | API gateway | Membership | 2.3 / 5.6 / 10.4 / 114.2 ms | 4.2 / 8.3 / 13.6 / 112.5 ms |
| `userByEmail` | Membership | Account | 2.3 / 5.4 / 8.7 / 14.8 ms | 4.0 / 8.0 / 12.2 / 25.0 ms |
| `workspaceNames` | API gateway | Account | 2.3 / 5.6 / 8.6 / 15.2 ms | 4.2 / 8.2 / 12.3 / 24.6 ms |
| `mainWorkspace` | API gateway | Account | 2.3 / 5.5 / 9.4 / 14.8 ms | 4.0 / 8.1 / 12.5 / 23.7 ms |
| `pageWorkspace` | Discussion | Editing | 2.9 / 6.1 / 15.0 / 94.2 ms | 4.9 / 9.5 / 24.3 / 96.3 ms |

Each cell has 3 000 samples, and all 54 000 requests were answered, none with an error. On the side of the callees, `sum by (le) (increase(http_request_duration_seconds_bucket{...}[5m]))` at the end of the run, which Prometheus extrapolates from scrapes every 15 s, gave the same count in every bucket for Membership (`adapter="query"`, 29 937 against 30 000 sent) and for Account (18 000), so no query above 5 ms, the first bucket; for Editing (`route="/internal/v1/pages/:pageId/workspace"`) 5 993 of 6 001 within 5 ms, 5 999 within 25 ms and all within 100 ms. The answers of 100 to 200 ms were then most likely held up outside the handler of the callee, in the network or in the scheduling of the pods on the node; the probe does not show where.

On the same cluster, the process of Membership was killed with `SIGKILL` from the `kind` node while a shell there asked the `workspaces` query through the Service every 100 ms, with a 500 ms timeout, until it answered again:

```bash
CID=$(crictl ps --name '^membership$' -q); PID=$(crictl inspect --output go-template --template '{{.info.pid}}' "$CID")
start=$(date +%s%N); kill -9 "$PID"
until curl -sf -o /dev/null --max-time 0.5 "http://<membership ClusterIP>:8080/internal/v1/users/<userId>/workspaces"; do sleep 0.1; done
echo $(( ($(date +%s%N) - start) / 1000000 )) ms
```

Membership answered again after 2 182 ms, 1 844 ms and 1 858 ms: the first run on the pod of the installation, the other two on a pod recreated just before, so that the restart backoff of the kubelet started from zero, as in QA-04.

A full negative cache of Editing, 10 000 keys of a workspace and a user, each a pair of UUIDs, with their expiry times, took 2.4 MB of the heap of Node.js 24 (`node --expose-gc`, `process.memoryUsage().heapUsed` after a forced GC, before and after filling a `Map` as `src/adapters/membership.ts` does).
