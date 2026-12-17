---
title: Conclusions
icon: flag
nav_order: 6
---

## Benchmark findings

We ran the [reference benchmark](devops.html#benchmark) with 100,000 blocks. We estimated that [a million would exceed the 1 GiB volume](implementation.html#workspace-sizing-and-seeding-footprint) of `editing-db`. In the headless run, Editing acknowledged all 587 operations and the five clients converged on the same page content.

**Local rendering missed QA-01 with five editors.** In the browser, 99.34% of keystrokes appeared within 50 ms with one editor and 70.13% with five. The combined rate was 84.56%, below the 95% objective. The runs used different 500-block pages. We would repeat both on the same page with [browser tracing](implementation.html#headless-network-and-crdt-latency-versus-browser-paint-on-500-block-pages) to investigate the slowdown.

The other five [service level indicators](implementation.html#slis-slos-error-budgets-and-promql-rules) reached 100% during the benchmark. Prometheus can miss short outages between scrapes, and a single run cannot establish compliance over 30 days.

**Recovery met QA-04 in all three crash tests.** Every affected editor received an acknowledgement for a new edit within 11.464 s of the crash, against a 60 s limit. No acknowledged edit was lost.

## Future works

**Large pastes.** Editing commits one `INSERT` per operation in the session log. Pasting many blocks can queue hundreds of commits on one page. The last acknowledgement waits for all of them. Editing could write consecutive operations for the same page in one transaction, preserve their order and acknowledge each only after the transaction commits ([ADR-02](design.html#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log)).

**Page deletion.** [Editing](implementation.html#editing-service) can finish cleanup before the instance hosting the page receives the close notification. An edit can still get an acknowledgement, and late writes to the log, snapshots or replica table can leave unreachable rows. Each write could lock the page row until commit and abort if the page no longer exists.

**Comments after a join.** When block B joins A, the client displays B’s text in A but hides B’s comment threads. The client could follow the join point to display the threads beside A while keeping B as their anchor, as [ADR-11](design.html#adr-11-joining-a-block-leaves-a-join-point-in-the-text-of-the-block-before) specifies.

**Sequence growth.** The [CRDT sequence](implementation.html#crdt-package) retains deleted characters, block markers and join points even after snapshot compaction. Reclaiming space would require preserving which block owns each character and accounting for references from replicas that can still reconnect.

**Dependency updates.** At release 1.0.0, four Dependabot alerts concerned the same indirect dependency, `google.golang.org/grpc` 1.83.1, in Account, Membership, Discussion and Notification. The [update to 1.83.2](https://github.com/Bending-Forks/gotion/pull/102) failed the [CI check for generated files](https://github.com/Bending-Forks/gotion/actions/runs/50062661959/job/154337433748) because regeneration added a checksum to `go.work.sum`. The update needs that checksum and a fresh CI run.

### Out of scope

**Stories.** We set aside [five stories](analysis.html#out-of-scope-for-now). Deleted pages cannot be restored, readers cannot browse past revisions, and blocks cannot stay in sync across pages. Roles apply to a whole workspace. Full-text search and its [latency target](analysis.html#out-of-scope-for-now-1) would require an index that tracks changes to page content.

**Offline editing.** Editing a page requires a connection. The CRDT could merge offline edits, but the client would need to retain unacknowledged operations across sessions and help authors recover edits that fail validation on reconnect ([ADR-02](design.html#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log)).

**Replicated stores.** Each [PostgreSQL server](design.html#adr-06-each-service-keeps-its-data-in-a-postgresql-server-of-its-own), the single Kafka broker and the gateway are [single points of failure](design.html#state-and-scaling). Replicas on the same host would fail together. On several hosts we could run gateway replicas behind the Ingress, give each PostgreSQL primary a standby on another host and run at least three Kafka brokers with replication factor 3.

**Availability of the relay.** A [hash of the page ID](design.html#adr-10-a-hash-of-the-page-picks-its-instance-of-editing) selects one Editing instance per page, with no automatic failover. Consistent hashing would move fewer pages when the replica count changes. A standby could follow the session log and take over through a Kubernetes Lease or PostgreSQL lock. Active relays for the same page would need to agree on operation order and preserve read-your-writes and monotonic reads across relays.

**Pod isolation.** Services [trust the identity header](design.html#adr-09-the-sign-in-token-is-a-jwt-signed-with-ed25519-in-an-httponly-cookie) even when a pod bypasses the gateway. The [Kubernetes deployment](devops.html#kubernetes) lacks `NetworkPolicy` rules to restrict traffic to the pods each service needs to reach.

**Observability.** We could extend [monitoring](design.html#observability) with centralized logs and distributed traces for diagnosis across hosts, and an audit log for administrative actions.

### Shortcuts in the code

Each paragraph below corresponds to one `ponytail:` comment in the code.

**Block content history.** A [CRDT replica](implementation.html#crdt-package) keeps every update so it can restore the previous content after a refusal. Pruning this history requires tracking which updates every replica has received.

**Move history.** The tree retains every move because a late move with a smaller ID can undo later ones. Discarding old moves requires knowing which moves all replicas have seen.

**Withdrawing deletions.** After a refusal, the sequence scans all deletions to withdraw one. If refusals become frequent, a deletion count per element would avoid the scan.

**Text styles.** When reading blocks out of order, the replica can scan back to the start of the page and then forward through the style marks. It already indexes their endpoints. An interval index could find the marks covering a position directly.

**Deleted blocks.** Checking one block collects deletion marks for the entire tree. A deletion count per block would make the check independent of the number of deleted blocks.

**Child lists.** The tree rebuilds every block’s list of children on each read. Inserting or moving *k* blocks can therefore traverse the tree *k* times. The tree could maintain these lists as it applies, undoes and redoes moves.

**Undo after a refusal.** The [client](implementation.html#editing-client) clears the whole undo history when Editing refuses an operation. A client-managed history could remove only the refused steps and keep accepted edits available for undo.

**Comparing page content.** The editor adapter compares every character and its styles after each change. It could restrict the comparison to blocks that BlockNote reports as changed.

**Reordering siblings.** The adapter chooses the highest-weight subsequence of siblings that kept their order. It gives priority to blocks the user did not select or move. Finding that subsequence takes quadratic time. A Fenwick tree storing the best score for each prefix could preserve those priorities in *O(n log n)* time for *n* siblings.

**Replacing long selections.** The text diff compares pairs of old and new characters. Above a million pairs it replaces the whole changed run, even if some characters match. A diff that uses less memory could preserve those matches on long pastes.

**Opening a page.** [Editing](implementation.html#editing-service) looks up each page block’s sub-page separately, even for deleted blocks. It could fetch all child IDs in one query using the existing `pages_parent_id` index and check which sub-pages need repair.

**Restarting Editing.** At startup, Editing groups the entire session log by page to find snapshots that need replay. A table recording the last sequence number per page would avoid scanning the log as it grows. The [crash tests](devops.html#qa-04-crash-recovery) covered only two workspace sizes.

**Gateway deadlines.** The [gateway](implementation.html#go-services-and-api-gateway) sets a 10 s deadline for ordinary REST requests and allows 10 s each for connecting and waiting for response headers during a WebSocket upgrade. Measuring each route on the reference deployment would let us set separate deadlines.

**Workspace downloads.** The gateway allows two minutes to stream a [workspace export](implementation.html#workspace-export), based on local tests with 1,000 pages. Larger exports or slow connections could exceed that limit. We would measure concurrent downloads across workspace sizes and connection speeds before adjusting it.

**Monitoring replicas.** [Prometheus](implementation.html#monitoring) scrapes one target per stateless service. With multiple replicas, it would need to discover individual pods through `kubernetes_sd_configs` and a Role that permits listing them.

**Burn rates.** Averaging five-minute rates gives less weight to events near the edges of a window. A burst takes five minutes to count in full. Computing each window’s rate directly from the counters would remove that delay.

**Checking new block types.** [The QA-09 rule](implementation.html#scenarios-without-an-slo) prevents direct imports of block types in the CRDT, session log and Editing repositories. Reviewers still check inline types such as `import('...').X` and tag comparisons such as `content.type === 'code'`. If another block type needs special handling alongside code and page blocks, a type test and an ESLint `no-restricted-syntax` rule for tags could automate those checks.
