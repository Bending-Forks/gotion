---
title: Conclusions
icon: 🏁
nav_order: 6
---

## Future works

The prototype leaves some features and some guarantees out of its scope, and its code takes some shortcuts with a known limit. This section lists both and says how each could be lifted.

### Out of scope

**Stories.** Five stories written before the Event Storming are out of scope ([Out of scope](analysis.html#out-of-scope-for-now)): a trash from which deleted pages come back, the history of a page with its revisions and their authors, synced blocks, and permissions on single pages, which the roles of a workspace replaced. Full-text search of the workspace left with them, together with its scenario of response time; it can come back as a new service that listens to the events Editing already publishes.

**Offline editing.** Editing a page needs a connection to Editing ([Out of scope](analysis.html#out-of-scope-for-now-1)). The CRDT could merge edits made offline, but the client would have to keep the operations not yet acknowledged across sessions, and the user would have to recover from the conflicts, since Editing checks each operation against the rules of the page before it acknowledges it ([ADR-02](design.html#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log)).

**Replicated stores.** The reference deployment is a single node, so no store is replicated or partitioned ([ADR-06](design.html#adr-06-each-service-keeps-its-data-in-a-postgresql-server-of-its-own)): each PostgreSQL server is a single point of failure of its service, and so are Kafka, on one broker with replication factor 1, and the gateway, with one replica ([State and scaling](design.html#state-and-scaling)). Replicas on one host fail together with the host. On several hosts the gateway, which keeps no state, scales out behind the Ingress, each PostgreSQL runs a primary and a standby on separate hosts, and Kafka runs at least three brokers with replication factor 3.

**Availability of the relay.** Each page has one instance of Editing that relays it, with no automatic failover, and `FNV-1a(P) mod N` picks it ([ADR-10](design.html#adr-10-a-hash-of-the-page-picks-its-instance-of-editing)). Consistent hashing would move only about `1/N` of the pages when `N` changes. A standby that follows the session log could take over a page, elected through a Kubernetes Lease or a PostgreSQL lock. Several instances relaying the same page would need consensus on the total order of its operations, and would have to keep read-your-writes and monotonic reads across them. The fault model also leaves out arbitrary (Byzantine) failures, since every service runs inside one controlled cluster.

**Observability.** Log aggregation, distributed tracing and audit logging are left out, since no scenario depends on them ([Observability](design.html#observability)); each service writes structured logs to its standard output.

### Shortcuts in the code

Some parts of the prototype take a shortcut that holds at the size of the reference workspace ([Benchmark](devops.html#benchmark)) but has a known limit past it. The code marks each one with a comment that starts with `ponytail:`, next to the code that would change, with the limit and the way past it.

**The history of the CRDT.** A replica keeps every update of the content of a block, so that a refusal can take one back and return to the one before, and the tree keeps every move, since a move with a smaller identity may still arrive and undo the later ones ([CRDT package](implementation.html#crdt-package)). Both grow with the edits of the page, whatever its content. Dropping the old ones needs to know which operations every replica already holds, which nothing tracks yet.

**Reads of the CRDT that scan.** Four reads go through more of the page than they need. A withdrawal looks through every deletion of the sequence. The marks of a text read before the texts in front of it are found by sweeping back to the nearest text whose marks are known, the start of the page at worst. Telling whether a block is deleted gathers every deletion of the tree. The children of every block are built again at each read of the tree, so a change of the editor that inserts or moves k blocks reads the whole tree k times. Only a refusal causes a withdrawal, while the other three grow with the page. Each one has its index: a count of the deletions of each element, an index of the marks by their anchors, a count of the deletions of each block, and the children of each block kept as moves are applied, undone and redone.

**The undo history after a refusal.** When Editing refuses an operation, the client takes it back and empties the undo history, the edits Editing accepted included ([Editing client](implementation.html#editing-client)). Keeping them needs an undo history of our own, which drops the refused steps.

**The work of the editor adapter.** At each change the adapter compares the text and the styles of every character of the page; comparing only the blocks that BlockNote reports as changed would make the work as long as the change. Two of its steps are quadratic. Finding the blocks that keep their place, the longest run of them still in order, is quadratic in the number of siblings, and patience sorting makes it n log n. The text diff is quadratic in the length of the run that changed, so above a million pairs of characters, as for a long paste over a long selection, it keeps no character and replaces the whole run.

**Opening a page and starting Editing.** Each time a page opens, Editing looks up the sub-page of each of its page blocks, deleted ones included; one query of the sub-pages of the page, on an index of their parent, would replace those lookups if pages come to hold many page blocks. At start, Editing finds the pages whose log goes past their snapshot by grouping the whole session log ([Editing service](implementation.html#editing-service)), which grows with the log; a table of the last `seq` of each page would replace the scan. The [QA-04 crash recovery](devops.html#qa-04-crash-recovery) runs measured that start only at the two sizes of the benchmark.

**The timeouts of the queries.** Each query between services waits at most 2 s, and Editing takes that timeout, its circuit breaker and its cache of the negative answers of Membership from the Go services, but no measure on the reference deployment backs these values yet ([Dependencies at run time](design.html#dependencies-at-run-time)). Measuring the latency of the queries there gives each one a timeout within the budget of the command that waits for it.

**Monitoring.** Prometheus pulls each stateless service through its Service, as one target, which holds while each one runs a single replica; scaling one out needs Prometheus to find its pods, with `kubernetes_sd_configs` and a Role that lets it list them ([Monitoring](implementation.html#monitoring)). The burn rates average 5-minute rates over their window, so the events of its first and last 5 minutes weigh less, and a burst counts in full only 5 minutes later; recording the rates of each window from the counters removes that delay.

**The check of QA-09.** ESLint keeps the CRDT, the session log and the repositories of Editing from importing a type of block ([Scenarios without an SLO](implementation.html#scenarios-without-an-slo)), but it does not see a type imported as `import('...').X`, nor a comparison with the tag of a type, such as `content.type === 'code'`, which the CRDT and the session log make for code blocks and page blocks, as the rules of the Page Block Tree ask. Reviewers check those. If a third type of block needs such a comparison, a test on the types and a `no-restricted-syntax` rule on the tags would replace the review.
