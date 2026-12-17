### Editing service

Editing builds its [chassis](design.html#adr-07-each-runtime-has-its-own-microservice-chassis-assembled-from-libraries) on Fastify. `src/main.ts` reads environment settings through `src/adapters/config.ts` and wires the adapters to the application services.

| Adapter or concern | Library | Purpose |
|---|---|---|
| REST and query APIs | `fastify` | Page metadata, workspace tree, export, client timings, Discussion's page lookup and health checks |
| Workspace export | `fflate`, Node.js streams | `ZipPassThrough` streams uncompressed entries without temporary files. |
| WebSocket | `@fastify/websocket` over `ws`, `@gotion/crdt` | Encode and decode [session messages](#crdt-package). |
| Kafka | `@confluentinc/kafka-javascript` | Consume Account, Membership and Editing events. Publish Page Deleted and Block Deleted directly. |
| Roles | `pg`, Node.js `fetch`, `opossum` | Check local access first, then cached denials and Membership. Exports always query [Membership](design.html#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership). |
| PostgreSQL | `pg` | Store [Editing's data](design.html#editing-1). Distribute revocations, session closures and tree changes via `LISTEN` and `NOTIFY`. |
| Migrations | `node-pg-migrate` | Apply pending migrations at startup. |
| Metrics | `fastify-metrics`, `@prometheus-io/client` | Expose acknowledgement, replay, role propagation, client and startup timings at `/metrics`. |
| Logs and errors | Fastify's `pino`, `@sentry/node` | Write JSON to stdout. With `SENTRY_DSN` set, send uncaught errors and logs at `error` or `fatal` level to [Sentry](design.html#observability). |
| Contract types | `json-schema-to-typescript`, `openapi-typescript` | `generate.mjs` derives types from [event schemas](design.html#adr-08-contracts-are-json-schema-with-no-schema-registry) and Membership's OpenAPI specification. |

**Start and readiness.** Concurrent instances wait for the migration lock in PostgreSQL. Fastify then starts listening, so `/health/live` can answer while the Kafka producer connects. Editing needs the producer during replay because repairing a page may publish Page Deleted. Consumers start after replay.

`/health/ready` requires a successful `SELECT 1`, a fresh Kafka topic listing and completed startup replay. Kubernetes routes to ready instances. In Compose, a join can reach Editing while the producer connects. Once replay starts, joins on that instance wait.

On `SIGTERM`, Fastify finishes requests in flight. Editing disconnects the consumers, producer and PostgreSQL listener together, then closes both database pools. This lets a handler waiting for Kafka roll back so the consumer can stop and retry the event after restart.

**The append to the session log** takes one database round trip (QA-01). `PageLog` reads the last `seq` when the page opens and increments it locally on each successful append. If another instance has written the next entry, the primary key `(page_id, seq)` rejects the stale write. Reading the latest number before each append would hide the conflict ([ADR-06](design.html#adr-06-each-service-keeps-its-data-in-a-postgresql-server-of-its-own)).

In `src/adapters/log-store.ts`, one SQL statement stores the versioned operation as `jsonb` in `session_log`. For a page block, it also claims the sub-page ID in `sub_pages`. PostgreSQL commits both writes together before replying. On a uniqueness violation (`23505`), the constraint name distinguishes a duplicate claim from a stale sequence number.

**The pages** table stores each lowercase UUID, workspace, parent and metadata. A partial unique index allows one parentless row per workspace. The repository maps duplicate IDs and roots to `PageExistsError`. `pages_workspace_id` and `pages_parent_id` support tree reads and child lookups. A foreign key would prevent deleting a parent first. Instead, `INSERT … SELECT` takes a `FOR KEY SHARE` lock on the parent. Deletion waits for an earlier insertion and finds the child. If deletion wins, the insert finds no parent and raises `ParentDeletedError`.

**The Page Block Tree** in `src/domain/page-block-tree.ts` wraps Editing's replica. `PageBlockTree.apply` checks the [rules for page blocks and deleted subtrees](design.html#page-block-tree) before applying an edit. It then withdraws the edit if the replica reports a cycle or an ineffective join, or if a new marker would expose deleted text. The aggregate emits Block Inserted and Block Moved for page blocks. After a deletion or join, it compares the blocks present before and after the edit and emits Block Deleted for each one that left the page. `pageBlocks()` lists the remaining page blocks. Since the aggregate cannot see other pages, `checkNewSubPage` in `src/app/submit-edit.ts` queries `PageRepository` before applying an insertion. Domain tests check the events and both arrival orders for conflicting edits.

**The session of a page** uses one WebSocket per tab at `/v1/pages/{pageId}/session`. The [gateway](design.html#adr-10-a-hash-of-the-page-picks-its-instance-of-editing) supplies `X-User-Id`. Before upgrading, `src/adapters/websocket.ts` rejects invalid user or page UUIDs with HTTP 400. It normalizes both IDs to lowercase and handles messages in order. Join session must come first and only once. Subsequent Ping messages get an immediate Pong, even during a role lookup. The adapter maps failures to [close codes](#crdt-package).

**One queue per page.** `EditingSessions` in `src/app/session.ts` serializes joins, edits and voluntary departures. Each edit sees every earlier accepted edit and has exclusive use of the next `seq`. Opening a page restores the tree and replica counters from the snapshot and subsequent log entries. Replay creates missing sub-pages and starts deleting obsolete ones. Other commands can run while those deletions wait for Kafka.

**Join session.** Editing rejects a wrong instance before replay or database access (4503). Missing pages and denied reads close with 4403, failed role checks with 4503. A fresh join records the next replica number and its owner. [Reconnection](#editing-client) can replace an old connection (4409) only if the new one still exists. A snapshot or log ahead of the session means another instance wrote to the page. Editing discards the stale session.

**Submit edit.** Editing checks access before queuing so a slow lookup delays only the author. In the queue it verifies replica ownership and an increasing counter, one increment per inserted character.

| Case | Result |
|---|---|
| Unexpected ID | Before enforcing access, compare canonical JSON with the log. An exact retry gets the original ack without another append or relay. Different content closes with 4400. Unknown IDs get `invalid`. |
| Access check failed or Viewer | Close with 4503 and allow the same counter on retry, or refuse a Viewer with `forbidden`. |
| Invalid sub-page or [tree operation](design.html#page-block-tree) | Refuse as `invalid`. Any refusal includes queued dependent edits, including indirect ones. Remember their counters while connected. |
| Valid operation | Apply, commit and create any sub-page. Ack with ID and `seq`, then relay. Block Deleted publication and sub-page deletions proceed outside the queue. |

**A failed append.** A duplicate sub-page claim triggers replay and an `invalid` refusal. Other append failures close all page connections (4503) without ack or relay. So does sub-page creation failure after commit, but the logged edit then lets the next join complete creation ([ADR-02](design.html#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log)).

**Snapshots.** To speed up replay, Editing compacts operations in the snapshot and keeps the full log for retries and clients resuming from an earlier `seq`. The snapshot retains the [CRDT history](#crdt-package), including which characters each deletion covered. If a client withdraws a refused deletion, characters covered by another deletion must stay hidden.

`Compaction` in `src/domain/page-block-tree.ts` combines text insertions from one replica when counters are consecutive and the next insertion starts as the right child of the previous run's last character. The combined text may span up to 65 536 UTF-16 code units (`MAX_JOINED_TEXT`). This preserves character IDs even when other replicas edited between insertions. `PageBlockTree.restore` trusts the compacted history because validation already ran in the original order. It retains deleted page blocks for sub-page repair. Later log entries go through `apply` as usual.

Editing schedules a snapshot every 1 000 log entries since the last snapshot (`SNAPSHOT_EVERY`) and when the last connection leaves. Writes run outside the command queue, one at a time per page. Replay waits for any write in progress. A separate pool of two connections keeps snapshots from exhausting the pool for edits.

`src/adapters/snapshot-store.ts` advances `page_snapshots` from the expected `seq` and appends only new operations to `page_snapshot_parts` in one transaction. If the reply is lost, Editing reads the stored `seq` to see what committed and keeps unwritten operations for the next snapshot.

Compaction yields after processing at least 65 536 UTF-16 code units of inserted text. The store uses the same threshold for encoded operations and writes one JSON array per statement. A single operation can push a part over the limit. In development, splitting an 8 MiB text snapshot reduced the longest event loop delay from 113 to 18 ms. Splitting a snapshot of 100 large links cut the ack delay from 100 to 12 ms.

A snapshot stops before the earliest edit with a pending sub-page deletion. During replay, Editing cannot tie each deletion to a log entry, so it holds the snapshot at its previous `seq`. That leaves enough history for startup replay to find interrupted work. Once deletions finish, Editing checks the threshold again. Editing frees an idle page only after the queue drains and the snapshot covers the log. A client can join during the write. If it edits and leaves, another snapshot covers its changes.

At startup, `behind()` groups the [entire log](conclusions.html#future-works) by page to find missing or outdated snapshots. Editing replays its own surviving pages one at a time and waits for sub-page repairs. If a read or replay fails, Editing logs the error and retries on the next join, keeping other pages available. Pages with current snapshots load only when opened.

**Leave session** waits for earlier submissions so Editing sends their acks or refusals before closing the WebSocket (1000). If the socket breaks, Editing immediately removes the replica and drops its queued edits. An append in progress can still commit.

**Presence.** A joining replica receives the [list of collaborators](design.html#real-time-editing-session) after Session Joined and any missed operations. Editing updates the other replicas only when the list changes. A second tab or a replacement connection leaves it unchanged.

**Access revocation.** One consumer handles Member Removed, Member Left, Workspace Membership Deleted or an unknown role. PostgreSQL notifies every listening [instance](design.html#adr-10-a-hash-of-the-page-picks-its-instance-of-editing) on commit. The same listener handles page deletion and tree changes.

![The consumer removes grants and issues NOTIFY in one transaction. After commit each listening Editing instance revokes access outside the page queue and updates presence.]({{ '/assets/components-and-connectors/revocation.svg' | relative_url }} "Revoking access to open pages")

| Race or failure | Outcome |
|---|---|
| Revocation during join or edit | A stale join retries (4503). Revocation drops queued edits, preserving counters for retries. Editing rechecks replica ownership after sub-page lookup. An append in progress may commit. |
| Listener disconnect | A 10 s heartbeat detects silence after a 5 s timeout. Retry every second. On shutdown destroy the socket after 5 s if necessary. |
| First connection or reconnect | Mark pending joins stale. Recheck open pages and users, applying answers only to connections present at check start. Lost access closes with 4403. Errors and checks over 5 s close with 4503. Missing pages close their sessions. |

**Session Closed.** The deletion cascade waits for `NOTIFY` to commit, then can drop content before the owner receives it. Late acks are possible. Late writes can leave unreachable rows that startup replay skips.

On delivery Editing drops queued edits and evicts the session without a snapshot. Even a full buffer gets Session Closed before normal closure (1000, US-08). Queued joins receive the message too. During log reads, deletion prevents replica allocation. During initial lookup, it forces a retry (4503) that finds no page (4403).

**Page Tree Changed.** A PostgreSQL trigger sends the workspace ID on `page_trees`. The listener refreshes that workspace, or all workspaces on reconnect. The empty WebSocket signal bypasses the queue and log ([ADR-13](design.html#adr-13-editing-tells-the-open-sessions-of-a-workspace-that-its-page-tree-changed)).

**Bounds.** `SESSION_LIMITS` in the WebSocket adapter caps queued messages per connection and queued operations per page at 1 000 each. Exceeding either limit closes the submitting connection (4503). Incoming messages over 1 MiB exceed `MAX_MESSAGE_BYTES` and trigger WebSocket code 1009.

The 1 MiB output buffer limit excludes the join reply, including missed edits. An empty buffer accepts one message of any size. If another message would push the backlog past the limit, Editing closes the slow connection (4503). Session Closed always goes through. Every 15 s the adapter sends a WebSocket control ping. If no pong has arrived for the previous ping, the adapter terminates the socket and removes the replica from presence.

**Tests.**

| Boundary | What the tests verify |
|---|---|
| In-memory ports | Commit and sub-page creation precede ack and relay. Takeover, retries, refusals, revocation, deletion and eviction preserve session rules. Replay restores counters, tree rules and pending deletions. |
| WebSocket | Two clients check ordering, limits, presence, departure and close codes. A silent peer disappears during a stalled role lookup. |
| PostgreSQL | Conflicting sequence numbers, sub-page claims and stale snapshots fail. Two instances observe committed exits and recover missed revocations. Version 1 snapshots load. With 8 MiB of text event loop delay stays below 50 ms. Writing 20 links of about 1 MiB each keeps acks under 500 ms (QA-01). |
| Client | Restart, partition, lost ack and overlapping deletions converge without duplicate log entries. Large backlogs drain on resume or leave. Over 20 opens of 500 blocks, p95 must stay within 1.5 s before rendering. The [benchmark](devops.html#runtime-scenario-results) includes rendering (QA-03). |

**Set title, icon, cover** uses `PUT /v1/pages/{pageId}/metadata`. The gateway supplies `X-User-Id`. Editing normalizes both UUIDs to lowercase and checks the field types. After loading the page, it checks change access under [ADR-03](design.html#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership). A Viewer gets 403, a non-member or missing page 404 and an unavailable role 503.

The Page aggregate accepts a single line of up to 200 Unicode code points without control characters, an optional icon matching `[A-Z][A-Za-z0-9]{0,63}` and an optional HTTP or HTTPS cover URL of up to 2,048 characters. Editing checks syntax without fetching the image or consulting Lucide. Invalid input gets 400. One `UPDATE` replaces all fields, clearing omitted options. If deletion wins the race, the update affects zero rows and Editing returns 404. Page Metadata Changed stays local because no other context consumes it. REST tests verify that denial, timeout and connection failure leave metadata intact.

**The page tree** comes from `GET /v1/workspaces/{workspaceId}/pages` on [any instance](design.html#editing-1). After checking both UUIDs and the caller's read access, `pageTree` in `src/app/page-tree.ts` returns one unordered `SELECT` of workspace pages. Each entry has an ID, metadata and, except for the root, a parent ID. The [client](#editing-client) sorts siblings and retries while the root is missing. REST tests cover Editor and Viewer access, invalid IDs (400), identical 404 responses for denied and unknown workspaces, and a Membership timeout (503). PostgreSQL tests check nesting and workspace isolation.

**Workspace export.** On each `GET /v1/workspaces/{workspaceId}/export`, Editing asks Membership for the current role before reading even the titles. Local access treats Editors and Admins alike. Only an Admin proceeds. Other members get 403, non-members and unknown workspaces 404, and a failed check gives 503.

Editing indexes the tree once and follows page blocks from the root. One SQL statement per page matches its workspace, parent and title against the index and reads its snapshot and subsequent log entries, or the full log if no snapshot exists. `PageBlockTree.restore` reconstructs visible blocks from committed operations across instances without changing snapshots. Each statement sees a consistent page. Later commits to pages already read can go unnoticed.

Each page block must point to a direct child and traversal must reach every indexed page exactly once. A rename or deletion before the page read can break this check, as can a block change whose policy has yet to run. A missing root or a mismatch before the first byte gives 503. After HTTP 200, Editing breaks the stream without writing the ZIP central directory. The [client](#editing-client) discards the failed transfer so the Admin can retry.

Editing releases the database connection before streaming each page. Backpressure limits buffering. A disconnect stops traversal after the current read. Editing keeps the page index and ZIP directory in memory while rendering one page at a time.

Each UTF-8 file starts with the title or *Untitled*. Lowercase page UUIDs with a `.md` suffix keep duplicate or path-like titles out of filenames. All files share one directory, so page blocks become relative links of fixed path length. The archive omits icons, covers, comments, membership and editing history and cannot restore a workspace.

The writer preserves order, indents nested lists and quotes children of other blocks. Code fences exceed the longest backtick run. Language labels allow letters, numbers and `_.+#-`. The writer escapes literal Markdown, retains HTTP and HTTPS links and uses inline HTML for adjacent styles and line breaks. Readers may suppress HTML or collapse whitespace. Task lists and strikethrough depend on GitHub Flavored Markdown support.

**Metrics.** Editing adds four histograms to `fastify-metrics`. The WebSocket adapter times each accepted edit from receipt to ack (`editing_ack_seconds`). When a session opens, Editing times snapshot and log replay (`editing_replay_seconds`). For each newly applied Membership event, `editing_roles_lag_seconds` measures from `occurredAt` through local commit, including the outbox wait. Editing records negative values caused by clock skew as zero. The `editing_startup_seconds` gauge records process uptime at first readiness, excluding the wait for Kubernetes to restart the process.

**The measures of the client** populate [`editing_client_seconds`](#client-side-timing-and-editing-histograms) by `measure`. Any signed-in user can `POST /v1/pages/{pageId}/measures` because this endpoint neither reads nor changes page data. A batch must contain 1 to 100 samples of 0 to 60 seconds each. One invalid sample makes Editing reject the batch with HTTP 400.

**Direct publication.** After applying a logged edit, Editing sends Block Deleted without delaying the session. It handles sub-page deletion separately and waits for Kafka to acknowledge Page Deleted before removing that sub-page. Replay can finish that work. It cannot recover a lost Block Deleted ([ADR-05](design.html#adr-05-go-publishers-use-a-transactional-outbox-with-polling)).

In `src/adapters/kafka.ts` the producer uses the lower-case page ID as both the envelope's `aggregateId` and the Kafka key. An in-memory queue per page prevents later sends from overtaking a retry. The idempotent producer waits for all in-sync replicas (`acks=all`), with no message timeout. If a send fails, for example because the client queue is full, Editing retries after one second while the process runs.

**The consumers** use separate groups for Account (`editing-account`), Membership (`editing-membership`) and Editing (`editing-pages`). A workspace deletion waiting on Kafka can stall its group during a rebalance. Separating the groups lets Editing keep processing revocations.

New groups start at the oldest retained record. Compose waits for topic creation, but Kubernetes can start a consumer before the `kafka-topics` Job finishes. Editing refreshes metadata every 10 s so it discovers late topics. Integration tests cover this startup order and duplicate delivery.

The consumer checks `applied_events` before calling the handler and records the ID with the handler's changes. A competing delivery that loses the insert rolls back. Page Deleted is the exception. Its steps commit independently and the outer transaction records completion last, so redelivery can finish the cascade. The client stores the offset only after the handler succeeds and commits it later. Failures retry after a second. Editing ignores unknown types and versions, logs malformed envelopes and skips them. Invalid body identifiers raise `MalformedEventError`, rolling back the transaction before Editing skips the record.

**The copy of the roles** lives in the shared PostgreSQL table `accesses`, keyed by workspace and user ([ADR-03](design.html#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership)). Membership keys events by workspace, so the consumer applies them in order. The anticorruption layer in `src/adapters/membership-events/` translates Member Joined and Member Role Changed into `change` for Admin and Editor or `read` for Viewer. Revocations remove the affected rows in the event transaction and trigger the exits above.

**The calls to Membership** use `opossum` for the [circuit breaker](design.html#dependencies-at-run-time). The request and any retry share 250 ms. On a 5xx the client skips the body so it can retry immediately. Editing expects a 200 JSON response with a known role or a 404 Problem for a non-member. Redirects, malformed answers and unknown roles count as failures. A failed check or an open circuit raises `RolesUnavailableError` and REST returns 503. Tests use a stub to distinguish denial from slow or unreachable Membership.

For page access, `AccessLookupService` checks the table first. On a miss, the instance can reuse a 404 for 5 s. It keeps at most 10,000 user and workspace pairs (about 2.4 MB), evicting the oldest denial first. A local grant takes precedence immediately. Export bypasses the cache. Concurrent misses make separate requests and queries never populate the table, so a later check cannot reuse an earlier grant. In the [benchmark](devops.html#queries-between-services), the Membership handler took at most 5 ms in the recorded samples. The slowest role round trip took 110.1 ms.

`openapi-typescript` generates the query types from Membership's OpenAPI specification. `json-schema-to-typescript` generates the event types from Membership and Account in each consumer's folder.

**The root page** follows Account's workspace events. On Workspace Created, Editing creates a root only if none exists. The unique index guards against concurrent creation. Workspace Deleted removes the root and waits for Kafka to acknowledge Page Deleted before committing. A crash before commit can produce a second event with a new ID on retry. Repeated deletion is harmless in Editing and Discussion. Publishing after commit would risk losing the event. An integration test verifies that failed publication leaves the root in place.

**The sub-pages** follow their blocks through `src/app/sub-page.ts` ([Page](design.html#page)). Before appending a page block, `checkNewSubPage` checks the proposed ID. After commit, `PageLog.append` waits for `createSubPage` before the ack and relays. This avoids a premature 4403. The policy checks again for replay and concurrent insertion. An existing child counts as created only under the same parent, including after `PageExistsError`. A deleted parent ends creation without a child. Other failures leave the operation in the log, close connections with 4503 and let replay repair the tree before a retry.

After the relays, Editing schedules each sub-page deletion once, even when several Block Deleted events list the same nested page block. Outside the page queue, `deleteSubPage` ignores missing pages, rejects roots and waits for Kafka to acknowledge Page Deleted before removal. Failures are logged and retried after one second until shutdown. Snapshot limits keep unfinished deletions recoverable at startup or the next replay. If two instances claim the same page in violation of [ADR-10](design.html#adr-10-a-hash-of-the-page-picks-its-instance-of-editing), stale replay can recreate a child until another replay sees the deletion.

Tests cover concurrent creation, ack and relay order, nested deletion, root protection (US-04), retries stopping at shutdown and recovery from lost append replies or interrupted deletion.

**The deletion of a page** continues when the `editing-pages` group consumes Page Deleted ([Page](design.html#page)). In `src/app/page-deleted.ts`, `cascadeDeletion` removes the page if still present. The event can arrive before the original removal commits, so a competing delete may wait for the row lock. Once the parent is gone, no new child can appear after the lookup.

The policy signals session closure, removes direct children in parallel and then drops the parent's log, snapshot and replica numbers in one statement. Sub-page ID claims remain to prevent reuse. Each child's event continues the cascade independently. The steps commit separately. The consumer records the parent event as applied only after they succeed, so redelivery can finish interrupted work.

Policy tests check ordering, redelivery and failed publication. Session tests cover an interrupted child deletion, concurrent insertion and deletion of a workspace. PostgreSQL tests exercise both lock orders and retained claims. A Kafka and PostgreSQL test follows Workspace Deleted through three levels and checks page removal, log cleanup and delivery of the closure signals.
