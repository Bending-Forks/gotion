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

**Question.** Once multi-block operations (Enter split, Backspace join, block type change, checklist toggle, Tab and Shift+Tab nesting, multi-line paste and local undo) are put behind the same CRDT protocol, does extracting local changes from low-level editor steps or operations produce a simpler and less fragile adapter in BlockNote, Slate or plain ProseMirror?

**Method.** Three parallel prototypes implemented the same RGA-per-block and block-tree protocol over the same WebSocket relay and ran the same core Playwright scenarios in Chromium (typing with repeated characters, split and join, type and checkbox changes, Tab/Shift+Tab nesting, local undo over remote edits, multi-line paste and 3 s concurrent typing across 3 seeds with 0–300 ms relay delay), plus editor-specific edge cases. Each prototype used its editor's native low-level hook: BlockNote 0.56.0 listened to Tiptap's `transaction` event on `_tiptapEditor` (reading `ReplaceStep` for text and using `StepMap` to align changed `blockContainer`s for structural steps); Slate 0.146 (`slate-react` 0.147.3, `slate-history` 0.144) wrapped `editor.apply` over a `block > [content, ...children]` schema enforced by `normalizeNode`; plain ProseMirror (`prosemirror-view` 1.42.8, `-model` 1.25.12) intercepted `dispatchTransaction` over a custom `doc > block+` / `block > content block*` schema with hand-written block commands (`commands.ts`).

**Result.** All three prototypes passed their automated suites (zero failures across repeated runs) and confirmed that reading low-level text steps removes repeated-character ambiguity without inspecting the cursor. On block structure, however, every editor introduced its own coupling:

| Editor | Adapter size | Extraction hook and API risk | Structural findings | Playwright tests |
|---|---|---|---|---|
| BlockNote 0.56.0 (steps) | 256 lines (`adapter.ts`) | `_tiptapEditor.on('transaction')` (internal field), undocumented `blockGroup`/`blockContainer` schema, `UniqueID.options` getter override | Structural actions emit over a dozen multi-step shapes (`ReplaceStep` / `ReplaceAroundStep` / `AttrStep`); `text/plain` multi-line paste creates `hardBreak`s inside one block instead of new blocks | 10/10 passed |
| Slate 0.146 | 329 lines (`local.ts`, `remote.ts`, `schema.ts`, `client.ts`) | Public `editor.apply` and `editor.operations`, but depends on internal `Transforms` op sequences and undocumented `slate-history` 0.144 rebase; Slate 0.x breaks often across minors | `insert_text`, `remove_text` and `move_node` map directly and local undo survived remote text and block insertions, but Enter and Backspace expand into 3–4 low-level ops plus extra normalizer ops; rich paste disabled to avoid duplicated block IDs | 13/13 passed |
| Plain ProseMirror 1.42 | ~134 lines core adapter + 129 lines custom `commands.ts` | Public `dispatchTransaction` and own schema, but depends on undocumented step shapes produced by `prosemirror-view`/`-transform` | No first-class `move` (Tab/Shift+Tab are delete + re-insert paired by block ID); unrecognized multi-block selections must be discarded; all block UI (toolbars, menus, nested lists, code blocks) has to be built from scratch | 9/9 passed |

Two conclusions directly shaped the real implementation:

