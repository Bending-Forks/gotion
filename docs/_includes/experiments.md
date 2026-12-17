## Experiments

Two groups of experiments guided the implementation and verified the completed system: four standalone editor prototypes run before writing production code to test [ADR-01](design.html#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations), and four runtime experiments run with the load generator, Playwright and the chaos harness against the single-node `kind` deployment (`tests/load/results/`).

### Single-block collaboration without Yjs

**Question.** Could BlockNote clients edit one block concurrently without Yjs while preserving the caret, selection, focus and local undo?

**Method.** We paired BlockNote 0.56.0 with an RGA text CRDT and a WebSocket relay. Playwright drove Chromium with 0 to 500 ms of random relay delay. Tests covered remote insertions around the caret and selection, repeated characters, focus across 20 consecutive edits, two clients typing for 5 s over 20 seeds, and `Ctrl+Z`. Typing a final marker verified the DOM caret.

**Result.** Of 87 assertions, 85 passed. Both failures came from calling `updateBlock` directly (A0). Inserting an identical character before the caret left it behind, and undo reversed remote edits.

Strategies A and B passed every check. Both excluded remote edits from undo with `addToHistory: false` inside `editor.transact` and used the post-edit caret offset to distinguish repeated characters. A restored the caret manually after `updateBlock`. B let ProseMirror map the selection through `tr.insertText` and `tr.delete`. Only one helper depended on `blockContainer > paragraph`.

With B unchanged, ten clients typed for 30 s per seed under the same relay delay (QA-05). All 20 runs converged to the CRDT text 472 to 502 ms after the last keystroke. Each run recorded 3 236 to 3 484 characters without losses, duplicates or page errors.

We measured local latency from `keydown` to DOM mutation over 500 keystrokes in a 2 000-character block (QA-01). For propagation, five clients measured `ws.send` to peer DOM update with no added delay (QA-02, five seeds, 7 500 to 7 850 samples per seed).

| Latency (ms) | p50 | p95 | p99 | Max |
|---|---|---|---|---|
| QA-01, bare BlockNote | 1.1 to 2.1 | 1.7 to 3.3 | | |
| QA-01, B with concurrent typing | 1.4 to 2.6 | 2.0 to 3.8 | | 10.3 |
| QA-02, B | 3.3 | 9.1 to 10.2 | 14.9 to 16.1 | 26.5 |

The prototype supported [ADR-01](design.html#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations) for one block without persistence. Multiple blocks, marks, reconnection and indexing remained open. The [CRDT package](#crdt-package) explains the switch to Fugue.

### Comparing BlockNote, Slate and plain ProseMirror behind one adapter

**Question.** Would reading each editor's low-level steps simplify the CRDT adapter for edits across blocks? We tested Enter, Backspace, block type changes, Tab, Shift+Tab, multi-line paste and local undo.

**Method.** All three prototypes used one RGA per block, the same block tree and a common WebSocket relay. BlockNote exposed Tiptap's `transaction` event through `_tiptapEditor`. Slate used `editor.apply`. Plain ProseMirror used `dispatchTransaction` with a custom schema and hand-written block commands.

Playwright ran the same Chromium scenarios for repeated characters, nesting, undo after remote edits and 3 s of concurrent typing with 0 to 300 ms of relay delay. Each suite also covered edge cases specific to its editor.

**Result.** All suites passed. Text steps identified the exact character inserted or deleted among identical characters without consulting the cursor. Structural commands proved harder to interpret.

| Editor | Tests | Adapter size | API dependencies | Structural changes |
|---|---|---|---|---|
| BlockNote 0.56.0 | 10 | 256 lines | Internal `_tiptapEditor`, undocumented schema and a `UniqueID` override | Commands produced over a dozen step patterns. A multi-line plain-text paste inserted line breaks in one block. |
| Slate 0.146 | 13 | 329 lines | Public `editor.apply`, internal operation sequences and undocumented rebasing in `slate-history`. Minor 0.x releases can break compatibility. | Text and moves mapped directly. Undo survived remote edits. Enter and Backspace produced 3 or 4 operations plus normalization. We disabled rich paste to avoid duplicate block IDs. |
| Plain ProseMirror 1.42 | 9 | ~134 lines plus 129 for block commands | Public `dispatchTransaction` and our own schema, with undocumented step patterns | Tab deleted and reinserted a block. The adapter discarded unrecognized cross-block selections. We had to build every block control. |

Two findings guided the design.

- **Splits and joins must preserve character IDs.** All three prototypes implemented Enter and Backspace by deleting and reinserting the trailing text. The operation count grew with the length of the text. Assigning new IDs could make concurrent edits disappear or land in the wrong place (QA-05). Gotion uses one Fugue sequence per page with block markers ([ADR-01](design.html#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations)) and join points ([ADR-11](design.html#adr-11-joining-a-block-leaves-a-join-point-in-the-text-of-the-block-before)).
- **The adapter compares states.** All three editors broke structural edits into editor-specific steps. We kept BlockNote for its US-07 blocks and used public APIs to compare the document with the replica. This removes the need for `_tiptapEditor` and the `UniqueID` override. The [Editing client](#editing-client) anchors the cursor to CRDT IDs and isolates position conversions in two functions.

### Workspace sizing and seeding footprint

**Question.** What workspace size fits within the pod resource limits of the single-node Kubernetes deployment (`editing-db` limited to `500m` CPU, `256Mi` RAM and a `1Gi` volume; two Editing pods limited to `500m` CPU and `512Mi` RAM each), and what seeding rate does the full gateway-to-PostgreSQL write path sustain?

**Method.** Populated a clean single-node `kind` cluster (Intel Core i7-13650HX, 14 cores / 20 threads, 15.31 GiB RAM, Bluefin Linux, installed via `deploy/kubernetes/install.sh --build` in 229 s) through `tests/load/cli.ts seed --shards 2 --concurrency 8` with seed `bench-ref-1`: 50 members (1 Admin, 39 Editors, 10 Viewers), 1 000 pages across 4 levels, 100 000 blocks and ten 500-block hot pages balanced 5/5 across `editing-0` and `editing-1`. Measured end-to-end seeding time and inspected PostgreSQL relation sizes in `editing-db`.

**Result.** All 201 981 operations persisted in 425.0 s (475.2 ops/s) with zero refusals or drops. After seeding, `editing-db` occupied 117 MB (122 476 223 bytes): 99 MB in `session_log` (206 854 rows) and 8.6 MB in `page_snapshot_parts`. At ~1.17 KB per block, the placeholder 1 000 000-block workspace projects to ~1.17 GB, above `editing-db`'s `1Gi` volume in `deploy/kubernetes/postgres/postgres.yaml`, and roughly 70 minutes to seed under the `500m` / `256Mi` database limits. Scaling pages and blocks to 1/10 kept all 50 members and all ten 500-block hot pages while staying comfortably inside the deployment's declared resources (`tests/load/results/README.md`).

### Headless network and CRDT latency versus browser paint on 500-block pages

**Question.** How long do remote edits take to merge in a headless client and to appear in Chromium? How quickly can users open pages and type under load (QA-01, QA-02, QA-03)?

**Method.** We used 500-block pages in the 1 000-page workspace on `kind`. Prometheus monitored both Editing instances (`tests/load/results/reference-benchmark.json`).

- **Headless baseline.** On Hot page 1, `tests/load/cli.ts load` simulated five editors typing two characters per second each for 60 s (`tests/load/results/load-keystroke-5editors.json`).
- **Page open (QA-03).** On a fresh cluster, ten headless editors typed on Hot pages 1 and 2, five per page and one page per instance. Editing acknowledged all 2 393 operations and the replicas converged. We opened each of the ten hot pages twice from the sidebar in Settings, each time in a fresh Chromium context. We repeated all 20 cold starts by URL without load.
- **Browser typing (QA-01, QA-02).** Chromium sent 151 keystrokes alone on Hot page 3, then 154 on Hot page 2 alongside four headless editors typing twice per second each.

**Result.** With five editors, remote edits took about 70 ms longer in Chromium at the median and 120 ms longer at p95. Both timings include a round trip.

| Measurement | Median | p95 |
|---|---|---|
| Headless CRDT merge | 5.08 ms | 17.60 ms |
| Browser `remoteRender` (527 edits) | 75.2 ms | 137.7 ms |

All five headless replicas converged after 587 operations. The p95 was 17.68 ms for `ackLatency` and 568.5 ms for joining.

All 40 page opens took less than 1.5 s. The `interactive` p95 was 1 048.0 ms from the sidebar under load and 1 031.0 ms by direct URL without load.

Local `render` p95 rose from 43.0 ms alone to 74.0 ms with four peers. The share of keystrokes painted within 50 ms fell from 99.34 % to 70.13 % (QA-01, [Benchmark](devops.html#benchmark)). Layout, BlockNote's DOM updates and competition for the browser's main thread could explain the delays. The runs used different pages and we recorded no browser trace to isolate these costs.

### Crash recovery before and after seeding the workspace

**Question.** After `editing-0` crashed, how long did it take the server to restart and the clients to rejoin?

**Method.** We ran the [QA-04 chaos test](#chaos-test-of-editing) once before seeding 100 000 blocks and twice afterwards. We recreated the pod before each run to reset kubelet backoff. All times are in milliseconds.

| Seed | `editing-db` | Detection | Restart with replay | Client rejoin | Recovery |
|---|---:|---:|---:|---:|---:|
| `bench-chaos-baseline-1` | 11 MB | 88 | 3 201 | 2 923 | 6 134 |
| `bench-chaos-seeded-1` | 117 MB | 90 | 3 633 | 7 770 | 11 464 |
| `bench-chaos-seeded-2` | 117 MB | 86 | 3 682 | 5 049 | 8 784 |

**Result.** In both seeded runs, clients took longer to rejoin than the server took to restart. Restart times differed by 49 ms and rejoin times by 2 721 ms. Clients retry with [randomized backoff](design.html#state-and-scaling). Recovery ends when every affected editor has an ack for a new edit.

Three runs cannot establish how recovery scales. [Editing](#editing-service) scans the whole log at startup but replays only its own pages with outdated or missing snapshots. Restarts reset the process histogram. All 659 retained `editing_replay_seconds` observations fell within 1 s (estimated p95 of 515.4 ms).

### Membership event lag to Editing's role copy

**Question.** How long does a role demotion or member removal in Membership take to propagate through the transactional outbox ([ADR-05](design.html#adr-05-go-publishers-use-a-transactional-outbox-with-polling)) and Kafka to Editing's local role copy ([ADR-03](design.html#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership)) on the Kubernetes deployment?

**Method.** On the seeded `kind` cluster, 10 active Editors were cycled through 5 rounds across 500-block hot pages on both `editing-0` and `editing-1`: 50 demotions to Viewer (timed from `PUT .../role` until Editing rejected an edit with `refused/forbidden`) and 50 removals (timed from `DELETE .../members/...` until Editing closed the open WebSocket with `4403`), after verifying each member was cached in Editing's `accesses` table. Results were checked against Prometheus `editing_roles_lag_seconds` (246 samples across seeding and revocations).

**Result.** Demotions took effect at p50 356.2 ms, p95 502.5 ms and p99/max 512.6 ms; removals closed active sessions at p50 225.5 ms, p95 497.3 ms and p99/max 521.8 ms (combined 100 end-to-end revocations: p50 277.6 ms, p95 497.3 ms, p99 512.6 ms, max 521.8 ms, with matching ranges across both Editing shards). Across 246 mixed seeding and revocation samples, Prometheus `editing_roles_lag_seconds` recorded 96.3 % within 0.5 s and 100 % within 1.0 s. These observed end-to-end percentiles are consistent with the 500 ms outbox polling interval (`packages/chassis/outbox/outbox.go`) plus small delivery and database overhead, without isolating individual hop latencies or establishing an exact distribution, and support setting QA-06 to 1 s (p99) in place of the earlier 5 s placeholder. The full reference deployment numbers and SLO summary belong to [Benchmark](devops.html#benchmark).
