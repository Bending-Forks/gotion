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

**Question.** With the operations on several blocks (Enter, Backspace, a change of type, Tab and Shift+Tab, a multi-line paste, local undo) behind the same CRDT protocol, does reading the local changes from the low-level steps of BlockNote, Slate or plain ProseMirror give a simpler and less fragile adapter?

**Method.** Three prototypes put the same RGA per block and the same block tree over the same WebSocket relay, each through the low-level hook of its editor: the Tiptap `transaction` event on `_tiptapEditor` in BlockNote 0.56.0, `editor.apply` in Slate 0.146, and `dispatchTransaction` over a custom schema with hand-written block commands in ProseMirror 1.42. They ran the same Playwright scenarios in Chromium, from repeated characters and nesting to undo over remote edits and 3 s of concurrent typing with 0–300 ms of relay delay, plus the edge cases of each editor.

**Result.** All three passed their suites (10, 13 and 9 tests), and reading the text steps removed the ambiguity of repeated characters without looking at the cursor. On block structure, each editor brought its own coupling:

| Editor | Adapter | API risk | Structural findings |
|---|---|---|---|
| BlockNote 0.56.0 | 256 lines | The internal `_tiptapEditor`, the undocumented schema, an override of `UniqueID` | Structural actions emit over a dozen shapes of steps; a multi-line plain-text paste makes line breaks inside one block |
| Slate 0.146 | 329 lines | Public `editor.apply`, but internal sequences of operations and the undocumented rebase of `slate-history`; Slate 0.x breaks often across minors | Text and moves map directly and undo survived remote edits, but Enter and Backspace expand into 3–4 operations plus those of the normalizer; rich paste disabled to avoid duplicated block ids |
| Plain ProseMirror 1.42 | ~134 lines, plus 129 of block commands | Public `dispatchTransaction` and its own schema, but undocumented shapes of steps | No move (Tab is a deletion and an insertion); unrecognized selections across blocks are discarded; every block control has to be built |

Two conclusions shaped the implementation:

- **Division and join cannot copy text between sequences of blocks.** In all three prototypes, Enter and Backspace deleted the moved text and inserted it again with new identities, which costs as many operations as the tail is long and drops or misplaces the concurrent edits in it, against QA-05. Gotion uses one Fugue sequence for the page, with block markers ([ADR-01](design.html#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations)) and join points ([ADR-11](design.html#adr-11-joining-a-block-leaves-a-join-point-in-the-text-of-the-block-before)).
- **BlockNote stays behind an adapter that compares states.** Every rich editor expands structural commands into sequences of steps anyway, so Gotion kept BlockNote for its blocks of US-07 and compares the editor with the replica through public APIs, without `_tiptapEditor` or an override of `UniqueID`. The cursor is anchored to the identities of the CRDT, and the conversions of positions stay in two functions ([Editing client](#editing-client)).

### Workspace sizing and seeding footprint

**Question.** What workspace size fits within the pod resource limits of the single-node Kubernetes deployment (`editing-db` limited to `500m` CPU, `256Mi` RAM and a `1Gi` volume; two Editing pods limited to `500m` CPU and `512Mi` RAM each), and what seeding rate does the full gateway-to-PostgreSQL write path sustain?

**Method.** Populated a clean single-node `kind` cluster (Intel Core i7-13650HX, 14 cores / 20 threads, 15.31 GiB RAM, Bluefin Linux, installed via `deploy/kubernetes/install.sh --build` in 229 s) through `tests/load/cli.ts seed --shards 2 --concurrency 8` with seed `bench-ref-1`: 50 members (1 Admin, 39 Editors, 10 Viewers), 1 000 pages across 4 levels, 100 000 blocks and ten 500-block hot pages balanced 5/5 across `editing-0` and `editing-1`. Measured end-to-end seeding time and inspected PostgreSQL relation sizes in `editing-db`.

**Result.** All 201 981 operations persisted in 425.0 s (475.2 ops/s) with zero refusals or drops. After seeding, `editing-db` occupied 117 MB (122 476 223 bytes): 99 MB in `session_log` (206 854 rows) and 8.6 MB in `page_snapshot_parts`. At ~1.17 KB per block, the placeholder 1 000 000-block workspace projects to ~1.17 GB, above `editing-db`'s `1Gi` volume in `deploy/kubernetes/postgres/postgres.yaml`, and roughly 70 minutes to seed under the `500m` / `256Mi` database limits. Scaling pages and blocks to 1/10 kept all 50 members and all ten 500-block hot pages while staying comfortably inside the deployment's declared resources (`tests/load/results/README.md`).

### Headless network and CRDT latency versus browser paint on 500-block pages

**Question.** On a 500-block page of the 1 000-page workspace, how much of the latency of QA-01, QA-02 and QA-03 is the network, the gateway, Editing and the CRDT, how much is rendering in BlockNote, and how does concurrent editing affect local input?

**Method.** On the seeded `kind` cluster, with Prometheus scraping both Editing replicas (`tests/load/results/reference-benchmark.json`):

- **Headless load:** 5 editors typed keystrokes at 2 operations per second each for 60 s on Hot page 1, with `tests/load/cli.ts load` (`tests/load/results/load-keystroke-5editors.json`).
- **Page open (QA-03):** on a fresh cluster, while 10 headless editors typed on Hot pages 1 and 2, one on each instance (2 393 operations, all acknowledged, converged), 20 new Chromium contexts opened Settings and clicked the ten hot pages in the sidebar over two rounds, loading the lazy editor bundle on a cold cache. A run of 20 direct-URL opens without load is the reference.
- **Browser typing (QA-01, QA-02):** Chromium typed 151 keystrokes alone on Hot page 3, then 154 on Hot page 2 while 4 headless editors typed at 2 operations per second each.

**Result.** Persistence, relay and merge take a small share of what the browser sees:

- **Headless, 5 editors** (587 operations, all converged): `ackLatency` p95 17.68 ms, remote apply plus round trip p50 5.08 ms and p95 17.60 ms, join p95 568.5 ms.
- **Page open:** `interactive` p95 1 048.0 ms from the sidebar under load and 1 031.0 ms by direct URL without load, all 40 opens within 1.5 s.
- **Remote render with paint, 5 editors** (527 edits): `remoteRender` p50 75.2 ms and p95 137.7 ms, about 70 ms and 120 ms over the headless baseline. With no browser trace, layout and the DOM reconciliation of BlockNote are likely causes of the gap, not measured ones.
- **Local typing:** `render` p95 43.0 ms alone (99.34 % within 50 ms) and 74.0 ms with 4 peers (70.13 %), which misses QA-01 ([Benchmark](devops.html#benchmark)). The two runs used different pages and no trace, so contention of the main thread with incoming updates is a hypothesis, not a proven cause.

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
