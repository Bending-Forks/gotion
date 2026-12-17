---
title: Conclusions
icon: flag
nav_order: 6
---

## Benchmark findings

We used 100,000 blocks for the [reference benchmark](devops.html#benchmark) because [a million would likely exceed the 1 GiB volume](implementation.html#workspace-sizing-and-seeding-footprint) of `editing-db`. All five headless clients converged on the same page after Editing acknowledged 587 operations.

**Local rendering missed QA-01 with five editors.** The browser displayed 99.34% of typed characters within 50 ms when editing alone and 70.13% with four headless peers. The runs used different 500-block pages. We would repeat both on the same page with [browser tracing](implementation.html#headless-network-and-crdt-latency-versus-browser-paint-on-500-block-pages) to isolate the cause.

Across both runs, 258 of 305 keystrokes met the limit (84.59%). The [service level indicator](implementation.html#slis-slos-error-budgets-and-promql-rules) uses five-minute rates and reached 84.56%, below the 95% objective. The other five indicators reached 100%. Prometheus can miss short outages, and one benchmark cannot establish 30-day compliance.

**Recovery met QA-04.** After each of three crashes, every affected editor received an acknowledgement for a new edit within 11.464 s (limit 60 s). No acknowledged edit was lost.

## Future works

**Large pastes.** Editing commits each operation separately, so a large paste can queue hundreds of commits on one page. Editing could batch operations in submission order and [acknowledge each only after commit](design.html#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log).

**Page deletion.** [Editing](implementation.html#editing-service) can finish cleanup before the relay receives the close notification. An edit may still get an acknowledgement. Late log entries, snapshots or replica numbers can survive deletion. Each write could lock the page row until commit and abort if it is missing.

**Comments after a join.** When block B joins A, the client shows B’s text in A but hides B’s threads. Following the join point would let the client display them beside A while keeping B as their anchor ([ADR-11](design.html#adr-11-joining-a-block-leaves-a-join-point-in-the-text-of-the-block-before)).

**Sequence growth.** Deleted characters, block markers and join points survive snapshot compaction. Pruning the [sequence](implementation.html#crdt-package) must preserve text ownership and references from reconnecting replicas.

**Dependency updates.** At release 1.0.0, four Dependabot alerts flagged `google.golang.org/grpc` 1.83.1, an indirect dependency of Account, Membership, Discussion and Notification. The [update to 1.83.2](https://github.com/Bending-Forks/gotion/pull/102) failed [CI](https://github.com/Bending-Forks/gotion/actions/runs/50062661959/job/154337433748) because regeneration added a checksum to `go.work.sum`. We need to commit it and rerun CI.

### Out of scope

**Stories.** The [five deferred stories](analysis.html#out-of-scope-for-now) cover page restoration, revision history, synchronized blocks, per-page permissions and full-text search. Meeting the [search latency target](analysis.html#out-of-scope-for-now-1) would require an index that tracks content changes.

**Offline editing.** Editing requires a connection. The CRDT can merge offline edits, but the client would need to [retain unacknowledged edits](design.html#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log) across sessions and help authors recover edits refused on reconnect.

**Replicated stores.** The gateway, each [PostgreSQL server](design.html#adr-06-each-service-keeps-its-data-in-a-postgresql-server-of-its-own) and the Kafka broker are [single points of failure](design.html#state-and-scaling). Replicas on one host would fail together. Across hosts we could run gateway replicas behind the Ingress, give each database a standby and run three Kafka brokers with replication factor 3.

**Availability of the relay.** [One relay serves each page](design.html#adr-10-a-hash-of-the-page-picks-its-instance-of-editing) without automatic failover. Consistent hashing would move fewer pages when scaling. A standby could follow the log and take over through a Kubernetes Lease or PostgreSQL lock. Multiple active relays would need to agree on log order and preserve read-your-writes and monotonic reads across reconnects.

**Pod isolation.** A pod can bypass the gateway and set the [trusted `X-User-Id` header](design.html#adr-09-the-sign-in-token-is-a-jwt-signed-with-ed25519-in-an-httponly-cookie). [Kubernetes](devops.html#kubernetes) `NetworkPolicy` rules could limit which pods can reach each service.

**Observability.** We could extend [monitoring](design.html#observability) with centralized logs, traces across hosts and an audit log of administrative actions.

### Shortcuts in the code

Each paragraph corresponds to one `ponytail:` comment.

**Block content history.** A [CRDT replica](implementation.html#crdt-package) keeps every update to restore prior content after a refusal. Pruning requires knowing which updates all replicas have seen.

**Move history.** The tree keeps every move because a late move with a smaller ID can undo later ones. The same pruning constraint applies.

**Withdrawing deletions.** After a refusal, the sequence scans all remaining deletions. A count per element could replace the scan.

**Text styles.** Reading blocks out of order can require scanning from the start of the page. The replica indexes style endpoints. An interval index could find all styles covering a position directly.

**Deleted blocks.** Each check gathers deletion marks across the tree. With a count per block, the tree could check only the block and its ancestors.

**Child lists.** Inserting or moving *k* blocks can rebuild every child list *k* times. The tree could maintain lists as it applies, undoes and replays moves.

**Undo after a refusal.** The [client](implementation.html#editing-client) clears all undo history. Managing its own history would let it drop only refused steps.

**Comparing page content.** The adapter checks every character and style after each change. It could compare only blocks BlockNote reports as changed.

**Reordering siblings.** The adapter favours unselected or unmoved blocks. Finding the maximum-weight subsequence in order takes quadratic time. A Fenwick tree tracking prefix maxima could cut this step to *O(n log n)* for *n* siblings.

**Replacing long selections.** The text diff replaces the whole changed run when comparing old and new text would exceed a million character pairs. A lower-memory algorithm could preserve matching characters.

**Opening a page.** [Editing](implementation.html#editing-service) looks up each page block’s sub-page separately, even for deleted blocks. One query using the existing `pages_parent_id` index could fetch all child IDs.

**Restarting Editing.** At startup, Editing scans the entire log for stale or missing snapshots. Storing each page’s last sequence number would avoid that scan. The [crash tests](devops.html#qa-04-crash-recovery) covered only two workspace sizes.

**Gateway deadlines.** The [gateway](implementation.html#go-services-and-api-gateway) allows 10 s per ordinary REST request and 10 s each for connection and response headers during WebSocket upgrades. Measurements on the reference deployment could guide per-route deadlines.

**Workspace downloads.** The two-minute [export](implementation.html#workspace-export) deadline comes from local tests with 1,000 pages. We would time concurrent downloads of larger workspaces over slower connections before adjusting it.

**Monitoring replicas.** [Prometheus](implementation.html#monitoring) scrapes one target per stateless service. With more replicas it could discover each pod through `kubernetes_sd_configs` and a Role granting permission to list pods.

**Burn rates.** Averaging five-minute rates underweights events near window edges. Computing each window’s rate directly from counters would eliminate the five-minute delay before a burst counts in full.

**Checking new block types.** [QA-09](implementation.html#scenarios-without-an-slo) relies on ESLint to block direct imports of block types in the CRDT, session log and Editing repositories. Reviewers check inline imports (`import('...').X`) and tag comparisons (`content.type === 'code'`). If a third type needs special handling alongside code and page blocks, a type test and `no-restricted-syntax` could automate both checks.