- **Split and join cannot copy text between per-block sequences.** In all three prototypes, Enter and Backspace deleted the moved text from one block's RGA and re-inserted it with fresh IDs in another, costing O(tail length) operations and dropping or misplacing concurrent edits in the moved tail (against QA-05). Gotion therefore uses one page-wide Fugue sequence with block markers ([ADR-01](design.html#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations)) and join points ([ADR-11](design.html#adr-11-joining-a-block-leaves-a-join-point-in-the-text-of-the-block-before)) instead of per-block text sequences.
- **BlockNote stays behind a state-reconciling adapter.** Because every rich editor expands structural commands into low-level step sequences anyway, Gotion kept BlockNote for its ready-made US-07 block suite and reconciled editor and replica state through public APIs without `_tiptapEditor` or `UniqueID` overrides. The local cursor is anchored to CRDT character IDs, and internal schema position mapping stays in two small functions ([Editing client](#editing-client)).

### Workspace sizing and seeding footprint

**Question.** What workspace size fits within the pod resource limits of the single-node Kubernetes deployment (`editing-db` limited to `500m` CPU, `256Mi` RAM and a `1Gi` volume; two Editing pods limited to `500m` CPU and `512Mi` RAM each), and what seeding rate does the full gateway-to-PostgreSQL write path sustain?

**Method.** Populated a clean single-node `kind` cluster (Intel Core i7-13650HX, 14 cores / 20 threads, 15.31 GiB RAM, Bluefin Linux, installed via `deploy/kubernetes/install.sh --build` in 229 s) through `tests/load/cli.ts seed --shards 2 --concurrency 8` with seed `bench-ref-1`: 50 members (1 Admin, 39 Editors, 10 Viewers), 1 000 pages across 4 levels, 100 000 blocks and ten 500-block hot pages balanced 5/5 across `editing-0` and `editing-1`. Measured end-to-end seeding time and inspected PostgreSQL relation sizes in `editing-db`.

**Result.** All 201 981 operations persisted in 425.0 s (475.2 ops/s) with zero refusals or drops. After seeding, `editing-db` occupied 117 MB (122 476 223 bytes): 99 MB in `session_log` (206 854 rows) and 8.6 MB in `page_snapshot_parts`. At ~1.17 KB per block, the placeholder 1 000 000-block workspace projects to ~1.17 GB, above `editing-db`'s `1Gi` volume in `deploy/kubernetes/postgres/postgres.yaml`, and roughly 70 minutes to seed under the `500m` / `256Mi` database limits. Scaling pages and blocks to 1/10 kept all 50 members and all ten 500-block hot pages while staying comfortably inside the deployment's declared resources (`tests/load/results/README.md`).

### Headless network and CRDT latency versus browser paint on 500-block pages

**Question.** On a 500-block page inside the 1 000-page workspace, how much of QA-01, QA-02 and QA-03 latency belongs to the network, gateway, Editing and CRDT versus browser rendering in BlockNote, and how does concurrent editing affect local input latency?

**Method.** Against the seeded `kind` cluster, the benchmark ran headless and browser workloads while Prometheus scraped both Editing replicas (`tests/load/results/reference-benchmark.json`):

- **Headless 5-editor load (QA-01 ack, QA-02 network/CRDT):** `tests/load/cli.ts load --url https://localhost:8443 --manifest <manifest> --edit-mode keystroke --editors 5 --duration 60 --rate 2 --send-measures --seed bench-load-1` on 500-block Hot page 1 (`tests/load/results/load-keystroke-5editors.json`).
- **Cold-cache sidebar open under concurrent load (QA-03):** on a fresh `kind` cluster from the same images and `bench-ref-1` seed, while `tests/load/cli.ts load --url https://localhost:8443 --manifest <manifest> --page-count 2 --editors 5 --rate 2 --edit-mode keystroke --duration 120 --seed bench-qa03-load-1` sustained 10 editors across Hot pages 1 and 2 (both shards, 2 393/2 393 acked at 19.7 ops/s, converged), 20 fresh Playwright Chromium contexts landed on `/workspaces/<workspaceId>/settings` (mounting the 1 000-page sidebar without fetching the lazy `Page`/BlockNote bundle), clicked each of the ten 500-block hot pages in the sidebar across two rounds (fetching 18 lazy JS/CSS assets on cold cache per click) and flushed `interactive` to Editing. A separate standalone direct-URL cold-navigation run (20 fresh contexts, no concurrent `load`, timed from document navigation) was kept alongside it for comparison.
- **Browser typing solo and under 5 concurrent editors (QA-01, QA-02):** Chromium typed 151 keystrokes solo on 500-block Hot page 3, and in a second run typed 154 keystrokes on 500-block Hot page 2 while 4 concurrent headless editors typed at 2 ops/s each (~8 remote edits/s), recording exact intercepted client measures (`render`, `ack`, `remoteRender`) alongside Prometheus histograms and SLO SLIs.

**Result.** Server persistence, WebSocket relay and CRDT merge account for a small share of the observed browser latencies:

- **Headless 5 editors (587 ops, 2 348 remote deliveries, 100 % converged):** `joinLatency` p50 471.0 ms / p95 568.5 ms; `ackLatency` p50 5.27 ms / p95 17.68 ms / p99 22.04 ms (max 40.19 ms); `headlessTimings.remoteApplyWithRtt` p50 5.08 ms / p95 17.60 ms / p99 23.44 ms (`sendToRemoteLatency` p95 17.79 ms / p99 21.88 ms).
- **Cold-cache page open (20 browser opens per run):** clicking from the sidebar under concurrent load reached `interactive` at p50 928.4 ms, p95 1 048.0 ms, p99 and max 1 118.0 ms (20/20 within the 1.5 s target; Prometheus SLI 1.0000, 17/20 <= 1.0 s). Standalone direct-URL navigation without concurrent load reached `interactive` at p50 803.7 ms, p95 1 031.0 ms, p99 and max 1 426.7 ms (20/20 within 1.5 s).
- **Remote propagation with browser paint (5 concurrent editors, 527 remote edits):** `remoteRender` was p50 75.2 ms, p95 137.7 ms, p99 182.3 ms, max 210.9 ms (527/527 within both the 300 ms p95 and 1 s p99 targets), roughly 70 ms higher at p50 and 120 ms higher at p95 than the headless `remoteApplyWithRtt` baseline (p50 5.08 ms, p95 17.60 ms). Because the runs targeted different hot pages and RTT estimates with no browser trace or component timing, browser layout and BlockNote DOM reconciliation are likely contributors to that gap rather than traced measurements.
- **Local typing solo versus 5 concurrent editors:** with a single browser editor on 500-block Hot page 3, local `render` was p50 33.0 ms / p95 43.0 ms / p99 48.1 ms (150/151, 99.34 % within 50 ms, passing QA-01) and browser `ack` was p95 50.4 ms. With 4 concurrent headless peers on 500-block Hot page 2 (~8 remote edits/s), local `render` p95 rose to 74.0 ms (108/154, 70.13 % within 50 ms, missing QA-01's 50 ms p95 target) and browser `ack` p95 rose to 112.7 ms. As no browser trace was captured and the two runs used different pages and concurrency levels, main-thread contention from incoming remote updates is a plausible hypothesis rather than a proven single cause.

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
